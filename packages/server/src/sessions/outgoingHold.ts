// Ten seconds in which anything that leaves a matter can still be taken back.
// There is no outbox: the tool call already stands still in memory behind its
// permission card, so the hold is a delayed approval of that very call. A
// restart loses the call and with it the approval; then nothing is sent.
// The state machine itself lives in sessions.ts, under the session lock.
import type { JsonObject, JsonValue, OutgoingAbout, OutgoingEffect, SessionEvent, SessionProjection } from "@polyth/contracts";
import { isMatterPurpose } from "@polyth/contracts/standing";
import { redactPreviewText } from "../permissionPreview.ts";
import { MORE_TOOLS_NAME } from "../contextSources.ts";
import { polythAgentToolName } from "./runtimeEvents.ts";

export const OUTGOING_HOLD_MS = 10_000;
/** A release this late (a suspended host, a long-held session lock) is no
 *  longer what the person pressed: the request goes back to open. */
export const OUTGOING_LATE_MS = 30_000;
export const OUTGOING_INPUT_MAX_BYTES = 256 * 1024;
/** How long the tool may take to say what its call is about. */
export const OUTGOING_ABOUT_MS = 5_000;

/** Test seam: the hold's own clock. */
export interface HoldClock {
  now(): number;
  /** Runs once after `ms`; the returned function calls it off. */
  after(ms: number, run: () => void): () => void;
}
export const systemHoldClock: HoldClock = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

/** One press of `once`, until it is taken back or let go. */
export interface OutgoingHold {
  /** Server clock; null while it stands still. */
  until: number | null;
  /** The turn whose call it is, when known. */
  turnId?: string;
  /** Set without waiting for the session lock, so a take-back pressed before
   *  the release committed always wins. */
  takenBack?: true;
  /** The release has committed: only its outcome can be told now. */
  releasing?: true;
  disarm?: () => void;
}
export interface OutgoingCall {
  undo: OutgoingEffect["undo"];
  tool: string;
  /** Redacted and bounded; kept in memory only. */
  shown: { input: JsonObject; truncated?: true };
  /** Asks the tool what this call is about, when it can say. */
  read?: AboutReader;
  /** The one answer every reader gets; never rejects. */
  about?: Promise<AboutAnswer>;
  /** The mark last shown. It outlives a dropped `about`, so that a call that
   *  changed cannot leave before its new content has been read. */
  mark?: string;
  hold?: OutgoingHold;
}
export type AboutReader = (signal: AbortSignal) => Promise<OutgoingAbout>;
/** `mark` is the tool's own, for comparing; `shown` is what a person sees. */
export type AboutAnswer = { shown: OutgoingAbout; mark?: string } | { failed: true };

/** Is this session a matter, or was it started from one (a subagent, a fork)? */
export async function withinMatter(
  projection: (sessionId: string) => Promise<SessionProjection | undefined | null>,
  sessionId: string | undefined,
): Promise<boolean> {
  const seen = new Set<string>();
  for (let id = sessionId; id; ) {
    // An endless chain cannot be shown to be ordinary.
    if (seen.has(id) || seen.size >= 64) return true;
    seen.add(id);
    const row = await projection(id);
    if (isMatterPurpose(row?.purpose)) return true;
    id = row?.parentId;
  }
  return false;
}

/** What the log says the request is; written by the server only. */
export const outgoingOf = (request: Pick<SessionEvent, "data"> | undefined): OutgoingEffect | undefined => {
  const value = request?.data.outgoing;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return { undo: (value as { undo?: unknown }).undo === "later" ? "later" : "none" };
};

const SENSITIVE_KEYS = /token|secret|password|credential|apikey|api_key|auth/i;
const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? "");

/** The whole input as a person may see it: secrets redacted as in the
 *  preview, at most OUTGOING_INPUT_MAX_BYTES. */
export function shownInput(input: JsonObject, redact: (text: string) => string = (text) => text): OutgoingCall["shown"] {
  const clean = (value: JsonValue, limit: number): JsonValue => {
    if (typeof value === "string") {
      const text = redactPreviewText(redact(value));
      return text.length > limit ? `${text.slice(0, limit)}…` : text;
    }
    if (Array.isArray(value)) return value.map((item) => clean(item, limit));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) =>
      [key, SENSITIVE_KEYS.test(key) ? "[redacted]" : clean(item as JsonValue, limit)]));
  };
  const whole = clean(input, Number.POSITIVE_INFINITY) as JsonObject;
  if (bytes(whole) <= OUTGOING_INPUT_MAX_BYTES) return { input: whole };
  for (let limit = OUTGOING_INPUT_MAX_BYTES / 4; limit >= 16; limit = Math.floor(limit / 4)) {
    const cut = clean(input, limit) as JsonObject;
    if (bytes(cut) <= OUTGOING_INPUT_MAX_BYTES) return { input: cut, truncated: true };
  }
  return { input: {}, truncated: true };
}

const LINE_CHARS = 1_000;
const LIST_ITEMS = 200;
const ACCESS_NAMES = 10;
// Control characters, and the marks that turn the reading direction around.
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/** Only the known facts, as bounded plain text; other people wrote them. */
function plainAbout(raw: OutgoingAbout): OutgoingAbout {
  let more = raw.more === true;
  const line = (value: unknown): string | undefined => {
    if (typeof value !== "string") return undefined;
    const text = value.replace(/[\s\u0085]+/g, " ").replace(UNSEEN, "").trim();
    if (text.length <= LINE_CHARS) return text;
    more = true;
    return `${text.slice(0, LINE_CHARS)}…`;
  };
  const lines = (value: unknown, max = LIST_ITEMS): string[] | undefined => {
    if (!Array.isArray(value)) return undefined;
    if (value.length > max) more = true;
    return value.slice(0, max).map(line).filter((item): item is string => Boolean(item));
  };
  const count = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
  const known = <T extends object>(value: T): T =>
    Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
  const { file, event, access } = raw;
  const about = known<OutgoingAbout>({
    to: lines(raw.to),
    cc: lines(raw.cc),
    bcc: lines(raw.bcc),
    subject: line(raw.subject),
    text: typeof raw.text === "string" ? raw.text.replace(/\r\n?/g, "\n").replace(UNSEEN, "") : undefined,
    files: lines(raw.files),
    file: file && known({
      name: line(file.name) ?? "", kind: line(file.kind), folder: line(file.folder), owner: line(file.owner), into: line(file.into),
    }),
    event: event && known({
      title: line(event.title) ?? "", start: line(event.start) ?? "", end: line(event.end) ?? "", where: line(event.where),
      guests: lines(event.guests) ?? [], told: count(event.told),
      repeats: event.repeats === "series" || event.repeats === "occurrence" ? event.repeats : undefined,
    }),
    // The count tells how many there are, so ten names are not a cut.
    access: access && known({
      count: count(access.count) ?? 0,
      names: lines(access.names?.slice(0, ACCESS_NAMES)) ?? [],
      anyone: access.anyone ? true as const : undefined,
    }),
    mark: line(raw.mark),
  });
  return more ? { ...about, more: true } : about;
}

/** Asks the tool once, for at most OUTGOING_ABOUT_MS. Never throws: a slow
 *  or failed read is an answer of its own. */
export async function readAbout(
  read: AboutReader,
  clock: HoldClock,
  redact?: (text: string) => string,
): Promise<AboutAnswer> {
  const abort = new AbortController();
  let disarm: (() => void) | undefined;
  try {
    const raw = await Promise.race([
      read(abort.signal),
      new Promise<never>((_resolve, reject) => {
        disarm = clock.after(OUTGOING_ABOUT_MS, () => {
          abort.abort();
          reject(new Error("timed out"));
        });
      }),
    ]);
    const { input, truncated } = shownInput(plainAbout(raw) as unknown as JsonObject, redact);
    return {
      shown: { ...input as OutgoingAbout, ...(truncated ? { more: true as const } : {}) },
      ...(typeof raw.mark === "string" && raw.mark ? { mark: raw.mark } : {}),
    };
  } catch {
    // The reason may quote somebody's mail, so it is not told or logged.
    return { failed: true };
  } finally {
    disarm?.();
  }
}

/** Was a call of this running tool let out in the open turn, with no end of
 *  one seen since? Then stopping it does not mean it did not happen. */
export function letOutUnseen(events: readonly SessionEvent[], tool: string): boolean {
  const name = polythAgentToolName(tool);
  const asked = new Map<unknown, unknown>();
  const unseen = new Set<unknown>();
  for (const event of events) {
    if (event.type === "turn/started") {
      asked.clear();
      unseen.clear();
    } else if (event.type === "permission/requested" && outgoingOf(event) && typeof event.data.sourceSessionId !== "string") {
      asked.set(event.data.requestId, event.data.tool);
    } else if (event.type === "permission/resolved" && event.data.reply === "once" && asked.has(event.data.requestId)) {
      unseen.add(asked.get(event.data.requestId));
    } else if ((event.type === "tool/result" || event.type === "tool/error") && typeof event.data.tool === "string") {
      const ended = polythAgentToolName(event.data.tool);
      if (ended === MORE_TOOLS_NAME) unseen.clear();
      else unseen.delete(ended);
    }
  }
  // A rarely used tool runs under the stand-in's name.
  return unseen.has(name) || (name === MORE_TOOLS_NAME && unseen.size > 0);
}
export const LET_OUT_UNSEEN = "It had already been let out, and its result was not seen: whether it took effect is unknown. Check before doing it again.";
