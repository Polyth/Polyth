// What the session service answers, over a plain list: enough to test the
// merging without a database (`packages/session/test/said.test.ts` covers that).
import type { SaidCursor, SaidMessage, SaidQuery, SessionService } from "@polyth/contracts";
import { findWords, foldedText, plainLine, searchTerms } from "@polyth/session/search-text";
import { dayOf } from "../src/days.ts";

export type FakeSessions = Pick<SessionService, "said" | "searchSaid" | "saidDays"> & { reads: string[] };

const order = (a: SaidCursor, b: SaidCursor): number =>
  a.time - b.time || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : a.seq - b.seq);
const cursorOf = (message: SaidMessage): SaidCursor => ({ time: message.time, sessionId: message.sessionId, seq: message.seq });

export function fakeSessions(messages: readonly SaidMessage[]): FakeSessions {
  const reads: string[] = [];
  const inScope = (query: Pick<SaidQuery, "sessionIds" | "from" | "to" | "before">): SaidMessage[] => messages
    .filter((message) => query.sessionIds.includes(message.sessionId)
      && message.time >= (query.from ?? 0) && message.time < (query.to ?? Infinity)
      && (!query.before || order(cursorOf(message), query.before) < 0))
    .sort((a, b) => order(cursorOf(a), cursorOf(b)));
  return {
    reads,
    async said(query) {
      reads.push("said");
      const all = inScope(query);
      const page = all.slice(-(query.limit ?? 200));
      return { messages: page, before: all.length > page.length ? cursorOf(page[0]!) : null };
    },
    async searchSaid(query) {
      reads.push("searchSaid");
      const inRole = inScope({ ...query, before: undefined }).filter((message) => !query.role || message.role === query.role)
        .map((message) => ({ message, ...foldedText(plainLine(message.text, 10_000)) }));
      const found = findWords(inRole, searchTerms(query.q));
      const left = found.items.filter(({ message }) => !query.before || order(cursorOf(message), query.before) < 0).reverse();
      const page = left.slice(0, query.limit ?? 200);
      return {
        hits: page.map(({ message, text }) => ({
          id: message.id, sessionId: message.sessionId, seq: message.seq, role: message.role, time: message.time,
          ...found.excerpt(text, 160),
        })),
        total: found.items.length,
        before: left.length > page.length ? cursorOf(page.at(-1)!.message) : null,
        ...(found.close ? { close: { words: found.close } } : {}),
      };
    },
    async saidDays(query) {
      reads.push("saidDays");
      const days = new Map<string, { day: string; from: number; to: number; user: number; assistant: number; gist?: string }>();
      for (const message of inScope(query)) {
        const key = dayOf(message.time, query.timeZone);
        const day = days.get(key) ?? { day: key, from: message.time, to: message.time, user: 0, assistant: 0 };
        day.to = message.time;
        if (message.role === "user") { day.user += 1; day.gist ??= plainLine(message.text, 160); } else day.assistant += 1;
        days.set(key, day);
      }
      return [...days.values()];
    },
  };
}

let seq = 0;
export const message = (iso: string, role: "user" | "assistant", text: string, extra: Partial<SaidMessage> = {}): SaidMessage => {
  seq += 1;
  return { id: `m${seq}`, sessionId: "s1", seq, role, text, time: Date.parse(iso), ...extra };
};
