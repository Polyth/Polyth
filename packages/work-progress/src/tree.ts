// A work on the server: the chat on top, and everyone it or its helpers opened.
import type { SessionEvent, SessionPersistence, SessionProjection, SessionService, SessionSummaryQuery } from "@polyth/contracts";
import { isHelper } from "./work.ts";

type Log = Pick<SessionPersistence, "projection" | "events" | "eventsOfTypes">;

const HELPERS_MAX = 1_000;
const PAGE = 100;
const EVENTS_PAGE = 500;

/** A chat and everyone it works for, up to the main chat of the work. */
export async function wayUp(sessions: Pick<SessionService, "snapshot">, sessionId: string): Promise<SessionProjection[]> {
  let chat = await sessions.snapshot(sessionId);
  const up = [chat];
  while (isHelper(chat) && !up.some(({ id }) => id === chat.parentId)) {
    // One the reader may not open, or that is gone, ends the way up.
    const above = await sessions.snapshot(chat.parentId!).catch(() => undefined);
    if (!above) break;
    up.push(chat = above);
  }
  return up;
}

/** The chat a helper works for, however deep; any other chat is its own. */
export const mainChat = async (sessions: Pick<SessionService, "snapshot">, sessionId: string): Promise<SessionProjection> =>
  (await wayUp(sessions, sessionId)).at(-1)!;

/** Everyone under a chat, a level at a time, with what each of them spent. */
export async function helpersOf(sessions: Pick<SessionService, "summaries">, log: Log, mainId: string): Promise<SessionProjection[]> {
  const read = sessions.summaries;
  if (!read) return [];
  const found = new Map<string, SessionProjection>();
  for (let level = [mainId]; level.length && found.size < HELPERS_MAX;) {
    const below: string[] = [];
    for (let from = 0; from < level.length; from += PAGE) {
      let cursor: SessionSummaryQuery["cursor"];
      do {
        const page = await read.call(sessions, { parentIds: level.slice(from, from + PAGE), limit: PAGE, ...(cursor ? { cursor } : {}) });
        for (const row of page.sessions) {
          if (row.id === mainId || found.has(row.id)) continue;
          // A row of the list has no spending; the chat's own record does.
          const own = await log.projection(row.id);
          found.set(row.id, { ...row, ...(own?.costTotal ? { costTotal: own.costTotal } : {}), ...(own?.tokenTotals ? { tokenTotals: own.tokenTotals } : {}) });
          below.push(row.id);
        }
        cursor = page.complete ? undefined : page.next;
      } while (cursor && found.size < HELPERS_MAX);
    }
    level = below;
  }
  return [...found.values()];
}

/** Every event of these types, oldest first. */
export async function typedEvents(log: Log, sessionId: string, types: readonly string[]): Promise<SessionEvent[]> {
  if (!log.eventsOfTypes) return (await log.events(sessionId)).filter(({ type }) => types.includes(type));
  const found: SessionEvent[] = [];
  for (let after = 0; ;) {
    const page = await log.eventsOfTypes(sessionId, types, after, Number.MAX_SAFE_INTEGER, EVENTS_PAGE);
    found.push(...page);
    if (page.length < EVENTS_PAGE) return found;
    after = page.at(-1)!.seq;
  }
}
