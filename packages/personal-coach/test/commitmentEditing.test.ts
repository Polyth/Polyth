import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { buildCoachHome } from "../src/home.ts";
import { resetCoachData } from "../src/maintenance.ts";
import { tempDir } from "./tempDir.ts";

const NOW = Date.parse("2026-09-10T10:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const dir = () => tempDir(join(tmpdir(), "polyth-coach-edit-"));
const fresh = (clock: { t: number } = { t: NOW }): { store: CoachStore; file: string; clock: { t: number } } => {
  const file = join(dir(), "coach.db");
  return { store: createCoachStore(file, { now: () => clock.t }), file, clock };
};
const conflict = (cause: unknown) => (cause as { code?: string }).code === "conflict";

test("reopen undoes a tick or a skip, and refuses open and cancelled work", () => {
  const { store } = fresh();
  const a = store.createCommitment({ title: "A", plannedFor: NOW });
  store.completeCommitment(a.id);
  const reopened = store.reopenCommitment(a.id);
  assert.equal(reopened.status, "open");
  assert.equal(reopened.completedAt, undefined);
  assert.ok(store.listEvents({ entityId: a.id }).some((e) => e.eventType === "commitment.reopened"));

  const b = store.createCommitment({ title: "B", plannedFor: NOW });
  store.skipCommitment(b.id, "tired");
  const back = store.reopenCommitment(b.id);
  assert.equal(back.status, "open");
  assert.equal(back.lastReason, undefined);

  assert.throws(() => store.reopenCommitment(a.id), conflict); // open
  const c = store.createCommitment({ title: "C", plannedFor: NOW });
  store.cancelCommitment(c.id);
  assert.throws(() => store.reopenCommitment(c.id), conflict);
  assert.throws(() => store.reopenCommitment("nope"), (cause) => (cause as { code?: string }).code === "not-found");
  store.close();
});

test("reopen restores a future reminder and ignores a past or invalid one", () => {
  const { store } = fresh();
  const item = store.createCommitment({ title: "Call", plannedFor: NOW, dueAt: NOW + 5 * HOUR });
  store.setReminder(item.id, new Date(NOW + 4 * HOUR).toISOString());
  store.completeCommitment(item.id);
  assert.equal(store.getCommitment(item.id)!.reminder, null);

  const future = new Date(NOW + 4 * HOUR).toISOString();
  assert.deepEqual(store.reopenCommitment(item.id, future).reminder, { at: future, state: "pending" });

  store.completeCommitment(item.id);
  assert.equal(store.reopenCommitment(item.id, new Date(NOW - HOUR).toISOString()).reminder, null);
  store.completeCommitment(item.id);
  assert.equal(store.reopenCommitment(item.id, "not a date").reminder, null);
  store.close();
});

test("an edit changes only the given fields and only on open work", () => {
  const { store } = fresh();
  const goal = store.createGoal({ title: "G" });
  const item = store.createCommitment({ title: "Old", plannedFor: NOW, dueAt: NOW + HOUR, estimateMinutes: 20 });
  const edited = store.updateCommitment(item.id, { title: "New", estimateMinutes: null, goalId: goal.id });
  assert.equal(edited.title, "New");
  assert.equal(edited.estimateMinutes, undefined);
  assert.equal(edited.goalId, goal.id);
  assert.equal(edited.dueAt, NOW + HOUR);
  assert.equal(edited.plannedFor, NOW);

  const untimed = store.updateCommitment(item.id, { dueAt: null, goalId: null });
  assert.equal(untimed.dueAt, undefined);
  assert.equal(untimed.plannedFor, NOW);
  assert.equal(untimed.goalId, undefined);
  assert.ok(store.listEvents({ entityId: item.id }).some((e) => e.eventType === "commitment.updated"));

  assert.throws(() => store.updateCommitment(item.id, { title: " " }), (c) => (c as { code?: string }).code === "invalid-input");
  assert.throws(() => store.updateCommitment(item.id, { goalId: "no-goal" }), (c) => (c as { code?: string }).code === "not-found");
  const revision = store.revision();
  assert.equal(store.updateCommitment(item.id, {}).id, item.id);
  assert.equal(store.revision(), revision);

  store.completeCommitment(item.id);
  assert.throws(() => store.updateCommitment(item.id, { title: "x" }), conflict);
  store.close();
});

test("moving the effective time carries the reminder, or cancels it with the notice", () => {
  const { store } = fresh();
  const item = store.createCommitment({ title: "Pay", plannedFor: NOW, dueAt: NOW + 4 * HOUR });
  store.setReminder(item.id, new Date(NOW + 3 * HOUR).toISOString());
  const moved = store.updateCommitment(item.id, { dueAt: NOW + 6 * HOUR });
  assert.equal(moved.reminder?.at, new Date(NOW + 5 * HOUR).toISOString());
  assert.equal(moved.reminderCleared, undefined);

  // Removing the time moves the effective time to the planned day: the reminder lands in the past.
  const dropped = store.updateCommitment(item.id, { dueAt: null });
  assert.equal(dropped.reminder, null);
  assert.equal(dropped.reminderCleared, true);

  // A title edit leaves a reminder alone.
  store.setReminder(item.id, new Date(NOW + 2 * HOUR).toISOString());
  assert.equal(store.updateCommitment(item.id, { title: "Pay rent" }).reminder?.state, "pending");
  store.close();
});

test("reschedule accepts dueAt, and keeps working with plannedFor alone", () => {
  const { store } = fresh();
  const item = store.createCommitment({ title: "Move", plannedFor: NOW, dueAt: NOW + 2 * HOUR });
  store.setReminder(item.id, new Date(NOW + HOUR).toISOString());
  const nextDay = NOW + DAY;
  const timed = store.rescheduleCommitment(item.id, nextDay, undefined, nextDay + 9 * HOUR);
  assert.equal(timed.plannedFor, nextDay);
  assert.equal(timed.dueAt, nextDay + 9 * HOUR);
  // The reminder keeps its distance from the effective time (one hour before).
  assert.equal(timed.reminder?.at, new Date(nextDay + 8 * HOUR).toISOString());

  const loses = store.rescheduleCommitment(item.id, nextDay + DAY, undefined, null);
  assert.equal(loses.dueAt, undefined);
  assert.equal(loses.plannedFor, nextDay + DAY);

  const alone = store.createCommitment({ title: "Plain", plannedFor: NOW, dueAt: NOW + HOUR });
  const kept = store.rescheduleCommitment(alone.id, nextDay);
  assert.equal(kept.plannedFor, nextDay);
  assert.equal(kept.dueAt, NOW + HOUR); // untouched, as before
  store.close();
});

test("home reports what was done today, the day count and goal titles", () => {
  const { store, clock } = fresh();
  const goal = store.createGoal({ title: "Ship it" });
  const routineGoal = store.createGoal({ title: "Fitness" });
  const yesterday = NOW - DAY;
  const carried = store.createCommitment({ goalId: goal.id, title: "Carried", plannedFor: yesterday });
  const todays = store.createCommitment({ title: "Today A", plannedFor: NOW });
  store.createCommitment({ title: "Today B", plannedFor: NOW + HOUR });
  store.createCommitment({ title: "Tomorrow", plannedFor: NOW + DAY });
  const old = store.createCommitment({ title: "Old done", plannedFor: yesterday });
  clock.t = NOW - 2 * DAY; store.completeCommitment(old.id);
  clock.t = NOW;
  store.completeCommitment(carried.id);
  store.completeCommitment(todays.id);
  const skipped = store.createCommitment({ title: "Skipped", plannedFor: NOW });
  store.skipCommitment(skipped.id);
  const r1 = store.createRoutine({ goalId: routineGoal.id, title: "Run", cadence: { kind: "daily" } });
  const r2 = store.createRoutine({ title: "Read", cadence: { kind: "daily" } });
  store.createRoutine({ title: "Open", cadence: { kind: "daily" } });
  store.setRoutineOccurrence({ routineId: r1.id, dateKey: "2026-09-10", status: "done" });
  store.setRoutineOccurrence({ routineId: r2.id, dateKey: "2026-09-10", status: "skipped" });

  const home = buildCoachHome(store, { now: NOW });
  assert.deepEqual(home.today.done.map((c) => c.title).sort(), ["Carried", "Today A"]);
  // done: 2 commitments + 1 routine; total adds 1 open commitment (Today B) and 1 open routine.
  assert.deepEqual(home.today.count, { done: 3, total: 5 });
  assert.equal(home.today.routines.find((r) => r.routine.id === r1.id)?.status, "done");
  assert.equal(home.goalTitles[goal.id], "Ship it");
  assert.equal(home.goalTitles[routineGoal.id], "Fitness");
  assert.equal(Object.keys(home.goalTitles).length, 2);
  assert.equal(home.upcoming.total, 1);
  store.close();
});

test("a version 4 store upgrades to day chats and reset forgets them", () => {
  const file = join(dir(), "coach.db");
  createCoachStore(file).close();
  const db = new DatabaseSync(file);
  db.exec("DROP TABLE coach_day_sessions; DROP INDEX idx_coach_commitments_completed; PRAGMA user_version = 4;");
  db.close();
  const store = createCoachStore(file);
  assert.equal(store.daySessionId("2026-09-10"), undefined);
  store.setDaySessionId("2026-09-10", "s1");
  store.setDaySessionId("2026-09-10", "s2");
  store.setDaySessionId("2026-09-09", "s0");
  assert.equal(store.daySessionId("2026-09-10"), "s2");
  assert.deepEqual(store.listDaySessions(5), [
    { dayKey: "2026-09-10", sessionId: "s2" },
    { dayKey: "2026-09-09", sessionId: "s0" },
  ]);
  const revision = store.revision();
  store.close();
  resetCoachData(file);
  const again = createCoachStore(file);
  assert.equal(again.daySessionId("2026-09-10"), undefined);
  assert.ok(again.revision() > revision);
  again.close();
});
