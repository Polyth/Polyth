// A first send interrupted by a reload.
//
// Send on a new chat keeps the message in the new-chat record until the create
// answers, so a reload mid-create can bring the words back. But the request the
// old page made keeps running on the server: the chat is usually created and
// its first turn runs, and the reloaded page used to show the same message in
// the composer again, ready to be sent a second time.
//
// The create is keyed, and the record is marked with that key
// (`holdNewSessionSend`, store.ts). A page that finds the mark holds the words
// back and asks the server here what became of the create:
//   - the chat exists and its `session/created` event carries the start marker
//     (`start.firstTurnQueueId`): the server owns the first turn, so the copy is
//     dropped and the chat opens when its empty new chat is still on screen;
//   - the chat exists without that marker (a server that ignored `start`), it
//     failed, or nothing was created within the settle window: the words are an
//     unsent draft again;
//   - the server cannot be reached: the words come back, and the mark stays so
//     the next load asks again.
// Never a resend: this page does not hold the request that was sent.

import type { SessionEvent } from "@polyth/contracts";
import type { SessionCreateOperationStatusDto } from "@polyth/session/web-api";
import { isTransportFailure } from "./errorPresentation.ts";
import type { InterruptedNewSessionSend } from "./store.ts";

/** A create still running on the server when the page reloaded shows as
 *  `absent` until its row exists (an isolated create builds a worktree first). */
export const INTERRUPTED_SEND_SETTLE_MS = 20_000;
export const INTERRUPTED_SEND_RETRY_DELAYS_MS: readonly number[] = [400, 800, 1_500, 3_000, 5_000];
/** `session/created` is the first event of a chat's log. */
const CREATED_EVENT_WINDOW = 8;

export interface InterruptedFirstSendDeps {
  status(operationId: string): Promise<SessionCreateOperationStatusDto>;
  /** The first events of a chat's canonical log; must not wake its runtime. */
  firstEvents(sessionId: string, beforeSeq: number): Promise<SessionEvent[]>;
  settle(send: InterruptedNewSessionSend, outcome: "created" | "restore", forget?: boolean): boolean;
  /** Open the created chat (the empty new chat it was sent from is on screen). */
  open(sessionId: string, projectId: string): void;
  /** The created chat joins the list without being opened. */
  list(projectId: string): void;
  now?(): number;
  wait?(ms: number): Promise<void>;
}

/** The server took the create's `start`: it queued the first turn with the row. */
export function startOwnedByServer(events: readonly SessionEvent[]): boolean {
  const created = events.find((event) => event.type === "session/created");
  const start = (created?.data as { start?: unknown } | undefined)?.start;
  return !!start && typeof start === "object"
    && typeof (start as { firstTurnQueueId?: unknown }).firstTurnQueueId === "string";
}

export async function reconcileInterruptedFirstSend(
  send: InterruptedNewSessionSend,
  deps: InterruptedFirstSendDeps,
): Promise<"created" | "restored"> {
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = send.sentAt + INTERRUPTED_SEND_SETTLE_MS;
  for (let attempt = 0; ; attempt += 1) {
    let unreachable = false;
    try {
      const status = await deps.status(send.operationId);
      if (status?.state === "created" && typeof status.sessionId === "string") {
        const events = await deps.firstEvents(status.sessionId, CREATED_EVENT_WINDOW);
        if (startOwnedByServer(events)) {
          if (deps.settle(send, "created")) deps.open(status.sessionId, send.projectId);
          else deps.list(send.projectId);
          return "created";
        }
        // The chat exists but holds no first turn: the words were not taken.
        deps.settle(send, "restore");
        return "restored";
      }
      if (status?.state === "failed") {
        deps.settle(send, "restore");
        return "restored";
      }
    } catch (error) {
      if (!isTransportFailure(error)) {
        // A server without keyed creates (404), or one that refuses the read:
        // there is nothing more to learn from it.
        deps.settle(send, "restore");
        return "restored";
      }
      unreachable = true;
    }
    const delay = INTERRUPTED_SEND_RETRY_DELAYS_MS[Math.min(attempt, INTERRUPTED_SEND_RETRY_DELAYS_MS.length - 1)]!;
    if (now() + delay > deadline) {
      // Unreachable is not an answer: keep the mark for the next load.
      deps.settle(send, "restore", !unreachable);
      return "restored";
    }
    await wait(delay);
  }
}
