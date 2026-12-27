// Where in a chat something was said, for a page that knows only when: an
// agent's report carries the time of its run, not the message it was read from.
import { loadOlderEvents } from "./init.ts";
import { requestConversationReveal } from "./conversationReveal.ts";
import { plainLine } from "@polyth/session/search-text";
import { getState, reduceSessionModel } from "./store.ts";
import type { RenderMessage } from "./reduce/types.ts";

export interface ConversationMoment {
  at: number;
  /** Whose words they are: the person's begin a turn at `at`, the answer has
   *  ended it by then. */
  by: "user" | "assistant";
  /** Words inside the message to land on; its first line when absent. */
  passage?: string;
}

/** A run is stamped by the package, its messages by the session. */
const SLACK_MS = 1_500;
const PAGE = 2_000;
const LINE_CHARS = 80;

/** The message said then, or null when these messages do not have it. */
export function messageAt(messages: readonly RenderMessage[], { at, by }: ConversationMoment): Extract<RenderMessage, { kind: "user" | "assistant" }> | null {
  const said = messages.filter((message) => (message.kind === "user" || message.kind === "assistant") && !message.undone && !!message.text.trim()) as
    Array<Extract<RenderMessage, { kind: "user" | "assistant" }>>;
  return (by === "user"
    ? said.find((message) => message.kind === "user" && message.time >= at - SLACK_MS)
    : said.findLast((message) => message.time <= at + SLACK_MS)) ?? null;
}

const firstLine = (text: string): string =>
  (text.split("\n").map((line) => plainLine(line, Number.MAX_SAFE_INTEGER)).find(Boolean) ?? "").slice(0, LINE_CHARS);

/** Bring a mounted timeline of this chat to that moment. False when it is not there. */
export async function revealConversationMoment(sessionId: string, moment: ConversationMoment, signal: AbortSignal): Promise<boolean> {
  const read = () => getState().events[sessionId] ?? [];
  while (!signal.aborted && (read()[0]?.seq ?? 1) > 1 && read()[0]!.time > moment.at - SLACK_MS) {
    if (!await loadOlderEvents(sessionId, PAGE).catch(() => false)) break;
  }
  if (signal.aborted) return false;
  const message = messageAt(reduceSessionModel(sessionId, read()).messages, moment);
  if (!message) return false;
  const passage = moment.passage?.trim() || firstLine(message.text);
  return requestConversationReveal(sessionId, message.eventSeq, { focus: false, signal, ...(passage ? { passage } : {}) });
}
