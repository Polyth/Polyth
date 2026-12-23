// What one run changed in a file, shown on the file as it is now: the lines it
// wrote, and the file cut into pieces that were or were not touched.
import type { JsonObject } from "@polyth/contracts";
import { toolEditFragments, type EditFragment } from "@polyth/git/edit-fragments";
import { sessionFetch, type ScheduleRunDto } from "@polyth/session/web-api";

interface EditCall {
  seq: number;
  time: number;
  input?: JsonObject;
  metadata?: JsonObject;
}
interface EditSource {
  sessionId: string;
  viewer: boolean;
  more?: boolean;
  cursor?: number;
  calls: EditCall[];
}

/** Pages of a chat's edits read for one run; a longer history shows no marks. */
const MAX_PAGES = 4;

const sameFile = (written: string, path: string): boolean => {
  const plain = written.replace(/\\/g, "/").replace(/^\.\//, "");
  return plain === path || plain.endsWith(`/${path}`);
};

/** What the run wrote into the file, oldest first; empty when nobody can say. */
export async function runEdits(projectId: string, run: ScheduleRunDto, path: string): Promise<EditFragment[]> {
  const { sessionId } = run;
  if (!sessionId) return [];
  const until = run.finishedAt ?? Number.POSITIVE_INFINITY;
  const calls: EditCall[] = [];
  let cursor = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const query = new URLSearchParams({ projectId, sessionId, ...(cursor ? { cursors: `${sessionId}:${cursor}` } : {}) });
    const { sources = [] } = await sessionFetch<{ sources?: EditSource[] }>(`/api/files/session-edits?${query}`);
    const own = sources.find((source) => source.viewer && source.sessionId === sessionId);
    calls.push(...(own?.calls ?? []));
    if (!own?.more || !own.cursor || own.cursor === cursor || (own.calls.at(-1)?.time ?? 0) > until) break;
    cursor = own.cursor;
  }
  return calls
    .filter(({ time }) => time >= run.startedAt && time <= until)
    .sort((left, right) => left.seq - right.seq)
    .flatMap(({ input, metadata }) => toolEditFragments(input ?? {}, metadata))
    .filter((file) => sameFile(file.path, path))
    .flatMap((file) => file.fragments);
}

const plainEnds = (text: string): string => text.replace(/\r\n?/g, "\n");

/** Numbers (from 0) of the lines the edits left in the text as it is now. A
 *  file written whole has none: everything in it would be marked. */
export function changedLines(content: string, edits: readonly EditFragment[]): Set<number> {
  const text = plainEnds(content);
  const lines = text.split("\n");
  const changed = new Set<number>();
  for (const edit of edits) {
    const words = plainEnds(edit.text);
    if (!words.trim()) continue;
    const written = words.split("\n");
    const offsets = edit.written ?? written.map((_, index) => index);
    const at = text.indexOf(words);
    if (at >= 0) {
      const first = text.slice(0, at).split("\n").length - 1;
      for (const offset of offsets) if (written[offset]?.trim()) changed.add(first + offset);
      continue;
    }
    // Something in it was changed again since: what is left of it stands line by line.
    const kept = new Set(offsets.map((offset) => written[offset]?.trim() ?? "").filter((line) => line.length > 3));
    lines.forEach((line, index) => { if (kept.has(line.trim())) changed.add(index); });
  }
  const spoken = lines.filter((line) => line.trim()).length;
  return changed.size >= spoken ? new Set() : changed;
}

export interface FilePiece {
  /** Number of its first line in the file. */
  from: number;
  text: string;
  changed: boolean;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const ITEM = /^\s{0,3}(?:[-*+]|\d{1,9}[.)])\s/;

/** Where a Markdown text may be cut without changing how it reads: between
 *  paragraphs and between the items of a list, never inside a fence. */
function markdownBlocks(lines: readonly string[]): number[] {
  const starts: number[] = [];
  let fence = "";
  let blank = true;
  lines.forEach((line, index) => {
    const mark = line.match(FENCE)?.[1];
    if (!fence && (blank || ITEM.test(line)) && line.trim() && !/^\s{4,}/.test(line)) starts.push(index);
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length && line.trim() === mark) fence = "";
    blank = !fence && !line.trim();
  });
  if (starts[0] !== 0) starts.unshift(0);
  return starts;
}

/** Most lines shown at once; the rest is in the file itself. */
const SHOWN_LINES = 240;
/** Lines of what stands before the first change in a long file. */
const LEAD_LINES = 6;

/** The file as pieces to draw one after another: touched and untouched ones in turn. */
export function filePieces(content: string, changed: ReadonlySet<number>, markdown: boolean): { pieces: FilePiece[]; cut: boolean } {
  const lines = plainEnds(content).replace(/\n$/, "").split("\n");
  const starts = markdown ? markdownBlocks(lines) : lines.map((_, index) => index);
  const first = changed.size ? Math.min(...changed) : 0;
  const lead = lines.length > SHOWN_LINES ? Math.max(0, first - LEAD_LINES) : 0;
  const pieces: FilePiece[] = [];
  let shown = 0;
  let cut = false;
  starts.forEach((from, index) => {
    const to = starts[index + 1] ?? lines.length;
    if (to <= lead || shown >= SHOWN_LINES) { cut = true; return; }
    // One block may be a page of its own.
    const end = Math.min(to, from + SHOWN_LINES);
    if (end < to) cut = true;
    shown += end - from;
    let touched = false;
    for (let line = from; line < end; line += 1) touched ||= changed.has(line);
    const text = lines.slice(from, end).join("\n");
    const last = pieces.at(-1);
    if (last && last.changed === touched) last.text += `\n${text}`;
    else pieces.push({ from, text, changed: touched });
  });
  return { pieces, cut };
}
