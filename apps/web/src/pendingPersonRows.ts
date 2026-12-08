// A message to people is drawn the moment it is sent. Its local stand-in is a
// `person-message` row placed after the canonical rows; when the message's own
// event lands, the canonical row keeps the stand-in's id, so the transcript
// shows one row that never remounts, re-enters or moves.

import { placePersonMessage } from "./reduce/messages.ts";
import type { PersonMessageMsg, RenderMessage } from "./reduce/types.ts";
import type { PendingPersonMessage } from "./store.ts";

/** Stand-ins sort after every canonical row and timeline fact. */
export const PENDING_PERSON_SEQ_BASE = Number.MAX_SAFE_INTEGER - 4096;

export const pendingPersonRowId = (operationId: string): string => `person-pending:${operationId}`;

/** How many landed rows keep a stand-in's id; older ones take their own back. */
const ALIAS_LIMIT = 64;
/** A stand-in's canonical row lands at the tail; only that much is searched. */
const TAIL_SCAN = 256;

type ActivityLike = { kind: "activity" };

/** Remember the ids the stand-ins are drawn under (operation id → row id). */
export function rememberPendingPersonRows(
  aliases: Map<string, string>,
  pending: readonly PendingPersonMessage[],
): void {
  for (const message of pending) {
    if (!aliases.has(message.id)) aliases.set(message.id, pendingPersonRowId(message.id));
  }
  while (aliases.size > ALIAS_LIMIT) {
    const oldest = aliases.keys().next().value;
    if (oldest === undefined) break;
    aliases.delete(oldest);
  }
}

/** `rows` with every in-flight message appended, and every landed message
 *  still drawn under its stand-in's id. Returns `rows` itself when neither
 *  applies. */
export function withPendingPersonRows<G extends ActivityLike>(
  rows: ReadonlyArray<RenderMessage | G>,
  pending: readonly PendingPersonMessage[],
  aliases: ReadonlyMap<string, string>,
): ReadonlyArray<RenderMessage | G> {
  if (pending.length === 0 && aliases.size === 0) return rows;
  let next: Array<RenderMessage | G> | null = null;
  const landed = new Set<string>();
  for (let index = rows.length - 1; index >= 0 && index >= rows.length - TAIL_SCAN; index -= 1) {
    const row = rows[index]!;
    if (row.kind !== "person-message" || row.clientOperationId === undefined) continue;
    landed.add(row.clientOperationId);
    const alias = aliases.get(row.clientOperationId);
    if (alias === undefined || alias === row.id) continue;
    next ??= rows.slice();
    next[index] = { ...row, id: alias };
  }
  for (const [index, message] of pending.entries()) {
    // The event can be in the log a moment before the store retires the stand-in.
    if (landed.has(message.id)) continue;
    next ??= rows.slice();
    const msg: PersonMessageMsg = {
      kind: "person-message",
      id: aliases.get(message.id) ?? pendingPersonRowId(message.id),
      eventSeq: PENDING_PERSON_SEQ_BASE + index,
      text: message.text,
      mentions: message.mentions,
      author: message.author,
      time: message.time,
      clientOperationId: message.id,
      pending: true,
    };
    if (message.attachments.length > 0) msg.attachments = message.attachments;
    if (message.carryToAgent) msg.carryToAgent = true;
    const previous = next[next.length - 1];
    const previousMessage = previous && previous.kind !== "activity" ? previous as RenderMessage : undefined;
    // After agent work a message reads in that work's flow: no divider, no run.
    if (previous && !previousMessage) {
      next.push(msg);
      continue;
    }
    if (placePersonMessage(msg, previousMessage) && previousMessage?.kind === "person-message" && !previousMessage.continued) {
      next[next.length - 1] = { ...previousMessage, continued: true, rev: (previousMessage.rev ?? 0) + 1 };
    }
    next.push(msg);
  }
  return next ?? rows;
}
