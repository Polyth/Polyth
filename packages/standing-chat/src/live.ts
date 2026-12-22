// The end of the stream while something is being said: the counterpart's words
// from its chat's live log and the person's words on their way, after what the
// server's page already holds. Ids match the page's, so nothing is drawn anew
// when the page catches up.
import type { AttachmentRef } from "@polyth/contracts";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { isAside } from "@polyth/session/conversation";
import { wordId } from "./words.ts";

/** A message of the chat's live log, as far as the stream needs it. */
export interface LiveMessage {
  kind: string;
  id: string;
  eventSeq: number;
  time: number;
  text?: string;
  finalized?: boolean;
  undone?: boolean;
  /** The provider's own limit line, which the owner words itself. */
  providerNotice?: true;
}

export interface OutgoingWords {
  id: string;
  at: number;
  text: string;
  attachments?: readonly AttachmentRef[];
  /** `queued`: accepted, and answered after what is being said now. */
  state: "sending" | "sent" | "queued" | "failed";
}

/** What a chat said after the page was read, remarks folded behind the words they led to. */
export function liveWords(messages: readonly LiveMessage[], sessionId: string, page: readonly StandingEntryDto[]): StandingEntryDto[] {
  let read = 0;
  const known = new Set<string>();
  for (const entry of page) {
    if (entry.said?.sessionId !== sessionId) continue;
    known.add(entry.id);
    if (entry.kind === "you" || entry.kind === "them") read = Math.max(read, entry.said.seq ?? 0);
  }
  const words: StandingEntryDto[] = [];
  let asides: string[] = [];
  const spoken = messages.filter((message) => (message.kind === "user" || message.kind === "assistant") && !!message.text?.trim());
  spoken.forEach((message, index) => {
    const id = wordId(sessionId, message.id);
    if (message.kind === "user") { asides = []; return; }
    if (message.eventSeq <= read || known.has(id) || message.undone || message.providerNotice) return;
    if (isAside(message.text!, spoken[index + 1]?.kind as "user" | "assistant" | undefined)) {
      asides.push(message.text!);
      return;
    }
    words.push({
      id, kind: "them", at: message.time, text: message.text!, said: { sessionId, seq: message.eventSeq },
      ...(asides.length ? { asides } : {}),
    });
    asides = [];
  });
  return words;
}

const byTime = (a: StandingEntryDto, b: StandingEntryDto): number => a.at - b.at;

const ofOutgoing = ({ id, at, text, attachments }: OutgoingWords): StandingEntryDto => ({
  id, clientId: id, kind: "you", at, text, ...(attachments?.length ? { attachments: [...attachments] } : {}),
});

/** Today as the reader sees it. Words that wait their turn stand last: they
 *  are answered after what is being said now, and that is where they stay. */
export function withLive(page: readonly StandingEntryDto[], live: readonly StandingEntryDto[], outgoing: readonly OutgoingWords[]): readonly StandingEntryDto[] {
  if (!live.length && !outgoing.length) return page;
  const waiting = outgoing.filter((words) => words.state === "queued").map(ofOutgoing);
  const tail = [...live, ...outgoing.filter((words) => words.state !== "queued").map(ofOutgoing)].sort(byTime);
  // The page may end on a remark whose answer is only being written.
  const last = page.at(-1);
  const next = tail[0];
  if (last?.kind === "them" && next?.kind === "them" && last.text && last.said?.sessionId === next.said?.sessionId && isAside(last.text, "assistant")) {
    return [...page.slice(0, -1), { ...next, asides: [...(last.asides ?? []), last.text, ...(next.asides ?? [])] }, ...tail.slice(1), ...waiting];
  }
  return [...page, ...tail, ...waiting];
}

/** A row's key: the person's words keep theirs when the page brings them back. */
export const entryKey = (entry: StandingEntryDto): string => entry.clientId ?? entry.id;
