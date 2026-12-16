// A pasted chat id becomes a chat mention. "Copy session ID" gives a bare UUID;
// pasted into another chat's composer it should read as that chat, not as 36
// characters of noise. The composer shows `@Title` (chatMentionDraft.ts), so a
// pasted id ends up exactly like a chat picked from the `@` list.
//
// Only a paste that IS references is rewritten: chat ids, `polyth://session/…`
// links, mention tokens and this app's chat addresses — the browser's
// `/p/<project>/s/<chat>` or `?session=<chat>` (any host, any base path) and the
// `polyth://open/…` link the same chat opens with — separated by spaces, commas
// or line breaks. A sentence, a log or code that merely contains an id
// is pasted as written; the server still tells the agent about the chats such
// a message names, and the timeline still draws them (docs/dev/ui.md
// "Mentioning a chat").
//
// A chat row dragged from the navigator onto the composer is the same paste
// without the clipboard (`droppedChatInsert`).
import { sessionReferences } from "@polyth/contracts";
import { chatMentionLabel, type ChatMentionRef } from "./chatMentionDraft.ts";
import { composerMode, fencedSpans } from "./language.ts";

/** A chat the composer may link a pasted id to. */
export interface PasteChat {
  sessionId: string;
  title: string;
}

/** One reference of a text: the chat id it names and the range that names it. */
interface DraftChatReference {
  id: string;
  from: number;
  to: number;
}

const MAX_PASTED_REFERENCES = 8;
const MAX_REFERENCE_PASTE = 4096;
const ONLY_SEPARATORS = /^[\s,;]*$/;
const URL_TAIL = /[.,;:!?)\]}>"'\u00bb\u201d\u2019]+$/;

const space = (char: string | undefined): boolean => char === undefined || /\s/.test(char);

/** The run of non-space characters around `[from, to)`. */
function wordAround(text: string, from: number, to: number): { start: number; end: number } {
  let start = from;
  while (start > 0 && !space(text[start - 1])) start -= 1;
  let end = to;
  while (end < text.length && !space(text[end])) end += 1;
  return { start, end };
}

/** An address that can name a chat: a web address of this app (on any host
 *  and under any base path), or one of the scheme links the same chat opens
 *  with (`polyth://open/p/…/s/…`, `polyth://open?session=…`). */
const ADDRESS = /^[a-z][a-z0-9+.-]*:\/\//i;
const CHAT_IN_PATH = /(?:^|\/)p\/[^/]+\/s\/([^/]+)\/?$/;

function chatOfAddress(word: string): string | undefined {
  if (!ADDRESS.test(word)) return undefined;
  let url: URL;
  try {
    url = new URL(word);
  } catch {
    return undefined;
  }
  const named = url.searchParams.get("session");
  if (named) return named;
  const match = CHAT_IN_PATH.exec(url.pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]!);
  } catch {
    return undefined;
  }
}

/** Every chat a text names in a way a person reads as one thing: a mention
 *  token, a link or id that stands alone, or a whole chat address. An id buried
 *  in a path, a query or a quoted string is not one of them. */
export function draftChatReferences(text: string, limit = 64): DraftChatReference[] {
  const out: DraftChatReference[] = [];
  let taken = 0;
  for (const ref of sessionReferences(text)) {
    if (ref.from < taken) continue; // inside an address already taken
    if (out.length >= limit) break;
    if (ref.kind === "mention" || ref.standalone) {
      out.push({ id: ref.id, from: ref.from, to: ref.to });
      taken = ref.to;
      continue;
    }
    const word = wordAround(text, ref.from, ref.to);
    const address = text.slice(word.start, word.end).replace(URL_TAIL, "");
    const id = chatOfAddress(address);
    // The address may hold the project's id too; only the chat's own counts.
    if (!id || word.start < taken) continue;
    out.push({ id: id.toLowerCase() === ref.id ? ref.id : id, from: word.start, to: word.start + address.length });
    taken = word.start + address.length;
  }
  return out;
}

/** The references of a pasted text when the text is nothing else, or null for
 *  anything that reads as a document and is pasted as written. */
export function pastedChatReferences(pasted: string): DraftChatReference[] | null {
  if (!pasted || pasted.length > MAX_REFERENCE_PASTE) return null;
  const refs = draftChatReferences(pasted, MAX_PASTED_REFERENCES + 1);
  if (refs.length === 0 || refs.length > MAX_PASTED_REFERENCES) return null;
  let at = 0;
  for (const ref of refs) {
    if (!ONLY_SEPARATORS.test(pasted.slice(at, ref.from))) return null;
    at = ref.to;
  }
  return ONLY_SEPARATORS.test(pasted.slice(at)) ? refs : null;
}

/** Whether `start` of a draft is outside a shell command, a code fence and
 *  inline code. */
function outsideCode(draft: string, start: number): boolean {
  if (composerMode(draft) === "shell") return false;
  if (fencedSpans(draft).some((span) => start > span.from && start < span.to)) return false;
  const lineStart = draft.lastIndexOf("\n", start - 1) + 1;
  return (draft.slice(lineStart, start).split("`").length - 1) % 2 === 0;
}

/** Whether a reference pasted over `[start, end)` of a draft lands in prose: not
 *  in a shell command, a code fence or inline code, and not glued to the
 *  characters of a path, a query or a quoted string (where an id is an
 *  argument, to be kept as typed). */
export function pasteLandsInProse(draft: string, start: number, end: number): boolean {
  if (!outsideCode(draft, start)) return false;
  const before = draft[start - 1];
  const after = draft[end];
  return (space(before) || before === "(") && (space(after) || ")].,;:!?".includes(after!));
}

interface DroppedChat {
  text: string;
  /** The mention to remember, when `text` is one. */
  ref?: ChatMentionRef;
  /** Whether it landed outside code, where a confirmed id may still be
   *  swapped for its mention. */
  prose: boolean;
}

/** What a chat row dropped on the composer writes over `[start, end)`: the
 *  chat's `@Title` when `chat` (the lookup a paste uses) allows it and the drop
 *  lands outside code, else the chat's id, as a paste of "Copy session ID"
 *  would leave it. Unlike a paste it is never glued to the word before it: a
 *  space keeps it a word of its own (an opening parenthesis may stay), and one
 *  follows it unless a space or closing punctuation already does, so the next
 *  word does not glue to it. */
export function droppedChatInsert(
  draft: string,
  start: number,
  end: number,
  sessionId: string,
  chat: PasteChat | undefined,
): DroppedChat {
  const before = draft[start - 1];
  const lead = start > 0 && !space(before) && before !== "(" ? " " : "";
  const trail = /^(?:[^\S\n]|[)\].,;:!?])$/.test(draft[end] ?? "") ? "" : " ";
  const prose = outsideCode(draft, start);
  if (!prose || !chat) return { text: `${lead}${sessionId}${trail}`, prose };
  const label = chatMentionLabel(chat.sessionId, chat.title);
  return { text: `${lead}@${label}${trail}`, ref: { label, sessionId: chat.sessionId }, prose };
}

interface LinkedChats {
  text: string;
  /** The mentions written, in text order. */
  refs: ChatMentionRef[];
  /** Ids `lookup` did not know, left as written. */
  unresolved: string[];
  /** Where a caret of the old text stands in the new one. */
  caret(position: number): number;
}

/** Writes `@Title` over every reference `lookup` knows and reports the refs
 *  the draft must remember for them. A label that would be glued to a letter
 *  gets a space, so the send still finds it. */
export function linkChatReferences(
  text: string,
  refs: readonly DraftChatReference[],
  lookup: (id: string) => PasteChat | undefined,
): LinkedChats {
  const written: ChatMentionRef[] = [];
  const unresolved: string[] = [];
  const edits: Array<{ from: number; to: number; length: number }> = [];
  let out = "";
  let at = 0;
  const wordChar = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}_]/u.test(char);
  for (const ref of refs) {
    const chat = lookup(ref.id);
    if (!chat) {
      if (!unresolved.includes(ref.id)) unresolved.push(ref.id);
      continue;
    }
    const label = chatMentionLabel(chat.sessionId, chat.title);
    const lead = wordChar(text[ref.from - 1]) || text[ref.from - 1] === "[" ? " " : "";
    // A mention always leaves room for the next word: after it at the end of
    // the text, before a letter, and kept apart from a closing bracket.
    const trail = wordChar(text[ref.to]) || text[ref.to] === "]" || text[ref.to] === undefined ? " " : "";
    const mention = `${lead}@${label}${trail}`;
    out += text.slice(at, ref.from) + mention;
    edits.push({ from: ref.from, to: ref.to, length: mention.length });
    written.push({ label, sessionId: chat.sessionId });
    at = ref.to;
  }
  out += text.slice(at);
  return {
    text: out,
    refs: written,
    unresolved,
    caret(position) {
      let shift = 0;
      for (const edit of edits) {
        if (position >= edit.to) shift += edit.length - (edit.to - edit.from);
        else if (position > edit.from) return edit.from + shift + edit.length;
        else break;
      }
      return position + shift;
    },
  };
}

/** References of a draft that may be swapped for a mention after the fact (an
 *  id whose chat the server confirmed a moment after the paste): the ids
 *  wanted, standing in prose, outside code. */
export function swappableChatReferences(draft: string, wanted: ReadonlySet<string>): DraftChatReference[] {
  if (wanted.size === 0 || composerMode(draft) === "shell") return [];
  const fences = fencedSpans(draft);
  return draftChatReferences(draft).filter((ref) => {
    if (!wanted.has(ref.id)) return false;
    // A mention token already is the link.
    if (draft.startsWith("[@", ref.from)) return false;
    return !fences.some((span) => ref.from >= span.from && ref.from < span.to);
  });
}
