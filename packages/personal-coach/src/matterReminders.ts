// When a matter of the coach's waits for the person, they hear of it. The base
// decides when a matter speaks (`takeReminder`); here is what is the coach's
// own: its quiet hours, its messages of a day, the morning message that takes
// along what waited, and words that name nothing, for a title may speak of
// health and a notice stands on a locked screen. Server-only.
import type { SessionService, SpaceContext } from "@polyth/contracts";
import {
  lastEvents, remindWords, takeReminder,
  type MatterLog, type MatterStore, type OpenMatter, type QuietHours, type RemindFacts, type RemindNotice, type RemindState,
} from "@polyth/standing-chat/server";
import { localMinuteOfDay } from "./home.ts";
import type { CoachStore } from "./index.ts";
import { morningTakesAlong, reservedMoments } from "./moments.ts";
import { countMatterNotice, DAILY_CAP, deliveredToday, zoneOf } from "./outreach.ts";
import type { CoachActionOutcome } from "./outreachActions.ts";
import { clock as clockText, message, waitingWords } from "./outreachCopy.ts";
import type { PersonalCoachService } from "./service.ts";
import { taskNoticeBody, type ReminderNotices, type ReminderOwner } from "./taskReminders.ts";

export interface CoachMatterRemindersDeps {
  coach: Pick<PersonalCoachService, "forProject" | "mattersForProject">;
  /** The person's own space; undefined when they are no longer in it. */
  personOf(owner: ReminderOwner): SpaceContext | undefined;
  sessions(space: SpaceContext): Pick<SessionService, "snapshot">;
  log: MatterLog;
  /** How far the person has read a chat; undefined when they never opened it. */
  readThrough?(sessionId: string, userId: string): number | undefined;
  notices(): ReminderNotices | undefined;
  /** The person was told of what waits in this chat. */
  told?(sessionId: string): void;
  now(): number;
}

/** What stands in a chat for the state it waits in. */
const NEWS: Record<Exclude<RemindState, "late">, readonly string[]> = {
  question: ["question/asked"], permission: ["permission/requested"], result: ["assistant/message"], failed: ["assistant/message", "turn/stopped"],
};

const quietOf = (store: CoachStore): QuietHours | null => {
  const { quietHours: quiet } = store.reminderPrefs();
  return quiet && { from: quiet.startMinute, to: quiet.endMinute };
};

interface Known { owner: ReminderOwner; projectId: string; chats: Set<string> }

export function createCoachMatterReminders(deps: CoachMatterRemindersDeps) {
  /** Each person's conversation with a coach that has matters, and the chats of those. */
  const known = new Map<string, Known>();
  const byChat = new Map<string, Known>();
  /** Chats whose turn ended since their conversation was last looked at. */
  const woken = new Set<string>();
  let looking = false;

  const know = (owner: ReminderOwner, projectId: string, chats: readonly string[]): Known => {
    const key = [owner.spaceId, owner.userId, projectId].join("\0");
    const entry = known.get(key) ?? { owner, projectId, chats: new Set<string>() };
    for (const chat of entry.chats) if (!chats.includes(chat)) byChat.delete(chat);
    entry.chats = new Set(chats);
    for (const chat of chats) byChat.set(chat, entry);
    if (chats.length) known.set(key, entry); else known.delete(key);
    return entry;
  };

  const open = async ({ owner, projectId }: Pick<Known, "owner" | "projectId">): Promise<{ person: SpaceContext; store: CoachStore; matters: MatterStore }> => {
    const person = deps.personOf(owner);
    if (!person) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    return { person, store: await deps.coach.forProject(person, projectId), matters: await deps.coach.mattersForProject(person, projectId) };
  };

  const factsOf = (userId: string) => async ({ matter }: OpenMatter, state: RemindState): Promise<RemindFacts> => {
    if (state === "late") return {};
    const news = (await lastEvents(deps.log, matter.sessionId, NEWS[state], (events) => events.length > 0)).events.at(-1);
    if (!news) return {};
    const read = deps.readThrough?.(matter.sessionId, userId);
    const asks = state === "question" || state === "permission";
    return { seen: read !== undefined && read >= news.seq, ...(asks ? { asked: { id: news.seq, at: news.time } } : {}) };
  };

  const clockOf = (store: CoachStore) => ({ now: deps.now(), timeZone: zoneOf(store), quiet: quietOf(store) });
  /** What is to be said now. Written down as said when this returns, so it is asked for only by who says it. */
  const take = async ({ person, store, matters }: Awaited<ReturnType<typeof open>>): Promise<RemindNotice | null> => {
    const chats = new Set(matters.list().map(({ sessionId }) => sessionId).filter((id) => woken.delete(id)));
    return (await takeReminder({ matters, sessions: deps.sessions(person), facts: factsOf(person.userId), woken: chats, ...clockOf(store) })).notice;
  };
  const settle = (matters: MatterStore, about: (id: string) => boolean): void => {
    for (const { id, sessionId } of matters.list()) if (about(id)) deps.told?.(sessionId);
  };

  const remindOf = async (entry: Known): Promise<void> => {
    const notices = deps.notices();
    if (!notices) return;
    const opened = await open(entry);
    const { store, matters } = opened;
    know(entry.owner, entry.projectId, matters.list().map(({ sessionId }) => sessionId));
    if (!matters.list().length) return;
    // The person asked not to be written to at all: nobody else says it instead.
    if (!store.reminderPrefs().enabled) { settle(matters, () => true); return; }
    const muted = new Set(matters.list().filter((matter) => matter.muted).map(({ id }) => id));
    settle(matters, (id) => muted.has(id));
    const now = deps.now();
    // What they asked for later is their own hour: neither the morning nor the day's limit stands before it.
    if (!matters.list().some(({ told }) => told?.later !== undefined && told.later <= now)) {
      if (morningTakesAlong(store, now)) return;
      if (deliveredToday(store, now) + reservedMoments(store, now) >= DAILY_CAP) return;
    }
    const notice = await take(opened);
    if (!notice) return;
    const locale = store.locale() ?? "en";
    const { open: openTitle, later } = remindWords(notice, locale);
    countMatterNotice(store, now);
    await notices.deliver(entry.owner, {
      key: `personal-coach:matters:${entry.projectId}:${notice.at}`,
      // No chat is named: the host would put its title beside the words.
      title: waitingWords(locale, notice.lines.length), body: taskNoticeBody(undefined),
      projectId: entry.projectId,
      ...(notices.onAction ? { actions: [{ id: "open", title: openTitle, mode: "open" as const }, { id: "later", title: later, mode: "background" as const }], tap: "open" } : {}),
    });
    settle(matters, (id) => notice.lines.some((line) => line.id === id));
  };
  const look = (entry: Known): Promise<void> =>
    // A title may stand in an error's words: only its code is written down.
    remindOf(entry).catch((error: unknown) => console.error(`[personal-coach] reminder of matters in ${entry.projectId} failed`, (error as { code?: unknown } | null)?.code ?? ""));

  return {
    /** The matters of a conversation, as they are now. */
    know(owner: ReminderOwner, projectId: string, chats: readonly string[]): void { know(owner, projectId, chats); },
    /** One that has just begun, before anything runs in it. */
    began(owner: ReminderOwner, projectId: string, sessionId: string): void {
      know(owner, projectId, [...known.get([owner.spaceId, owner.userId, projectId].join("\0"))?.chats ?? [], sessionId]);
    },
    /** Known again after a restart. */
    async load(projects: ReadonlyArray<ReminderOwner & { projectId: string }>): Promise<void> {
      for (const { projectId, ...owner } of projects) {
        const person = deps.personOf(owner);
        if (!person) continue;
        try { know(owner, projectId, (await deps.coach.mattersForProject(person, projectId)).list().map(({ sessionId }) => sessionId)); } catch { /* damaged or gone: the coach goes on without them */ }
      }
    },
    drop(projectId: string): void { for (const entry of [...known.values()]) if (entry.projectId === projectId) know(entry.owner, projectId, []); },
    turnEnded(sessionId: string): void { if (byChat.has(sessionId)) woken.add(sessionId); },
    /** Its reminders tell how it ended and what it asks, so the chat's own notice, which names it, does not. */
    tellsItself: (sessionId: string): boolean => byChat.has(sessionId) && !!deps.notices(),
    asks(sessionId: string): "held" | false {
      const entry = byChat.get(sessionId);
      if (!entry || !deps.notices()) return false;
      woken.add(sessionId);
      void look(entry);
      return "held";
    },
    /** One look at what waits for everyone. Never two at a time. */
    async remind(): Promise<void> {
      if (looking) return;
      looking = true;
      try { for (const entry of [...known.values()]) await look(entry); } finally { looking = false; }
    },
    /** What waited for the morning goes with its message: how many, and they count as told. */
    async withMorning(owner: ReminderOwner, projectId: string): Promise<number> {
      const opened = await open({ owner, projectId });
      if (!opened.matters.list().length) return 0;
      const notice = await take(opened);
      if (!notice) return 0;
      settle(opened.matters, (id) => notice.lines.some((line) => line.id === id));
      return notice.lines.length;
    },
    /** A press on one of the notices. It opens or waits, and does nothing else. */
    async pressed(owner: ReminderOwner, projectId: string, at: number, actionId: string): Promise<CoachActionOutcome> {
      let opened: Awaited<ReturnType<typeof open>>;
      try { opened = await open({ owner, projectId }); } catch { return { status: "stale" }; }
      const { store, matters } = opened;
      const about = matters.list().filter(({ sounds }) => sounds?.includes(at));
      const locale = store.locale() ?? "en";
      const stale: CoachActionOutcome = { status: "stale", message: message(locale, "coach.outreach.stale"), open: { projectId, intent: "matters" } };
      if (actionId === "later") {
        if (!matters.later(at, clockOf(store))) return stale;
        const next = matters.list().find(({ id }) => id === about[0]?.id)?.told?.later;
        return { status: "done", ...(next === undefined ? {} : { message: message(locale, "coach.notice.snoozed", { time: clockText(localMinuteOfDay(next, zoneOf(store))) }) }) };
      }
      if (actionId !== "open") return stale;
      const [only] = about;
      // Its matters are gone: the conversation is where the rest is.
      if (!only) return { status: "done", open: { projectId, intent: "today" } };
      if (about.length !== 1) return { status: "done", open: { projectId, intent: "matters" } };
      matters.looked([only.id], deps.now());
      return { status: "done", open: { projectId, intent: `matter:${only.id}` } };
    },
  };
}

export type CoachMatterReminders = ReturnType<typeof createCoachMatterReminders>;
