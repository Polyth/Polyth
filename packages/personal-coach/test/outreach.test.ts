import { test } from "node:test";
import assert from "node:assert/strict";
import {
  afterSkipCandidates, afterSkipSlot, deliveredToday, nextOutreach, notTwiceApplies, outreachGate, silenceCandidate,
  silenceSendMinute, DAILY_CAP,
} from "../src/outreach.ts";
import { localDateAt } from "../src/home.ts";
import { addRoutine, at, plannedStore, DAY, HOUR, MIN } from "./outreachKit.ts";

const dueOf = (store: ReturnType<typeof plannedStore>["store"], nowMs: number) => afterSkipCandidates(store, nowMs);

test("after-skip: detection is start + max(60, minutes + 30) min, and the first anchor an hour later is the slot", () => {
  const { store } = plannedStore();
  addRoutine(store, { minute: 9 * 60, minutes: 20 }); // 09:00, 20 min: detection 10:00, slot 13:00
  const [due] = dueOf(store, at(1, "09:30"));
  assert.ok(due);
  assert.equal(due.atMs, at(1, "10:00"));
  assert.deepEqual(due.payload, { minutes: 5, slotMinute: 13 * 60, slotAt: at(1, "13:00"), variant: "noon" });
  assert.equal(due.key, `after-skip:${due.routineId}:2030-01-02`);
  // A long practice detects later: 90 min + 30 = 120 min after the start.
  const { store: long } = plannedStore();
  addRoutine(long, { minute: 9 * 60, minutes: 90 });
  assert.equal(dueOf(long, at(1, "09:30"))[0]!.atMs, at(1, "11:00"));
  // A slot has to be an hour after detection: 12:30 start → 13:30 detection → evening.
  const { store: late } = plannedStore();
  addRoutine(late, { minute: 12 * 60 + 30 });
  const [evening] = dueOf(late, at(1, "09:00"));
  assert.equal(evening!.payload.variant, "evening");
  assert.equal(evening!.payload.slotMinute, 19 * 60);
});

test("after-skip: every no-slot case", () => {
  // Detection too late for 19:00 (start 18:30 → 19:30).
  const a = plannedStore().store;
  addRoutine(a, { minute: 18 * 60 + 30 });
  assert.deepEqual(dueOf(a, at(1, "09:00")), []);
  // Both anchors inside quiet hours.
  const b = plannedStore().store;
  b.setReminderPrefs({ quietHours: { startMinute: 12 * 60, endMinute: 20 * 60 } });
  addRoutine(b, { minute: 9 * 60 });
  assert.deepEqual(dueOf(b, at(1, "09:00")), []);
  // Noon taken by another practice within an hour, evening free: the evening slot.
  const c = plannedStore().store;
  addRoutine(c, { title: "A", minute: 9 * 60 });
  addRoutine(c, { title: "B", minute: 13 * 60 + 30 });
  const offered = (st: typeof c, title: string) => dueOf(st, at(1, "09:00")).filter((due) => st.getRoutine(due.routineId!)!.title === title);
  assert.equal(offered(c, "A")[0]!.payload.variant, "evening", "A is offered the evening");
  // Both anchors taken.
  const d = plannedStore().store;
  addRoutine(d, { title: "A", minute: 9 * 60 });
  addRoutine(d, { title: "B", minute: 13 * 60 + 30 });
  addRoutine(d, { title: "C", minute: 19 * 60 + 15 });
  assert.equal(offered(d, "A").length, 0, "both anchors taken: no after-skip");
  // No easy version: nothing to offer.
  const e = plannedStore().store;
  addRoutine(e, { minute: 9 * 60, easy: null });
  assert.deepEqual(dueOf(e, at(1, "09:00")), []);
  // A routine with no time is never an after-skip.
  const f = plannedStore().store;
  f.createRoutine({ title: "Anytime", cadence: { kind: "daily" }, easy: { minutes: 5, summary: "x" } });
  assert.deepEqual(dueOf(f, at(1, "09:00")), []);
});

test("after-skip: not for a resolved or practiced day, not for a recorded row, only in rhythm active", () => {
  const { store } = plannedStore();
  const routine = addRoutine(store, { minute: 9 * 60 });
  const now = at(1, "09:30");
  assert.equal(dueOf(store, now).length, 1);
  store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-02", outcome: "easy" });
  assert.equal(dueOf(store, now).length, 0, "a result of any outcome");
  store.deletePracticeResult(store.findPracticeResult("routine", routine.id, "2030-01-02")!.id);
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "skipped" });
  assert.equal(dueOf(store, now).length, 0, "a resolved occurrence");
  store.clearRoutineOccurrence(routine.id, "2030-01-02");
  store.createOutreach({ kind: "after-skip", key: `after-skip:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: now, status: "held", reason: "cap" });
  assert.equal(dueOf(store, now).length, 0, "an outreach row of that routine and day");
  const moderate = plannedStore({ rhythm: "moderate" }).store;
  addRoutine(moderate, { minute: 9 * 60 });
  assert.equal(dueOf(moderate, now).length, 0, "moderate never writes after a skip");
});

test("after-skip on a DST day keeps the local wall clock (America/New_York, 2030-03-10)", () => {
  const { store } = plannedStore({ zone: "America/New_York", startMs: Date.parse("2030-03-01T12:00:00Z") });
  addRoutine(store, { minute: 9 * 60 });
  const now = Date.parse("2030-03-10T14:00:00Z"); // 10:00 EDT, after the 02:00 jump
  const [due] = dueOf(store, now);
  assert.ok(due);
  // 09:00 EDT = 13:00Z; detection 10:00 EDT = 14:00Z; the 13:00 slot is 17:00Z (EDT).
  assert.equal(due.atMs, Date.parse("2030-03-10T14:00:00Z"));
  assert.equal(due.payload.slotAt, Date.parse("2030-03-10T17:00:00Z"));
});

test("afterSkipSlot respects 21:30 as the last hour of an initiative", () => {
  const { store } = plannedStore();
  const routine = addRoutine(store, { minute: 9 * 60 });
  const date = localDateAt(at(1, "09:00"), "UTC");
  assert.equal(afterSkipSlot(store, routine, date, at(1, "10:00"))!.minute, 13 * 60);
  assert.equal(afterSkipSlot(store, routine, date, at(1, "18:30")), undefined, "19:00 is not an hour after 18:30");
});

test("not twice: the previous due day was missed or skipped (active or moderate), by cadence", () => {
  const { store, clock } = plannedStore();
  const routine = addRoutine(store, { minute: 9 * 60 });
  clock.t = at(2, "08:00");
  // Day 1 (the previous due day) has nothing recorded: missed.
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), true);
  store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-02", outcome: "partial" });
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), false, "a partial result is practice");
  store.deletePracticeResult(store.findPracticeResult("routine", routine.id, "2030-01-02")!.id);
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "skipped" });
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), true, "skipped");
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "done" });
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), false, "done");
  // Mon/Wed/Fri, created on Thursday 01-03: the previous due day of Monday 01-07 is Friday 01-04.
  const weekly = addRoutine(store, { title: "W", minute: 9 * 60, cadence: { kind: "weekly", days: [1, 3, 5] } });
  assert.equal(notTwiceApplies(store, weekly, "2030-01-07"), true, "Friday was missed");
  store.setRoutineOccurrence({ routineId: weekly.id, dateKey: "2030-01-04", status: "done" });
  assert.equal(notTwiceApplies(store, weekly, "2030-01-07"), false, "Friday was done");
  assert.equal(notTwiceApplies(store, weekly, "2030-01-04"), false, "no earlier due day inside the routine's life");
  // Off never; no easy version never.
  store.updateProfile({ rhythm: "off" });
  store.clearRoutineOccurrence(routine.id, "2030-01-02");
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), false);
  store.updateProfile({ rhythm: "moderate" });
  assert.equal(notTwiceApplies(store, routine, "2030-01-03"), true);
  const plain = addRoutine(store, { title: "P", minute: 9 * 60, easy: null });
  assert.equal(notTwiceApplies(store, plain, "2030-01-03"), false);
});

test("silence: whole local days strictly between the last activity and the day; 3 active, 7 moderate", () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  addRoutine(store, { minute: 9 * 60 });
  store.recordCheckIn({ mood: 3 }); // activity on day 0
  // Active: days 1, 2, 3 are quiet → on day 4 there are 3 whole days between.
  assert.equal(silenceCandidate(store, at(3, "12:00"))!.dateKey, "2030-01-05", "not before day 4");
  assert.equal(silenceCandidate(store, at(3, "12:00"))!.payload.days, 3);
  assert.equal(silenceCandidate(store, at(3, "12:00"))!.atMs, at(4, "10:00"));
  clock.t = at(4, "12:00");
  store.updateProfile({ rhythm: "moderate" });
  assert.equal(silenceCandidate(store, at(4, "12:00"))!.dateKey, "2030-01-09", "moderate waits 7 days");
  store.updateProfile({ rhythm: "off" });
  assert.equal(silenceCandidate(store, at(9, "12:00")), undefined);
});

test("silence: chat messages and the buttons other than not-now are activity; precondition is a started plan", () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  const base = silenceCandidate(store, at(1, "12:00"))!;
  assert.equal(base.dateKey, "2030-01-05");
  // A person message on day 3 moves it.
  assert.equal(silenceCandidate(store, at(1, "12:00"), at(3, "08:00"))!.dateKey, "2030-01-08");
  // A not-now press is not activity, any other button is.
  const before = store.lastActivityAt();
  const row = store.createOutreach({ kind: "silence", key: "silence:2030-01-03", dateKey: "2030-01-03", dueAt: at(2, "10:00"), status: "sent", sentAt: at(2, "10:00") }).row;
  store.answerOutreach(row.id, { action: "not-now", message: "ok" });
  assert.equal(store.lastActivityAt(), before, "not-now is not activity");
  const other = store.createOutreach({ kind: "silence", key: "silence:2030-01-04", dateKey: "2030-01-04", dueAt: at(3, "10:00"), status: "sent", sentAt: at(3, "10:00") }).row;
  clock.t = at(3, "11:00");
  store.answerOutreach(other.id, { action: "start", message: "" });
  assert.ok(store.lastActivityAt() > before, "any other button is");
  const noPlan = plannedStore({ rhythm: null });
  noPlan.store.updateProfile({ onboardingState: "started" });
  noPlan.store.recordCheckIn({ mood: 3 });
  assert.equal(silenceCandidate(noPlan.store, at(10, "12:00")), undefined, "plan not started");
});

test("silence back-off: next ≥ 7 days after the last one, at most 2 in a row, reset by activity", () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  const first = silenceCandidate(store, at(4, "12:00"))!;
  assert.equal(first.dateKey, "2030-01-05");
  store.createOutreach({ kind: "silence", key: first.key, dateKey: first.dateKey, dueAt: first.atMs, status: "sent", sentAt: first.atMs });
  // Still silent: not before 7 days after the first (day 4 10:00 + 7 d = day 11 10:00).
  assert.equal(silenceCandidate(store, at(5, "12:00"))!.dateKey, "2030-01-12");
  assert.equal(silenceCandidate(store, at(5, "12:00"))!.atMs, at(11, "10:00"));
  const second = silenceCandidate(store, at(11, "08:00"))!;
  store.createOutreach({ kind: "silence", key: second.key, dateKey: second.dateKey, dueAt: second.atMs, status: "sent", sentAt: second.atMs });
  assert.equal(silenceCandidate(store, at(20, "12:00")), undefined, "two in a row is the limit");
  clock.t = at(21, "09:00");
  store.recordCheckIn({ mood: 4 });
  assert.equal(silenceCandidate(store, at(22, "12:00"))!.dateKey, "2030-01-26", "activity resets the count");
});

test("silence: sent at 10:00 or at the end of quiet hours when later; tomorrow after 21:30", () => {
  assert.equal(silenceSendMinute(null), 10 * 60);
  assert.equal(silenceSendMinute({ startMinute: 22 * 60, endMinute: 7 * 60 }), 10 * 60);
  assert.equal(silenceSendMinute({ startMinute: 22 * 60, endMinute: 11 * 60 }), 11 * 60);
  const { store } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  // Day 6, 22:00: today's moment has passed the 21:30 limit; the next is tomorrow.
  assert.equal(silenceCandidate(store, at(6, "22:00"))!.dateKey, "2030-01-08");
});

test("silence content: the shortest easy version is the target; none → step text and Today", () => {
  const { store } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  assert.equal(silenceCandidate(store, at(5, "12:00"))!.routineId, undefined);
  const long = addRoutine(store, { title: "Long", minute: 9 * 60, easy: 10 });
  const short = addRoutine(store, { title: "Short", minute: 10 * 60, easy: 4 });
  const due = silenceCandidate(store, at(5, "12:00"))!;
  assert.equal(due.routineId, short.id);
  assert.equal(due.payload.minutes, 4);
  assert.notEqual(due.routineId, long.id);
});

test("gate: master switch, rhythm, the 07:00-21:30 window, quiet hours, the cap; easy-later only needs the switch", () => {
  const base = { kind: "after-skip" as const, enabled: true, rhythm: "active" as const, quiet: null, minuteOfDay: 10 * 60, loadToday: 0 };
  assert.equal(outreachGate(base), "ok");
  assert.equal(outreachGate({ ...base, enabled: false }), "disabled");
  assert.equal(outreachGate({ ...base, rhythm: "moderate" }), "rhythm");
  assert.equal(outreachGate({ ...base, kind: "silence", rhythm: "moderate" }), "ok");
  assert.equal(outreachGate({ ...base, kind: "silence", rhythm: "off" }), "rhythm");
  assert.equal(outreachGate({ ...base, minuteOfDay: 6 * 60 + 59 }), "quiet");
  assert.equal(outreachGate({ ...base, minuteOfDay: 21 * 60 + 31 }), "quiet");
  assert.equal(outreachGate({ ...base, minuteOfDay: 21 * 60 + 30 }), "ok");
  assert.equal(outreachGate({ ...base, quiet: { startMinute: 9 * 60, endMinute: 12 * 60 } }), "quiet");
  assert.equal(outreachGate({ ...base, loadToday: DAILY_CAP }), "cap");
  assert.equal(outreachGate({ ...base, loadToday: DAILY_CAP - 1 }), "ok");
  const later = { ...base, kind: "easy-later" as const, rhythm: "off" as const, minuteOfDay: 23 * 60, loadToday: 9 };
  assert.equal(outreachGate(later), "ok", "a requested reminder is never dropped by the cap");
  assert.equal(outreachGate({ ...later, enabled: false }), "disabled");
});

test("deliveredToday counts practice notices, task reminders and outreach of the local day", () => {
  const { store, clock } = plannedStore({ startMs: at(1, "06:00") });
  const routine = addRoutine(store, { minute: 9 * 60 });
  clock.t = at(1, "08:50");
  store.markPracticeNotice(routine.id, "2030-01-02", "delivered");
  const task = store.createCommitment({ title: "T" });
  store.setReminder(task.id, new Date(at(1, "08:55")).toISOString());
  clock.t = at(1, "08:56");
  store.markReminder(task.id, new Date(at(1, "08:55")).toISOString(), "delivered");
  store.createOutreach({ kind: "silence", key: "silence:x", dateKey: "2030-01-02", dueAt: at(1, "10:00"), status: "sent", sentAt: at(1, "10:00") });
  store.createOutreach({ kind: "silence", key: "silence:y", dateKey: "2030-01-01", dueAt: at(0, "10:00"), status: "sent", sentAt: at(0, "10:00") });
  assert.equal(deliveredToday(store, at(1, "12:00")), 3);
  assert.equal(deliveredToday(store, at(2, "12:00")), 0);
});

test("nextOutreach picks the earliest of pending rows, after-skip candidates and silence", () => {
  const { store } = plannedStore({ startMs: at(0, "09:00") });
  const routine = addRoutine(store, { minute: 9 * 60 });
  store.createOutreach({ kind: "easy-later", key: `easy-later:${routine.id}:2030-01-01`, routineId: routine.id, dateKey: "2030-01-01", dueAt: at(0, "13:00"), payload: { minutes: 5, slotMinute: 780 } });
  const next = nextOutreach(store, at(0, "09:30"))!;
  assert.equal(next.kind, "after-skip", "detection 10:00 comes before the 13:00 reminder");
  assert.ok(next.atMs < at(0, "13:00"));
  assert.equal(DAY, 24 * HOUR);
  assert.ok(MIN > 0);
});

test("a routine day the model's own tool resolved is not the person's activity; the person re-resolving it is", () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  const routine = addRoutine(store, { minute: 9 * 60 });
  const before = store.lastActivityAt();
  clock.t = at(2, "09:00");
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "skipped", source: "tool" });
  assert.equal(store.lastActivityAt(), before);
  clock.t = at(2, "10:00");
  store.setRoutineOccurrence({ routineId: routine.id, dateKey: "2030-01-02", status: "done" });
  assert.equal(store.lastActivityAt(), at(2, "10:00"));
});
