import type { CoachReminderPrefs, CoachStore } from "./index.ts";
import { isCoachTimeZone, localDateAt, localInstant, localMinuteOfDay } from "./home.ts";

/** The notice service the host provides (`SERVER_VOICE_NOTICES`), narrowed. */
export interface ReminderNotices {
  deliver(account: { userId: string; spaceId: string }, notice: {
    key: string;
    title: string;
    body: string;
    projectId?: string;
  }): Promise<void>;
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
  /** Receives a message that names at most a project id. */
  log?(message: string): void;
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
const TITLE_MAX = 120;

/** `deliverMs` is `atMs`, or the end of the quiet hours it falls in. */
interface Earliest { commitmentId: string; at: string; atMs: number; deliverMs: number }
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

const isNotFound = (cause: unknown): boolean => (cause as { code?: string })?.code === "not-found";

export function createTaskReminderScheduler(options: TaskReminderOptions): TaskReminderScheduler {
  const owners = new Map<string, ReminderOwner>();
  const earliest = new Map<string, Earliest>();
  const retries = new Map<string, Retry>();
  let cancel: (() => void) | undefined;
  let disposed = false;
  let firing: Promise<void> | undefined;
  let rearmWanted = false;

  const keyOf = (item: Earliest): string => `${item.commitmentId}:${item.at}`;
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
    if (next === Infinity) return;
    const delay = Math.min(Math.max(0, next - options.now()), REMINDER_TIMER_CAP_MS);
    cancel = options.setTimer(() => { cancel = undefined; return fire(); }, delay);
  };

  const readEarliest = async (projectId: string): Promise<void> => {
    const owner = owners.get(projectId);
    if (!owner) return;
    const store = await options.storeFor(owner, projectId);
    const next = store.nextReminder();
    if (!next) { earliest.delete(projectId); retries.delete(projectId); return; }
    earliest.set(projectId, { commitmentId: next.commitment.id, at: next.commitment.reminder!.at, atMs: next.atMs, deliverMs: deliveryOf(store, next.atMs) });
  };

  const drop = (projectId: string): void => {
    owners.delete(projectId);
    earliest.delete(projectId);
    retries.delete(projectId);
  };

  const backoff = (projectId: string, item: Earliest): void => {
    const key = keyOf(item);
    const previous = retries.get(projectId);
    const attempt = previous && previous.key === key ? previous.attempt + 1 : 0;
    retries.set(projectId, { key, attempt, notBefore: options.now() + (BACKOFF_MS[attempt] ?? BACKOFF_LAST_MS) });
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
      const next = store.nextReminder();
      if (!next) { earliest.delete(projectId); retries.delete(projectId); return; }
      const item: Earliest = { commitmentId: next.commitment.id, at: next.commitment.reminder!.at, atMs: next.atMs, deliverMs: deliveryOf(store, next.atMs) };
      earliest.set(projectId, item);
      const now = options.now();
      if (item.atMs > now) return; // the earliest is still ahead
      // The master switch is off: the moment passed without a notice.
      if (!store.reminderPrefs().enabled) {
        store.markReminder(item.commitmentId, item.at, "missed");
        retries.delete(projectId);
        continue;
      }
      // Held by quiet hours: the timer is re-armed for their end (`effectiveAt`), not polled.
      if (item.deliverMs > now) return;
      const retry = retries.get(projectId);
      if (retry && retry.key === keyOf(item) && retry.notBefore > now) return;
      if (now - item.deliverMs > REMINDER_LATE_LIMIT_MS) {
        store.markReminder(item.commitmentId, item.at, "missed");
        retries.delete(projectId);
        continue;
      }
      const notices = options.notices();
      if (!notices) { backoff(projectId, item); return; }
      try {
        const name = await options.projectName(owner, projectId).catch(() => undefined);
        await notices.deliver(owner, {
          key: `personal-coach:reminder:${projectId}:${item.commitmentId}:${item.at}`,
          title: next.commitment.title.trim().slice(0, TITLE_MAX),
          body: `Coach · ${name ?? "Coach"}`,
          projectId,
        });
      } catch {
        backoff(projectId, item);
        return;
      }
      // Recorded only after `deliver` resolved. A crash right here may repeat
      // the notice once; its stable key replaces rather than stacks it.
      store.markReminder(item.commitmentId, item.at, "delivered");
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
    },
  };
}
