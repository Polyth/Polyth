import type { SessionEvent, SessionProjection, SessionService } from "@polyth/contracts";

/** Chats of the project read per call, newest activity first. */
export const PERSON_SCAN_SESSIONS = 12;
export const PERSON_SCAN_EVENTS = 40;
export const PERSON_SCAN_PAGES = 2;

export interface PersonActivity {
  /** The newest message the person wrote, when one was found. */
  at?: number;
  /** A chat updated after `sinceMs` could hold a newer message the bounded scan did not reach. */
  unknown: boolean;
}

/**
 * The newest message `userId` wrote in a chat of the project. The host stamps
 * the sending person on the `user/message` of every message a signed-in person
 * sends (a password-less desktop owner included); a message without an author
 * comes from server work (agents, schedules) and is never the person's, and a
 * message a schedule, delegation or judge sent in their name carries `via` and
 * does not count either. Hidden prompts and other people's messages are not
 * counted. Bounded: at most `PERSON_SCAN_SESSIONS` chats, `PERSON_SCAN_PAGES`
 * event pages each. A chat that cannot be read rejects; a chat updated after
 * `sinceMs` that the bounds left unread makes the answer `unknown`.
 */
export async function personActivity(
  sessions: Pick<SessionService, "list" | "events">,
  input: { projectId: string; spaceId: string; userId: string; sinceMs?: number },
): Promise<PersonActivity> {
  const all = (await sessions.list(input.projectId))
    .filter((session: SessionProjection) => session.projectId === input.projectId
      && session.spaceId === input.spaceId
      && session.status !== "archived"
      && session.parentId === undefined)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const chats = all.slice(0, PERSON_SCAN_SESSIONS);
  const since = input.sinceMs ?? 0;
  let best: number | undefined;
  let unknown = all.length > chats.length && all[PERSON_SCAN_SESSIONS]!.updatedAt > since;
  for (const chat of chats) {
    // Nothing in this chat can be newer than its last update.
    if (best !== undefined && chat.updatedAt <= best) break;
    let before: number | undefined;
    let exhausted = false;
    for (let page = 0; page < PERSON_SCAN_PAGES; page++) {
      const events: SessionEvent[] = await sessions.events(chat.id, undefined, {
        limit: PERSON_SCAN_EVENTS,
        ...(before !== undefined ? { beforeSeq: before } : {}),
      });
      if (events.length === 0) { exhausted = true; break; }
      const mine = events
        .filter((event) => event.type === "user/message" && !event.ignorable
          && (event.data as { hiddenUserMessage?: unknown }).hiddenUserMessage !== true
          && (event.data as { author?: { userId?: unknown; via?: unknown } }).author?.userId === input.userId
          && (event.data as { author?: { via?: unknown } }).author?.via === undefined)
        .sort((a, b) => b.time - a.time)[0];
      if (mine) { best = Math.max(best ?? 0, mine.time); exhausted = true; break; }
      const lowest = Math.min(...events.map((event) => event.seq));
      if (events.length < PERSON_SCAN_EVENTS || lowest <= 1) { exhausted = true; break; }
      before = lowest;
    }
    if (!exhausted && chat.updatedAt > Math.max(since, best ?? 0)) unknown = true;
  }
  return { ...(best !== undefined ? { at: best } : {}), unknown };
}

/** The newest message `userId` wrote in a chat of the project, or `undefined` ({@link personActivity}). */
export async function lastPersonMessageAt(
  sessions: Pick<SessionService, "list" | "events">,
  input: { projectId: string; spaceId: string; userId: string },
): Promise<number | undefined> {
  return (await personActivity(sessions, input)).at;
}
