// Which of an answer's mentioned image files exist, and their shape. A
// candidate is only a path the agent wrote: the file may never have been
// made, or may be gone. Loading it is the check, and the browser keeps the
// bytes for the tile that follows.
import { useEffect, useMemo, useState } from "react";
import type { MentionedImage } from "./mentionedImages.ts";

export interface LoadedImage extends MentionedImage {
  /** Width over height, so a tile reserves its box before the picture paints. */
  ratio: number;
}

type Verdict = { ok: true; ratio: number } | { ok: false; at: number };

/** A missing file is asked for again after this long: the agent may have
 *  written it since. A found one stays found until its tile fails to load. */
const MISS_TTL_MS = 120_000;
const DEFAULT_RATIO = 4 / 3;
// A phone screenshot (about 0.46) keeps its whole shape; a panorama or a long
// page capture is cut to these, from its top.
const MIN_RATIO = 0.42;
const MAX_RATIO = 2.4;
const verdicts = new Map<string, Verdict>();
const pending = new Map<string, Promise<void>>();

/** Replaceable so tests answer without a network. Resolves to the picture's
 *  natural size, or null when it does not load. */
export const imageProbe = {
  load(src: string): Promise<{ width: number; height: number } | null> {
    return new Promise((resolve) => {
      if (typeof Image === "undefined") { resolve(null); return; }
      const img = new Image();
      img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
      img.onerror = () => resolve(null);
      img.src = src;
    });
  },
};

function verdictOf(src: string): Verdict | undefined {
  const held = verdicts.get(src);
  if (held && !held.ok && Date.now() - held.at > MISS_TTL_MS) { verdicts.delete(src); return undefined; }
  return held;
}

function probe(src: string): Promise<void> {
  let running = pending.get(src);
  if (!running) {
    running = imageProbe.load(src).then((size) => {
      // A picture without intrinsic size (some SVG) still shows: 4:3.
      const ratio = size && size.width > 0 && size.height > 0 ? Math.min(MAX_RATIO, Math.max(MIN_RATIO, size.width / size.height)) : DEFAULT_RATIO;
      verdicts.set(src, size ? { ok: true, ratio } : { ok: false, at: Date.now() });
    }, () => { verdicts.set(src, { ok: false, at: Date.now() }); }).finally(() => { pending.delete(src); });
    pending.set(src, running);
  }
  return running;
}

/** A tile whose picture failed after all (the file was deleted). */
export function forgetMentionedImage(src: string): void {
  verdicts.set(src, { ok: false, at: Date.now() });
}

/** Test seam: start from an empty cache. */
export function resetMentionedImageProbe(): void {
  verdicts.clear();
  pending.clear();
}

/** The candidates that load, in order. Known answers are used at once, so a
 *  remounted message draws its strip in the first frame at its final height;
 *  unknown ones are probed together and arrive in one update. */
export function useLoadedImages(candidates: readonly MentionedImage[]): LoadedImage[] {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const unknown = candidates.filter((candidate) => verdictOf(candidate.src) === undefined);
    if (unknown.length === 0) return;
    let live = true;
    void Promise.all(unknown.map((candidate) => probe(candidate.src))).then(() => { if (live) setTick((n) => n + 1); });
    return () => { live = false; };
  }, [candidates]);
  return useMemo(() => {
    void tick;
    const out: LoadedImage[] = [];
    for (const candidate of candidates) {
      const verdict = verdictOf(candidate.src);
      if (verdict?.ok) out.push({ ...candidate, ratio: verdict.ratio });
    }
    return out;
  }, [candidates, tick]);
}
