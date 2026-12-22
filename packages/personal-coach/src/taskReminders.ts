import type { CoachReminderPrefs, CoachStore } from "./index.ts";
import { nextPracticeNotice, practiceNoticeText } from "./practiceNotices.ts";
import { isCoachTimeZone, localDateAt, localInstant, localMinuteOfDay } from "./home.ts";
import {
  EASY_LATER_LATE_MS, INITIATIVE_LATE_MS, deliveredToday, lastActivityMs, endOfLocalDay, nextOutreach, notTwiceApplies, outreachGate,
  practicedOn, zoneOf, type OutreachDue,
} from "./outreach.ts";
import { outreachContent, practiceActions, taskActions, type NoticeAction, TAP } from "./outreachNotice.ts";
import { ensureWeeks, weekForMoment } from "./weeks.ts";
import { activeHoldFor, allowsEasier, heldView, isPracticeTask } from "./holds.ts";
import { openReview, sayReview, waitsForHowNow } from "./lines.ts";
import { waitingWords } from "./outreachCopy.ts";
import {
  MOMENT_LATE_MS, eveningDigest, eveningPayload, isMomentKind, momentOf, questionOf, reservedMoments, weeklyHasData,
} from "./moments.ts";

/** The notice service the host provides (`SERVER_VOICE_NOTICES`), narrowed. */
export interface ReminderNotices {
  deliver(account: { userId: string; spaceId: string }, notice: {
    key: string;
    title: string;
    body: string;
    projectId?: string;
    /** 1..2 buttons; sent only when the host has `onAction`. */
    actions?: NoticeAction[];
    /** What a tap on the notice itself does; never drawn as a button. */
    tap?: string;
    /** Epoch ms after which the buttons and the tap are gone. */
    expiresAt?: number;
  }): Promise<void>;
  /** Present on a host that supports notification buttons; absent on an older one. */
  onAction?(namespace: string, handler: (input: {
    account: { userId: string; spaceId: string };
    notification: { id: string; key: string; projectId?: string; sessionId?: string };
    actionId: string;
  }) => Promise<{
    status: "done" | "answered" | "stale";
    /** For `answered`: the action that decided it earlier. */
    actionId?: string;
    message?: string;
    open?: { projectId: string; sessionId?: string; intent?: string };
  }>): () => void;
  /** Present on a host that can settle a notice answered elsewhere (the Today card). */
  resolve?(account: { userId: string; spaceId: string }, key: string, acted: { actionId: string; message?: string }): Promise<void>;
}

export interface TaskReminderOptions {
  now(): number;
  /** Schedules `run` once after `ms`; returns how to cancel it. */
  setTimer(run: () => void | Promise<void>, ms: number): () => void;
  /** Resolved at fire time, never at registration. */
  notices(): ReminderNotices | undefined;
  /** The owner's store for a project; throws `not-found` when it is gone. */
  storeFor(owner: ReminderOwner, projectId: string): Promise<CoachStore>;
  projectName(owner: ReminderOwner, projectId: string): Promise<string | undefined>;
  /** Coach projects of every Space with their owners; absent on older hosts. */
  listProjects?(): Array<{ id: string; spaceId: string; ownerUserId?: string }> | undefined;
  /** How many matters waited for the morning message; they count as told with it. */
  waitedForMorning?(owner: ReminderOwner, projectId: string): Promise<number>;
  /** Receives a message that names at most a project id. */
  log?(message: string): void;
  /** The newest instant this person wrote in a chat of the project, or `undefined`
   *  when there is none; rejects when the chats cannot be read. Silence only. */
  lastPersonMessageAt?(owner: ReminderOwner, projectId: string, sinceMs?: number): Promise<number | undefined | { at?: number; unknown: boolean }>;
}

export interface ReminderOwner { userId: string; spaceId: string }

export interface TaskReminderScheduler {
  /** Remember whose project this is (route, tool, `onProjectCreated`). */
  learn(projectId: string, owner: ReminderOwner): void;
  /** Re-read the project's earliest pending reminder after any change to it. */
  refresh(projectId: string): Promise<void>;
  /** Build the index from the host's project list, one store at a time. */
  start(): Promise<void>;
  drop(projectId: string): void;
  dispose(): void;
}

/** A single timeout never exceeds this; the timer re-arms. */
export const REMINDER_TIMER_CAP_MS = 6 * 60 * 60 * 1000;
/** Later than this after its instant a reminder is recorded as missed, not sent. */
export const REMINDER_LATE_LIMIT_MS = 6 * 60 * 60 * 1000;
const BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
const BACKOFF_LAST_MS = 30 * 60_000;
/** Reads of the person's chats tried per silence key before the message is held as unreadable. */
const SILENCE_READ_ATTEMPTS = 3;
const TITLE_MAX = 120;

/** The body of a task notice: the project's name after "Coach · ", or "Coach" alone when the name is missing or is "Coach". */
export const taskNoticeBody = (name: string | undefined): string => {
  const trimmed = name?.trim();
  return !trimmed || trimmed.toLowerCase() === "coach" ? "Coach" : `Coach · ${trimmed}`;
};

/** `deliverMs` is `atMs`, or the end of the quiet hours it falls in. */
interface Earliest {
  /** A task reminder (commitment id) or a practice notice (routine id). */
  kind: "task" | "practice" | "outreach";
  /** Practice: the routine id; outreach: its key. */
  commitmentId: string;
  /** The reminder instant (task) or the practice's local day (practice). */
  at: string;
  atMs: number;
  deliverMs: number;
  /** Practice only: the practice's own start; the notice is `missed` once it has passed. */
  startMs?: number;
  /** Outreach only. */
  outreach?: OutreachDue;
}
interface Retry { key: string; attempt: number; notBefore: number }

/**
 * When a notice due at `atMs` may be delivered: `atMs` itself, or the end of
 * the quiet hours it falls in (local wall clock in `timeZone`, so a DST day
 * still ends at the stated clock time).
 */
export function quietDeliveryAt(
  atMs: number,
  timeZone: string,
  quiet: CoachReminderPrefs["quietHours"],
): number {
  if (!quiet || !isCoachTimeZone(timeZone)) return atMs;
  const { startMinute, endMinute } = quiet;
  const minute = localMinuteOfDay(atMs, timeZone);
  const wraps = startMinute > endMinute;
  const inside = wraps ? minute >= startMinute || minute < endMinute : minute >= startMinute && minute < endMinute;
  if (!inside) return atMs;
  const day = localDateAt(atMs, timeZone);
  // Inside the late-evening part of a wrapping window the end is tomorrow.
  const endDay = wraps && minute >= startMinute
    ? (() => { const next = new Date(Date.UTC(day.year, day.month - 1, day.day + 1)); return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }; })()
    : day;
  return Math.max(atMs, localInstant(endDay, endMinute, timeZone));
}

const deliveryOf = (store: CoachStore, atMs: number): number =>
  quietDeliveryAt(atMs, store.profile().timeZone, store.reminderPrefs().quietHours);

/** The earliest open item of a project: its next task reminder or practice notice. */
const earliestOf = (store: CoachStore, nowMs: number, chatMessageAt?: number): Earliest | undefined => {
  const task = store.nextReminder();
  const taskItem: Earliest | undefined = task
    ? { kind: "task", commitmentId: task.commitment.id, at: task.commitment.reminder!.at, atMs: task.atMs, deliverMs: deliveryOf(store, task.atMs) }
    : undefined;
  const practice = nextPracticeNotice(store, nowMs);
  const practiceItem: Earliest | undefined = practice
    // Quiet hours never move a practice notice.
    ? { kind: "practice", commitmentId: practice.routine.id, at: practice.dateKey, atMs: practice.atMs, deliverMs: practice.atMs, startMs: practice.startMs }
    : undefined;
  const due = nextOutreach(store, nowMs, chatMessageAt);
  const outreachItem: Earliest | undefined = due
    ? { kind: "outreach", commitmentId: due.key, at: due.dateKey, atMs: due.atMs, deliverMs: due.atMs, outreach: due }
    : undefined;
  return [taskItem, practiceItem, outreachItem].reduce<Earliest | undefined>(
    (best, item) => item && (!best || item.atMs < best.atMs) ? item : best, undefined);
};

/** Buttons, the tap and their expiry, only when the host can take them. */
const withActions = (
  notices: ReminderNotices, actions: NoticeAction[], expiresAt: number,
): { actions?: NoticeAction[]; tap?: string; expiresAt?: number } =>
  notices.onAction ? { actions, tap: TAP, expiresAt } : {};

const isNotFound = (cause: unknown): boolean => (cause as { code?: string })?.code === "not-found";

export function createTaskReminderScheduler(options: TaskReminderOptions): TaskReminderScheduler {
  const owners = new Map<string, ReminderOwner>();
  const earliest = new Map<string, Earliest>();
  const retries = new Map<string, Retry>();
  /** When each project's local day ends: its messages of the day are known only for the day it is, so then it is read again. */
  const dayEnds = new Map<string, number>();
  /** What the chats showed about the person: their newest message, and which silence keys were checked. */
  const chats = new Map<string, {
    at: number; checked: Set<string>;
    /** Failed reads per silence key, and the keys whose answer stays unknown or unreadable. */
    failures: Map<string, number>; holds: Map<string, "unknown" | "unreadable">;
  }>();
  /** What a morning message takes along, by its row: kept while its delivery is tried again. */
  const along = new Map<string, number>();
  let cancel: (() => void) | undefined;
  let disposed = false;
  let firing: Promise<void> | undefined;
  let rearmWanted = false;

  const keyOf = (item: Earliest): string => `${item.kind}:${item.commitmentId}:${item.at}`;
  const effectiveAt = (projectId: string, item: Earliest): number => {
    const retry = retries.get(projectId);
    return retry && retry.key === keyOf(item) ? Math.max(item.deliverMs, retry.notBefore) : item.deliverMs;
  };

  const arm = (): void => {
    cancel?.();
    cancel = undefined;
    if (disposed) return;
    let next = Infinity;
    for (const [projectId, item] of earliest) next = Math.min(next, effectiveAt(projectId, item));
    for (const end of dayEnds.values()) next = Math.min(next, end);
    if (next === Infinity) return;
    const delay = Math.min(Math.max(0, next - options.now()), REMINDER_TIMER_CAP_MS);
    cancel = options.setTimer(() => { cancel = undefined; return fire(); }, delay);
  };

  const readEarliest = async (projectId: string): Promise<void> => {
    const owner = owners.get(projectId);
    if (!owner) return;
    const store = await options.storeFor(owner, projectId);
    const { rhythm } = store.profile();
    if (rhythm === "active" || rhythm === "moderate" || store.moments().some(({ enabled }) => enabled)) dayEnds.set(projectId, endOfLocalDay(store, options.now()));
    else dayEnds.delete(projectId);
    const next = earliestOf(store, options.now(), chats.get(projectId)?.at);
    if (!next) { earliest.delete(projectId); retries.delete(projectId); return; }
    earliest.set(projectId, next);
  };

  const drop = (projectId: string): void => {
    owners.delete(projectId);
    earliest.delete(projectId);
    retries.delete(projectId);
    dayEnds.delete(projectId);
    chats.delete(projectId);
  };

  const backoff = (projectId: string, item: Earliest): void => {
    const key = keyOf(item);
    const previous = retries.get(projectId);
    const attempt = previous && previous.key === key ? previous.attempt + 1 : 0;
    retries.set(projectId, { key, attempt, notBefore: options.now() + (BACKOFF_MS[attempt] ?? BACKOFF_LAST_MS) });
  };

  /**
   * One outreach item: materialize its row, apply the gates, then deliver or
   * record why not. `stop` leaves the item for a later pass (retry, hold for a
   * check), `next` moves on to the following item of the project.
   */
  const processOutreach = async (
    projectId: string, owner: ReminderOwner, store: CoachStore, item: Earliest, now: number,
  ): Promise<"next" | "stop"> => {
    const due = item.outreach!;
    // The weekly summary is built whatever the notice setting says; this item is not a message.
    if (due.build) {
      try { ensureWeeks(store, now); } catch { backoff(projectId, item); return "stop"; }
      retries.delete(projectId);
      return "next";
    }
    if (due.review) {
      try { if (!sayReview(store, now)) return "stop"; } catch { backoff(projectId, item); return "stop"; }
      retries.delete(projectId);
      return "next";
    }
    const prefs = store.reminderPrefs();
    const zone = zoneOf(store);
    // Silence counts the person's chat messages too: look once per key before deciding.
    if (due.kind === "silence" && !due.rowId && prefs.enabled) {
      const state = chats.get(projectId) ?? { at: 0, checked: new Set<string>(), failures: new Map(), holds: new Map() };
      if (!state.checked.has(due.key)) {
        if (!options.lastPersonMessageAt) { state.checked.add(due.key); chats.set(projectId, state); return "next"; }
        const wait = retries.get(projectId);
        if (wait && wait.key === keyOf(item) && wait.notBefore > now) return "stop";
        try {
          const found = await options.lastPersonMessageAt(owner, projectId, lastActivityMs(store, state.at));
          const at = typeof found === "object" ? found.at : found;
          if (typeof found === "object" && found.unknown) state.holds.set(due.key, "unknown");
          state.at = Math.max(state.at, at ?? 0);
          state.checked.add(due.key);
          chats.set(projectId, state);
          return "next"; // the candidate is re-derived with that activity
        } catch {
          // At most 3 reads per key: then the message is held, not retried for ever.
          const failed = (state.failures.get(due.key) ?? 0) + 1;
          state.failures.set(due.key, failed);
          chats.set(projectId, state);
          if (failed >= SILENCE_READ_ATTEMPTS) {
            state.holds.set(due.key, "unreadable");
            state.checked.add(due.key);
            retries.delete(projectId);
            return "next";
          }
          backoff(projectId, item);
          return "stop";
        }
      }
    }
    // A moment states what it says when it is written: the day's records, read once.
    const moment = isMomentKind(due.kind);
    const digest = moment && due.kind === "evening" && !due.rowId ? eveningDigest(store, now) : undefined;
    // The weekly notice points at the week it speaks of; with no records there is no week and no link.
    const week = due.kind === "weekly" && !due.rowId ? weekForMoment(store, due.atMs, now) : undefined;
    // Strong pain without an answer: "How is it now?" is this morning's question, said and sent as one.
    const strong = due.kind === "morning" && waitsForHowNow(store, now);
    if (strong && !due.rowId) {
      try { sayReview(store, now); } catch { backoff(projectId, item); return "stop"; }
    }
    const question = strong ? openReview(store, now)?.id : undefined;
    const created = due.rowId
      ? { row: store.getOutreach(due.rowId)!, created: false }
      : store.createOutreach({
          kind: due.kind, key: due.key, ...(due.routineId ? { routineId: due.routineId } : {}),
          dateKey: due.dateKey, dueAt: due.atMs,
          payload: digest ? eveningPayload(digest) : week ? { weekId: week.id, weekKey: week.weekKey } : question ? { line: question } : due.payload,
          expiresAt: endOfLocalDay(store, Math.max(now, due.atMs)),
        });
    const row = created.row;
    if (row.status !== "pending") return "next";
    const settle = (status: "held" | "dropped", reason: string): "next" => {
      along.delete(row.id);
      store.markOutreach(row.id, { status, reason });
      retries.delete(projectId);
      return "next";
    };
    // Late: an initiative (after-skip, silence) is no longer worth sending; a requested reminder waits longer.
    const lateMs = moment ? MOMENT_LATE_MS : due.kind === "easy-later" ? EASY_LATER_LATE_MS : INITIATIVE_LATE_MS;
    if (now - due.atMs > lateMs) return settle("dropped", "late");
    if (moment) {
      // Switched off since it was written, or nothing to say: silent, and its cap slot is free.
      if (!momentOf(store, due.kind as "morning" | "evening" | "weekly").enabled) return settle("dropped", "disabled");
      if (due.kind === "evening" && !digest && !due.rowId) return settle("dropped", "no-data");
      if (due.kind === "weekly" && !weeklyHasData(store, now)) return settle("dropped", "no-data");
    }
    // The person's chat activity could not be read, or not fully: never decide silence on it.
    const hold = due.kind === "silence" ? chats.get(projectId)?.holds.get(due.key) : undefined;
    if (hold) return settle("held", hold);
    if (due.kind !== "silence" && !moment) {
      const routine = row.routineId ? store.getRoutine(row.routineId) : undefined;
      if (!routine || routine.status !== "active" || practicedOn(store, routine.id, row.dateKey)
        || (store.getRoutineOccurrence(routine.id, row.dateKey) !== undefined)) return settle("dropped", "stale");
      // It began to rest after this was planned: nothing calls to it, unless the easier version is all right.
      const rests = activeHoldFor(store.listPracticeHolds({ activeOnly: true }), routine.id, row.dateKey);
      if (rests && (due.kind === "after-skip" || !allowsEasier(heldView(rests)))) return settle("dropped", "stale");
    }
    const gate = outreachGate({
      kind: due.kind, enabled: prefs.enabled, rhythm: store.profile().rhythm, quiet: prefs.quietHours,
      minuteOfDay: localMinuteOfDay(now, zone),
      loadToday: deliveredToday(store, now) + reservedMoments(store, now),
    });
    if (gate !== "ok") return settle(gate === "cap" || gate === "quiet" ? "held" : "dropped", gate);
    // Answered before it went out, or not to be asked now: no other question takes its place.
    const carries = questionOf(row);
    if ((strong || carries) && (!carries || carries !== question)) return settle("dropped", "stale");
    const retry = retries.get(projectId);
    if (retry && retry.key === keyOf(item) && retry.notBefore > now) return "stop";
    const notices = options.notices();
    if (!notices) { backoff(projectId, item); return "stop"; }
    const locale = store.locale() ?? "en";
    const content = outreachContent(store, row, locale);
    if (due.kind === "morning" && !along.has(row.id)) {
      along.set(row.id, await options.waitedForMorning?.(owner, projectId).catch(() => 0) ?? 0);
    }
    const waited = along.get(row.id) ?? 0;
    try {
      await notices.deliver(owner, {
        key: `personal-coach:outreach:${projectId}:${row.id}`,
        title: content.title,
        body: waited ? `${content.body} ${waitingWords(locale, waited)}` : content.body,
        projectId,
        ...withActions(notices, content.noticeActions ?? content.actions, row.expiresAt ?? endOfLocalDay(store, now)),
      });
    } catch {
      backoff(projectId, item);
      return "stop";
    }
    along.delete(row.id);
    store.markOutreach(row.id, { status: "sent", sentAt: options.now() });
    retries.delete(projectId);
    return "next";
  };

  /** Deliver everything due in one project; leaves its index entry on the next one. */
  const processProject = async (projectId: string): Promise<void> => {
    const owner = owners.get(projectId);
    if (!owner) { earliest.delete(projectId); return; }
    const known = options.listProjects?.();
    if (known && !known.some((project) => project.id === projectId)) { drop(projectId); return; }
    let store: CoachStore;
    try {
      store = await options.storeFor(owner, projectId);
    } catch (cause) {
      if (isNotFound(cause)) { drop(projectId); return; }
      const item = earliest.get(projectId);
      if (item) backoff(projectId, item);
      return;
    }
    for (let guard = 0; guard < 500 && !disposed; guard++) {
      const item = earliestOf(store, options.now(), chats.get(projectId)?.at);
      if (!item) { earliest.delete(projectId); retries.delete(projectId); return; }
      earliest.set(projectId, item);
      const now = options.now();
      if (item.atMs > now) return; // the earliest is still ahead
      const record = (state: "delivered" | "missed"): void => {
        if (item.kind === "practice") store.markPracticeNotice(item.commitmentId, item.at, state);
        else if (item.kind === "task") store.markReminder(item.commitmentId, item.at, state);
      };
      if (item.kind === "outreach") {
        const step = await processOutreach(projectId, owner, store, item, now);
        if (step === "stop") return;
        continue;
      }
      if (item.kind === "practice" && activeHoldFor(store.listPracticeHolds({ activeOnly: true }), item.commitmentId, item.at)) {
        retries.delete(projectId);
        continue;
      }
      // A task done step by step rests like a practice; the reminder of a plain one still comes.
      if (item.kind === "task") {
        const task = store.getCommitment(item.commitmentId);
        if (task && isPracticeTask(task) && activeHoldFor(store.listPracticeHolds({ activeOnly: true }), task.id, localDateAt(now, zoneOf(store)).key)) {
          record("missed");
          retries.delete(projectId);
          continue;
        }
      }
      // The master switch is off: the moment passed without a notice.
      if (!store.reminderPrefs().enabled) {
        record("missed");
        retries.delete(projectId);
        continue;
      }
      // Held by quiet hours: the timer is re-armed for their end (`effectiveAt`), not polled.
      if (item.deliverMs > now) return;
      const retry = retries.get(projectId);
      if (retry && retry.key === keyOf(item) && retry.notBefore > now) return;
      // A practice notice is useless once the practice has begun; a task reminder waits up to the late limit.
      const tooLate = item.kind === "practice" ? now > item.startMs! : now - item.deliverMs > REMINDER_LATE_LIMIT_MS;
      if (tooLate) {
        record("missed");
        retries.delete(projectId);
        continue;
      }
      const notices = options.notices();
      if (!notices) { backoff(projectId, item); return; }
      try {
        if (item.kind === "practice") {
          const routine = store.getRoutine(item.commitmentId);
          if (!routine) { record("missed"); continue; }
          const locale = store.locale() ?? "en";
          const text = practiceNoticeText(routine, { locale, notTwice: notTwiceApplies(store, routine, item.at) });
          await notices.deliver(owner, {
            key: `personal-coach:practice:${projectId}:${item.commitmentId}:${item.at}`,
            title: text.title,
            body: text.body,
            projectId,
            ...withActions(notices, practiceActions(routine, locale), item.startMs! + 3 * 3_600_000),
          });
        } else {
          const commitment = store.getCommitment(item.commitmentId);
          const name = await options.projectName(owner, projectId).catch(() => undefined);
          await notices.deliver(owner, {
            key: `personal-coach:reminder:${projectId}:${item.commitmentId}:${item.at}`,
            title: (commitment?.title ?? "").trim().slice(0, TITLE_MAX),
            body: taskNoticeBody(name),
            projectId,
            ...withActions(notices, taskActions(store.locale() ?? "en"), options.now() + 12 * 3_600_000),
          });
        }
      } catch {
        backoff(projectId, item);
        return;
      }
      // Recorded only after `deliver` resolved. A crash right here may repeat
      // the notice once; its stable key replaces rather than stacks it.
      record("delivered");
      retries.delete(projectId);
    }
  };

  async function fire(): Promise<void> {
    if (firing) { rearmWanted = true; return firing; }
    firing = (async () => {
      // Yield first: a pass that finds nothing due has no other await, so its
      // `finally` would otherwise run before `firing` is assigned and leave a
      // finished promise behind, turning every later fire into a no-op.
      await Promise.resolve();
      try {
        do {
          rearmWanted = false;
          const now = options.now();
          for (const [projectId, end] of [...dayEnds]) {
            if (disposed) return;
            if (end > now) continue;
            try { await readEarliest(projectId); } catch (cause) {
              if (isNotFound(cause)) drop(projectId); else dayEnds.set(projectId, now + BACKOFF_LAST_MS);
            }
          }
          for (const [projectId, item] of [...earliest]) {
            if (disposed) return;
            if (effectiveAt(projectId, item) > now) continue;
            try { await processProject(projectId); } catch { backoff(projectId, item); }
          }
        } while (rearmWanted && !disposed);
      } finally {
        firing = undefined;
        arm();
      }
    })();
    return firing;
  }

  return {
    learn(projectId, owner) {
      if (!disposed) owners.set(projectId, owner);
    },
    async refresh(projectId) {
      if (disposed) return;
      try { await readEarliest(projectId); } catch (cause) {
        if (isNotFound(cause)) drop(projectId);
        return;
      }
      arm();
    },
    async start() {
      const listed = options.listProjects?.();
      if (!listed) return;
      const logged = new Set<string>();
      for (const project of listed) {
        if (disposed) return;
        if (!project.ownerUserId) continue;
        owners.set(project.id, { userId: project.ownerUserId, spaceId: project.spaceId });
        try {
          await readEarliest(project.id);
        } catch {
          if (!logged.has(project.id)) { logged.add(project.id); options.log?.(`Coach reminders: could not read project ${project.id}`); }
        }
      }
      arm();
    },
    drop(projectId) {
      drop(projectId);
      if (!disposed) arm();
    },
    dispose() {
      disposed = true;
      cancel?.();
      cancel = undefined;
      owners.clear();
      earliest.clear();
      retries.clear();
      dayEnds.clear();
    },
  };
}
