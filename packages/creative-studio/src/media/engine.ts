// Media library engine: ingest (copy/stream), probe, background analysis,
// frames, soundtrack extraction and removal. The service owns one instance;
// `dispose()` aborts every analysis child (FFmpeg) and awaits it.
import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  applyStudioPatch,
  fmtTime,
  mediaAssetPaths,
  mediaKindOf,
  MAX_MEDIA,
  MAX_MEDIA_IMAGE_BYTES,
  MAX_MEDIA_VIDEO_BYTES,
  pushActivity,
  studioPaths,
  type MediaAnalysis,
  type MediaAsset,
  type MediaShot,
  type MediaTranscriptLine,
  type StudioAudio,
  type StudioState,
} from "../index.ts";
import { analyzeAudio, ANALYSIS_SAMPLE_RATE } from "../audio/dsp.ts";
import { decodeAudio, runCapture, toFloat32 } from "../audio/decode.ts";
import { vocalSpans } from "../audio/lyrics.ts";
import type { DictationLike } from "../server/service.ts";
import { StudioStore, type StudioRef } from "../server/store.ts";
import { dominantColors, summaryWords } from "./colors.ts";
import { exifOrientation, orientationFilters, orientationSwapsAxes } from "./exif.ts";
import { probeMedia, type ProbeResult } from "./probe.ts";
import {
  CUT_THRESHOLD, CURVE_HZ, keyframeTime, meanOver, parseCuts, parseSignalstats, representativeShot, sampleCurves, shotRanges, sheetPicks,
} from "./stats.ts";

export interface MediaEngineDeps {
  store: StudioStore;
  ffmpegPath?: string;
  ffprobePath?: string;
  dictation?: () => DictationLike | undefined;
  /** Song analysis (the service's `analyze`), used after the soundtrack extraction. */
  analyzeSong: (ref: StudioRef, input: { audioPath: string; signal?: AbortSignal }) => Promise<unknown>;
  assertLive: () => void;
  now?: () => number;
}

interface LiveAnalysis { controller: AbortController; done: Promise<void> }

const invalid = (message: string, code = "invalid-input") => Object.assign(new Error(message), { code });
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const SCENE_NOTE = (ids: string[]) => ids.slice(0, 6).join(", ") + (ids.length > 6 ? ` and ${ids.length - 6} more` : "");
const ERROR_MAX = 160;

export const newMediaId = (): string => `m-${Array.from(randomBytes(10), (byte) => ID_ALPHABET[byte % ID_ALPHABET.length]).join("")}`;

/** Display name: the base file name without path or odd characters. */
export const mediaDisplayName = (raw: string): string =>
  path.basename(String(raw ?? "").replace(/\\/g, "/")).replace(/[^\p{L}\p{N}_.\- ()]+/gu, "_").trim().slice(0, 80);

const shortError = (error: unknown): string => {
  const message = String((error as Error)?.message ?? error).replace(/\s+/g, " ");
  return message.length > ERROR_MAX ? `${message.slice(0, ERROR_MAX - 1)}…` : message;
};

export function createMediaEngine(deps: MediaEngineDeps) {
  const store = deps.store;
  const now = deps.now ?? Date.now;
  const ffmpeg = deps.ffmpegPath ?? "ffmpeg";
  const live = new Map<string, LiveAnalysis>();
  /** One CPU-heavy media job at a time per host. */
  let queue: Promise<unknown> = Promise.resolve();
  let queued = 0;
  let disposed = false;

  const liveKey = (ref: StudioRef, id: string) => `${store.key(ref)}\u0000${id}`;

  const ff = (args: string[], signal: AbortSignal, options: { timeoutMs?: number; maxBytes?: number } = {}) =>
    runCapture(ffmpeg, ["-hide_banner", "-nostdin", "-v", "error", ...args], {
      maxBytes: options.maxBytes ?? 64 * 1024, timeoutMs: options.timeoutMs ?? 120_000, signal,
    });

  // ------------------------------------------------------------- state

  async function patchAsset(ref: StudioRef, id: string, patch: Partial<MediaAsset>, clear: Array<keyof MediaAsset> = []): Promise<void> {
    await store.update(ref, (state) => {
      const asset = state.media?.find((entry) => entry.id === id);
      if (!asset) return state;
      Object.assign(asset, patch);
      for (const key of clear) delete asset[key];
      return state;
    }).catch(() => undefined);
  }

  async function requireAsset(ref: StudioRef, id: string): Promise<{ state: StudioState; asset: MediaAsset }> {
    const state = await store.require(ref);
    const asset = state.media?.find((entry) => entry.id === id);
    if (!asset) throw invalid(`unknown media asset "${id}"; list the library with creative_studio_state`, "not-found");
    return { state, asset };
  }

  /** An asset left `analyzing` with no live job was interrupted (restart, crash, disable). */
  async function reconcile(ref: StudioRef, state: StudioState | null): Promise<StudioState | null> {
    if (!state?.media?.some((asset) => asset.status === "analyzing" && !live.has(liveKey(ref, asset.id)))) return state;
    return store.update(ref, (current) => {
      for (const asset of current.media ?? []) {
        if (asset.status === "analyzing" && !live.has(liveKey(ref, asset.id))) {
          asset.status = "failed";
          asset.error = "interrupted — analyse again";
        }
      }
      return current;
    });
  }

  // ------------------------------------------------------------ ingest

  async function addAsset(ref: StudioRef, asset: MediaAsset, activity: string): Promise<void> {
    await store.update(ref, (state) => {
      if ((state.media?.length ?? 0) >= MAX_MEDIA) throw invalid(`the library holds at most ${MAX_MEDIA} files; remove some first`);
      state.media = [...(state.media ?? []), asset];
      pushActivity(state, { at: now(), role: "planner", stage: "brief", message: activity });
      return state;
    });
  }

  async function finishIngest(ref: StudioRef, input: { id: string; name: string; ext: string; temp: string; analyze: boolean }): Promise<MediaAsset> {
    const relative = mediaAssetPaths(studioPaths(ref.studioId).dir, input.id).source(input.ext);
    const target = await store.file(ref, relative);
    let moved = false;
    try {
      const probe = await probeMedia(input.temp, `x.${input.ext}`, { ...(deps.ffprobePath ? { ffprobePath: deps.ffprobePath } : {}) });
      const { width, height } = await displaySize(input.temp, probe);
      await mkdir(path.dirname(target), { recursive: true });
      await rename(input.temp, target);
      moved = true;
      const info = await stat(target);
      const asset: MediaAsset = {
        id: input.id, kind: probe.kind, name: input.name, file: relative, bytes: info.size, addedAt: now(),
        status: input.analyze ? "analyzing" : "uploaded",
        width, height,
        ...(probe.durationSec !== undefined ? { durationSec: probe.durationSec } : {}),
        ...(probe.fps ? { fps: probe.fps } : {}),
        hasAudio: probe.hasAudio,
      };
      await addAsset(ref, asset, `${probe.kind === "video" ? "Clip" : "Photo"} added: ${input.name}`);
      if (input.analyze) startAnalysis(ref, asset.id, {});
      return asset;
    } catch (error) {
      await rm(input.temp, { force: true }).catch(() => undefined);
      if (moved) await rm(path.dirname(target), { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Display size: probe size, with the EXIF orientation of a JPEG applied. */
  async function displaySize(file: string, probe: ProbeResult): Promise<{ width: number; height: number }> {
    if (probe.kind !== "image") return { width: probe.width, height: probe.height };
    const orientation = await readOrientation(file);
    return orientationSwapsAxes(orientation) ? { width: probe.height, height: probe.width } : { width: probe.width, height: probe.height };
  }

  async function readOrientation(file: string): Promise<number> {
    const handle = await open(file, "r").catch(() => null);
    if (!handle) return 1;
    try {
      const head = Buffer.alloc(128 * 1024);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      return exifOrientation(head.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }

  function limitFor(name: string): number {
    const kind = mediaKindOf(name);
    if (!kind) throw invalid("unsupported file type; use a photo (jpg, png, webp, gif) or a video (mp4, mov, webm, mkv). HEIC photos: export them as JPEG first");
    return kind === "video" ? MAX_MEDIA_VIDEO_BYTES : MAX_MEDIA_IMAGE_BYTES;
  }

  /** Streamed upload (the route passes the request). Never buffers the file. */
  async function upload(ref: StudioRef, input: { name: string; stream: Readable; declaredBytes?: number; analyze?: boolean }): Promise<MediaAsset> {
    deps.assertLive();
    const name = mediaDisplayName(input.name);
    if (!name) throw invalid("name is required");
    const limit = limitFor(name);
    const state = await store.require(ref);
    if ((state.media?.length ?? 0) >= MAX_MEDIA) throw invalid(`the library holds at most ${MAX_MEDIA} files; remove some first`);
    if ((input.declaredBytes ?? 0) > limit) throw invalid(`file is larger than ${Math.round(limit / 1024 / 1024)} MB`, "too-large");
    const id = newMediaId();
    const ext = (name.split(".").pop() ?? "").toLowerCase();
    const dir = await store.file(ref, mediaAssetPaths(studioPaths(ref.studioId).dir, id).dir);
    await mkdir(dir, { recursive: true });
    const temp = path.join(dir, `incoming.${Date.now().toString(36)}.part`);
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) callback(invalid(`file is larger than ${Math.round(limit / 1024 / 1024)} MB`, "too-large"));
        else callback(null, chunk);
      },
    });
    try {
      await pipeline(input.stream, counter, createWriteStream(temp));
      if (!size) throw invalid("the uploaded file is empty");
      return await finishIngest(ref, { id, name, ext, temp, analyze: input.analyze !== false });
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  /** Copy files from inside the checkout (relative, or absolute under it) into the library. */
  async function importPaths(ref: StudioRef, paths: readonly string[], options: { analyze?: boolean } = {}): Promise<{ assets: MediaAsset[]; errors: Array<{ path: string; error: string }> }> {
    deps.assertLive();
    if (!paths.length) throw invalid("paths is required");
    if (paths.length > 20) throw invalid("import at most 20 files at a time");
    const root = await realpath(ref.cwd).catch(() => { throw invalid("session checkout is unavailable"); });
    const assets: MediaAsset[] = [];
    const errors: Array<{ path: string; error: string }> = [];
    for (const requested of paths) {
      try {
        let relative = String(requested ?? "").trim();
        if (!relative) throw invalid("empty path");
        if (path.isAbsolute(relative)) {
          const inside = path.relative(root, path.resolve(relative));
          if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) throw invalid(`path is outside the checkout: ${requested}`);
          relative = inside;
        }
        const source = await store.file(ref, relative);
        const info = await stat(source).catch(() => null);
        if (!info) throw invalid(`file not found: ${requested}`, "not-found");
        if (!info.isFile()) throw invalid(`not a file: ${requested}`);
        const name = mediaDisplayName(relative);
        const limit = limitFor(name);
        if (info.size > limit) throw invalid(`file is larger than ${Math.round(limit / 1024 / 1024)} MB`, "too-large");
        const real = await realpath(source);
        if (real !== root && !real.startsWith(root + path.sep)) throw invalid(`path escapes the checkout through a link: ${requested}`);
        const id = newMediaId();
        const ext = (name.split(".").pop() ?? "").toLowerCase();
        const dir = await store.file(ref, mediaAssetPaths(studioPaths(ref.studioId).dir, id).dir);
        await mkdir(dir, { recursive: true });
        const temp = path.join(dir, `incoming.${Date.now().toString(36)}.part`);
        try {
          await copyFile(real, temp);
          assets.push(await finishIngest(ref, { id, name, ext, temp, analyze: options.analyze !== false }));
        } catch (error) {
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        errors.push({ path: String(requested), error: shortError(error) });
      }
    }
    return { assets, errors };
  }

  // ---------------------------------------------------------- analysis

  /** Start (or restart) a background analysis; returns once it is queued. */
  function startAnalysis(ref: StudioRef, id: string, options: { transcribe?: boolean }): void {
    const key = liveKey(ref, id);
    if (live.has(key) || disposed) return;
    const controller = new AbortController();
    queued++;
    const run = queue.catch(() => undefined).then(async () => {
      try {
        if (controller.signal.aborted) throw Object.assign(new Error("aborted"), { code: "aborted" });
        await analyzeNow(ref, id, controller.signal, options);
      } catch (error) {
        const aborted = controller.signal.aborted;
        await patchAsset(ref, id, { status: "failed", error: aborted ? "interrupted — analyse again" : shortError(error) });
      } finally {
        queued--;
      }
    });
    queue = run;
    const done = run.finally(() => { live.delete(key); });
    live.set(key, { controller, done });
  }

  /** Mark analyzing and queue; used by the route/tool for re-analysis. */
  async function analyzeAsset(ref: StudioRef, id: string, options: { transcribe?: boolean } = {}): Promise<MediaAsset> {
    deps.assertLive();
    const { asset } = await requireAsset(ref, id);
    if (live.has(liveKey(ref, id))) return asset;
    await patchAsset(ref, id, { status: "analyzing" }, ["error"]);
    startAnalysis(ref, id, options);
    return (await requireAsset(ref, id)).asset;
  }

  async function waitFor(ref: StudioRef, ids: readonly string[], timeoutMs: number): Promise<void> {
    const jobs = ids.map((id) => live.get(liveKey(ref, id))?.done).filter((job): job is Promise<void> => Boolean(job));
    if (!jobs.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    try {
      await Promise.race([Promise.all(jobs).then(() => undefined), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function analyzeNow(ref: StudioRef, id: string, signal: AbortSignal, options: { transcribe?: boolean }): Promise<void> {
    const { asset } = await requireAsset(ref, id);
    const source = await store.file(ref, asset.file);
    const paths = mediaAssetPaths(studioPaths(ref.studioId).dir, id);
    const probe = await probeMedia(source, asset.file, { ...(deps.ffprobePath ? { ffprobePath: deps.ffprobePath } : {}), signal });
    const warnings: string[] = [];
    let analysis: MediaAnalysis;
    let summary: string;
    let patch: Partial<MediaAsset>;
    if (probe.kind === "image") {
      const result = await analyzeImage(ref, source, paths, probe, signal);
      analysis = result.analysis;
      summary = summaryWords({ kind: "image", shots: 1, luma: result.luma, motion: 0, width: result.width, height: result.height });
      patch = { width: result.width, height: result.height, shots: 1, colors: analysis.colors };
    } else {
      const result = await analyzeVideo(ref, id, source, paths, probe, signal, options, warnings);
      analysis = result.analysis;
      summary = summaryWords({
        kind: "video", shots: analysis.shots.length, luma: result.luma, motion: result.motion,
        hasAudio: probe.hasAudio, speechShare: result.speechShare,
      });
      patch = {
        width: probe.width, height: probe.height, shots: analysis.shots.length, colors: analysis.colors,
        ...(analysis.audio?.transcript ? { transcribed: true } : {}),
      };
    }
    analysis.warnings.push(...warnings);
    await writeFile(await store.file(ref, paths.analysis), JSON.stringify(analysis));
    const info = await stat(source);
    await patchAsset(ref, id, {
      ...patch, bytes: info.size, summary, analyzedAt: now(), status: "ready",
      ...(probe.durationSec !== undefined ? { durationSec: probe.durationSec } : {}),
      ...(probe.fps ? { fps: probe.fps } : {}),
      hasAudio: probe.hasAudio,
    }, ["error"]);
  }

  async function analyzeImage(ref: StudioRef, source: string, paths: ReturnType<typeof mediaAssetPaths>, probe: ProbeResult, signal: AbortSignal) {
    const imageFile = await store.file(ref, paths.image);
    const thumbFile = await store.file(ref, paths.thumb);
    const orientation = /\.jpe?g$/i.test(source) ? await readOrientation(source) : 1;
    const upright = [
      ...orientationFilters(orientation),
      "scale=w='min(3840,iw)':h='min(3840,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    ].join(",");
    await ff(["-y", "-i", source, "-vf", upright, "-frames:v", "1", "-q:v", "3", "-map_metadata", "-1", imageFile], signal);
    await ff(["-y", "-i", imageFile, "-vf", "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", "-frames:v", "1", "-q:v", "4", thumbFile], signal);
    const raw = await ff(["-i", imageFile, "-vf", "scale=32:32:flags=area", "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "pipe:1"], signal, { maxBytes: 8192 });
    const rgb = new Uint8Array(raw);
    const colors = dominantColors(rgb, 5);
    const size = await imageSize(imageFile, signal);
    const luma = meanLuma(rgb);
    const shot: MediaShot = { index: 0, start: 0, end: 0, keyframe: paths.image, luma: round3(luma), motion: 0, saturation: round3(meanSaturation(rgb)), colors };
    const analysis: MediaAnalysis = {
      version: 1, assetId: paths.dir.split("/").pop()!, kind: "image", analyzedAt: now(),
      probe: {
        ...(probe.container ? { container: probe.container } : {}),
        ...(probe.videoCodec ? { videoCodec: probe.videoCodec } : {}),
        width: size.width, height: size.height,
        ...(orientation > 1 ? { rotation: orientation } : {}),
        ...(probe.creationTime ? { creationTime: probe.creationTime } : {}),
      },
      colors, shots: [shot], warnings: [],
    };
    return { analysis, luma, width: size.width, height: size.height };
  }

  async function imageSize(file: string, signal: AbortSignal): Promise<{ width: number; height: number }> {
    const probe = await probeMedia(file, "x.jpg", { ...(deps.ffprobePath ? { ffprobePath: deps.ffprobePath } : {}), signal });
    return { width: probe.width, height: probe.height };
  }

  async function analyzeVideo(
    ref: StudioRef, id: string, source: string, paths: ReturnType<typeof mediaAssetPaths>, probe: ProbeResult,
    signal: AbortSignal, options: { transcribe?: boolean }, warnings: string[],
  ) {
    const duration = probe.durationSec ?? 0;
    const framesDir = await store.file(ref, paths.framesDir);
    await rm(framesDir, { recursive: true, force: true });
    await mkdir(framesDir, { recursive: true });
    const timeout = Math.max(120_000, duration * 4_000);
    // 1. One decode pass: scene score (cuts) and per-frame statistics at 4 Hz.
    // The metadata files are named inside the filter graph, where ':' ',' ';'
    // '[' or a quote in the checkout path would break (or rewrite) the graph:
    // write them to a private temp folder whose path is known to be plain.
    const work = await mkdtemp(path.join(tmpdir(), "polyth-studio-"));
    if (!/^[\w/.-]+$/.test(work)) {
      await rm(work, { recursive: true, force: true });
      throw invalid("the temporary folder path has characters FFmpeg filters cannot take", "failed");
    }
    const cutsFile = path.join(work, "cuts.txt");
    const statsFile = path.join(work, "stats.txt");
    try {
      await ff([
        "-i", source,
        "-filter_complex",
        `[0:v:0]scale=160:-2,split=2[a][b];[a]select='gt(scene,${CUT_THRESHOLD})',metadata=print:file=${cutsFile}[x];[b]fps=${CURVE_HZ},signalstats,metadata=print:file=${statsFile}[y]`,
        "-map", "[x]", "-an", "-f", "null", "-", "-map", "[y]", "-an", "-f", "null", "-",
      ], signal, { timeoutMs: timeout });
    } catch (error) {
      await rm(work, { recursive: true, force: true });
      if ((error as { code?: string }).code === "aborted") throw error;
      throw invalid(`the video could not be decoded: ${shortError(error)}`, "failed");
    }
    const cuts = parseCuts(await readFile(cutsFile, "utf8").catch(() => ""));
    const samples = parseSignalstats(await readFile(statsFile, "utf8").catch(() => ""));
    await rm(work, { recursive: true, force: true });
    const curves = sampleCurves(samples, duration);
    const ranges = shotRanges(cuts, duration);
    // 2. Keyframe per shot (+ 32×32 pixels for its colours).
    const shots: MediaShot[] = [];
    const pixels: Uint8Array[] = [];
    for (const [index, range] of ranges.entries()) {
      const keyframe = paths.keyframe(index);
      const at = keyframeTime(range);
      const raw = await ff([
        "-ss", String(at), "-i", source, "-frames:v", "1",
        "-filter_complex", "[0:v:0]split=2[k][c];[k]scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2[kk];[c]scale=32:32:flags=area,format=rgb24[cc]",
        "-map", "[kk]", "-q:v", "4", "-map_metadata", "-1", await store.file(ref, keyframe),
        "-map", "[cc]", "-frames:v", "1", "-f", "rawvideo", "pipe:1",
      ], signal, { maxBytes: 8192 }).catch(async () => {
        // A seek past the last decodable frame: take the first frame instead.
        return ff(["-i", source, "-frames:v", "1", "-vf", "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", "-q:v", "4", "-map_metadata", "-1", await store.file(ref, keyframe)], signal).then(() => Buffer.alloc(0));
      });
      const rgb = new Uint8Array(raw);
      if (rgb.length >= 3072) pixels.push(rgb.subarray(0, 3072));
      shots.push({
        index, start: range.start, end: range.end, keyframe,
        luma: meanOver(curves.luma, range.start, range.end), motion: meanOver(curves.motion, range.start, range.end),
        saturation: meanOver(curves.saturation, range.start, range.end),
        colors: rgb.length >= 3072 ? dominantColors(rgb.subarray(0, 3072), 3) : [],
      });
    }
    const all = new Uint8Array(pixels.reduce((sum, chunk) => sum + chunk.length, 0));
    let cursor = 0;
    for (const chunk of pixels) { all.set(chunk, cursor); cursor += chunk.length; }
    const colors = dominantColors(all, 5);
    // 3. Contact sheet and thumbnail.
    const sheet = await contactSheet(ref, shots, paths, signal, warnings);
    const pick = shots[representativeShot(shots)]!;
    await ff(["-y", "-i", await store.file(ref, pick.keyframe), "-vf", "scale=w='min(480,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2", "-frames:v", "1", "-q:v", "4", await store.file(ref, paths.thumb)], signal);
    // 4. Browser-playable proxy.
    await ff([
      "-y", "-i", source, "-map", "0:v:0", ...(probe.hasAudio ? ["-map", "0:a:0"] : []),
      "-vf", "scale=-2:'min(720,ih)':force_divisible_by=2", "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-g", "15", "-pix_fmt", "yuv420p",
      ...(probe.hasAudio ? ["-c:a", "aac", "-b:a", "96k"] : ["-an"]),
      "-map_metadata", "-1", "-movflags", "+faststart", await store.file(ref, paths.proxy),
    ], signal, { timeoutMs: Math.max(180_000, duration * 6_000) });
    // 5. The clip's own sound.
    const audio = probe.hasAudio ? await clipAudio(id, source, duration, signal, options, warnings) : undefined;
    const analysis: MediaAnalysis = {
      version: 1, assetId: id, kind: "video", analyzedAt: now(),
      probe: {
        ...(probe.container ? { container: probe.container } : {}),
        ...(probe.videoCodec ? { videoCodec: probe.videoCodec } : {}),
        ...(probe.audioCodec ? { audioCodec: probe.audioCodec } : {}),
        width: probe.width, height: probe.height,
        ...(probe.rotation ? { rotation: probe.rotation } : {}),
        ...(probe.fps ? { fps: probe.fps } : {}),
        ...(probe.durationSec !== undefined ? { durationSec: probe.durationSec } : {}),
        ...(probe.bitRate ? { bitRate: probe.bitRate } : {}),
        ...(probe.creationTime ? { creationTime: probe.creationTime } : {}),
      },
      colors, shots,
      curves: { rate: curves.rate, luma: curves.luma, motion: curves.motion, ...(audio?.curve ? { loudness: audio.curve } : {}) },
      ...(sheet ? { sheet } : {}),
      ...(audio ? { audio: audio.summary } : {}),
      warnings: [],
    };
    const mean = (values: number[]) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
    const spanSec = audio?.summary.speech.reduce((sum, span) => sum + (span.end - span.start), 0) ?? 0;
    return { analysis, luma: mean(curves.luma), motion: mean(curves.motion), speechShare: duration ? spanSec / duration : 0 };
  }

  async function contactSheet(ref: StudioRef, shots: readonly MediaShot[], paths: ReturnType<typeof mediaAssetPaths>, signal: AbortSignal, warnings: string[]): Promise<string | undefined> {
    const picks = sheetPicks(shots.length, 24);
    const work = await store.file(ref, `${paths.dir}/.sheet`);
    await rm(work, { recursive: true, force: true });
    await mkdir(work, { recursive: true });
    try {
      for (const [slot, index] of picks.entries()) {
        await copyFile(await store.file(ref, shots[index]!.keyframe), path.join(work, `k-${String(slot + 1).padStart(3, "0")}.jpg`));
      }
      const columns = picks.length <= 4 ? picks.length : picks.length <= 9 ? 3 : picks.length <= 16 ? 4 : 6;
      const rows = Math.ceil(picks.length / columns);
      const base = `scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black`;
      const out = await store.file(ref, paths.sheet);
      const common = ["-y", "-framerate", "1", "-i", path.join(work, "k-%03d.jpg")];
      const tail = ["-frames:v", "1", "-q:v", "4", out];
      const tile = `tile=${columns}x${rows}:padding=4:color=black`;
      try {
        // `%{eif:n+1:d}` numbers the picture; the shot times stay in analysis.json.
        await ff([...common, "-vf", `${base},drawtext=text='shot %{eif\\:n+1\\:d}':x=6:y=6:fontsize=16:fontcolor=white:box=1:boxcolor=black@0.6,${tile}`, ...tail], signal);
      } catch (error) {
        if ((error as { code?: string }).code === "aborted") throw error;
        await ff([...common, "-vf", `${base},${tile}`, ...tail], signal);
        warnings.push("The contact sheet has no labels on this host; shot times are in analysis.json.");
      }
      if (picks.length < shots.length) warnings.push(`The contact sheet shows ${picks.length} of ${shots.length} shots (evenly spread); keyframes of every shot are in frames/.`);
      return paths.sheet;
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function clipAudio(
    id: string, source: string, duration: number, signal: AbortSignal,
    options: { transcribe?: boolean }, warnings: string[],
  ) {
    const exact = duration <= 600;
    let curve: number[] = [];
    let speech: Array<{ start: number; end: number }> = [];
    let loudness = 0;
    let bpm: number | undefined;
    let transcript: { lines: MediaTranscriptLine[]; engine?: string; machine: true } | undefined;
    if (exact) {
      const pcm = toFloat32(await decodeAudio(source, {
        sampleRate: ANALYSIS_SAMPLE_RATE, format: "f32le", signal, timeoutMs: 240_000, duration,
        ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}),
      }).catch((error) => { if ((error as { code?: string }).code === "aborted") throw error; warnings.push(`The clip's sound could not be decoded: ${shortError(error)}`); return Buffer.alloc(0); }));
      if (pcm.length >= ANALYSIS_SAMPLE_RATE * 1) {
        const analysis = analyzeAudio(pcm, ANALYSIS_SAMPLE_RATE, { source: id });
        const rate = analysis.curve.rate;
        const step = Math.max(1, Math.round(rate / CURVE_HZ));
        for (let index = 0; index < analysis.curve.rms.length; index += step) curve.push(round3(analysis.curve.rms[index]!));
        loudness = round3(analysis.curve.rms.reduce((sum, value) => sum + value, 0) / Math.max(1, analysis.curve.rms.length));
        speech = vocalSpans(analysis).map(([start, end]) => ({ start: round3(start), end: round3(end) }));
        if (analysis.bpmConfidence > 0.5 && analysis.durationSec >= 8) bpm = Math.round(analysis.bpm);
        if (options.transcribe) transcript = await transcribe(source, speech, signal, warnings);
      }
    } else {
      // Beyond 10 minutes: RMS only, in 10-minute pieces (an estimate).
      const rates = 8000;
      const peaks: number[] = [];
      for (let from = 0; from < duration; from += 600) {
        const pcm = toFloat32(await decodeAudio(source, { sampleRate: rates, format: "f32le", offset: from, duration: Math.min(600, duration - from), signal, timeoutMs: 240_000, ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}) }));
        const block = rates / CURVE_HZ;
        for (let start = 0; start + block <= pcm.length; start += block) {
          let sum = 0;
          for (let index = start; index < start + block; index++) sum += pcm[index]! * pcm[index]!;
          peaks.push(Math.sqrt(sum / block));
        }
      }
      const top = Math.max(1e-6, ...peaks);
      curve = peaks.map((value) => round3(Math.min(1, value / top)));
      loudness = round3(curve.reduce((sum, value) => sum + value, 0) / Math.max(1, curve.length));
      let open: number | undefined;
      curve.forEach((value, index) => {
        if (value > 0.2 && open === undefined) open = index / CURVE_HZ;
        if (value <= 0.2 && open !== undefined) { if (index / CURVE_HZ - open >= 1) speech.push({ start: round3(open), end: round3(index / CURVE_HZ) }); open = undefined; }
      });
      warnings.push("Clip sound is an RMS estimate (the clip is longer than 10 minutes); speech spans and loudness are approximate.");
    }
    return { curve, summary: { loudness, speech, ...(bpm ? { bpm } : {}), ...(transcript ? { transcript } : {}) } };
  }

  async function transcribe(source: string, speech: ReadonlyArray<{ start: number; end: number }>, signal: AbortSignal, warnings: string[]) {
    const dictation = deps.dictation?.();
    const capability = dictation?.capability();
    if (!dictation || !capability?.available) {
      warnings.push(`Speech was not transcribed: ${capability?.reason ?? "no dictation engine is configured"}.`);
      return undefined;
    }
    const windows: Array<[number, number]> = [];
    for (const span of speech) for (let start = span.start; start < span.end; start += 100) windows.push([start, Math.min(span.end, start + 100)]);
    const lines: MediaTranscriptLine[] = [];
    for (const [from, to] of windows.slice(0, 12)) {
      if (signal.aborted) break;
      const pcm = await decodeAudio(source, { sampleRate: 16_000, format: "s16le", offset: from, duration: to - from, signal, ...(deps.ffmpegPath ? { ffmpegPath: deps.ffmpegPath } : {}) });
      const session = dictation.create({});
      try {
        let seq = 1;
        for (let offset = 0; offset < pcm.length; offset += 32_000) {
          await dictation.push(session.id, seq++, new Uint8Array(pcm.subarray(offset, Math.min(pcm.length, offset + 32_000))));
        }
        const text = (await dictation.finalize(session.id)).transcript.trim();
        if (!text) continue;
        const sentences = text.split(/(?<=[.!?…])\s+|\n+/).map((line) => line.trim()).filter(Boolean);
        const total = sentences.reduce((sum, line) => sum + line.length, 0) || 1;
        let at = from;
        for (const sentence of sentences) {
          const length = (sentence.length / total) * (to - from);
          lines.push({ start: round3(at), end: round3(at + length), text: sentence.slice(0, 200) });
          at += length;
        }
      } catch (error) {
        dictation.cancel(session.id);
        warnings.push(`Transcription failed for ${fmtTime(from)}–${fmtTime(to)}: ${shortError(error)}`);
      }
    }
    if (!lines.length) return undefined;
    warnings.push("The transcript is machine-made and its line timing is estimated; check it before quoting it.");
    return { lines, ...(capability.engine ? { engine: capability.engine } : {}), machine: true as const };
  }

  // ---------------------------------------------------- frames, sound, removal

  async function readAnalysis(ref: StudioRef, id: string): Promise<MediaAnalysis | null> {
    await requireAsset(ref, id);
    const text = await readFile(await store.file(ref, mediaAssetPaths(studioPaths(ref.studioId).dir, id).analysis), "utf8").catch(() => null);
    return text ? JSON.parse(text) as MediaAnalysis : null;
  }

  /** JPEG frames of a video at the given source seconds (for a closer look). */
  async function frames(ref: StudioRef, id: string, times: readonly number[], options: { width?: number; signal?: AbortSignal } = {}): Promise<Array<{ time: number; path: string }>> {
    deps.assertLive();
    const { asset } = await requireAsset(ref, id);
    const paths = mediaAssetPaths(studioPaths(ref.studioId).dir, id);
    if (asset.kind === "image") return [{ time: 0, path: paths.image }];
    if (asset.status !== "ready" && asset.status !== "uploaded") throw invalid("the clip is still being analysed; wait for it first");
    const width = Math.min(1280, Math.max(64, Math.round(options.width ?? 960)));
    const controller = new AbortController();
    const forward = () => controller.abort();
    options.signal?.addEventListener("abort", forward, { once: true });
    const key = `${liveKey(ref, id)}\u0000frames`;
    live.set(key, { controller, done: Promise.resolve() });
    const source = await store.file(ref, asset.file);
    try {
      await mkdir(await store.file(ref, paths.framesDir), { recursive: true });
      const out: Array<{ time: number; path: string }> = [];
      for (const raw of times.slice(0, 12)) {
        const time = round3(Math.min(Math.max(0, Number(raw) || 0), Math.max(0, (asset.durationSec ?? 0) - 0.05)));
        const relative = paths.frameAt(time);
        await ff(["-y", "-ss", String(time), "-i", source, "-frames:v", "1", "-vf", `scale=w='min(${width},iw)':h=-2`, "-q:v", "3", "-map_metadata", "-1", await store.file(ref, relative)], controller.signal);
        out.push({ time, path: relative });
      }
      return out;
    } finally {
      options.signal?.removeEventListener("abort", forward);
      live.delete(key);
    }
  }

  /** The video's own sound becomes the studio song. */
  async function soundtrack(ref: StudioRef, id: string, signal?: AbortSignal): Promise<{ audio: StudioAudio | undefined }> {
    deps.assertLive();
    const { asset } = await requireAsset(ref, id);
    if (asset.kind !== "video" || asset.hasAudio === false) throw invalid("this asset has no sound to use as a soundtrack");
    const controller = new AbortController();
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward, { once: true });
    const key = `${liveKey(ref, id)}\u0000soundtrack`;
    live.set(key, { controller, done: Promise.resolve() });
    try {
      const base = mediaDisplayName(asset.name).replace(/\.[^.]*$/, "").replace(/\s+/g, "-").slice(0, 60) || id;
      const relative = `${studioPaths(ref.studioId).audioDir}/${base}.m4a`;
      const target = await store.file(ref, relative);
      await mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${Date.now().toString(36)}.part.m4a`;
      try {
        await ff(["-y", "-i", await store.file(ref, asset.file), "-vn", "-map", "0:a:0", "-c:a", "aac", "-b:a", "192k", "-map_metadata", "-1", temp], controller.signal, { timeoutMs: Math.max(120_000, (asset.durationSec ?? 60) * 2_000) });
        await rename(temp, target);
      } finally {
        await rm(temp, { force: true }).catch(() => undefined);
      }
      await store.update(ref, (state) => applyStudioPatch(state, {
        audio: { path: relative },
        activity: [{ role: "planner", stage: "brief", message: `Soundtrack taken from the clip ${asset.name}` }],
      }, { defaultRole: "planner" }));
      await deps.analyzeSong(ref, { audioPath: relative, signal: controller.signal });
      return { audio: (await store.read(ref))?.audio };
    } finally {
      signal?.removeEventListener("abort", forward);
      live.delete(key);
    }
  }

  async function remove(ref: StudioRef, id: string): Promise<void> {
    deps.assertLive();
    const { state } = await requireAsset(ref, id);
    const using = state.scenes.filter((scene) => scene.media?.some((entry) => entry.asset === id)).map((scene) => scene.id);
    if (using.length) throw invalid(`this file is used by scene${using.length === 1 ? "" : "s"} ${SCENE_NOTE(using)}; remove it from them first`);
    const running = live.get(liveKey(ref, id));
    if (running) { running.controller.abort(); await running.done.catch(() => undefined); }
    const dir = await store.file(ref, mediaAssetPaths(studioPaths(ref.studioId).dir, id).dir);
    await store.update(ref, (current) => {
      const stillUsing = current.scenes.filter((scene) => scene.media?.some((entry) => entry.asset === id)).map((scene) => scene.id);
      if (stillUsing.length) throw invalid(`this file is used by scene${stillUsing.length === 1 ? "" : "s"} ${SCENE_NOTE(stillUsing)}; remove it from them first`);
      current.media = (current.media ?? []).filter((asset) => asset.id !== id);
      return current;
    });
    await rm(dir, { recursive: true, force: true });
  }

  async function dispose(): Promise<void> {
    disposed = true;
    const running = [...live.values()];
    for (const job of running) job.controller.abort();
    await Promise.allSettled(running.map((job) => job.done));
    await queue.catch(() => undefined);
  }

  return { upload, importPaths, analyzeAsset, startAnalysis, waitFor, readAnalysis, frames, soundtrack, remove, reconcile, dispose, queued: () => queued, liveCount: () => live.size };
}

export type MediaEngine = ReturnType<typeof createMediaEngine>;

const luma709 = (r: number, g: number, b: number) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
function meanLuma(rgb: Uint8Array): number {
  const count = Math.floor(rgb.length / 3);
  let sum = 0;
  for (let index = 0; index < count; index++) sum += luma709(rgb[index * 3]!, rgb[index * 3 + 1]!, rgb[index * 3 + 2]!);
  return count ? sum / count : 0;
}
function meanSaturation(rgb: Uint8Array): number {
  const count = Math.floor(rgb.length / 3);
  let sum = 0;
  for (let index = 0; index < count; index++) {
    const r = rgb[index * 3]!, g = rgb[index * 3 + 1]!, b = rgb[index * 3 + 2]!;
    const high = Math.max(r, g, b);
    sum += high ? (high - Math.min(r, g, b)) / high : 0;
  }
  return count ? sum / count : 0;
}
