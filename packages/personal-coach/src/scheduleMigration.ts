/**
 * The one-time move off Schedule. Earlier versions kept the morning, evening
 * and weekly chats as Schedule tasks; they are now coach moments in the
 * person's own store (`moments.ts`). This is the only code that still talks to
 * the `agents` service: it copies the person's owned Coach tasks into
 * `coach_moments` once, then removes them. Idempotent; a failed removal is
 * retried on the next start or route call, and the marker is set only when
 * nothing is left to remove.
 */
import type { CoachMomentKind, CoachStore } from "./index.ts";
import { DEFAULT_WEEKLY_DAY, momentOf } from "./moments.ts";
import { isCoachScheduleTitle, isDailyTitle, isEveningTitle, type CoachScheduleTask } from "./onboarding.ts";

/** The part of Schedule the cleanup needs. */
export interface CoachScheduleCleanup {
  list(projectId?: string): CoachScheduleTask[];
  remove(id: string): boolean;
}

/** The tasks of the service, or none while Schedule has not built its store. */
export function listScheduledTasks(schedule: CoachScheduleCleanup | undefined, projectId?: string): CoachScheduleTask[] | undefined {
  if (!schedule) return undefined;
  try {
    return schedule.list(projectId);
  } catch (cause) {
    if ((cause as { code?: string }).code === "unavailable") return undefined;
    throw cause;
  }
}

function simpleCron(task: CoachScheduleTask): { minute: number; hour: number; day?: number } | undefined {
  if (task.cadence?.kind !== "cron" || typeof task.cadence.expression !== "string") return undefined;
  const fields = task.cadence.expression.trim().split(/\s+/);
  if (fields.length !== 5) return undefined;
  const [minuteRaw, hourRaw, dom, month, dayRaw] = fields;
  if (!/^\d+$/.test(minuteRaw!) || !/^\d+$/.test(hourRaw!) || dom !== "*" || month !== "*") return undefined;
  const minute = Number(minuteRaw);
  const hour = Number(hourRaw);
  if (minute > 59 || hour > 23) return undefined;
  if (dayRaw === "*") return { minute, hour };
  if (/^[0-6]$/.test(dayRaw!)) return { minute, hour, day: Number(dayRaw) };
  return undefined;
}

const kindOf = (task: CoachScheduleTask): CoachMomentKind => isDailyTitle(task.title) ? "morning" : isEveningTitle(task.title) ? "evening" : "weekly";

export interface ScheduleMigrationResult {
  /** `done`: the marker is set. `pending`: Schedule is unavailable or a removal failed; tried again later. */
  state: "done" | "already" | "pending";
  moved: number;
}

/**
 * Copy `userId`'s owned Coach tasks of `projectIds` into the store's moments
 * (a moment that already has a setting is kept as it is), remove them, and
 * remove the Coach tasks of these projects that have no owner. Without
 * Schedule nothing is moved and the defaults stay.
 */
export function migrateCoachSchedule(input: {
  store: CoachStore;
  schedule: CoachScheduleCleanup | undefined;
  userId: string;
  projectIds: readonly string[];
}): ScheduleMigrationResult {
  const { store } = input;
  if (store.momentsMigrated()) return { state: "already", moved: 0 };
  let moved = 0;
  let clean = true;
  const stored = new Set(store.moments().map((moment) => moment.kind));
  for (const projectId of input.projectIds) {
    const tasks = listScheduledTasks(input.schedule, projectId);
    if (!tasks) return { state: "pending", moved };
    for (const task of tasks) {
      if (!isCoachScheduleTitle(task.title)) continue;
      if (task.ownerUserId && task.ownerUserId !== input.userId) continue;
      try {
        if (task.ownerUserId) {
          const kind = kindOf(task);
          if (!stored.has(kind)) {
            const cron = simpleCron(task);
            const base = momentOf(store, kind);
            store.setMoment({
              kind,
              // Switching a chat off removed its task, so the person's choice is that the task exists; a
              // paused one (the master switch, or the package having been stopped) was still chosen.
              enabled: true,
              minuteOfDay: cron ? cron.hour * 60 + cron.minute : base.minuteOfDay,
              ...(kind === "weekly" ? { weekday: cron?.day ?? base.weekday ?? DEFAULT_WEEKLY_DAY } : {}),
            });
            stored.add(kind);
            moved++;
          }
        }
        input.schedule!.remove(task.id);
      } catch {
        clean = false;
      }
    }
  }
  if (!clean) return { state: "pending", moved };
  store.markMomentsMigrated();
  return { state: "done", moved };
}
