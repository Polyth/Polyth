import type { SaidMessage, SessionEvent, SessionProjection } from "@polyth/contracts";
import { conversationMessages, stripRecoveryContextBlocks } from "@polyth/session/conversation";
import { plainLine } from "@polyth/session/search-text";
import { fitBlocks, parseBlocks } from "./blocks.ts";
import type { WatchReplies } from "./fence.ts";
import {
  ANSWER_MAX_BYTES, cut, type WatchActivity, type WatchBlock, type WatchChatRow, type WatchMessage,
} from "./model.ts";

export const MESSAGES_PER_PAGE = 12;
/** What a page carries of one message; the rest is one tap away. */
export const MESSAGE_CHARS = 1200;
/** One answer of the whole message, in characters. */
export const FULL_CHARS = 9000;
const PREVIEW_CHARS = 140;
const STEP_CHARS = 160;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** `attention` when the chat waits on the person, `working` while an agent
 *  works, `error` when the summary says the last turn failed, else `idle`. */
export function chatState(session: Pick<SessionProjection, "status" | "attention">): WatchChatRow["state"] {
  const { status, attention } = session;
  if ((attention?.permissions ?? 0) > 0 || (attention?.questions ?? 0) > 0 || status === "waiting") return "attention";
  if (status === "working" || status === "reconciling") return "working";
  if (status === "failed") return "error";
  return "idle";
}

export const activeAt = (session: Pick<SessionProjection, "lastTurnAt" | "updatedAt">): number =>
  Math.max(session.lastTurnAt ?? 0, session.updatedAt ?? 0);

export function chatRow(session: SessionProjection, projectName?: string, last?: Pick<SaidMessage, "role" | "text">): WatchChatRow {
  const state = chatState(session);
  const preview = plainLine(last?.text ?? session.assist?.recap ?? "", PREVIEW_CHARS);
  return {
    id: session.id,
    title: cut(str(session.title) || "Chat", 120),
    ...(projectName ? { projectName } : {}),
    state,
    updatedAt: activeAt(session),
    ...(preview ? { preview } : {}),
    ...(preview && last?.role === "user" ? { mine: true as const } : {}),
    ...((session.attention?.unread ?? 0) > 0 ? { unread: session.attention!.unread } : {}),
    ...(session.pinned ? { pinned: true as const } : {}),
    ...(session.paused ? { paused: true as const } : {}),
    ...(state === "working" && session.lastTurnAt ? { since: session.lastTurnAt } : {}),
  };
}

/** The shown words of one stored message; undefined for anything the timeline
 *  hides (automatic prompts, tool events, empty text). */
export function shownMessage(event: SessionEvent): Pick<SaidMessage, "id" | "role" | "text"> | undefined {
  const role = event.type === "assistant/message" ? "assistant" as const
    : event.type === "user/message" || event.type === "person/message" ? "user" as const : undefined;
  const data = record(event.data);
  if (!role || !data || data.hiddenUserMessage === true || data.autoResume === true || data.githubConflictResolution === true) return undefined;
  const text = stripRecoveryContextBlocks(typeof data.displayText === "string" ? data.displayText : typeof data.text === "string" ? data.text : "");
  return text.trim() ? { id: role === "assistant" && str(data.partId) || event.id, role, text } : undefined;
}

type Shown = Pick<SaidMessage, "id" | "seq" | "role" | "text"> & Partial<Pick<SaidMessage, "time" | "aside" | "attachments">> & { live?: true };

/** One message for the page. `rich` (the second watch app) gets an answer as
 *  blocks; the first one reads plain text. */
export function watchMessage(message: Shown, rich: boolean): WatchMessage {
  const text = message.text.trim();
  const head: WatchMessage = {
    ...(rich ? { id: message.id } : {}), seq: message.seq, role: message.role,
    ...(rich && message.time ? { at: message.time } : {}),
    ...(rich && message.live ? { live: true as const } : {}),
    ...(rich && message.aside ? { aside: true as const } : {}),
    ...(rich && message.attachments?.length ? { files: message.attachments.length } : {}),
  };
  if (rich && message.role === "assistant") {
    // A growing answer shows its newest words; a finished one its first.
    const all = parseBlocks(message.live && text.length > MESSAGE_CHARS ? tail(text) : text).blocks;
    const { blocks, used } = message.live ? { blocks: all, used: all.length } : fitBlocks(all, MESSAGE_CHARS);
    const whole = used === all.length && !blocks.some((block, at) => block !== all[at]);
    return { ...head, blocks, ...(whole ? {} : { truncated: true as const }) };
  }
  const short = cut(text, MESSAGE_CHARS);
  return { ...head, text: short, ...(short !== text ? { truncated: true as const } : {}) };
}

/** The last paragraphs of a text, from a clean start. */
function tail(text: string): string {
  const from = text.length - MESSAGE_CHARS;
  const clean = text.indexOf("\n", from);
  return `…\n\n${text.slice(clean < 0 ? from : clean + 1)}`;
}

/** The ready answers the newest message offers, when it is the agent's. */
export function repliesOf(message: Pick<SaidMessage, "role" | "text"> | undefined): WatchReplies | undefined {
  return message?.role === "assistant" ? parseBlocks(message.text).replies : undefined;
}

/** A page of one whole message, `from` being the first block to give. */
export function wholeMessage(text: string, from: number): { blocks: WatchBlock[]; next?: number } {
  const all = parseBlocks(text.trim()).blocks;
  const { blocks, used } = fitBlocks(all.slice(from), FULL_CHARS);
  return { blocks, ...(from + used < all.length ? { next: from + used } : {}) };
}

/** `mcp__server__tool` and `functions.tool` as people read them. */
const toolName = (raw: string): string => cut(raw.split("__").at(-1)!.split(".").at(-1)!.replace(/_/g, " "), 40);

const firstText = (value: unknown): string => {
  const input = record(value);
  if (!input) return "";
  return str(input.description) || Object.values(input).map(str).find(Boolean) || "";
};

/** What the agent does this moment, from the newest events of a running turn:
 *  the newest call that has not ended, else what it does between calls. */
export function activityOf(events: readonly SessionEvent[], since?: number): WatchActivity {
  const at = since ? { since } : {};
  const ended = new Set<string>();
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    const data = record(event.data) ?? {};
    const call = str(data.callId);
    if (event.type === "tool/result" || event.type === "tool/error") {
      ended.add(call);
    } else if ((event.type === "tool/started" || event.type === "tool/call") && str(data.tool)) {
      if (ended.has(call)) continue;
      const text = plainLine(firstText(data.input), STEP_CHARS);
      return { kind: "tool", tool: toolName(str(data.tool)), ...(text ? { text } : {}), ...at };
    } else if (event.type === "assistant/chunk" && !ended.size) {
      return { kind: "writing", ...at };
    } else if (event.type === "assistant/chunk" || event.type === "assistant/reasoning-chunk" || event.type === "assistant/message") {
      return { kind: "thinking", ...at };
    } else if (event.type === "turn/started" || event.type === "user/message") break;
  }
  return { kind: ended.size ? "thinking" : "starting", ...at };
}

/** The answer being written now, when these events hold one. */
export function liveMessage(events: readonly SessionEvent[]): Shown | undefined {
  const last = conversationMessages(events).at(-1);
  return last && last.role === "assistant" && !last.finalized && last.text.trim()
    ? { id: last.id, seq: last.eventSeq, role: "assistant", text: last.text, time: last.time, live: true } : undefined;
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Drop the oldest messages until the answer fits the cap. */
export function fitAnswer<T extends { messages: WatchMessage[]; older: boolean }>(answer: T): T {
  while (answer.messages.length > 0 && bytes(answer) > ANSWER_MAX_BYTES) {
    answer.messages.shift();
    answer.older = true;
  }
  return answer;
}
