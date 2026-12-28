export const WATCH_PACKAGE_ID = "watch";
export const WATCH_PATH = "/api/watch";
/** Every answer stays under this many bytes of JSON. */
export const ANSWER_MAX_BYTES = 48 * 1024;
export const JSON_BODY_MAX = 16 * 1024;
export const AUDIO_BODY_MAX = 2 * 1024 * 1024;
/** The route rule's ceiling (2.1 MiB); the handler itself refuses over 2 MiB. */
export const AUDIO_RULE_MAX = Math.floor(2.1 * 1024 * 1024);
/** The longest a request may be held open, so a proxy never cuts it first. */
export const WAIT_MAX_MS = 25_000;

/** One piece of a message, small enough for a wrist. `t` keeps inline Markdown
 *  (bold, code, links); an unknown `k` reads as a paragraph.
 *  `row`: a table or list-of-things entry, `c` its further fields.
 *  `skip`: something the watch does not draw; `t` names what it is
 *  (`image`, `diagram`, `page`, `chart`, `file`), `c[0]` its caption. */
export interface WatchBlock {
  k: "p" | "h" | "li" | "q" | "code" | "row" | "hr" | "skip";
  t: string;
  /** List depth, from 1. */
  d?: number;
  /** The number of a numbered item. */
  n?: number;
  /** A task item or a step that is done / not done. */
  done?: boolean;
  /** The language of a code block. */
  lang?: string;
  c?: string[];
}

export interface WatchMessage {
  /** Stable while an answer grows and after it is finished. */
  id?: string;
  seq: number;
  role: "user" | "assistant";
  /** Plain words (`v=2` gives an answer as `blocks` instead). */
  text?: string;
  blocks?: WatchBlock[];
  /** Cut short: the whole message is at `/chats/:id/messages/:seq`. */
  truncated?: true;
  at?: number;
  /** Still being written. */
  live?: true;
  /** A short remark on the way to the answer that follows. */
  aside?: true;
  /** How many files or pictures came with it. */
  files?: number;
}

export interface WatchQuestion {
  id: string;
  title?: string;
  text: string;
  kind: "single" | "multi" | "text";
  options?: Array<{ value: string; label: string; detail?: string }>;
  required: boolean;
  /** An answer in the person's own words is welcome too. */
  other?: true;
}

/** Why a request is answered on a bigger screen: it reaches somebody outside
 *  and must be read whole, it is too long for the wrist, it is a credential
 *  form, or it offers no single approval. */
export type WatchElsewhere = "outgoing" | "long" | "secret" | "scope";

export interface WatchRequest {
  id: string;
  title: string;
  /** What it is about, in one piece (the first watch app reads only this). */
  detail?: string;
  /** The first watch app's word: it may offer Allow. */
  answerable: boolean;
  kind: "permission" | "question" | "secret";
  /** The chat it is answered in. */
  chatId: string;
  at: number;
  risk?: "low" | "medium" | "high";
  /** Reason codes of a high risk (`@polyth/permissions`), for the app's words. */
  reasons?: string[];
  /** `tap`: Allow at once. `confirm`: Allow after a deliberate second step.
   *  Absent: `elsewhere` says why only Deny is offered. */
  allow?: "tap" | "confirm";
  elsewhere?: WatchElsewhere;
  /** Proof that the person saw exactly this; sent back with an approval. */
  seen?: string;
  questions?: WatchQuestion[];
}

export interface WatchChatRow {
  id: string;
  title: string;
  projectName?: string;
  state: "attention" | "working" | "error" | "idle";
  updatedAt: number;
  /** One plain line: what was said last, or what the chat came to. */
  preview?: string;
  /** Whether that line is the person's own. */
  mine?: true;
  unread?: number;
  pinned?: true;
  paused?: true;
  /** Since when the running turn works. */
  since?: number;
}

/** What an agent does this moment, as facts the app puts into words. */
export interface WatchActivity {
  kind: "starting" | "thinking" | "writing" | "tool";
  tool?: string;
  text?: string;
  since?: number;
}

/** A plain failure with the code the route maps to a status. */
export const watchError = (code: "not-found" | "invalid" | "conflict" | "unavailable", message: string = code): Error =>
  Object.assign(new Error(message), { code });

export const cut = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
};

/** `cut` that says so. */
export const clip = (text: string, max: number): string => {
  const short = cut(text, max - 1);
  return short === text || cut(text, max) === text ? text : `${short.trimEnd()}…`;
};
