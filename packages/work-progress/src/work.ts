// The work a chat delegates, as a person would tell it: who is at it, what came
// of it, what the person decided on the way and what it cost. Facts read from
// the chats themselves; no model is asked. Browser-safe.
import { liveBackgroundWork, type QuestionItem, type SessionEvent, type SessionProjection, type SessionStatus } from "@polyth/contracts";
import { firstSentence, resultLine } from "./result.ts";

export const WORK_PACKAGE_ID = "work-progress";
/** The page's id in the host; its resource is the main chat's id. */
export const WORK_PAGE_ID = "work-progress";
/** A limit is set in whole dollars. */
export const WORK_LIMIT_MAX = 100_000;

/** Where a helper stands. `apart`: it ended and its copy of the project is not
 *  merged yet. `dropped`: what it changed was thrown away. */
export type HelperState = "working" | "asks" | "held" | "failed" | "stopped" | "apart" | "merged" | "dropped" | "done";

export const AT_WORK: ReadonlySet<HelperState> = new Set(["working", "asks", "held"]);
/** They did what they were asked for. */
const WENT_WELL: ReadonlySet<HelperState> = new Set(["apart", "merged", "done"]);

export interface WorkHelper {
  kind: "helper";
  id: string;
  title: string;
  state: HelperState;
  /** At work: since when. Otherwise: when it ended, was merged or dropped. */
  at: number;
  /** What it does now, or what came of it. */
  line?: string;
}

/** Something the person said in the main chat: a message, or what they
 *  answered when it asked (each answer under its question's short title). */
export interface WorkWords {
  kind: "words";
  seq: number;
  at: number;
  said: { label?: string; text: string }[];
}

export type WorkEntry = WorkHelper | WorkWords;

/** A question or an approval that waits for the person. */
export interface WorkAsk {
  id: string;
  kind: "question" | "approval";
  /** The chat it is answered in. */
  sessionId: string;
  text: string;
  /** Questions asked together with this one. */
  more?: number;
  /** The helper that asks; absent for the main chat. */
  from?: string;
}

export interface WorkShare {
  /** The main chat has the work's own id. */
  id: string;
  title: string;
  cost?: number;
  tokens: number;
}

export interface WorkLimit {
  /** Dollars, for the main chat and everyone it opened. */
  cost: number;
  /** It is spent, a helper was not started for it and everyone else is done:
   *  Polyth asks whether to go on. What was spent when it asked. */
  ask?: { spent: number; at: number };
}

/** What the sign of a chat and the limit's question need. */
export interface WorkBrief {
  sessionId: string;
  title: string;
  /** Helpers, and how many of them are at work. */
  total: number;
  working: number;
  /** Something in the main chat waits for the person. */
  waits: boolean;
  cost: number;
  limit?: WorkLimit;
  /** The reader may set the limit and answer it. */
  editable: boolean;
}

export interface WorkDto extends WorkBrief {
  /** When the words that led to the first helper were said. */
  startedAt: number;
  /** The main chat itself is in a turn. */
  busy: boolean;
  /** Helpers that ended with what they were asked for. */
  done: number;
  asks: WorkAsk[];
  /** Who is at work, then what waits to be merged, then the rest; each part
   *  newest first. */
  entries: WorkEntry[];
  /** Older entries left out of this answer. */
  earlier: number;
  tokens: number;
  /** Chats that used tokens whose price is unknown. */
  unpriced: number;
  /** Who spent how much, the most first. */
  shares: WorkShare[];
}

export type WorkChat = Pick<SessionProjection,
  "id" | "title" | "status" | "createdAt" | "updatedAt" | "lastTurnAt" | "attention" | "paused" | "resume" | "waits" | "backgroundWork"
  | "isolation" | "isolationSummary" | "isolationMerge" | "costTotal" | "tokenTotals" | "parentId" | "forkOf">;

/** What a helper's own log says of its last turn. */
export interface HelperTail {
  ended?: { at: number; reason: string; error?: string };
  /** Its newest words: what they say came of the work, and how they begin. */
  report?: { at: number; result?: string; first?: string };
  /** The task it is at, in its own words. */
  doing?: string;
  /** Its copy was dropped with changes nobody merged. */
  droppedAt?: number;
}

const BUSY: ReadonlySet<SessionStatus> = new Set(["working", "reconciling", "unknown", "epoch-pending"]);

const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const clip = (value: string, max: number): string => value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;

/** A chat another one opened for a part of its work. A fork is a chat of its own. */
export const isHelper = (chat: Pick<SessionProjection, "parentId" | "forkOf">): boolean => !!chat.parentId && !chat.forkOf;

/** In a turn, or about to be. */
export const inTurn = (chat: Pick<SessionProjection, "status">): boolean => BUSY.has(chat.status) || chat.status === "waiting";

/** Nobody started it: no turn has run and none is on its way. */
export const neverStarted = (chat: WorkChat): boolean =>
  !chat.lastTurnAt && !BUSY.has(chat.status) && chat.status !== "waiting" && chat.status !== "failed";

export function helperState(chat: WorkChat, tail: HelperTail = {}): HelperState {
  if (chat.status !== "archived") {
    if ((chat.attention?.permissions ?? 0) + (chat.attention?.questions ?? 0) > 0 || chat.status === "waiting") return "asks";
    if (BUSY.has(chat.status) || liveBackgroundWork(chat)) return "working";
    if (chat.paused || chat.resume) return "held";
    // It waits for work of its own and goes on by itself.
    if (chat.waits?.length) return "working";
    if (chat.status === "failed" || tail.ended?.reason === "error") return "failed";
  }
  if ((chat.isolationSummary ?? chat.isolation?.kind) === "git-worktree") return "apart";
  if (chat.isolationMerge) return "merged";
  if (tail.droppedAt) return "dropped";
  return tail.ended?.reason === "aborted" ? "stopped" : "done";
}

const settledAt = (chat: WorkChat, state: HelperState, tail: HelperTail): number =>
  (state === "merged" ? chat.isolationMerge?.at : state === "dropped" ? tail.droppedAt : undefined)
  ?? tail.ended?.at ?? tail.report?.at ?? chat.lastTurnAt ?? chat.updatedAt;

function helperLine(state: HelperState, tail: HelperTail): string | undefined {
  const fresh = tail.report && (!tail.ended || tail.report.at > tail.ended.at);
  if (state === "working") return tail.doing || (fresh ? tail.report!.first : undefined);
  if (state === "failed") return tail.ended?.error;
  if (state === "asks" || state === "held") return undefined;
  return tail.report?.result;
}

export function helperEntry(chat: WorkChat, tail: HelperTail = {}): WorkHelper {
  const state = helperState(chat, tail);
  const line = helperLine(state, tail);
  return {
    kind: "helper", id: chat.id, title: chat.title, state,
    at: AT_WORK.has(state) ? chat.lastTurnAt ?? chat.createdAt : settledAt(chat, state, tail),
    ...(line ? { line } : {}),
  };
}

/** A helper's tail from its newest events of `HELPER_EVENTS`, oldest first. */
export const HELPER_EVENTS = ["turn/started", "turn/stopped", "assistant/message", "task/snapshot", "isolation/discarded"] as const;

export function helperTail(events: readonly SessionEvent[]): HelperTail {
  const tail: HelperTail = {};
  for (const event of events) {
    const { data } = event;
    // A new turn is new work, whatever became of the work before.
    if (event.type === "turn/started") tail.doing = tail.droppedAt = undefined;
    else if (event.type === "turn/stopped") {
      const error = firstSentence(text(data.error));
      tail.ended = { at: event.time, reason: text(data.reason), ...(error ? { error } : {}) };
      tail.doing = undefined;
    } else if (event.type === "assistant/message") {
      if (text(data.text)) tail.report = { at: event.time, result: resultLine(text(data.text)), first: firstSentence(text(data.text)) };
    } else if (event.type === "isolation/discarded") {
      if (data.changes !== false && data.returned !== true && data.cleanup !== true) tail.droppedAt = event.time;
    }
    else if (event.type === "task/snapshot" && Array.isArray(data.items)) {
      const now = (data.items as { text?: unknown; status?: unknown }[]).find(({ status }) => status === "in_progress");
      tail.doing = clip(text(now?.text), 180) || undefined;
    }
  }
  return tail;
}

/** The log holds what a tail needs: the last turn's end with its report. */
export const tailKnown = (events: readonly SessionEvent[]): boolean =>
  events.some(({ type }) => type === "turn/started") && events.some(({ type, data }) => type === "assistant/message" && !!text(data.text));

/** What the main chat's log is read for (without what the person took back). */
export const MAIN_EVENTS = [
  "user/message", "question/asked", "question/answered", "question/expired",
  "permission/requested", "permission/resolved", "permission/expired", "permission/held",
  "secret/requested", "secret/resolved", "secret/expired",
] as const;

const WORDS_MAX = 600;
const recommended = /\((?:recommended|рекомендовано)\)$/i;

/** A `user/message` the person sent, not the server, a schedule or another chat. */
export function byPerson({ data }: SessionEvent): boolean {
  const author = data.author as { userId?: unknown; via?: unknown } | undefined;
  return !(data.hiddenUserMessage === true || data.sentBySessionId || data.autoResume === true || data.keepAlive === true
    || data.githubConflictResolution === true || author?.via !== undefined || data.displayText === "");
}

/** The person's own words in a `user/message`, else "". */
export function spoken(event: SessionEvent): string {
  if (!byPerson(event)) return "";
  const { data } = event;
  const whole = text(data.displayText) || text(data.raw) || text(data.text);
  // What they quote is somebody else's words.
  const own = whole.split("\n").filter((line) => !/^\s*>/.test(line)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return clip((own || whole).replace(/\[(@[^[\]]+)\]\(polyth:[^()]*\)/g, "$1"), WORDS_MAX);
}

function answered(asked: SessionEvent | undefined, { data }: SessionEvent): WorkWords["said"] {
  if (data.rejected === true || !data.answers || typeof data.answers !== "object") return [];
  const questions = (asked && Array.isArray(asked.data.questions) ? asked.data.questions : []) as unknown as QuestionItem[];
  return Object.entries(data.answers as Record<string, unknown>).flatMap(([id, value]) => {
    const question = questions.find((one) => one.id === id);
    const words = (Array.isArray(value) ? value : [value]).map(text).filter(Boolean)
      .map((one) => (question?.options?.find((option) => option.value === one)?.label ?? one).trim().replace(recommended, "").trimEnd());
    if (!words.length) return [];
    const label = text(question?.title) || (question && firstSentence(text(question.prompt)));
    return [{ ...(label ? { label: clip(label, 80) } : {}), text: clip(words.join(", "), WORDS_MAX) }];
  });
}

/** The person's own words in the main chat, oldest first, and what still waits
 *  for them there (a helper's request is copied here with its chat's id). */
export function readMain(sessionId: string, events: readonly SessionEvent[]): { words: WorkWords[]; asks: WorkAsk[] } {
  const words: WorkWords[] = [];
  const questions = new Map<string, SessionEvent>();
  const open = new Map<string, WorkAsk>();
  for (const event of events) {
    const { type, data } = event;
    const requestId = text(data.requestId);
    const [subject, what] = type.split("/") as [string, string];
    if (type === "user/message") {
      const said = spoken(event);
      if (said) words.push({ kind: "words", seq: event.seq, at: event.time, said: [{ text: said }] });
      continue;
    }
    if (!requestId) continue;
    const id = `${subject}:${requestId}`;
    const chat = text(data.sourceSessionId) || sessionId;
    if (type === "question/asked") {
      questions.set(requestId, event);
      const items = (Array.isArray(data.questions) ? data.questions : []) as unknown as QuestionItem[];
      const asked = firstSentence(text(items[0]?.prompt)) ?? text(items[0]?.title);
      open.set(id, { id, kind: "question", sessionId: chat, text: asked, ...(items.length > 1 ? { more: items.length - 1 } : {}) });
    } else if (what === "requested") {
      const preview = data.preview as { title?: unknown; lines?: unknown } | undefined;
      const line = Array.isArray(preview?.lines) ? text(preview.lines[0]) : "";
      const named = subject === "secret" ? text(data.label) : [text(preview?.title) || text(data.permission), line.split("\n")[0]].filter(Boolean).join(": ");
      open.set(id, { id, kind: subject === "secret" ? "question" : "approval", sessionId: chat, text: clip(named, 200) });
    } else {
      open.delete(id);
      if (type === "question/answered") {
        const said = answered(questions.get(requestId), event);
        if (said.length) words.push({ kind: "words", seq: event.seq, at: event.time, said });
      }
    }
  }
  return { words, asks: [...open.values()] };
}

/** As the chat's own details count them: what came again from the cache is not in it. */
const spentTokens = (chat: WorkChat): number => (chat.tokenTotals?.input ?? 0) + (chat.tokenTotals?.output ?? 0);

/** What the main chat and everyone it opened have cost so far. */
export const spentCost = (chats: readonly Pick<WorkChat, "costTotal">[]): number =>
  chats.reduce((sum, chat) => sum + (chat.costTotal ?? 0), 0);

const STEPS = [1, 2, 5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 25_000];

/** The limit "go on" offers: a round third more, and always room to work in. */
export function raisedLimit(cost: number, spent: number): number {
  const step = STEPS.find((one) => one >= cost / 3) ?? STEPS.at(-1)!;
  return Math.min(WORK_LIMIT_MAX, cost + step * Math.max(1, Math.ceil((spent - cost + step / 2) / step)));
}

export interface WorkFacts {
  main: WorkChat;
  helpers: readonly { chat: WorkChat; tail: HelperTail }[];
  words: readonly WorkWords[];
  asks: readonly WorkAsk[];
  /** Entries to answer with; the rest are counted as `earlier`. */
  limit: number;
}

export function buildWork({ main, helpers, words, asks, limit }: WorkFacts): Omit<WorkDto, "limit" | "editable" | "waits"> {
  const entries = helpers.map(({ chat, tail }) => helperEntry(chat, tail));
  const first = helpers.reduce((least, { chat }) => Math.min(least, chat.createdAt), Infinity);
  // The work begins with the words that led to its first helper.
  const lead = words.findLast(({ at }) => at <= first) ?? words[0];
  const said = lead ? words.filter(({ seq }) => seq >= lead.seq) : [];
  const newest = <Entry extends WorkEntry>(list: Entry[]): Entry[] => list.sort((a, b) => b.at - a.at);
  const now = newest(entries.filter(({ state }) => AT_WORK.has(state)));
  const apart = newest(entries.filter(({ state }) => state === "apart"));
  const past = newest<WorkEntry>([...entries.filter(({ state }) => !AT_WORK.has(state) && state !== "apart"), ...said]);
  // Whoever still needs something is never among the earlier ones.
  const kept = past.slice(0, Math.max(0, limit - now.length - apart.length));
  const chats = [main, ...helpers.map(({ chat }) => chat)];
  const shares = chats
    .map((chat) => ({ id: chat.id, title: chat.title, ...(chat.costTotal ? { cost: chat.costTotal } : {}), tokens: spentTokens(chat) }))
    .filter(({ cost, tokens }) => cost || tokens)
    .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens);
  const names = new Map(helpers.map(({ chat }) => [chat.id, chat.title]));
  return {
    sessionId: main.id,
    title: main.title,
    startedAt: lead?.at ?? (Number.isFinite(first) ? first : main.createdAt),
    total: entries.length,
    working: now.length,
    busy: inTurn(main),
    done: entries.filter(({ state }) => WENT_WELL.has(state)).length,
    asks: asks.map((ask) => ({ ...ask, ...(names.has(ask.sessionId) ? { from: names.get(ask.sessionId)! } : {}) })),
    entries: [...now, ...apart, ...kept],
    earlier: past.length - kept.length,
    cost: spentCost(chats),
    tokens: chats.reduce((sum, chat) => sum + spentTokens(chat), 0),
    unpriced: shares.filter(({ cost }) => !cost).length,
    shares,
  };
}
