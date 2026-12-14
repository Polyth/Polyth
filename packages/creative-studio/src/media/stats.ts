// Pure parsing and shaping of the FFmpeg analysis pass (signalstats + scene
// score metadata) into curves and shots. No process or file access here.

export const CURVE_HZ = 4;
export const MIN_SHOT_SEC = 0.5;
export const MAX_SHOTS = 200;
/** FFmpeg `scene` score above which a frame starts a new shot. */
export const CUT_THRESHOLD = 0.22;

export interface StatSample { t: number; luma: number; motion: number; saturation: number }
export interface Cut { t: number; score: number }

const round3 = (value: number) => Math.round(value * 1000) / 1000;
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
/** Mean absolute luma difference (0..255) that counts as "full motion". */
const MOTION_FULL = 32;

/** `metadata=print` output of `signalstats`: one block per frame. */
export function parseSignalstats(text: string): StatSample[] {
  const samples: StatSample[] = [];
  let current: Partial<StatSample> & { t?: number } | undefined;
  const flush = () => {
    if (current?.t !== undefined) {
      samples.push({ t: current.t, luma: current.luma ?? 0, motion: current.motion ?? 0, saturation: current.saturation ?? 0 });
    }
  };
  for (const line of text.split("\n")) {
    const frame = /pts_time:(-?[\d.]+)/.exec(line);
    if (frame && line.startsWith("frame:")) { flush(); current = { t: Math.max(0, Number(frame[1])) }; continue; }
    if (!current) continue;
    const match = /^lavfi\.signalstats\.(YAVG|YDIF|SATAVG)=([\d.]+)/.exec(line);
    if (!match) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value)) continue;
    if (match[1] === "YAVG") current.luma = clamp01(value / 255);
    else if (match[1] === "YDIF") current.motion = clamp01(value / MOTION_FULL);
    else current.saturation = clamp01(value / 181);
  }
  flush();
  return samples;
}

/** `select=gt(scene,x),metadata=print` output: one block per cut frame. */
export function parseCuts(text: string): Cut[] {
  const cuts: Cut[] = [];
  let time: number | undefined;
  for (const line of text.split("\n")) {
    const frame = /pts_time:(-?[\d.]+)/.exec(line);
    if (frame && line.startsWith("frame:")) { time = Number(frame[1]); continue; }
    const score = /^lavfi\.scene_score=([\d.]+)/.exec(line);
    if (score && time !== undefined && Number.isFinite(time)) { cuts.push({ t: Math.max(0, time), score: Number(score[1]) }); time = undefined; }
  }
  return cuts;
}

/** Shot boundaries tiling 0..duration: cuts closer than `MIN_SHOT_SEC` to a neighbour (or an end) are dropped, at most `MAX_SHOTS` shots (the strongest cuts win). */
export function shotRanges(cuts: readonly Cut[], durationSec: number): Array<{ start: number; end: number }> {
  let usable = cuts.filter((cut) => cut.t >= MIN_SHOT_SEC && cut.t <= durationSec - MIN_SHOT_SEC).sort((a, b) => a.t - b.t);
  if (usable.length > MAX_SHOTS - 1) usable = [...usable].sort((a, b) => b.score - a.score).slice(0, MAX_SHOTS - 1).sort((a, b) => a.t - b.t);
  const times: number[] = [];
  for (const cut of usable) {
    if (cut.t - (times.at(-1) ?? 0) >= MIN_SHOT_SEC && durationSec - cut.t >= MIN_SHOT_SEC) times.push(cut.t);
  }
  const edges = [0, ...times, durationSec];
  return edges.slice(0, -1).map((start, index) => ({ start: round3(start), end: round3(edges[index + 1]!) }));
}

/** Samples resampled to a fixed `CURVE_HZ` grid (last value carried forward). */
export function sampleCurves(samples: readonly StatSample[], durationSec: number): { rate: number; luma: number[]; motion: number[]; saturation: number[] } {
  const length = Math.max(1, Math.ceil(durationSec * CURVE_HZ));
  const luma = new Array<number>(length).fill(0);
  const motion = new Array<number>(length).fill(0);
  const saturation = new Array<number>(length).fill(0);
  const seen = new Array<boolean>(length).fill(false);
  for (const sample of samples) {
    const index = Math.min(length - 1, Math.round(sample.t * CURVE_HZ));
    luma[index] = round3(sample.luma); motion[index] = round3(sample.motion); saturation[index] = round3(sample.saturation); seen[index] = true;
  }
  for (let index = 1; index < length; index++) {
    if (!seen[index]) { luma[index] = luma[index - 1]!; saturation[index] = saturation[index - 1]!; }
  }
  if (!seen[0] && seen.some(Boolean)) {
    const first = seen.indexOf(true);
    luma[0] = luma[first]!; saturation[0] = saturation[first]!;
  }
  return { rate: CURVE_HZ, luma, motion, saturation };
}

/** Mean of a curve over [start, end). Falls back to the nearest sample for very short spans. */
export function meanOver(curve: readonly number[], start: number, end: number, rate = CURVE_HZ): number {
  if (!curve.length) return 0;
  const from = Math.min(curve.length - 1, Math.max(0, Math.floor(start * rate)));
  const to = Math.min(curve.length, Math.max(from + 1, Math.ceil(end * rate)));
  let sum = 0;
  for (let index = from; index < to; index++) sum += curve[index]!;
  return round3(sum / (to - from));
}

/** Keyframe time of a shot: its midpoint. */
export const keyframeTime = (shot: { start: number; end: number }) => round3((shot.start + shot.end) / 2);

/** Which shot indices go on the contact sheet: up to `limit`, evenly spread, always including the first and last. */
export function sheetPicks(count: number, limit = 24): number[] {
  if (count <= limit) return Array.from({ length: count }, (_, index) => index);
  return Array.from({ length: limit }, (_, index) => Math.round((index * (count - 1)) / (limit - 1)));
}

/** Thumbnail rule: the longest shot that is neither near-black nor blown out; else the longest shot. */
export function representativeShot(shots: ReadonlyArray<{ start: number; end: number; luma: number }>): number {
  let best = -1;
  let bestLength = -1;
  let fallback = 0;
  let fallbackLength = -1;
  shots.forEach((shot, index) => {
    const length = shot.end - shot.start;
    if (length > fallbackLength) { fallback = index; fallbackLength = length; }
    if (shot.luma >= 0.1 && shot.luma <= 0.9 && length > bestLength) { best = index; bestLength = length; }
  });
  return best >= 0 ? best : fallback;
}
