// How large the pictures of an answer are, and which of the files it names
// exist, before any of them is downloaded. A picture without a known size is
// nothing tall until it loads: it then pushes the text under it down the
// screen, in a chat being scrolled through its history again and again. The
// first bytes of the file tell the size, so its box stands from the start.
import { useEffect, useMemo, useState, type RefObject } from "react";
import { imageHeaderSize, type ImageSize } from "./imageHeaderSize.ts";
import type { MentionedImage } from "./mentionedImages.ts";

export interface LoadedImage extends MentionedImage {
  /** Width over height, so a tile reserves its box before the picture paints. */
  ratio: number;
}

type Verdict = { ok: true; size: ImageSize } | { ok: false; at: number };

/** A missing file is asked for again after this long: the agent may have
 *  written it since. A found one stays found until its tile fails to load. */
const MISS_TTL_MS = 120_000;
/** A picture without intrinsic size (some SVG) still shows: 4:3. */
const SIZELESS: ImageSize = { width: 400, height: 300 };
// A phone screenshot (about 0.46) keeps its whole shape; a panorama or a long
// page capture is cut to these, from its top.
const MIN_RATIO = 0.42;
const MAX_RATIO = 2.4;
/** The size stands in the first bytes of a file; a photo's camera data (a
 *  thumbnail, a colour profile) can come before it. */
const HEADER_READS: readonly number[] = [2_048, 131_072];
/** Reads under way at once. A browser gives one origin six sockets, and the
 *  chat's own requests must not wait behind its pictures. */
const MAX_READS = 3;
const verdicts = new Map<string, Verdict>();

/** Whether the file is the server's own, which can be read in part: a picture
 *  from the web tells its size only by loading. */
export const readsInPart = (src: string): boolean => src.startsWith("/api/files/raw?");

/** The size from the file's first bytes; null for a file that is not there,
 *  undefined when only the whole picture can tell. */
async function readHeader(src: string): Promise<ImageSize | null | undefined> {
  for (const bytes of HEADER_READS) {
    const response = await fetch(src, { headers: { range: `bytes=0-${bytes - 1}` }, cache: "no-store" });
    if (response.status !== 206) {
      void response.body?.cancel();
      return response.status === 404 ? null : undefined;
    }
    const size = imageHeaderSize(new Uint8Array(await response.arrayBuffer()));
    if (size !== "more") return size ?? undefined;
  }
  return undefined;
}

function loadWhole(src: string): Promise<ImageSize | null> {
  return new Promise((resolve) => {
    if (typeof Image === "undefined") { resolve(null); return; }
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Replaceable so tests answer without a network. Resolves to the picture's
 *  natural size, or null when it does not load. */
export const imageProbe = {
  async load(src: string): Promise<ImageSize | null> {
    const size = readsInPart(src) ? await readHeader(src).catch(() => undefined) : undefined;
    return size === undefined ? loadWhole(src) : size;
  },
};

function verdictOf(src: string): Verdict | undefined {
  const held = verdicts.get(src);
  if (held && !held.ok && Date.now() - held.at > MISS_TTL_MS) { verdicts.delete(src); return undefined; }
  return held;
}

/** Where a picture stands, or the text it will come after. */
type Place = RefObject<{ getClientRects(): ArrayLike<DOMRect> } | null>;
interface Asker { place: Place; known: () => void }

/** Who waits for the size of which picture. It is read only while somebody does. */
const waiting = new Map<string, Set<Asker>>();
const reading = new Set<string>();

/** How long a picture can wait, in pixels from the reader. Only what grows
 *  above the lower edge of the window moves the text in it, so what stands
 *  below comes after all of that; what is not shown at all comes last. */
function canWait({ place }: Asker): number {
  const rects = place.current?.getClientRects();
  const bottom = rects?.[rects.length - 1]?.bottom;
  if (bottom === undefined) return Infinity;
  return bottom > window.innerHeight ? 1e6 + bottom : Math.max(0, -bottom);
}

function nextToRead(): string | undefined {
  let next: string | undefined;
  let least = Infinity;
  for (const [src, askers] of waiting) {
    if (reading.has(src)) continue;
    // Its rows have gone: the chat was left.
    if (askers.size === 0) { waiting.delete(src); continue; }
    const wait = Math.min(...Array.from(askers, canWait));
    if (next !== undefined && wait >= least) continue;
    next = src;
    least = wait;
  }
  return next;
}

function startReads(): void {
  while (reading.size < MAX_READS) {
    const src = nextToRead();
    if (src === undefined) return;
    reading.add(src);
    void imageProbe.load(src).catch(() => null).then((size) => {
      reading.delete(src);
      // A picture that loaded meanwhile has said its size itself.
      if (!verdicts.get(src)?.ok) verdicts.set(src, size ? { ok: true, size: size.width > 0 && size.height > 0 ? size : SIZELESS } : { ok: false, at: Date.now() });
      const askers = waiting.get(src);
      waiting.delete(src);
      // Before the rows change, while their places cost no layout to read.
      startReads();
      askers?.forEach(({ known }) => known());
    });
  }
}

/** Ask how large a picture is; `known` is called once there is an answer.
 *  Returns how to stop waiting for it. */
function askSize(src: string, asker: Asker): () => void {
  const askers = waiting.get(src) ?? new Set<Asker>();
  askers.add(asker);
  if (!waiting.has(src)) {
    waiting.set(src, askers);
    // One task later, so that every row mounted with this one has asked.
    queueMicrotask(startReads);
  }
  return () => { askers.delete(asker); };
}

/** A tile whose picture failed after all (the file was deleted). */
export function forgetMentionedImage(src: string): void {
  verdicts.set(src, { ok: false, at: Date.now() });
}

/** Test seam: start from an empty cache. */
export function resetImageProbe(): void {
  verdicts.clear();
  waiting.clear();
}

/** The size of the picture shown at `place`, as soon as it is known, and what
 *  to call once it has loaded. `ahead`: read it from the file now, before the
 *  browser starts on the picture itself. */
export function useImageSize(src: string | null, place: Place, ahead: boolean): [size: ImageSize | undefined, loaded: (img: HTMLImageElement) => void] {
  const [, setTick] = useState(0);
  const verdict = src === null ? undefined : verdictOf(src);
  const size = verdict?.ok ? verdict.size : undefined;
  useEffect(() => {
    if (!ahead || src === null || !readsInPart(src)) return;
    const known = () => setTick((n) => n + 1);
    const now = verdictOf(src);
    if (now === undefined) return askSize(src, { place, known });
    // Another row's read ended between this one's render and its effect.
    if (now.ok && size === undefined) known();
  }, [src, place, ahead]);
  const loaded = (img: HTMLImageElement) => {
    if (src === null || img.naturalWidth <= 0 || img.naturalHeight <= 0) return;
    verdicts.set(src, { ok: true, size: { width: img.naturalWidth, height: img.naturalHeight } });
    // The file was written anew since it was measured: give it its own box.
    if (size && (size.width !== img.naturalWidth || size.height !== img.naturalHeight)) setTick((n) => n + 1);
  };
  return [size, loaded];
}

/** The candidates that load, in order, for a strip under the text at `place`.
 *  Known answers are used at once, so a remounted message draws its strip in
 *  the first frame at its final height; unknown ones are probed together and
 *  arrive in one update. */
export function useLoadedImages(candidates: readonly MentionedImage[], place: Place): LoadedImage[] {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const unknown = candidates.filter((candidate) => verdictOf(candidate.src) === undefined);
    let left = unknown.length;
    const known = () => {
      left -= 1;
      if (left === 0) setTick((n) => n + 1);
    };
    const stops = unknown.map((candidate) => askSize(candidate.src, { place, known }));
    return () => { for (const stop of stops) stop(); };
  }, [candidates, place]);
  return useMemo(() => {
    void tick;
    const out: LoadedImage[] = [];
    for (const candidate of candidates) {
      const verdict = verdictOf(candidate.src);
      if (verdict?.ok) out.push({ ...candidate, ratio: Math.min(MAX_RATIO, Math.max(MIN_RATIO, verdict.size.width / verdict.size.height)) });
    }
    return out;
  }, [candidates, tick]);
}
