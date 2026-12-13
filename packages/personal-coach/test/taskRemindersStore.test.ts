import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildCoachContext } from "../src/context.ts";
import { createCoachStore } from "../src/index.ts";
import { resetCoachData } from "../src/maintenance.ts";
import { tempDir } from "./tempDir.ts";

const T0 = Date.parse("2030-01-01T09:00:00.000Z");
const MIN = 60_000;
const HOUR = 60 * MIN;
const iso = (ms: number): string => new Date(ms).toISOString();
const freshFile = () => join(tempDir(join(tmpdir(), "polyth-coach-rem-")), "coach.db");
function open(file = freshFile()) {
  const clock = { t: T0 };
  const store = createCoachStore(file, { now: () => clock.t });
  return { clock, store, file };
}
const codeOf = (fn: () => unknown): unknown => {
  try { fn(); } catch (cause) { return (cause as { code?: unknown }).code; }
  return undefined;
};

test("a commitment has no reminder unless one is set; set, replace and clear", () => {
  const { store } = open();
  const task = store.createCommitment({ title: "Call the dentist", plannedFor: T0 + 2 * HOUR });
  assert.equal(task.reminder, null);

  const set = store.setReminder(task.id, iso(T0 + HOUR));
  assert.deepEqual(set.reminder, { at: iso(T0 + HOUR), state: "pending" });
  assert.deepEqual(store.getCommitment(task.id)!.reminder, { at: iso(T0 + HOUR), state: "pending" });

  // An offset is normalised to UTC; replacing resets delivered/missed.
  assert.equal(store.markReminder(task.id, iso(T0 + HOUR), "delivered"), true);
  assert.equal(store.getCommitment(task.id)!.reminder!.state, "delivered");
  const replaced = store.setReminder(task.id, "2030-01-01T13:00:00+02:00");
  assert.deepEqual(replaced.reminder, { at: "2030-01-01T11:00:00.000Z", state: "pending" });

  assert.equal(store.setReminder(task.id, null).reminder, null);
  assert.equal(store.nextReminder(), undefined);
  assert.ok(store.listEvents().some((event) => event.eventType === "commitment.reminder-cleared"));
});

test("reminder validation: instant, future with 30 s slack, at most 366 days, open commitment", () => {
  const { store } = open();
  const task = store.createCommitment({ title: "Pay rent" });
  for (const bad of ["tomorrow", "2030-01-01", "2030-01-01T10:00:00", "", "2030-13-45T10:00:00Z"]) {
    assert.equal(codeOf(() => store.setReminder(task.id, bad)), "invalid-input", bad);
  }
  assert.equal(codeOf(() => store.setReminder(task.id, 5 as never)), "invalid-input");
  assert.equal(codeOf(() => store.setReminder(task.id, undefined as never)), "invalid-input");
  assert.equal(codeOf(() => store.setReminder(task.id, iso(T0 - 31_000))), "invalid-input");
  assert.equal(store.setReminder(task.id, iso(T0 - 29_000)).reminder!.state, "pending");
  assert.equal(store.setReminder(task.id, iso(T0 + 366 * 24 * HOUR)).reminder!.state, "pending");
  assert.equal(codeOf(() => store.setReminder(task.id, iso(T0 + 366 * 24 * HOUR + 1))), "invalid-input");
  assert.equal(codeOf(() => store.setReminder("missing", iso(T0 + HOUR))), "not-found");

  const done = store.createCommitment({ title: "Done one" });
  store.completeCommitment(done.id);
  const cancelled = store.createCommitment({ title: "Cancelled one" });
  store.cancelCommitment(cancelled.id);
  assert.equal(codeOf(() => store.setReminder(done.id, iso(T0 + HOUR))), "conflict");
  assert.equal(codeOf(() => store.setReminder(cancelled.id, iso(T0 + HOUR))), "conflict");
});

test("completing or cancelling clears a pending reminder", () => {
  const { store } = open();
  const a = store.createCommitment({ title: "A" });
  const b = store.createCommitment({ title: "B" });
  store.setReminder(a.id, iso(T0 + HOUR));
  store.setReminder(b.id, iso(T0 + HOUR));
  assert.equal(store.completeCommitment(a.id).reminder, null);
  assert.equal(store.cancelCommitment(b.id).reminder, null);
  assert.equal(store.nextReminder(), undefined);
});

test("rescheduling moves a pending reminder by the start's delta, or clears it", () => {
  const { store } = open();
  const task = store.createCommitment({ title: "Gym", plannedFor: T0 + 2 * HOUR });
  store.setReminder(task.id, iso(T0 + 90 * MIN)); // 30 min before the start
  const moved = store.rescheduleCommitment(task.id, T0 + 5 * HOUR);
  assert.deepEqual(moved.reminder, { at: iso(T0 + 4.5 * HOUR), state: "pending" });
  assert.equal("reminderCleared" in moved, false);

  // Landing in the past clears it and says so.
  const cleared = store.rescheduleCommitment(task.id, T0 - 10 * MIN);
  assert.equal(cleared.reminder, null);
  assert.equal(cleared.reminderCleared, true);

  // No start to measure from: cleared.
  const floating = store.createCommitment({ title: "Whenever" });
  store.setReminder(floating.id, iso(T0 + HOUR));
  const result = store.rescheduleCommitment(floating.id, T0 + 3 * HOUR);
  assert.equal(result.reminder, null);
  assert.equal(result.reminderCleared, true);

  // A task without a reminder reports nothing; a delivered reminder is left alone.
  const plain = store.createCommitment({ title: "Plain", plannedFor: T0 + HOUR });
  assert.equal("reminderCleared" in store.rescheduleCommitment(plain.id, T0 + 2 * HOUR), false);
  const sent = store.createCommitment({ title: "Sent", plannedFor: T0 + HOUR });
  store.setReminder(sent.id, iso(T0 + 30 * MIN));
  store.markReminder(sent.id, iso(T0 + 30 * MIN), "delivered");
  const after = store.rescheduleCommitment(sent.id, T0 + 2 * HOUR);
  assert.deepEqual(after.reminder, { at: iso(T0 + 30 * MIN), state: "delivered" });
});

test("nextReminder is the earliest pending one on an open commitment; marking needs the exact instant", () => {
  const { store } = open();
  const late = store.createCommitment({ title: "Late" });
  const early = store.createCommitment({ title: "Early" });
  const skipped = store.createCommitment({ title: "Skipped" });
  store.setReminder(late.id, iso(T0 + 3 * HOUR));
  store.setReminder(early.id, iso(T0 + HOUR));
  store.setReminder(skipped.id, iso(T0 + MIN));
  store.skipCommitment(skipped.id);
  assert.equal(store.nextReminder()!.commitment.id, early.id);
  assert.equal(store.markReminder(early.id, iso(T0 + 2 * HOUR), "delivered"), false);
  assert.equal(store.markReminder(early.id, iso(T0 + HOUR), "missed"), true);
  assert.equal(store.getCommitment(early.id)!.reminder!.state, "missed");
  assert.equal(store.markReminder(early.id, iso(T0 + HOUR), "delivered"), false);
  assert.equal(store.nextReminder()!.commitment.id, late.id);
});

test("the reminder shows in the read-context payload", () => {
  const { store } = open();
  const task = store.createCommitment({ title: "Visible", plannedFor: T0 + 2 * HOUR });
  store.setReminder(task.id, iso(T0 + HOUR));
  assert.match(buildCoachContext(store), /"reminder":\{"at":"2030-01-01T10:00:00.000Z","state":"pending"\}/);
});

test("an old (schema 2) store without the columns opens and reads as no reminder", () => {
  const { store, file } = open();
  const task = store.createCommitment({ title: "Old" });
  store.close();
  const raw = new DatabaseSync(file);
  raw.exec(`DROP INDEX idx_coach_commitments_reminder;
    ALTER TABLE coach_commitments DROP COLUMN reminder_at;
    ALTER TABLE coach_commitments DROP COLUMN reminder_delivered_at;
    ALTER TABLE coach_commitments DROP COLUMN reminder_missed_at;
    PRAGMA user_version = 2;`);
  raw.close();
  const reopened = createCoachStore(file, { now: () => T0 });
  assert.equal(reopened.getCommitment(task.id)!.reminder, null);
  assert.equal(reopened.setReminder(task.id, iso(T0 + HOUR)).reminder!.state, "pending");
  reopened.close();
});

test("resetting Coach data removes reminders with their commitments", () => {
  const { store, file } = open();
  const task = store.createCommitment({ title: "Gone soon" });
  store.setReminder(task.id, iso(T0 + HOUR));
  store.close();
  resetCoachData(file, { now: () => T0 });
  const reopened = createCoachStore(file, { now: () => T0 });
  assert.equal(reopened.nextReminder(), undefined);
  assert.deepEqual(reopened.listCommitments(), []);
  reopened.close();
});
