import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { ANSWER_MAX_BYTES, type WatchChatRow, type WatchMessage, type WatchRequest } from "./model.ts";

export const MESSAGES_PER_PAGE = 12;
export const MESSAGE_CHARS = 1200;
const DETAIL_CHARS = 400;
const QUESTION_CHARS = 200;
/** Events read per page while looking for messages, and pages at most. A chat
 *  that is mostly tool events is read at most this far back. */
export const EVENT_PAGE = 200;
export const EVENT_PAGES_MAX = 10;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "") : []);

export const cut = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
};

/** `attention` when the chat waits on the person, `working` while an agent
 *  works, `error` when the summary says the last turn failed, else `idle`. */
export function chatState(session: Pick<SessionProjection, "status" | "attention">): WatchChatRow["state"] {
  const { status, attention } = session;
  if ((attention?.permissions ?? 0) > 0 || (attention?.questions ?? 0) > 0 || status === "waiting") return "attention";
  if (status === "working" || status === "reconciling") return "working";
  if (status === "failed") return "error";
  return "idle";
}

export function chatRow(session: SessionProjection, projectName?: string): WatchChatRow {
  return {
    id: session.id,
    title: cut(str(session.title) || "Chat", 120),
    ...(projectName ? { projectName } : {}),
    state: chatState(session),
    updatedAt: Math.max(session.lastTurnAt ?? 0, session.updatedAt ?? 0),
  };
}

/** What the person and the agent said, from the persisted events (the same
 *  `user/message` + `assistant/message` the agent control tool reads, plus a
 *  person's message in a shared conversation). Hidden prompts are skipped. */
export function messageOf(event: SessionEvent): WatchMessage | undefined {
  const data = record(event.data);
  if (!data) return undefined;
  const role = event.type === "assistant/message" ? "assistant"
    : event.type === "user/message" || event.type === "person/message" ? "user" : undefined;
  if (!role) return undefined;
  if (data.hiddenUserMessage === true || data.autoResume === true) return undefined;
  const text = typeof data.text === "string" ? data.text.trim() : "";
  if (!text) return undefined;
  const short = cut(text, MESSAGE_CHARS);
  return { seq: event.seq, role, text: short, ...(short !== text ? { truncated: true as const } : {}) };
}

/** The newest `limit` messages of an ascending event list, oldest first, and
 *  whether the list held more. */
export function lastMessages(events: readonly SessionEvent[], limit = MESSAGES_PER_PAGE): { messages: WatchMessage[]; more: boolean } {
  const all = events.flatMap((event) => messageOf(event) ?? []);
  return { messages: all.slice(-limit), more: all.length > limit };
}

/** Every permission (`permission:<id>`) and question (`question:<id>`) still
 *  open, oldest first: requested without a later `permission/resolved|expired`
 *  or `question/answered|expired`. */
function openRequests(events: readonly SessionEvent[]): Map<string, WatchRequest> {
  const open = new Map<string, WatchRequest>();
  for (const event of events) {
    const data = record(event.data) ?? {};
    const id = str(data.requestId);
    if (!id) continue;
    if (event.type === "permission/requested") {
      const preview = record(data.preview);
      const lines = strings(preview?.lines);
      const target = (lines.length ? lines : strings(data.patterns)).join(", ");
      const title = str(preview?.title) || str(data.tool) || str(data.permission);
      if (!title) continue;
      const scopes = strings(data.allowedScopes);
      const answerable = preview?.risk !== "high" && data.manual !== true && !str(data.sourceSessionId)
        && (!scopes.length || scopes.includes("once"));
      open.set(`permission:${id}`, {
        id, title: cut(title, 120), ...(target ? { detail: cut(target, DETAIL_CHARS) } : {}), answerable,
      });
    } else if (event.type === "permission/resolved" || event.type === "permission/expired") {
      open.delete(`permission:${id}`);
    } else if (event.type === "question/asked") {
      const first = record((Array.isArray(data.questions) ? data.questions : [])[0]);
      const text = str(first?.prompt) || str(first?.question) || str(first?.title) || str(first?.header) || "A question";
      open.set(`question:${id}`, { id, title: cut(text, QUESTION_CHARS), answerable: false });
    } else if (event.type === "question/answered" || event.type === "question/expired") {
      open.delete(`question:${id}`);
    }
  }
  return open;
}

/** The oldest permission or question still open. */
export function pendingRequest(events: readonly SessionEvent[]): WatchRequest | null {
  return openRequests(events).values().next().value ?? null;
}

/** The open permission request `id`, as the watch was shown it. */
export function openPermission(events: readonly SessionEvent[], id: string): WatchRequest | undefined {
  return openRequests(events).get(`permission:${id}`);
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
