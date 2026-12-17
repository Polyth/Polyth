import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { createTaskReminderScheduler, type ReminderNotices } from "../src/taskReminders.ts";
import { practiceNoticeText } from "../src/practiceNotices.ts";
import { tempDir } from "./tempDir.ts";

const OWNER = { userId: "alice", spaceId: "space-a" };
const PROJECT = "coach-1";
const MIN = 60_000;

function rig(startIso: string, timeZone = "UTC") {
  const clock = { t: Date.parse(startIso) };
  const dir = tempDir(join(tmpdir(), "polyth-coach-practice-"));
  const store = createCoachStore(join(dir, "coach.db"), { now: () => clock.t });
  store.updateProfile({ timeZone });
  store.setReminderPrefs({ practiceLeadMinutes: 10 });
  const delivered: Array<Record<string, unknown>> = [];
  const timers: Array<{ ms: number; run: () => void | Promise<void>; cancelled: boolean; done: boolean }> = [];
  const notices: ReminderNotices = { async deliver(_account, notice) { delivered.push(notice); } };
  const make = () => createTaskReminderScheduler({
    now: () => clock.t,
    setTimer(run, ms) { const timer = { ms, run, cancelled: false, done: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    notices: () => notices,
    storeFor: async () => store as CoachStore,
    projectName: async () => "Coach",
    listProjects: () => [{ id: PROJECT, spaceId: OWNER.spaceId, ownerUserId: OWNER.userId }],
  });
  const armed = () => { const last = timers.at(-1); return last && !last.cancelled && !last.done ? last : undefined; };
  const fire = async () => { const timer = armed(); assert.ok(timer, "a timer is armed"); timer.done = true; await timer.run(); };
  return { clock, store, delivered, make, armed, fire };
}

const daily = { kind: "daily" } as const;

test("a notice goes out at 05:50 for a 06:00 practice, with title and body", async () => {
  const r = rig("2030-01-01T04:00:00Z");
  const routine = r.store.createRoutine({ title: "Morning run", cadence: daily, preferredMinuteOfDay: 360, minutes: 20, steps: [{ title: "Warm up", minutes: 5 }] });
  const scheduler = r.make();
  scheduler.learn(PROJECT, OWNER);
  await scheduler.refresh(PROJECT);
  assert.equal(r.armed()?.ms, 110 * MIN);
  r.clock.t = Date.parse("2030-01-01T05:50:00Z");
  await r.fire();
  assert.equal(r.delivered.length, 1);
  assert.deepEqual(r.delivered[0], {
    key: `personal-coach:practice:${PROJECT}:${routine.id}:2030-01-01`,
    title: "Morning run", body: "06:00 · 20′ · Warm up", projectId: PROJECT,
  });
  assert.equal(r.store.getPracticeNotice(routine.id, "2030-01-01")?.state, "delivered");
  scheduler.dispose();
});

test("the body leaves out missing parts and the title is capped", () => {
  const base = { id: "r", title: "x".repeat(200), cadence: daily, status: "active" as const, createdAt: 1, updatedAt: 1, preferredMinuteOfDay: 360 };
  assert.equal(practiceNoticeText(base).body, "06:00");
  assert.equal(practiceNoticeText(base).title.length, 120);
  assert.equal(practiceNoticeText({ ...base, minutes: 15 }).body, "06:00 · 15′");
  assert.equal(practiceNoticeText({ ...base, steps: [{ title: "Stretch" }] }).body, "06:00 · Stretch");
});

test("no notice for paused routines, skipped cadence days, resolved days, null lead or no time", async () => {
  const r = rig("2030-01-01T04:00:00Z"); // a Tuesday
  const paused = r.store.createRoutine({ title: "Paused", cadence: daily, preferredMinuteOfDay: 360 });
  r.store.updateRoutine(paused.id, { status: "paused" });
  r.store.createRoutine({ title: "Mondays", cadence: { kind: "weekly", days: [1] }, preferredMinuteOfDay: 360 });
  const resolved = r.store.createRoutine({ title: "Resolved", cadence: daily, preferredMinuteOfDay: 360 });
  r.store.setRoutineOccurrence({ routineId: resolved.id, dateKey: "2030-01-01", status: "done" });
  r.store.createRoutine({ title: "No time", cadence: daily });
  const scheduler = r.make();
  scheduler.learn(PROJECT, OWNER);
  await scheduler.refresh(PROJECT);
  // Today nothing is due; tomorrow's 05:50 is the only candidate (the timer re-arms at its 6 h cap).
  assert.equal(r.armed()?.ms, 6 * 60 * MIN);
  r.clock.t = Date.parse("2030-01-01T05:50:00Z");
  await r.fire();
  assert.equal(r.delivered.length, 0);
  assert.equal(r.store.getPracticeNotice(resolved.id, "2030-01-01"), undefined);
  r.store.setReminderPrefs({ practiceLeadMinutes: null });
  await scheduler.refresh(PROJECT);
  assert.equal(r.armed(), undefined);
  assert.equal(r.delivered.length, 0);
  scheduler.dispose();
});

test("master switch off records the notice as missed and sends nothing", async () => {
  const r = rig("2030-01-01T04:00:00Z");
  const routine = r.store.createRoutine({ title: "Run", cadence: daily, preferredMinuteOfDay: 360 });
  r.store.setReminderPrefs({ enabled: false });
  const scheduler = r.make();
  scheduler.learn(PROJECT, OWNER);
  await scheduler.refresh(PROJECT);
  r.clock.t = Date.parse("2030-01-01T05:50:00Z");
  await r.fire();
  assert.equal(r.delivered.length, 0);
  assert.equal(r.store.getPracticeNotice(routine.id, "2030-01-01")?.state, "missed");
  scheduler.dispose();
});

test("a restart after delivery sends nothing twice; a process that was down past the start records missed", async () => {
  const r = rig("2030-01-01T04:00:00Z");
  const routine = r.store.createRoutine({ title: "Run", cadence: daily, preferredMinuteOfDay: 360 });
  const first = r.make();
  first.learn(PROJECT, OWNER);
  await first.refresh(PROJECT);
  r.clock.t = Date.parse("2030-01-01T05:50:00Z");
  await r.fire();
  first.dispose();
  const second = r.make();
  await second.start();
  r.clock.t = Date.parse("2030-01-01T05:58:00Z");
  assert.ok(!r.armed() || r.armed()!.ms > 60 * MIN, "nothing more is due today");
  assert.equal(r.delivered.length, 1);
  second.dispose();

  const down = rig("2030-01-01T04:00:00Z");
  const late = down.store.createRoutine({ title: "Run", cadence: daily, preferredMinuteOfDay: 360 });
  down.clock.t = Date.parse("2030-01-01T06:30:00Z");
  const scheduler = down.make();
  await scheduler.start();
  await down.fire();
  assert.equal(down.delivered.length, 0);
  assert.equal(down.store.getPracticeNotice(late.id, "2030-01-01")?.state, "missed");
  scheduler.dispose();
  assert.ok(routine);
});

test("quiet hours do not move a practice notice", async () => {
  const r = rig("2030-01-01T04:00:00Z");
  r.store.setReminderPrefs({ quietHours: { startMinute: 1320, endMinute: 420 } });
  r.store.createRoutine({ title: "Run", cadence: daily, preferredMinuteOfDay: 360 });
  const scheduler = r.make();
  scheduler.learn(PROJECT, OWNER);
  await scheduler.refresh(PROJECT);
  r.clock.t = Date.parse("2030-01-01T05:50:00Z");
  await r.fire();
  assert.equal(r.delivered.length, 1);
  scheduler.dispose();
});

test("a DST transition day keeps the local 05:50", async () => {
  // Kyiv springs forward on 2030-03-31 at 03:00; local 05:50 is 02:50 UTC that day.
  const r = rig("2030-03-31T00:00:00Z", "Europe/Kyiv");
  const routine = r.store.createRoutine({ title: "Run", cadence: daily, preferredMinuteOfDay: 360 });
  const scheduler = r.make();
  scheduler.learn(PROJECT, OWNER);
  await scheduler.refresh(PROJECT);
  assert.equal(r.armed()?.ms, Date.parse("2030-03-31T02:50:00Z") - r.clock.t);
  r.clock.t = Date.parse("2030-03-31T02:50:00Z");
  await r.fire();
  assert.equal(r.delivered.length, 1);
  assert.equal(r.store.getPracticeNotice(routine.id, "2030-03-31")?.state, "delivered");
  scheduler.dispose();
});
