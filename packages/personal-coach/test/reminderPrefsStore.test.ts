import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import { tempDir } from "./tempDir.ts";

const T0 = Date.parse("2030-01-01T09:00:00.000Z");
const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const open = () => {
  const clock = { t: T0 };
  const store = createCoachStore(join(tempDir(join(tmpdir(), "polyth-coach-prefs-")), "c.db"), { now: () => clock.t });
  return { store, clock };
};

test("no default lead: a task with a time has no reminder", () => {
  const { store } = open();
  assert.equal(store.createCommitment({ title: "a", dueAt: T0 + 60 * MIN }).reminder, null);
  store.close();
});

test("default lead is set when a task first gets a time, on every path", () => {
  const { store } = open();
  store.setReminderPrefs({ taskLeadMinutes: 10 });
  // created with a time
  const created = store.createCommitment({ title: "created", dueAt: T0 + 60 * MIN });
  assert.deepEqual(created.reminder, { at: iso(T0 + 50 * MIN), state: "pending" });
  // created without a time: nothing
  const bare = store.createCommitment({ title: "bare", plannedFor: T0 });
  assert.equal(bare.reminder, null);
  // reschedule gives it a time
  assert.deepEqual(store.rescheduleCommitment(bare.id, T0, undefined, T0 + 120 * MIN).reminder, { at: iso(T0 + 110 * MIN), state: "pending" });
  // PATCH gives it a time
  const patched = store.createCommitment({ title: "patched" });
  assert.deepEqual(store.updateCommitment(patched.id, { dueAt: T0 + 30 * MIN }).reminder, { at: iso(T0 + 20 * MIN), state: "pending" });
  // lead 0 = at the time
  store.setReminderPrefs({ taskLeadMinutes: 0 });
  assert.equal(store.createCommitment({ title: "zero", dueAt: T0 + 5 * MIN }).reminder!.at, iso(T0 + 5 * MIN));
  store.close();
});

test("default lead does not re-add, override or fire in the past", () => {
  const { store } = open();
  store.setReminderPrefs({ taskLeadMinutes: 10 });
  // moment already past: nothing
  assert.equal(store.createCommitment({ title: "soon", dueAt: T0 + 5 * MIN }).reminder, null);
  // a removed reminder stays removed while the task keeps its time
  const task = store.createCommitment({ title: "t", dueAt: T0 + 60 * MIN });
  store.setReminder(task.id, null);
  assert.equal(store.updateCommitment(task.id, { title: "t2" }).reminder, null);
  assert.equal(store.rescheduleCommitment(task.id, T0, undefined, T0 + 90 * MIN).reminder, null, "later moves follow the shift rule only");
  // a task that already had a pending reminder is left to the existing shift rule (no start to measure: cleared)
  const own = store.createCommitment({ title: "own" });
  store.setReminder(own.id, iso(T0 + 3 * MIN));
  const moved = store.updateCommitment(own.id, { dueAt: T0 + 60 * MIN });
  assert.equal(moved.reminder, null);
  assert.equal((moved as { reminderCleared?: true }).reminderCleared, true);
  store.close();
});

test("a time removed and given again counts as first getting a time", () => {
  const { store } = open();
  store.setReminderPrefs({ taskLeadMinutes: 15 });
  const task = store.createCommitment({ title: "t", dueAt: T0 + 60 * MIN });
  store.updateCommitment(task.id, { dueAt: null });
  assert.equal(store.getCommitment(task.id)!.reminder, null);
  assert.equal(store.updateCommitment(task.id, { dueAt: T0 + 120 * MIN }).reminder!.at, iso(T0 + 105 * MIN));
  store.close();
});
