// Node-side media for renders: photos once at init, video frames per request.
//
// Each video reference (`<scene>/<name>`) gets a sequential FFmpeg decoder
// (`-ss t0 … fps=<fps×speed>` → MJPEG on a pipe) that is read forward as the
// render advances; a backwards seek or a jump over two source seconds restarts
// it. Stills and contact sheets (non-sequential times) use one-shot extraction.
// Every FFmpeg child is killed on `close()`, on abort and on a stalled read; a
// decode failure is recorded as a scene error instead of hanging the render.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { runCapture } from "../audio/decode.ts";
import { mediaAssetPaths, mediaFrameKey, mediaRequestsAt, type MediaAsset, type MediaFrameRequest, type SceneMediaRef } from "../media.ts";
import type { SceneError } from "./renderer.ts";

export const MAX_MEDIA_DECODERS = 4;
const JUMP_RESTART_SEC = 2;
const READ_TIMEOUT_MS = 30_000;
const QUEUE_LIMIT = 8;

interface SourceScene {
  id: string;
  start: number;
  end: number;
  transition?: { kind: string; duration: number };
  media?: readonly SceneMediaRef[];
}

export interface MediaSourceOptions {
  /** Absolute studio folder (the one holding `media/`). */
  studioDir: string;
  assets: readonly MediaAsset[];
  scenes: readonly SourceScene[];
  width: number;
  height: number;
  fps: number;
  /** Use `proxy.mp4` when present (preview renders); finals read `source.*`. */
  preferProxy: boolean;
  ffmpegPath?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface MediaSource {
  /** Photos used by the scenes, base64 JPEG by asset id (downscaled when huge). */
  imageData(): Promise<Record<string, string>>;
  /** Video frames needed at time t, base64 JPEG by `<scene>/<name>`. */
  framesAt(t: number, mode: "sequential" | "still"): Promise<Record<string, string>>;
  errors(): SceneError[];
  close(): Promise<void>;
}

const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/** Split a byte stream of concatenated JPEGs (SOI FFD8 … EOI FFD9). */
export function takeJpegs(pending: Buffer): { frames: Buffer[]; rest: Buffer } {
  const frames: Buffer[] = [];
  let from = 0;
  for (;;) {
    const start = pending.indexOf(Buffer.from([0xff, 0xd8]), from);
    if (start < 0) { from = pending.length; break; }
    const end = pending.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) { from = start; break; }
    frames.push(pending.subarray(start, end + 2));
    from = end + 2;
  }
  return { frames, rest: pending.subarray(from) };
}

class Decoder {
  readonly child: ChildProcessWithoutNullStreams;
  private queue: Buffer[] = [];
  private rest: Buffer = Buffer.alloc(0);
  private ended = false;
  private stderr = "";
  private wake: (() => void) | undefined;
  last: Buffer | null = null;
  lastIndex = -1;
  usedAt = 0;

  readonly t0: number;
  readonly speed: number;

  constructor(ffmpeg: string, args: string[], t0: number, speed: number) {
    this.t0 = t0;
    this.speed = speed;
    this.child = spawn(ffmpeg, args, { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdin.on("error", () => undefined);
    this.child.stderr.on("data", (chunk: Buffer) => { if (this.stderr.length < 2000) this.stderr += chunk.toString("utf8"); });
    this.child.stdout.on("data", (chunk: Buffer) => {
      const parsed = takeJpegs(Buffer.concat([this.rest, chunk]));
      this.rest = Buffer.from(parsed.rest);
      this.queue.push(...parsed.frames);
      if (this.queue.length >= QUEUE_LIMIT) this.child.stdout.pause();
      this.wake?.();
    });
    const finished = () => { this.ended = true; this.wake?.(); };
    this.child.on("close", finished);
    this.child.on("error", (error: NodeJS.ErrnoException) => {
      this.stderr = error.code === "ENOENT" ? "ffmpeg is not installed on this host" : error.message;
      finished();
    });
  }

  /** Next frame, null at the end of the stream. */
  async next(): Promise<Buffer | null> {
    for (;;) {
      const frame = this.queue.shift();
      if (frame) { if (this.queue.length < QUEUE_LIMIT / 2) this.child.stdout.resume(); return frame; }
      if (this.ended) return null;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { this.wake = undefined; reject(new Error("video decoder stalled")); }, READ_TIMEOUT_MS);
        this.wake = () => { clearTimeout(timer); this.wake = undefined; resolve(); };
      });
    }
  }

  failure(): string { return this.stderr.trim().split("\n").slice(-2).join(" ").slice(0, 200); }

  kill() { if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL"); }
}

/** Resolve a library file and refuse one that leaves the studio folder
 * through a symlink: a render must never embed a file from elsewhere. */
export async function confinedFile(studioDir: string, file: string): Promise<string> {
  const [root, real] = await Promise.all([realpath(studioDir), realpath(file)]);
  if (!real.startsWith(root + path.sep)) throw Object.assign(new Error("a media file links outside the studio folder"), { code: "invalid-path" });
  return real;
}

/** The imported original of an asset (`source.*`), or undefined. */
export async function findSourceFile(studioDir: string, assetId: string): Promise<string | undefined> {
  const dir = mediaAssetPaths(studioDir, assetId).dir;
  const name = (await readdir(dir).catch(() => [] as string[])).find((entry) => entry.startsWith("source."));
  return name ? confinedFile(studioDir, `${dir}/${name}`).catch(() => undefined) : undefined;
}

export function createMediaSource(options: MediaSourceOptions): MediaSource {
  const ffmpeg = options.ffmpegPath ?? "ffmpeg";
  const decoders = new Map<string, Decoder>();
  const found: SceneError[] = [];
  const seen = new Set<string>();
  const refs = new Map<string, SceneMediaRef>();
  for (const scene of options.scenes) for (const ref of scene.media ?? []) refs.set(mediaFrameKey(scene.id, ref.name), ref);
  const byId = new Map(options.assets.map((asset) => [asset.id, asset]));
  const paths = (id: string) => mediaAssetPaths(options.studioDir, id);
  let tick = 0;
  let closed = false;
  const killAll = () => { for (const decoder of decoders.values()) decoder.kill(); decoders.clear(); };
  options.signal?.addEventListener("abort", killAll, { once: true });

  const record = (sceneId: string, message: string, t: number) => {
    const key = `${sceneId}|${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ sceneId, message: message.slice(0, 300), t });
  };

  async function sourceFile(asset: MediaAsset): Promise<string> {
    const p = paths(asset.id);
    if (options.preferProxy && await stat(p.proxy).then((info) => info.isFile(), () => false)) return confinedFile(options.studioDir, p.proxy);
    const name = (await readdir(p.dir).catch(() => [] as string[])).find((entry) => entry.startsWith("source."));
    if (!name) throw new Error(`the original of ${asset.name} is missing`);
    return confinedFile(options.studioDir, `${p.dir}/${name}`);
  }

  /** Frame size: the cover size of the output, never upscaled. */
  function frameSize(asset: MediaAsset): string {
    if (!asset.width || !asset.height) return `${even(options.width)}:${even(options.height)}`;
    const k = Math.min(1, Math.max(options.width / asset.width, options.height / asset.height));
    return `${even(asset.width * k)}:${even(asset.height * k)}`;
  }

  function args(file: string, asset: MediaAsset, t: number, filter: string, once: boolean): string[] {
    return ["-nostdin", "-hide_banner", "-v", "error", "-ss", String(Math.max(0, t)), "-i", file, "-an", "-sn",
      "-vf", `${filter}scale=${frameSize(asset)}`, ...(once ? ["-frames:v", "1"] : []), "-q:v", "3", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"];
  }

  async function once(request: MediaFrameRequest): Promise<Buffer> {
    const asset = byId.get(request.asset)!;
    const out = await runCapture(ffmpeg, args(await sourceFile(asset), asset, request.time, "", true), {
      maxBytes: 30_000_000, timeoutMs: READ_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}),
    });
    if (!out.length) throw new Error(`no frame at ${request.time.toFixed(2)} s of ${asset.name}`);
    return out;
  }

  async function sequential(request: MediaFrameRequest, current: Set<string>): Promise<Buffer> {
    const ref = refs.get(request.key);
    const speed = ref?.speed ?? 1;
    const step = speed / options.fps;
    let decoder = decoders.get(request.key);
    let index = decoder ? Math.round((request.time - decoder.t0) / step) : 0;
    if (decoder && (index < decoder.lastIndex || index - decoder.lastIndex > JUMP_RESTART_SEC / step || decoder.speed !== speed)) {
      decoder.kill();
      decoders.delete(request.key);
      decoder = undefined;
    }
    if (!decoder) {
      if (decoders.size >= MAX_MEDIA_DECODERS) {
        const idle = [...decoders.entries()].filter(([key]) => !current.has(key)).sort((a, b) => a[1].usedAt - b[1].usedAt)[0];
        if (!idle) return once(request); // every decoder is in use this frame
        idle[1].kill();
        decoders.delete(idle[0]);
      }
      const asset = byId.get(request.asset)!;
      decoder = new Decoder(ffmpeg, args(await sourceFile(asset), asset, request.time, `fps=${options.fps * speed},`, false), request.time, speed);
      decoders.set(request.key, decoder);
      index = 0;
    }
    decoder.usedAt = ++tick;
    while (decoder.lastIndex < index) {
      const frame = await decoder.next();
      if (!frame) break; // end of the clip: hold the last frame
      decoder.last = frame;
      decoder.lastIndex++;
    }
    if (!decoder.last) {
      decoders.delete(request.key);
      decoder.kill();
      throw new Error(`could not decode ${byId.get(request.asset)!.name}${decoder.failure() ? `: ${decoder.failure()}` : ""}`);
    }
    return decoder.last;
  }

  return {
    async imageData() {
      const out: Record<string, string> = {};
      const limit = 2 * Math.max(options.width, options.height);
      const ids = new Set(options.scenes.flatMap((scene) => (scene.media ?? []).map((ref) => ref.asset)));
      for (const id of ids) {
        const asset = byId.get(id);
        if (!asset || asset.kind !== "image") continue;
        try {
          const file = await confinedFile(options.studioDir, paths(id).image);
          const big = Math.max(asset.width ?? 0, asset.height ?? 0) > limit;
          const bytes = big
            ? await runCapture(ffmpeg, ["-nostdin", "-hide_banner", "-v", "error", "-i", file, "-vf", `scale=w=${limit}:h=${limit}:force_original_aspect_ratio=decrease`, "-q:v", "2", "-frames:v", "1", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"], {
              maxBytes: 80_000_000, timeoutMs: READ_TIMEOUT_MS, ...(options.signal ? { signal: options.signal } : {}),
            })
            : await readFile(file);
          out[id] = bytes.toString("base64");
        } catch (error) {
          for (const scene of options.scenes) if ((scene.media ?? []).some((ref) => ref.asset === id)) record(scene.id, `could not load photo ${asset.name}: ${(error as Error).message}`, scene.start);
        }
      }
      return out;
    },
    async framesAt(t, mode) {
      if (closed) return {};
      const requests = mediaRequestsAt(options.scenes, options.assets, t).filter((request) => byId.has(request.asset));
      const current = new Set(requests.map((request) => request.key));
      const out: Record<string, string> = {};
      await Promise.all(requests.map(async (request) => {
        try {
          const jpeg = mode === "still" ? await once(request) : await sequential(request, current);
          if (!closed) out[request.key] = jpeg.toString("base64");
        } catch (error) {
          if (options.signal?.aborted || closed) return;
          record(request.sceneId, (error as Error).message, t);
        }
      }));
      return out;
    },
    errors: () => found.slice(),
    async close() {
      closed = true;
      options.signal?.removeEventListener("abort", killAll);
      killAll();
    },
  };
}
