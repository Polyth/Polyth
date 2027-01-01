// A person cancelled a wait from the chat (`SessionService.cancelWait`). The
// agent's own history still says that Polyth will wake it, so its next turn is
// told, once: `context/turn-prepared` names the waits it told of.
import { SESSION_WAIT_ARMED_EVENT, SESSION_WAIT_ENDED_EVENT, type SessionEvent } from "@polyth/contracts";

/** What `untoldCancelledWaits` reads, in log order. */
export const CANCELLED_WAIT_EVENTS = ["context/turn-prepared", SESSION_WAIT_ENDED_EVENT] as const;

/** Ids of the waits a person cancelled that no turn was told of. */
export function untoldCancelledWaits(events: readonly SessionEvent[]): string[] {
  const untold = new Set<string>();
  for (const { type, data } of events) {
    if (type === SESSION_WAIT_ENDED_EVENT) {
      if (data.by === "person" && typeof data.id === "string") untold.add(data.id);
    } else if (Array.isArray(data.cancelledWaits)) {
      for (const id of data.cancelledWaits) untold.delete(String(id));
    }
  }
  return [...untold];
}

/** A label may come from elsewhere (a CI run's name): data, never markup. */
const quoted = (text: string): string => JSON.stringify(text.replace(/[\s<>"`\u0000-\u001f]+/g, " ").trim());

/** `armed` are the chat's `session/wait-armed` events. */
export function cancelledWaitsBlock(ids: readonly string[], armed: readonly SessionEvent[]): string {
  const lines = ids.map((id) => {
    const wait = armed.findLast((event) => event.type === SESSION_WAIT_ARMED_EVENT && event.data.id === id)?.data;
    if (typeof wait?.sourceSessionId === "string") return `- the end of session ${quoted(wait.sourceSessionId)} (watch ${quoted(id)})`;
    return `- ${typeof wait?.label === "string" ? `${quoted(wait.label)} ` : ""}(wait ${quoted(id)})`;
  });
  return [
    "<polyth-cancelled-waits>",
    "A person cancelled what this chat was waiting for:",
    ...lines,
    "It will not wake this chat any more; what it waited on was not stopped. Do not say that you still wait for it, and wait for it again only if you are asked to.",
    "</polyth-cancelled-waits>",
  ].join("\n");
}
