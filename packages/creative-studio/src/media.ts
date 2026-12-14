// Media library contract: photos and video footage a studio edits with.
//
// The person (studio upload) or the agent (`creative_media_import`) adds files;
// the server copies each into `media/<asset-id>/`, probes it and analyses it
// (shots, keyframes, contact sheet, brightness/motion/colour, the clip's own
// sound and, on request, a machine transcript of its speech). Scenes reference
// assets through `SceneMediaRef`s; the runtime draws the referenced frame and
// the renderer mixes the clip's sound at the scene's time.
//
// This module is pure (no Node or DOM APIs): the server, the renderer, the
// live preview and the tests share it.

export const MEDIA_ASSET_KINDS = ["video", "image"] as const;
export type MediaAssetKind = typeof MEDIA_ASSET_KINDS[number];
export const MEDIA_STATUSES = ["uploaded", "analyzing", "ready", "failed"] as const;
export type MediaStatus = typeof MEDIA_STATUSES[number];
export const MEDIA_FITS = ["cover", "contain"] as const;
export type MediaFit = typeof MEDIA_FITS[number];
/** Where the finished video's sound comes from. `song` (default): the studio
 * song is required and drives timing. `footage`: the clips' own sound
 * (`SceneMediaRef.volume`), with the song as an optional music bed. */
export const SOUNDTRACK_MODES = ["song", "footage"] as const;
export type SoundtrackMode = typeof SOUNDTRACK_MODES[number];

export const MAX_MEDIA = 200;
export const MAX_SCENE_MEDIA = 8;
export const MAX_MEDIA_VIDEO_BYTES = 4 * 1024 * 1024 * 1024;
export const MAX_MEDIA_IMAGE_BYTES = 60 * 1024 * 1024;
/** Longest clip the library accepts (probe refuses longer files). */
export const MAX_MEDIA_DURATION_SEC = 2 * 60 * 60;

export const VIDEO_EXTENSIONS = ["mp4", "mov", "m4v", "webm", "mkv", "avi", "mts", "m2ts", "3gp"] as const;
export const IMAGE_EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "bmp", "tif", "tiff"] as const;

/** Kind for a file name by extension; `null` = not a supported photo/video. HEIC/HEIF is
 * refused on purpose: the host FFmpeg cannot decode it (phones convert on upload). */
export function mediaKindOf(name: string): MediaAssetKind | null {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  if ((VIDEO_EXTENSIONS as readonly string[]).includes(ext)) return "video";
  if ((IMAGE_EXTENSIONS as readonly string[]).includes(ext)) return "image";
  return null;
}

export const isMediaAssetId = (value: unknown): value is string =>
  typeof value === "string" && /^m-[a-z0-9]{6,24}$/.test(value);
export const isMediaRefName = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(value);

/** Paths of one asset, relative to the checkout (like `studioPaths`). */
export const mediaAssetPaths = (studioDir: string, assetId: string) => {
  if (!isMediaAssetId(assetId)) throw Object.assign(new Error(`invalid media id: ${assetId}`), { code: "invalid-input" });
  const dir = `${studioDir}/media/${assetId}`;
  return {
    dir,
    /** The imported original, extension kept (lower-case). */
    source: (ext: string) => `${dir}/source.${ext.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5) || "bin"}`,
    analysis: `${dir}/analysis.json`,
    /** Small poster: a photo itself, a video's most representative frame. ≤ 480 px. */
    thumb: `${dir}/thumb.jpg`,
    /** Keyframes of every shot in one labelled grid (video). */
    sheet: `${dir}/sheet.jpg`,
    /** Browser-playable H.264 copy for the live preview, ≤ 720 px, short GOP (video). */
    proxy: `${dir}/proxy.mp4`,
    /** Orientation-normalised photo, ≤ 3840 px, what the renderer draws (image). */
    image: `${dir}/image.jpg`,
    framesDir: `${dir}/frames`,
    /** Keyframe of shot n (video) — the agent opens these to look at the footage. */
    keyframe: (shot: number) => `${dir}/frames/shot-${String(shot).padStart(3, "0")}.jpg`,
    /** A frame the agent asked for with `creative_media_frames`. */
    frameAt: (seconds: number) => `${dir}/frames/t-${Math.round(seconds * 1000)}.jpg`,
  };
};

/** One file in the library. Everything but `name`, `description` and `tags`
 * is server-maintained (probe/analysis) and not part of `StudioPatch`. */
export interface MediaAsset {
  id: string;
  kind: MediaAssetKind;
  /** Display name: the original file name, sanitised. */
  name: string;
  /** Source path relative to the checkout. */
  file: string;
  bytes: number;
  addedAt: number;
  status: MediaStatus;
  error?: string;
  /** Display size, rotation applied. */
  width?: number;
  height?: number;
  durationSec?: number;
  fps?: number;
  hasAudio?: boolean;
  analyzedAt?: number;
  /** Number of detected shots (video). */
  shots?: number;
  /** Dominant colours, hex. */
  colors?: string[];
  /** Server-written one-line facts ("3 shots · bright · fast motion · speech"). */
  summary?: string;
  /** What is in it, written by the agent after looking at the keyframes, or by the person. */
  description?: string;
  tags?: string[];
  /** A machine transcript exists in the analysis. */
  transcribed?: boolean;
}

export interface MediaShot {
  index: number;
  start: number;
  end: number;
  /** Checkout-relative path of the shot's keyframe. */
  keyframe: string;
  /** Mean brightness, motion (frame difference) and saturation, 0..1. */
  luma: number;
  motion: number;
  saturation: number;
  colors: string[];
}

export interface MediaTranscriptLine { start: number; end: number; text: string }

/** `media/<id>/analysis.json`. Location metadata (GPS) is never stored. */
export interface MediaAnalysis {
  version: 1;
  assetId: string;
  kind: MediaAssetKind;
  analyzedAt: number;
  probe: {
    container?: string;
    videoCodec?: string;
    audioCodec?: string;
    width: number;
    height: number;
    rotation?: number;
    fps?: number;
    durationSec?: number;
    bitRate?: number;
    creationTime?: string;
  };
  colors: string[];
  /** Video: shots tile 0..duration. Image: one pseudo-shot (start = end = 0). */
  shots: MediaShot[];
  /** Video curves sampled at `rate` Hz, values 0..1. */
  curves?: { rate: number; luma: number[]; motion: number[]; loudness?: number[] };
  sheet?: string;
  audio?: {
    /** Mean loudness 0..1 and where sound is clearly present. */
    loudness: number;
    speech: Array<{ start: number; end: number }>;
    bpm?: number;
    transcript?: { lines: MediaTranscriptLine[]; engine?: string; machine: true };
  };
  warnings: string[];
}

/** A scene's use of one asset. Source time at scene-local time τ is
 * `clipSourceTime(ref, asset.durationSec, τ)`. */
export interface SceneMediaRef {
  /** Handle the scene code uses: `frame.media(name)`, `frame.drawMedia(ctx, name)`. */
  name: string;
  asset: string;
  /** Source second shown at the scene's start (video). Default 0. */
  in?: number;
  /** Source second to stop at: holds the last frame, or loops with `loop`. Default: the clip's end. */
  out?: number;
  /** Playback rate 0.1..4. Default 1. */
  speed?: number;
  loop?: boolean;
  /** The clip's own sound in the mix, 0..2. Default 0 (muted). */
  volume?: number;
  /** How the default drawing fits the frame. Default `cover`. */
  fit?: MediaFit;
}

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const clampNumber = (value: unknown, min: number, max: number, fallback: number) => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(max, Math.max(min, number)) : fallback;
};

/** Source time (seconds into the clip) for scene-local time `local`. Images
 * always answer 0. Times before the scene's start (a transition drawing the
 * scene early) clamp to `in`. */
export function clipSourceTime(ref: Pick<SceneMediaRef, "in" | "out" | "speed" | "loop">, durationSec: number | undefined, local: number): number {
  const start = Math.max(0, ref.in ?? 0);
  const end = Math.max(start, Math.min(ref.out ?? durationSec ?? Number.POSITIVE_INFINITY, durationSec ?? Number.POSITIVE_INFINITY));
  const span = end - start;
  const advanced = Math.max(0, local) * (ref.speed ?? 1);
  if (!Number.isFinite(span)) return round3(start + advanced);
  if (span <= 0) return round3(start);
  if (ref.loop) return round3(start + (advanced % span));
  // Hold the last frame a hair before the end so a decoder still has a frame.
  return round3(Math.min(start + advanced, Math.max(start, end - 0.001)));
}

/** Validate scene media refs against the library. Throws `invalid-input`. */
export function normalizeSceneMedia(input: unknown, assets: readonly Pick<MediaAsset, "id" | "kind" | "durationSec">[]): SceneMediaRef[] {
  const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-input" });
  if (!Array.isArray(input)) throw invalid("scene media must be a list of { name, asset, in?, out?, speed?, loop?, volume?, fit? }");
  if (input.length > MAX_SCENE_MEDIA) throw invalid(`a scene uses at most ${MAX_SCENE_MEDIA} media`);
  const seen = new Set<string>();
  return input.map((raw) => {
    const item = (raw ?? {}) as Partial<SceneMediaRef>;
    if (!isMediaRefName(item.name)) throw invalid(`invalid media name "${String(item.name)}": 1-24 lowercase letters, digits or dashes, starting with a letter`);
    if (seen.has(item.name)) throw invalid(`media name "${item.name}" is used twice in one scene`);
    seen.add(item.name);
    const asset = assets.find((entry) => entry.id === item.asset);
    if (!asset) throw invalid(`unknown media asset "${String(item.asset)}"; list the library with creative_studio_state`);
    const ref: SceneMediaRef = { name: item.name, asset: asset.id };
    if (asset.kind === "video") {
      const duration = asset.durationSec ?? 7200;
      if (item.in !== undefined) ref.in = round3(clampNumber(item.in, 0, duration, 0));
      if (item.out !== undefined) ref.out = round3(clampNumber(item.out, ref.in ?? 0, duration, duration));
      if (item.speed !== undefined) ref.speed = round3(clampNumber(item.speed, 0.1, 4, 1));
      if (item.loop) ref.loop = true;
      if (item.volume !== undefined) ref.volume = round3(clampNumber(item.volume, 0, 2, 0));
    }
    if (item.fit !== undefined) ref.fit = (MEDIA_FITS as readonly string[]).includes(item.fit) ? item.fit : "cover";
    return ref;
  });
}

/** Indices of the scenes the runtime draws at time t: the scene under t and,
 * while a non-cut transition into it runs, the previous one. Mirrors
 * `S.renderFrame` in `render/runtime.ts`; scenes sorted by start. */
export function activeSceneIndices(
  scenes: readonly { start: number; end: number; transition?: { kind: string; duration: number } }[],
  t: number,
): number[] {
  if (!scenes.length) return [];
  let index = scenes.findIndex((scene) => t >= scene.start && t < scene.end);
  if (index < 0) index = t < scenes[0]!.start ? 0 : scenes.length - 1;
  const scene = scenes[index]!;
  const into = t - scene.start;
  const transition = scene.transition;
  if (index > 0 && transition && transition.kind !== "cut" && transition.duration > 0 && into >= 0 && into < transition.duration) return [index - 1, index];
  return [index];
}

export interface MediaFrameRequest {
  /** `<scene-id>/<ref name>` — the key the runtime looks frames up by. */
  key: string;
  sceneId: string;
  name: string;
  asset: string;
  kind: MediaAssetKind;
  /** Source time (0 for images). */
  time: number;
}

export const mediaFrameKey = (sceneId: string, name: string) => `${sceneId}/${name}`;

/** Video frames needed to draw time t (images are loaded once at init). */
export function mediaRequestsAt(
  scenes: readonly { id: string; start: number; end: number; transition?: { kind: string; duration: number }; media?: readonly SceneMediaRef[] }[],
  assets: readonly Pick<MediaAsset, "id" | "kind" | "durationSec">[],
  t: number,
): MediaFrameRequest[] {
  const requests: MediaFrameRequest[] = [];
  for (const index of activeSceneIndices(scenes, t)) {
    const scene = scenes[index]!;
    for (const ref of scene.media ?? []) {
      const asset = assets.find((entry) => entry.id === ref.asset);
      if (!asset || asset.kind !== "video") continue;
      requests.push({
        key: mediaFrameKey(scene.id, ref.name), sceneId: scene.id, name: ref.name, asset: asset.id, kind: asset.kind,
        time: clipSourceTime(ref, asset.durationSec, t - scene.start),
      });
    }
  }
  return requests;
}

/** One clip-sound segment of the mix: source [from, from + duration) at
 * video time `at`, at `speed`, at `volume`. */
export interface ClipAudioSegment {
  asset: string;
  at: number;
  from: number;
  duration: number;
  speed: number;
  volume: number;
  loop: boolean;
  out?: number;
}

/** Sound segments for the final mix: every ref with volume > 0 on a video
 * asset that has audio, over its scene's span (clipped to the video length). */
export function clipAudioSegments(
  scenes: readonly { start: number; end: number; media?: readonly SceneMediaRef[] }[],
  assets: readonly Pick<MediaAsset, "id" | "kind" | "durationSec" | "hasAudio">[],
  videoDurationSec: number,
): ClipAudioSegment[] {
  const segments: ClipAudioSegment[] = [];
  for (const scene of scenes) {
    const start = Math.max(0, scene.start);
    const end = Math.min(scene.end, videoDurationSec);
    if (end <= start) continue;
    for (const ref of scene.media ?? []) {
      const asset = assets.find((entry) => entry.id === ref.asset);
      if (!asset || asset.kind !== "video" || !asset.hasAudio || !(ref.volume && ref.volume > 0)) continue;
      segments.push({
        asset: asset.id, at: round3(start), from: round3(ref.in ?? 0), duration: round3(end - start),
        speed: ref.speed ?? 1, volume: ref.volume, loop: Boolean(ref.loop),
        ...(ref.out !== undefined ? { out: ref.out } : {}),
      });
    }
  }
  return segments;
}

/** Compact, model-friendly library entry. */
export function mediaView(asset: MediaAsset) {
  return {
    id: asset.id,
    kind: asset.kind,
    name: asset.name,
    status: asset.status,
    ...(asset.error ? { error: asset.error } : {}),
    ...(asset.width ? { size: `${asset.width}x${asset.height}` } : {}),
    ...(asset.durationSec !== undefined ? { durationSec: asset.durationSec } : {}),
    ...(asset.fps ? { fps: asset.fps } : {}),
    ...(asset.hasAudio !== undefined ? { hasAudio: asset.hasAudio } : {}),
    ...(asset.shots !== undefined ? { shots: asset.shots } : {}),
    ...(asset.summary ? { summary: asset.summary } : {}),
    ...(asset.description ? { description: asset.description } : {}),
    ...(asset.tags?.length ? { tags: asset.tags } : {}),
    ...(asset.transcribed ? { transcribed: true } : {}),
  };
}
