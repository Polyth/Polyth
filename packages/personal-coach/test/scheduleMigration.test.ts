import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import type { CoachScheduleTask } from "../src/onboarding.ts";
import { migrateCoachSchedule } from "../src/scheduleMigration.ts";

const cron = (expression: string) => ({ kind: "cron", expression, timeZone: "Europe/Kyiv" });
const task = (id: string, title: string, extra: Partial<CoachScheduleTask> = {}): CoachScheduleTask =>
  ({ id, projectId: "p", ownerUserId: "alice", title, enabled: true, ...extra });

function schedule(initial: CoachScheduleTask[], options: { unavailable?: boolean; failRemove?: Set<string> } = {}) {
  const tasks = [...initial];
  return {
    tasks,
    service: {
      list: (projectId?: string) => {
        if (options.unavailable) throw Object.assign(new Error("planner is not enabled"), { code: "unavailable" });
        return tasks.filter((item) => projectId === undefined || item.projectId === projectId);
      },
      remove: (id: string) => {
        if (options.failRemove?.has(id)) throw new Error("store is locked");
        const i = tasks.findIndex((item) => item.id === id);
        if (i < 0) return false;
        tasks.splice(i, 1);
        return true;
      },
    },
  };
}
const fresh = () => createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-mig-")), "coach.db"));
const run = (store: ReturnType<typeof fresh>, service: ReturnType<typeof schedule>["service"] | undefined, projectIds = ["p"]) =>
  migrateCoachSchedule({ store, schedule: service, userId: "alice", projectIds });

test("owned tasks become moments with their time and weekday (Daily check-in is the morning), then are removed", () => {
  const store = fresh();
  const s = schedule([
    task("d", "Coach · Daily check-in · Morning", { cadence: cron("30 7 * * *") }),
    task("e", "Coach · Evening wrap-up · Morning", { cadence: cron("45 21 * * *"), enabled: false }),
    task("w", "Coach · Weekly review · Morning", { cadence: cron("0 17 * * 6") }),
  ]);
  const result = run(store, s.service);
  assert.deepEqual(result, { state: "done", moved: 3 });
  assert.deepEqual(store.moments(), [
    { kind: "evening", enabled: true, minuteOfDay: 21 * 60 + 45 },
    { kind: "morning", enabled: true, minuteOfDay: 7 * 60 + 30 },
    { kind: "weekly", enabled: true, minuteOfDay: 17 * 60, weekday: 6 },
  ]);
  assert.deepEqual(s.tasks, []);
  assert.equal(store.momentsMigrated(), true);
  store.close();
});

test("a paused task (master switch off, or the old build stopped) was still the person's choice", () => {
  const store = fresh();
  run(store, schedule([task("d", "Coach · Daily check-in", { enabled: false, cadence: cron("0 8 * * *") })]).service);
  assert.deepEqual(store.moments().map((m) => [m.kind, m.enabled]), [["morning", true]]);
  store.close();
});

test("unowned Coach tasks are removed without becoming a moment; other people's and other work stay", () => {
  const store = fresh();
  const s = schedule([
    task("u", "Coach · Weekly review", { ownerUserId: undefined }),
    task("bob", "Coach · Daily check-in", { ownerUserId: "bob" }),
    task("mine", "Coach · Daily check-in", { cadence: cron("0 9 * * *") }),
    task("other", "My unrelated task"),
    task("elsewhere", "Coach · Daily check-in", { projectId: "q" }),
  ]);
  const result = run(store, s.service);
  assert.equal(result.state, "done");
  assert.deepEqual(s.tasks.map((item) => item.id), ["bob", "other", "elsewhere"]);
  assert.deepEqual(store.moments().map((m) => m.kind), ["morning"]);
  store.close();
});

test("it runs once: a second call does nothing, and a moment the person already set is kept", () => {
  const store = fresh();
  store.setMoment({ kind: "morning", enabled: false, minuteOfDay: 6 * 60 });
  const s = schedule([task("d", "Coach · Daily check-in", { cadence: cron("0 8 * * *") })]);
  assert.equal(run(store, s.service).state, "done");
  assert.deepEqual(store.moments(), [{ kind: "morning", enabled: false, minuteOfDay: 360 }], "an existing setting is not overwritten");
  s.tasks.push(task("late", "Coach · Daily check-in"));
  assert.deepEqual(run(store, s.service), { state: "already", moved: 0 });
  assert.equal(s.tasks.length, 1, "nothing is touched after the marker");
  store.close();
});

test("an unreadable cron keeps the default time", () => {
  const store = fresh();
  run(store, schedule([task("e", "Coach · Evening wrap-up", { cadence: cron("*/5 * * * *") })]).service);
  assert.deepEqual(store.moments(), [{ kind: "evening", enabled: true, minuteOfDay: 21 * 60 }]);
  store.close();
});

test("Schedule unavailable or absent: nothing is moved, the defaults stay and it is tried again later", () => {
  for (const service of [undefined, schedule([task("d", "Coach · Daily check-in")], { unavailable: true }).service]) {
    const store = fresh();
    assert.deepEqual(run(store, service), { state: "pending", moved: 0 });
    assert.deepEqual(store.moments(), []);
    assert.equal(store.momentsMigrated(), false);
    store.close();
  }
});

test("a failed removal is retried on the next run and creates no duplicate", () => {
  const store = fresh();
  const failing = new Set(["d"]);
  const s = schedule([task("d", "Coach · Daily check-in", { cadence: cron("0 8 * * *") }), task("w", "Coach · Weekly review", { cadence: cron("0 18 * * 0") })], { failRemove: failing });
  assert.equal(run(store, s.service).state, "pending");
  assert.deepEqual(s.tasks.map((item) => item.id), ["d"], "the one that could be removed is gone");
  assert.equal(store.momentsMigrated(), false);
  failing.clear();
  assert.equal(run(store, s.service).state, "done");
  assert.deepEqual(s.tasks, []);
  assert.equal(store.moments().length, 2);
  assert.equal(store.momentsMigrated(), true);
  store.close();
});

test("hidden-workspace tasks of the person move into the adopting project's moments", () => {
  const store = fresh();
  const s = schedule([
    task("legacy", "Coach · Daily check-in", { projectId: "__polyth_pkg_x", cadence: cron("30 8 * * *") }),
    task("legacy-bob", "Coach · Daily check-in", { projectId: "__polyth_pkg_x", ownerUserId: "bob" }),
  ]);
  assert.equal(run(store, s.service, ["p", "__polyth_pkg_x"]).state, "done");
  assert.deepEqual(s.tasks.map((item) => item.id), ["legacy-bob"]);
  assert.deepEqual(store.moments(), [{ kind: "morning", enabled: true, minuteOfDay: 510 }]);
  store.close();
});
