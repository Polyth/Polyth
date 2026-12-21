// Chat mentions in the composer: the person sees `@Title`, the message carries
// the `[@Title](polyth://session/<id>)` token. The draft keeps a small list of
// `{ label, sessionId }` next to its text (drafts.ts), so a reload keeps the
// link; a label edited away simply sends as plain text.
//
// A folder dropped on the composer, and a file or folder path pasted into it
// that the host has, ride the same list as `{ label, path }`: the field shows
// `@Name`, drawn as a folder or file mark, and the message carries the
// absolute path for the agent.
//
// A project or a chat folder dropped from the navigator (or its link pasted)
// rides it too, as `{ label, place, projectId, folderId? }`: the field shows
// `@Name` with a project or folder mark, the message carries its
// `[@Name](polyth://project|folder/…)` token, and the server tells the agent
// what it is (`mentionedPlacesBlock`).
import { folderMentionToken, placeReferences, projectMentionToken, sessionMentionToken } from "@polyth/contracts";

export type ChatMentionRef =
  | { label: string; sessionId: string; path?: undefined; kind?: undefined; place?: undefined; projectId?: undefined; folderId?: undefined }
  | { label: string; path: string; sessionId?: undefined; kind?: "file"; place?: undefined; projectId?: undefined; folderId?: undefined }
  | { label: string; place: "project"; projectId: string; folderId?: undefined; sessionId?: undefined; path?: undefined; kind?: undefined }
  | { label: string; place: "folder"; projectId: string; folderId: string; sessionId?: undefined; path?: undefined; kind?: undefined };

/** A project or folder ref. */
export type PlaceMentionRef = Extract<ChatMentionRef, { place: string }>;

/** Longest folder path a draft keeps (PATH_MAX on Linux). */
const MAX_FOLDER_PATH = 4096;

export const MAX_DRAFT_CHAT_MENTIONS = 32;

const TOKEN = /\[@([^\]\n]{0,80})\]\(polyth:\/\/session\/([^)\s]{1,128})\)/g;
const LABEL_IN_TOKEN = /^\[@([^\]\n]*)\]\(/;

/** The label a token will carry for this title (the token's own sanitizing). */
export function chatMentionLabel(sessionId: string, title: string): string {
  return LABEL_IN_TOKEN.exec(sessionMentionToken(sessionId, title))?.[1] ?? "chat";
}

/** What the composer inserts for a picked chat, and the ref to remember. */
export function chatMentionInsert(sessionId: string, title: string): { text: string; ref: ChatMentionRef } {
  const label = chatMentionLabel(sessionId, title);
  return { text: `@${label} `, ref: { label, sessionId } };
}

/** How a folder path reads in the sent text: quoted when it holds whitespace. */
export function folderPathText(path: string): string {
  return /\s/.test(path) ? `"${path}"` : path;
}

/** The label a place token will carry for this name (the token's own sanitizing). */
function placeMentionLabel(place: "project" | "folder", name: string): string {
  const token = place === "project" ? projectMentionToken("x", name) : folderMentionToken("x", "x", name);
  return LABEL_IN_TOKEN.exec(token)?.[1] ?? place;
}

/** What the composer inserts for a dropped project or chat folder, and the
 *  ref to remember. */
export function placeMentionInsert(
  target: { place: "project"; projectId: string } | { place: "folder"; projectId: string; folderId: string },
  name: string,
): { text: string; ref: PlaceMentionRef } {
  const label = placeMentionLabel(target.place, name);
  return {
    text: `@${label} `,
    ref: target.place === "project"
      ? { label, place: "project", projectId: target.projectId }
      : { label, place: "folder", projectId: target.projectId, folderId: target.folderId },
  };
}

/** What the composer inserts for a dropped folder (or a pasted file, with
 *  `kind: "file"`), and the ref to remember: its own name, with the
 *  characters a label cannot hold dropped. */
export function folderMentionInsert(path: string, kind?: "file"): { text: string; ref: ChatMentionRef } {
  const name = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  const label = name.replace(/[\]\[\n\r\t]/g, "").trim().slice(0, 80) || (kind ?? "folder");
  return { text: `@${label} `, ref: kind ? { label, path, kind } : { label, path } };
}

/** The host path a paste is, and nothing else: one line, absolute or `~/`,
 *  optionally in quotes (Finder's and terminals' "copy path" forms). A
 *  sentence or several paths pastes as written. */
export function pastedHostPath(pasted: string): string | null {
  let path = pasted.trim();
  const quoted = /^(["'])(.*)\1$/s.exec(path);
  if (quoted) path = quoted[2]!;
  if (!path || path.length > MAX_FOLDER_PATH || /[\n\r"]/.test(path)) return null;
  // A first segment that names something: `//x` and a bare `~/` are not paths.
  if (!/^(?:\/[^/\s]|~\/[^/\s])/.test(path)) return null;
  // `/name` alone is a command being pasted; a path holds a second segment.
  return path.startsWith("~/") || path.indexOf("/", 1) > 0 ? path : null;
}

const wordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char);

/** Start indexes of `@label` that stand alone: not inside a token (`[@…]`),
 *  not glued to a word on either side. */
function occurrences(text: string, label: string): number[] {
  const needle = `@${label}`;
  const found: number[] = [];
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    const before = text[at - 1];
    const after = text[at + needle.length];
    if (before === "[" || wordChar(before) || after === "]" || wordChar(after)) continue;
    found.push(at);
  }
  return found;
}

/** One `@label` of a draft that stands for a chat: `[start, end)` in the text. */
interface ChatMentionSpan {
  start: number;
  end: number;
  ref: ChatMentionRef;
}

/** Where each ref's `@label` stands: the first not-yet-used occurrence per
 *  ref, in ref order, returned in text order. A ref whose label is gone has no
 *  span. The send rewrites exactly these, and the composer draws exactly these
 *  as mentions. */
export function chatMentionSpans(text: string, refs: readonly ChatMentionRef[]): ChatMentionSpan[] {
  if (refs.length === 0 || !text.includes("@")) return [];
  const used: ChatMentionSpan[] = [];
  for (const ref of refs) {
    const length = ref.label.length + 1;
    const start = occurrences(text, ref.label).find((at) => !used.some((u) => at < u.end && at + length > u.start));
    if (start === undefined) continue;
    used.push({ start, end: start + length, ref });
  }
  return used.sort((a, b) => a.start - b.start);
}

/** A mention is one object in the field: these keys act on the whole pill. */
export type MentionKey = "Backspace" | "Delete" | "ArrowLeft" | "ArrowRight";

/** What a key does at the caret: remove the mention, or step the caret over it. */
export type MentionKeyEdit =
  | { kind: "delete"; from: number; to: number }
  | { kind: "move"; caret: number };

const spaceBetween = (char: string | undefined): boolean => char === " ";

/** The edit a Backspace/Delete/ArrowLeft/ArrowRight makes when the caret
 *  touches a mention: the whole `@label` goes at once, the arrows jump over it
 *  instead of walking its letters. A collapsed caret only; a selection deletes
 *  as usual. Deleting a mention between two spaces also takes one of them, so
 *  the sentence does not close up around a double space. */
export function mentionKeyEdit(
  text: string,
  spans: ReadonlyArray<{ start: number; end: number }>,
  selection: { start: number; end: number },
  key: MentionKey,
): MentionKeyEdit | null {
  if (selection.start !== selection.end) return null;
  const caret = selection.start;
  for (const span of spans) {
    if (span.end <= span.start) continue;
    if (key === "Backspace") {
      if (caret > span.start && caret <= span.end) {
        const to = spaceBetween(text[span.start - 1]) && spaceBetween(text[span.end]) ? span.end + 1 : span.end;
        return { kind: "delete", from: span.start, to };
      }
    } else if (key === "Delete") {
      if (caret >= span.start && caret < span.end) {
        const to = spaceBetween(text[span.start - 1]) && spaceBetween(text[span.end]) ? span.end + 1 : span.end;
        return { kind: "delete", from: span.start, to };
      }
    } else if (key === "ArrowLeft") {
      if (caret > span.start && caret <= span.end) return { kind: "move", caret: span.start };
    } else if (caret >= span.start && caret < span.end) {
      return { kind: "move", caret: span.end };
    }
  }
  return null;
}

/** The same for a draft's linked mentions, with the spans the field draws. */
export function chatMentionKeyEdit(
  text: string,
  refs: readonly ChatMentionRef[],
  selection: { start: number; end: number },
  key: MentionKey,
): MentionKeyEdit | null {
  return mentionKeyEdit(text, chatMentionSpans(text, refs), selection, key);
}

/** Rewrites the first not-yet-used `@label` of each ref into its token, in
 *  ref order. A ref whose label is gone is dropped: plain text, no link. */
export function expandChatMentions(text: string, refs: readonly ChatMentionRef[]): string {
  const spans = chatMentionSpans(text, refs);
  let out = text;
  for (let index = spans.length - 1; index >= 0; index -= 1) {
    const span = spans[index]!;
    const ref = span.ref;
    const wire = ref.path !== undefined ? folderPathText(ref.path)
      : ref.place === "project" ? projectMentionToken(ref.projectId, ref.label)
        : ref.place === "folder" ? folderMentionToken(ref.projectId, ref.folderId, ref.label)
          : sessionMentionToken(ref.sessionId, ref.label);
    out = out.slice(0, span.start) + wire + out.slice(span.end);
  }
  return out;
}

/** The other way, for recalled prompts and old drafts: tokens become `@label`
 *  and come back as refs, so a resend produces the same tokens. */
export function collapseChatMentions(text: string): { text: string; refs: ChatMentionRef[] } {
  const refs: ChatMentionRef[] = [];
  const chats = text.replace(TOKEN, (_match, label: string, sessionId: string) => {
    refs.push({ label, sessionId });
    return `@${label}`;
  });
  // Project and folder tokens, from the end so earlier ranges stay put.
  let shown = chats;
  const places: ChatMentionRef[] = [];
  for (const ref of placeReferences(chats).filter((candidate) => candidate.token).reverse()) {
    const label = LABEL_IN_TOKEN.exec(chats.slice(ref.from, ref.to))?.[1] ?? "";
    places.unshift(ref.kind === "project"
      ? { label, place: "project", projectId: ref.projectId }
      : { label, place: "folder", projectId: ref.projectId, folderId: ref.folderId });
    shown = `${shown.slice(0, ref.from)}@${label}${shown.slice(ref.to)}`;
  }
  return { text: shown, refs: [...refs, ...places] };
}

/** Refs still backed by an `@label` in the text (one occurrence each). */
export function liveChatMentions(text: string, refs: readonly ChatMentionRef[]): ChatMentionRef[] {
  const counts = new Map<string, number>();
  return refs.filter((ref) => {
    const seen = counts.get(ref.label) ?? 0;
    const keep = occurrences(text, ref.label).length > seen;
    if (keep) counts.set(ref.label, seen + 1);
    return keep;
  });
}

/** Adds refs, keeping the newest `MAX_DRAFT_CHAT_MENTIONS`. */
export function mergeChatMentions(current: readonly ChatMentionRef[], added: readonly ChatMentionRef[]): ChatMentionRef[] {
  return [...current, ...added].slice(-MAX_DRAFT_CHAT_MENTIONS);
}

const PLACE_ID = /^[A-Za-z0-9_-]{1,80}$/;

export function isChatMentionRef(value: unknown): value is ChatMentionRef {
  const ref = value as { label?: unknown; sessionId?: unknown; path?: unknown; kind?: unknown; place?: unknown; projectId?: unknown; folderId?: unknown } | null;
  if (!ref || typeof ref.label !== "string" || ref.label.length > 120) return false;
  if (ref.place !== undefined) {
    if (ref.sessionId !== undefined || ref.path !== undefined || ref.kind !== undefined) return false;
    if (typeof ref.projectId !== "string" || !PLACE_ID.test(ref.projectId)) return false;
    if (ref.place === "project") return ref.folderId === undefined;
    return ref.place === "folder" && typeof ref.folderId === "string" && PLACE_ID.test(ref.folderId);
  }
  if (typeof ref.path === "string") {
    return ref.sessionId === undefined && (ref.kind === undefined || ref.kind === "file") && ref.path.length > 0 && ref.path.length <= MAX_FOLDER_PATH && !/[\n\r"]/.test(ref.path);
  }
  return typeof ref.sessionId === "string" && ref.sessionId.length > 0 && ref.sessionId.length <= 128
    && !/[\s)]/.test(ref.sessionId);
}

/** Whether two refs name the same chat, file or folder under the same label. */
export function sameChatMentionRef(a: ChatMentionRef, b: ChatMentionRef): boolean {
  return a.label === b.label && a.sessionId === b.sessionId && a.path === b.path && a.kind === b.kind
    && a.place === b.place && a.projectId === b.projectId && a.folderId === b.folderId;
}
