// A turn in one of the agent's own conversations that no run started: the
// person wrote straight into the session, another chat did, or background
// work woke it. The agent's page is made of its runs, so such a turn is
// followed as one: found here, in the session's canonical events.
import type { AttachmentRef, JsonObject, SessionEvent } from "@polyth/contracts";
import { RUN_RESUMED_EVENT } from "./runSettlement.ts";

/** Who began it. `chat`: another chat's agent; its words are shown, but it
 *  is not the person speaking to the agent. `wake`: nobody's words. */
export type OutsideOrigin = "person" | "chat" | "wake";

export interface OutsideTurn {
  /** `seq` of its `turn/started`. */
  startedSeq: number;
  /** Everything of the turn, the words that began it too, comes after this. */
  afterSeq: number;
  at: number;
  origin: OutsideOrigin;
  text?: string;
  attachments?: AttachmentRef[];
  /** The chat that sent it (`origin: "chat"`). */
  sentBySessionId?: string;
}

/** Which turn is asked for: the one with this id, the first that started at
 *  or after `from` (over or not), or the one still open. */
export type OutsideTurnQuery = { turnId: string } | { from: number } | { open: true };

/** The only events `findOutsideTurn` reads. */
export const OUTSIDE_TURN_EVENTS: readonly string[] = [
  "user/message", "turn/started", "turn/stopped", "schedule/run-started", RUN_RESUMED_EVENT,
];

/** `events`: the session's events, oldest first. A turn is a run's own when
 *  the run's marker stands between it and the turn before. A turn nobody's
 *  message began (a compaction) is no work of the agent. `ignored`: words that
 *  are maintenance. Pure. */
export function findOutsideTurn(events: readonly SessionEvent[], query: OutsideTurnQuery, ignored?: (text: string) => boolean): OutsideTurn | undefined {
  let own = false;
  let message: SessionEvent | undefined;
  let open: OutsideTurn | undefined;
  let stoppedSeq = 0;
  for (const event of events) {
    if (event.type === "schedule/run-started" || event.type === RUN_RESUMED_EVENT) own = true;
    else if (event.type === "user/message") message = event;
    else if (event.type === "turn/stopped") {
      open = undefined;
      stoppedSeq = event.seq;
    }
    else if (event.type === "turn/started") {
      const turn = own || !message ? undefined : describe(message, event, stoppedSeq, ignored);
      own = false;
      message = undefined;
      open = turn;
      if ("turnId" in query && (event.data as JsonObject).turnId === query.turnId) return turn;
      if ("from" in query && turn && event.seq >= query.from) return turn;
    }
  }
  return "open" in query ? open : undefined;
}

function describe(message: SessionEvent, started: SessionEvent, stoppedSeq: number, ignored?: (text: string) => boolean): OutsideTurn | undefined {
  const data = message.data as JsonObject;
  // Words sent while the turn before still ran must not bring in its end.
  const place = { startedSeq: started.seq, afterSeq: Math.max(message.seq - 1, stoppedSeq), at: message.time ?? started.time };
  // Polyth only keeps the conversation's cache warm.
  if (data.keepAlive === true) return undefined;
  if (data.hiddenUserMessage === true) return { ...place, origin: "wake" };
  const words = typeof data.displayText === "string" ? data.displayText : typeof data.text === "string" ? data.text : "";
  if (ignored?.(words)) return undefined;
  const text = words.trim();
  const attachments = Array.isArray(data.attachments) ? data.attachments as unknown as AttachmentRef[] : [];
  if (!text && !attachments.length) return { ...place, origin: "wake" };
  const sentBySessionId = typeof data.sentBySessionId === "string" && data.sentBySessionId ? data.sentBySessionId : undefined;
  return {
    ...place,
    origin: sentBySessionId ? "chat" : "person",
    ...(text ? { text } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(sentBySessionId ? { sentBySessionId } : {}),
  };
}
