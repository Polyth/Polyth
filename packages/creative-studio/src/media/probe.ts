// ffprobe → the few facts the library keeps. Only a whitelist of fields is
// read, so location tags (GPS, QuickTime ISO6709) can never reach state or
// analysis.json.
import { MAX_MEDIA_DURATION_SEC, mediaKindOf, type MediaAssetKind } from "../media.ts";
import { runCapture } from "../audio/decode.ts";

export interface ProbeResult {
  kind: MediaAssetKind;
  container?: string;
  videoCodec?: string;
  audioCodec?: string;
  /** Display size, rotation applied. */
  width: number;
  height: number;
  rotation?: number;
  fps?: number;
  durationSec?: number;
  bitRate?: number;
  hasAudio: boolean;
  creationTime?: string;
}

const invalid = (message: string) => Object.assign(new Error(message), { code: "invalid-input" });
const num = (value: unknown): number | undefined => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
};
const round3 = (value: number) => Math.round(value * 1000) / 1000;

function frameRate(text: unknown): number | undefined {
  if (typeof text !== "string") return undefined;
  const [top, bottom] = text.split("/").map(Number);
  if (!top || !bottom || !Number.isFinite(top) || !Number.isFinite(bottom)) return undefined;
  const fps = top / bottom;
  return fps > 0 && fps <= 1000 ? round3(fps) : undefined;
}

interface RawStream {
  codec_type?: string; codec_name?: string; width?: number; height?: number; avg_frame_rate?: string; r_frame_rate?: string;
  duration?: string; nb_frames?: string; tags?: Record<string, string>; side_data_list?: Array<Record<string, unknown>>;
  disposition?: { attached_pic?: number };
}

/** Parse `ffprobe -print_format json -show_format -show_streams` output. Throws `invalid-input` with a person-readable reason. */
export function parseProbe(raw: unknown, fileName: string): ProbeResult {
  const kind = mediaKindOf(fileName);
  if (!kind) throw invalid("unsupported file type; use a photo (jpg, png, webp, gif) or a video (mp4, mov, webm, mkv). HEIC photos: export them as JPEG first");
  const data = (raw ?? {}) as { streams?: RawStream[]; format?: Record<string, unknown> };
  const streams = Array.isArray(data.streams) ? data.streams : [];
  const video = streams.find((stream) => stream.codec_type === "video" && !stream.disposition?.attached_pic) ?? streams.find((stream) => stream.codec_type === "video");
  if (!video || !num(video.width) || !num(video.height)) throw invalid(kind === "video" ? "no video stream found in this file" : "this file does not decode as an image");
  const audio = streams.find((stream) => stream.codec_type === "audio");
  let rotation: number | undefined;
  const side = video.side_data_list?.find((entry) => typeof entry.rotation === "number" || typeof entry.rotation === "string");
  const tagged = num(side?.rotation) ?? num(video.tags?.rotate);
  if (tagged !== undefined) rotation = ((Math.round(tagged / 90) * 90) % 360 + 360) % 360;
  const swap = rotation === 90 || rotation === 270;
  const width = swap ? video.height! : video.width!;
  const height = swap ? video.width! : video.height!;
  const format = data.format ?? {};
  const durationSec = num(format.duration) ?? num(video.duration);
  if (kind === "video") {
    if (durationSec === undefined || durationSec <= 0) throw invalid("could not read the video's duration");
    if (durationSec > MAX_MEDIA_DURATION_SEC) throw invalid(`the video is longer than ${Math.round(MAX_MEDIA_DURATION_SEC / 3600)} hours`);
  }
  const fps = kind === "video" ? frameRate(video.avg_frame_rate) ?? frameRate(video.r_frame_rate) : undefined;
  const tags = (format.tags ?? {}) as Record<string, string>;
  const creation = typeof tags.creation_time === "string" ? tags.creation_time : video.tags?.creation_time;
  const bitRate = num(format.bit_rate);
  return {
    kind,
    ...(typeof format.format_name === "string" ? { container: format.format_name.split(",")[0]! } : {}),
    ...(video.codec_name ? { videoCodec: video.codec_name } : {}),
    ...(audio?.codec_name ? { audioCodec: audio.codec_name } : {}),
    width, height,
    ...(rotation ? { rotation } : {}),
    ...(fps ? { fps } : {}),
    ...(kind === "video" && durationSec !== undefined ? { durationSec: round3(durationSec) } : {}),
    ...(bitRate ? { bitRate } : {}),
    hasAudio: kind === "video" && Boolean(audio),
    ...(typeof creation === "string" && /^\d{4}-\d\d-\d\d/.test(creation) ? { creationTime: creation.slice(0, 40) } : {}),
  };
}

export async function probeMedia(file: string, fileName: string, options: { ffprobePath?: string; signal?: AbortSignal } = {}): Promise<ProbeResult> {
  const output = await runCapture(options.ffprobePath ?? "ffprobe", [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", "-i", file,
  ], { maxBytes: 2_000_000, timeoutMs: 30_000, ...(options.signal ? { signal: options.signal } : {}) }).catch((error: Error & { code?: string }) => {
    if (error.code === "failed") throw invalid("this file could not be read as a photo or video (corrupt or unsupported)");
    throw error;
  });
  let parsed: unknown;
  try { parsed = JSON.parse(output.toString("utf8")); } catch { throw invalid("this file could not be read as a photo or video"); }
  return parseProbe(parsed, fileName);
}
