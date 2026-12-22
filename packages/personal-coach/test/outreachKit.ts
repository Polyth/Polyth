import { join } from "node:path";
import { tmpdir } from "node:os";
import { createCoachStore, type CoachRoutine, type CoachStore } from "../src/index.ts";
import { createTaskReminderScheduler, type ReminderNotices, type ReminderOwner } from "../src/taskReminders.ts";
import { tempDir } from "./tempDir.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** A Tuesday, 00:00 UTC. */
export const D0 = Date.parse("2030-01-01T00:00:00.000Z");
/** `HH:MM` of day `day` (0 = D0) in UTC. */
export const at = (day: number, hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return D0 + day * DAY + h * HOUR + m * MIN;
};
export const OWNER: ReminderOwner = { userId: "alice", spaceId: "space-a" };

/** A store on its own clock, in UTC, with the plan started in the given rhythm. */
export function plannedStore(options: { rhythm?: "active" | "moderate" | "off" | null; startMs?: number; zone?: string } = {}) {
  const clock = { t: options.startMs ?? D0 };
  const dir = tempDir(join(tmpdir(), "polyth-coach-outreach-"));
  const store = createCoachStore(join(dir, "coach.db"), { now: () => clock.t });
  store.updateProfile({ timeZone: options.zone ?? "UTC", onboardingState: "complete", ...(options.rhythm === null ? {} : { rhythm: options.rhythm ?? "active" }) });
  return { store, clock };
}

export function addRoutine(store: CoachStore, input: { title?: string; minute: number; minutes?: number; easy?: number | null; cadence?: CoachRoutine["cadence"] }): CoachRoutine {
  return store.createRoutine({
    title: input.title ?? "Morning run",
    cadence: input.cadence ?? { kind: "daily" },
    preferredMinuteOfDay: input.minute,
    minutes: input.minutes ?? 20,
    ...(input.easy === null ? {} : { easy: { minutes: input.easy ?? 5, summary: "Just walk" } }),
    steps: [{ title: "Warm up", minutes: 3 }],
  });
}

interface FakeTimer { ms: number; run(): void | Promise<void>; cancelled: boolean; done: boolean }

/** The scheduler on a fake clock with one project; `deliver` records every notice. */
export function schedulerKit(setup: {
  store: CoachStore;
  clock: { t: number };
  withActions?: boolean;
  chatAt?: () => Promise<number | undefined | { at?: number; unknown: boolean }>;
}) {
  const timers: FakeTimer[] = [];
  const delivered: Array<Record<string, unknown>> = [];
  const failing = { deliver: 0 };
  const notices: ReminderNotices = {
    async deliver(_account, notice) {
      if (failing.deliver > 0) { failing.deliver -= 1; throw new Error("down"); }
      delivered.push(notice as unknown as Record<string, unknown>);
    },
    ...(setup.withActions === false ? {} : { onAction: () => () => {} }),
  };
  const scheduler = createTaskReminderScheduler({
    now: () => setup.clock.t,
    setTimer(run, ms) {
      const timer: FakeTimer = { ms, run, cancelled: false, done: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    notices: () => notices,
    storeFor: async () => setup.store,
    projectName: async () => "Coach",
    ...(setup.chatAt ? { lastPersonMessageAt: setup.chatAt } : {}),
  });
  scheduler.learn("p1", OWNER);
  return {
    scheduler, delivered, failing, timers,
    armed: () => { const last = timers.at(-1); return last && !last.cancelled && !last.done ? last : undefined; },
    /** Move the clock and run the armed timer. */
    async runAt(ms: number): Promise<void> {
      setup.clock.t = ms;
      const timer = timers.at(-1);
      if (timer && !timer.cancelled && !timer.done) { timer.done = true; await timer.run(); }
      else await scheduler.refresh("p1");
    },
  };
}

/** `count` coach moments still to come today (23:59), which count against the daily cap. */
export function reserveMoments(store: CoachStore, nowMs: number, count: number): void {
  const weekday = new Date(nowMs).getUTCDay();
  const kinds = ["morning", "evening", "weekly"] as const;
  for (const kind of kinds.slice(0, count)) store.setMoment({ kind, enabled: true, minuteOfDay: 1439, ...(kind === "weekly" ? { weekday } : {}) });
}
