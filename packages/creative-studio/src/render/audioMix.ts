// Audio mix for the final/preview encoder: the song (if any) plus the clip
// sound of every scene media ref with volume > 0, as one FFmpeg filtergraph.
//
// Every branch is padded to the video length first, so `amix` keeps a constant
// 1/N scale (its dynamic renormalisation would otherwise raise the song when a
// clip ends); `volume=N` undoes the scale and `alimiter` guards against clips.
// Clip sound does not loop: a looping ref plays its source once (to `out`).
import type { ClipAudioSegment } from "../media.ts";

/** Music-bed level of the song under footage with its own sound. */
export const FOOTAGE_BED_VOLUME = 0.35;
const RATE = 48000;

export interface AudioMixPlan {
  /** Files after the video pipe, in FFmpeg input order (video pipe is input 0). */
  inputs: string[];
  filterComplex: string;
  /** Output label to `-map`. */
  label: string;
}

const num = (value: number) => String(Math.round(value * 10000) / 10000);

/** `atempo` accepts 0.5..2 per stage: chain stages for other rates. */
export function atempoChain(speed: number): string[] {
  const stages: string[] = [];
  let rest = Math.min(4, Math.max(0.1, speed));
  while (rest > 2.0001) { stages.push("atempo=2"); rest /= 2; }
  while (rest < 0.4999) { stages.push("atempo=0.5"); rest /= 0.5; }
  if (Math.abs(rest - 1) > 0.0001) stages.push(`atempo=${num(rest)}`);
  return stages;
}

export interface AudioMixOptions {
  songPath?: string | undefined;
  /** Footage mode: the song, if any, is a quiet bed under the clips. */
  footage: boolean;
  segments: readonly ClipAudioSegment[];
  /** Absolute source file per asset id (only those with segments). */
  assetFiles: Readonly<Record<string, string>>;
  durationSec: number;
}

export function buildAudioMix(options: AudioMixOptions): AudioMixPlan {
  const duration = num(Math.max(0.05, options.durationSec));
  const format = `aformat=sample_rates=${RATE}:channel_layouts=stereo`;
  const segments = options.segments.filter((segment) => options.assetFiles[segment.asset]);
  const inputs: string[] = [];
  const filters: string[] = [];
  const branches: string[] = [];
  let next = 1; // input 0 is the video pipe
  if (options.songPath) {
    inputs.push(options.songPath);
    const level = options.footage && segments.length ? FOOTAGE_BED_VOLUME : 1;
    filters.push(`[${next}:a]${format},volume=${num(level)},apad=whole_dur=${duration}[song]`);
    branches.push("[song]");
    next++;
  }
  // One input per asset, split once per segment of that asset.
  const assets = [...new Set(segments.map((segment) => segment.asset))];
  const used = new Map<string, number>();
  const uses = new Map<string, number>();
  for (const segment of segments) uses.set(segment.asset, (uses.get(segment.asset) ?? 0) + 1);
  const pads = new Map<string, string[]>();
  for (const asset of assets) {
    inputs.push(options.assetFiles[asset]!);
    const count = uses.get(asset)!;
    if (count === 1) pads.set(asset, [`[${next}:a]`]);
    else {
      const labels = Array.from({ length: count }, (_, index) => `[a${next}s${index}]`);
      filters.push(`[${next}:a]asplit=${count}${labels.join("")}`);
      pads.set(asset, labels);
    }
    next++;
  }
  segments.forEach((segment, index) => {
    const taken = used.get(segment.asset) ?? 0;
    used.set(segment.asset, taken + 1);
    const source = pads.get(segment.asset)![taken]!;
    let end = segment.from + segment.duration * segment.speed;
    if (segment.out !== undefined) end = Math.min(end, segment.out);
    end = Math.max(segment.from + 0.01, end);
    const delay = Math.max(0, Math.round(segment.at * 1000));
    const chain = [
      `atrim=start=${num(segment.from)}:end=${num(end)}`,
      "asetpts=PTS-STARTPTS",
      ...atempoChain(segment.speed),
      format,
      `volume=${num(segment.volume)}`,
      `adelay=${delay}|${delay}`,
      `apad=whole_dur=${duration}`,
    ];
    filters.push(`${source}${chain.join(",")}[c${index}]`);
    branches.push(`[c${index}]`);
  });
  if (!branches.length) {
    filters.push(`anullsrc=r=${RATE}:cl=stereo,atrim=duration=${duration}[aout]`);
  } else if (branches.length === 1) {
    filters.push(`${branches[0]}alimiter=limit=0.97:level=0[aout]`);
  } else {
    const count = branches.length;
    filters.push(`${branches.join("")}amix=inputs=${count}:dropout_transition=0,volume=${count},alimiter=limit=0.97:level=0[aout]`);
  }
  return { inputs, filterComplex: filters.join(";"), label: "[aout]" };
}
