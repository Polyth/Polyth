/**
 * Native transcript skeletons.
 *
 * A harness's own transcript file (Claude Code's `projects/<cwd>/<id>.jsonl`,
 * a Codex rollout, a Pi session file) mostly repeats what Polyth already holds
 * in canonical history: tool output, long replies, file contents. A skeleton
 * keeps that file with every such string replaced by a reference to the
 * canonical event that holds it, so the file can be rebuilt byte for byte from
 * the skeleton plus Polyth's history, and the harness's own copy can go.
 *
 * Exactness is proven while encoding, not hoped for when rebuilding: a line is
 * only stored with references when it rebuilds to the identical text, and a
 * frame records the SHA-256 of the bytes it stands for. A rebuild that does not
 * reproduce those bytes (a referenced event changed or is gone) returns
 * nothing, so a caller falls back instead of resuming from a wrong transcript.
 *
 * Pure: no filesystem, no Polyth services. Callers own where frames live.
 */
import { createHash } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants as zlibConstants } from "node:zlib";

/** Version of the frame shape below. */
export const NATIVE_SKELETON_VERSION = 1;
/** Strings shorter than this stay inline: a reference would not pay for itself. */
export const SKELETON_MIN_REF_CHARS = 256;
/** Canonical event types whose long strings a skeleton may reference. */
export const SKELETON_REF_EVENT_TYPES: readonly string[] = ["tool/result", "tool/started", "assistant/message", "user/message"];

/** How the native writer escaped a JSON string: `json` is JSON.stringify
 *  (Node, Rust serde_json); `ascii` also escapes every non-ASCII code unit as
 *  `\uXXXX` (Python's default `ensure_ascii`). */
export type SkeletonEscape = "json" | "ascii";
/** Inline text, a reference to a canonical string, or a line that is not valid
 *  UTF-8 kept as base64. */
export type SkeletonPart = string | { readonly ref: string; readonly esc: SkeletonEscape } | { readonly b64: string };
/** One native line: plain text when nothing in it was referenced. */
export type SkeletonLine = string | readonly SkeletonPart[];

/** The skeleton of native bytes `[from, to)`, which always end at a newline. */
export interface SkeletonFrame {
  readonly v: typeof NATIVE_SKELETON_VERSION;
  readonly from: number;
  readonly to: number;
  /** SHA-256 (hex) of the native bytes this frame stands for. */
  readonly sha256: string;
  readonly lines: readonly SkeletonLine[];
}

export interface SkeletonStats {
  /** Native bytes covered. */
  bytes: number;
  lines: number;
  /** References written, and the UTF-16 code units of canonical text they stand for. */
  refs: number;
  referencedChars: number;
  /** Lines kept inline because a referenced rebuild did not match exactly. */
  unmatchedLines: number;
  /** Lines that were not valid UTF-8. */
  binaryLines: number;
}

export interface SkeletonRefSource {
  readonly key: string;
  readonly value: string;
}

/** Canonical strings a skeleton may point at, indexed for exact and
 *  contained matches. Build it once per capture. */
export interface SkeletonRefIndex {
  readonly size: number;
  readonly minChars: number;
  value(key: string): string | undefined;
}

interface Candidate {
  readonly key: string;
  readonly value: string;
}

interface RefIndexInternal extends SkeletonRefIndex {
  readonly exact: ReadonlyMap<string, string>;
  readonly anchors: ReadonlyMap<number, readonly Candidate[]>;
  readonly byKey: ReadonlyMap<string, string>;
}

const ANCHOR_CHARS = 64;
const HASH_BASE = 0x01000193;
const HASH_BASE_POW = (() => {
  let pow = 1;
  for (let index = 0; index < ANCHOR_CHARS - 1; index += 1) pow = Math.imul(pow, HASH_BASE);
  return pow;
})();

const anchorHash = (text: string, start: number): number => {
  let hash = 0;
  for (let index = start; index < start + ANCHOR_CHARS; index += 1) hash = (Math.imul(hash, HASH_BASE) + text.charCodeAt(index)) | 0;
  return hash;
};

const rollHash = (hash: number, outgoing: number, incoming: number): number =>
  (Math.imul(hash - Math.imul(outgoing, HASH_BASE_POW), HASH_BASE) + incoming) | 0;

export function createSkeletonRefIndex(sources: Iterable<SkeletonRefSource>, minChars = SKELETON_MIN_REF_CHARS): SkeletonRefIndex {
  const floor = Math.max(minChars, ANCHOR_CHARS);
  const exact = new Map<string, string>();
  const byKey = new Map<string, string>();
  const anchors = new Map<number, Candidate[]>();
  for (const { key, value } of sources) {
    if (value.length < floor || exact.has(value)) continue;
    exact.set(value, key);
    byKey.set(key, value);
    const hash = anchorHash(value, 0);
    const list = anchors.get(hash);
    if (list) list.push({ key, value });
    else anchors.set(hash, [{ key, value }]);
  }
  const index: RefIndexInternal = { size: exact.size, minChars: floor, value: (key) => byKey.get(key), exact, anchors, byKey };
  return index;
}

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
/** True when cutting `text` at `at` would split a surrogate pair, which would
 *  make the halves escape differently than the whole. */
const splitsPair = (text: string, at: number): boolean => at > 0 && at < text.length && isHigh(text.charCodeAt(at - 1)) && isLow(text.charCodeAt(at));

interface Match {
  readonly start: number;
  readonly end: number;
  readonly key: string;
}

/** Canonical strings found in `text`, left to right, without overlap. */
function findMatches(index: RefIndexInternal, text: string): Match[] {
  const whole = index.exact.get(text);
  if (whole !== undefined) return [{ start: 0, end: text.length, key: whole }];
  const matches: Match[] = [];
  if (index.anchors.size === 0 || text.length < index.minChars) return matches;
  let at = 0;
  let hash = anchorHash(text, 0);
  while (at + index.minChars <= text.length) {
    const candidates = index.anchors.get(hash);
    let best: Candidate | undefined;
    if (candidates) {
      for (const candidate of candidates) {
        if (candidate.value.length > text.length - at) continue;
        if (best && candidate.value.length <= best.value.length) continue;
        if (text.startsWith(candidate.value, at)) best = candidate;
      }
    }
    const end = best ? at + best.value.length : -1;
    if (best && !splitsPair(text, at) && !splitsPair(text, end)) {
      matches.push({ start: at, end, key: best.key });
      at = end;
      if (at + ANCHOR_CHARS > text.length) break;
      hash = anchorHash(text, at);
      continue;
    }
    if (at + ANCHOR_CHARS >= text.length) break;
    hash = rollHash(hash, text.charCodeAt(at), text.charCodeAt(at + ANCHOR_CHARS));
    at += 1;
  }
  return matches;
}

const escapeJson = (text: string): string => JSON.stringify(text).slice(1, -1);
const escapeAscii = (text: string): string =>
  escapeJson(text).replace(/[\u0080-￿]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
const ESCAPERS: Readonly<Record<SkeletonEscape, (text: string) => string>> = { json: escapeJson, ascii: escapeAscii };

/** Spans `[start, end)` of the string literals in one JSON line, quotes
 *  included. A line that is not JSON may yield odd spans; the exact-rebuild
 *  check in `encodeLine` keeps those harmless. */
function* stringLiterals(line: string): Generator<readonly [number, number]> {
  let cursor = 0;
  while (cursor < line.length) {
    const open = line.indexOf("\"", cursor);
    if (open < 0) return;
    let search = open + 1;
    let close = -1;
    while (search < line.length) {
      const quote = line.indexOf("\"", search);
      if (quote < 0) return;
      let slashes = 0;
      for (let back = quote - 1; back > open && line.charCodeAt(back) === 92; back -= 1) slashes += 1;
      if (slashes % 2 === 0) {
        close = quote;
        break;
      }
      search = quote + 1;
    }
    if (close < 0) return;
    yield [open, close + 1];
    cursor = close + 1;
  }
}

const rebuildParts = (parts: readonly SkeletonPart[], resolve: (key: string) => string | undefined): string | undefined => {
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") text += part;
    else if ("ref" in part) {
      const value = resolve(part.ref);
      if (value === undefined) return undefined;
      text += ESCAPERS[part.esc](value);
    } else return undefined;
  }
  return text;
};

function encodeLine(line: string, index: RefIndexInternal, stats: SkeletonStats): SkeletonLine {
  if (index.size === 0 || line.length < index.minChars) return line;
  const parts: SkeletonPart[] = [];
  let pending = "";
  let cursor = 0;
  let refs = 0;
  let referencedChars = 0;
  for (const [start, end] of stringLiterals(line)) {
    if (end - start < index.minChars + 2) continue;
    const raw = line.slice(start + 1, end - 1);
    let decoded: unknown;
    try {
      decoded = JSON.parse(line.slice(start, end));
    } catch {
      continue;
    }
    if (typeof decoded !== "string" || decoded.length < index.minChars) continue;
    const matches = findMatches(index, decoded);
    if (matches.length === 0) continue;
    const esc: SkeletonEscape | undefined = escapeJson(decoded) === raw ? "json" : escapeAscii(decoded) === raw ? "ascii" : undefined;
    if (!esc) continue;
    const escape = ESCAPERS[esc];
    pending += line.slice(cursor, start + 1);
    let position = 0;
    for (const match of matches) {
      pending += escape(decoded.slice(position, match.start));
      if (pending) parts.push(pending);
      pending = "";
      parts.push({ ref: match.key, esc });
      refs += 1;
      referencedChars += match.end - match.start;
      position = match.end;
    }
    pending += escape(decoded.slice(position)) + "\"";
    cursor = end;
  }
  if (refs === 0) return line;
  pending += line.slice(cursor);
  if (pending) parts.push(pending);
  if (rebuildParts(parts, (key) => index.byKey.get(key)) !== line) {
    stats.unmatchedLines += 1;
    return line;
  }
  stats.refs += refs;
  stats.referencedChars += referencedChars;
  return parts;
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Offset just past the last newline: the part of a growing file that is safe
 *  to capture (a writer may still be finishing the last line). */
export function completeLinesEnd(bytes: Uint8Array): number {
  const last = bytes.lastIndexOf(0x0a);
  return last < 0 ? 0 : last + 1;
}

/** Skeleton of `chunk`, the native bytes starting at file offset `from`.
 *  `chunk` must be empty or end with a newline (see `completeLinesEnd`). */
export function encodeSkeletonFrame(chunk: Uint8Array, from: number, index: SkeletonRefIndex): { frame: SkeletonFrame; stats: SkeletonStats } {
  if (chunk.length > 0 && chunk[chunk.length - 1] !== 0x0a) throw new RangeError("A skeleton frame must end at a newline");
  const internal = index as RefIndexInternal;
  const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  const stats: SkeletonStats = { bytes: bytes.length, lines: 0, refs: 0, referencedChars: 0, unmatchedLines: 0, binaryLines: 0 };
  const lines: SkeletonLine[] = [];
  let start = 0;
  while (start < bytes.length) {
    const newline = bytes.indexOf(0x0a, start);
    const lineBytes = bytes.subarray(start, newline);
    start = newline + 1;
    stats.lines += 1;
    const text = lineBytes.toString("utf8");
    if (Buffer.byteLength(text, "utf8") !== lineBytes.length || !Buffer.from(text, "utf8").equals(lineBytes)) {
      stats.binaryLines += 1;
      lines.push([{ b64: lineBytes.toString("base64") }]);
      continue;
    }
    lines.push(encodeLine(text, internal, stats));
  }
  return { frame: { v: NATIVE_SKELETON_VERSION, from, to: from + bytes.length, sha256: sha256(bytes), lines }, stats };
}

/** The native bytes of `frame`, or undefined when a reference cannot be
 *  resolved or the result is not byte-identical to what was captured. */
export function rebuildSkeletonFrame(frame: SkeletonFrame, resolve: (key: string) => string | undefined): Buffer | undefined {
  const pieces: Buffer[] = [];
  const newline = Buffer.from("\n");
  for (const line of frame.lines) {
    if (typeof line === "string") pieces.push(Buffer.from(line, "utf8"));
    else if (line.length === 1 && typeof line[0] === "object" && "b64" in line[0]) pieces.push(Buffer.from(line[0].b64, "base64"));
    else {
      const text = rebuildParts(line, resolve);
      if (text === undefined) return undefined;
      pieces.push(Buffer.from(text, "utf8"));
    }
    pieces.push(newline);
  }
  const bytes = Buffer.concat(pieces);
  if (bytes.length !== frame.to - frame.from || sha256(bytes) !== frame.sha256) return undefined;
  return bytes;
}

/** Rebuilds a whole native file from frames that cover it from offset 0
 *  without gaps; undefined when any frame is missing or does not verify. */
export function rebuildNativeFile(frames: readonly SkeletonFrame[], resolve: (key: string) => string | undefined): Buffer | undefined {
  const pieces: Buffer[] = [];
  let offset = 0;
  for (const frame of frames) {
    if (frame.v !== NATIVE_SKELETON_VERSION || frame.from !== offset) return undefined;
    const bytes = rebuildSkeletonFrame(frame, resolve);
    if (!bytes) return undefined;
    pieces.push(bytes);
    offset = frame.to;
  }
  return Buffer.concat(pieces);
}

const RECORD_HEADER = 4;

/** One length-prefixed, Brotli-compressed record, for an append-only file. */
export function encodeSkeletonRecord(frame: SkeletonFrame): Buffer {
  const body = brotliCompressSync(Buffer.from(JSON.stringify(frame), "utf8"), {
    params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5, [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT },
  });
  const header = Buffer.alloc(RECORD_HEADER);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

const isFrame = (value: unknown): value is SkeletonFrame => {
  if (!value || typeof value !== "object") return false;
  const frame = value as Record<string, unknown>;
  return frame.v === NATIVE_SKELETON_VERSION && Number.isSafeInteger(frame.from) && Number.isSafeInteger(frame.to)
    && typeof frame.sha256 === "string" && Array.isArray(frame.lines);
};

/** Frames from an append-only record file. A torn final record (a crash
 *  mid-append) ends the read; `validBytes` is where the next append belongs. */
export function decodeSkeletonRecords(data: Uint8Array): { frames: SkeletonFrame[]; validBytes: number } {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const frames: SkeletonFrame[] = [];
  let offset = 0;
  while (offset + RECORD_HEADER <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const end = offset + RECORD_HEADER + length;
    if (end > bytes.length) break;
    let frame: unknown;
    try {
      frame = JSON.parse(brotliDecompressSync(bytes.subarray(offset + RECORD_HEADER, end)).toString("utf8"));
    } catch {
      break;
    }
    if (!isFrame(frame)) break;
    frames.push(frame);
    offset = end;
  }
  return { frames, validBytes: offset };
}

/** RFC 6901 token. */
const pointerToken = (token: string): string => token.replace(/~/g, "~0").replace(/\//g, "~1");
const unpointer = (token: string): string => token.replace(/~1/g, "/").replace(/~0/g, "~");

/** Every string of at least `minChars` in canonical events' data, keyed
 *  `<seq><JSON pointer>` (for example `412/output`). */
export function* skeletonRefSources(events: Iterable<{ readonly seq: number; readonly data: unknown }>, minChars = SKELETON_MIN_REF_CHARS): Generator<SkeletonRefSource> {
  const floor = Math.max(minChars, ANCHOR_CHARS);
  function* walk(value: unknown, pointer: string, seq: number, depth: number): Generator<SkeletonRefSource> {
    if (typeof value === "string") {
      if (value.length >= floor) yield { key: `${seq}${pointer}`, value };
      return;
    }
    if (depth > 8 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) yield* walk(value[index], `${pointer}/${index}`, seq, depth + 1);
      return;
    }
    for (const [key, child] of Object.entries(value)) yield* walk(child, `${pointer}/${pointerToken(key)}`, seq, depth + 1);
  }
  for (const event of events) yield* walk(event.data, "", event.seq, 0);
}

/** Resolves a `skeletonRefSources` key against event data looked up by seq. */
export function resolveSkeletonRef(key: string, eventData: (seq: number) => unknown): string | undefined {
  const slash = key.indexOf("/");
  const seq = Number(slash < 0 ? key : key.slice(0, slash));
  if (!Number.isSafeInteger(seq)) return undefined;
  let value = eventData(seq);
  if (slash >= 0) {
    for (const token of key.slice(slash + 1).split("/")) {
      if (!value || typeof value !== "object") return undefined;
      value = (value as Record<string, unknown>)[unpointer(token)];
    }
  }
  return typeof value === "string" ? value : undefined;
}
