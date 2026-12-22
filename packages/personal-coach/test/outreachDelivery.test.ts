import { coachLocales } from "../src/i18n/index.ts";
import { outreachContent, practiceActions } from "../src/outreachNotice.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { addRoutine, at, plannedStore, reserveMoments, schedulerKit, HOUR } from "./outreachKit.ts";

const iso = (ms: number): string => new Date(ms).toISOString();

async function afterSkipDay(options: { reserved?: number; withActions?: boolean; prefs?: Parameters<ReturnType<typeof plannedStore>["store"]["setReminderPrefs"]>[0]; locale?: string } = {}) {
  const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
  addRoutine(store, { minute: 9 * 60 });
  if (options.prefs) store.setReminderPrefs(options.prefs);
  if (options.locale) store.setLocale(options.locale);
  clock.t = at(1, "08:00");
  reserveMoments(store, clock.t, options.reserved ?? 0);
  const kit = schedulerKit({ store, clock, ...(options.withActions !== undefined ? { withActions: options.withActions } : {}) });
  await kit.scheduler.refresh("p1");
  return { store, clock, kit };
}

test("after-skip: sent at detection with its buttons and an end-of-day expiry, recorded, never repeated", async () => {
  const { store, kit } = await afterSkipDay();
  assert.equal(kit.armed()!.ms, 2 * HOUR, "the timer waits for 10:00");
  await kit.runAt(at(1, "10:00"));
  assert.equal(kit.delivered.length, 1);
  const notice = kit.delivered[0]!;
  const row = store.listOutreach()[0]!;
  assert.equal(notice.key, `personal-coach:outreach:p1:${row.id}`);
  assert.equal(notice.title, "Morning run: it can be easier");
  assert.equal(notice.body, "The easy version is 5 min. Do it at lunch?");
  assert.deepEqual(notice.actions, [
    { id: "later", title: "At 13:00", mode: "background" },
    { id: "done", title: "Already done", mode: "background" },
  ]);
  assert.equal(notice.tap, "show");
  assert.equal(notice.expiresAt, at(2, "00:00"));
  assert.equal(row.status, "sent");
  assert.equal(row.sentAt, at(1, "10:00"));
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "11:00"));
  assert.equal(kit.delivered.length, 1, "one row for that routine and day");
});

test("a host without notice actions gets the same notice with no buttons", async () => {
  const { kit } = await afterSkipDay({ withActions: false });
  await kit.runAt(at(1, "10:00"));
  assert.equal(kit.delivered.length, 1);
  assert.equal("actions" in kit.delivered[0]!, false);
  assert.equal("tap" in kit.delivered[0]!, false);
  assert.equal("expiresAt" in kit.delivered[0]!, false);
});

test("outreach is written in the language the widgets reported", async () => {
  const { kit } = await afterSkipDay({ locale: "uk" });
  await kit.runAt(at(1, "10:00"));
  assert.equal(kit.delivered[0]!.title, "Morning run: можна легше");
  assert.equal(kit.delivered[0]!.body, "Легка версія займе 5 хв. Зробимо в обід?");
  assert.deepEqual((kit.delivered[0]!.actions as Array<{ title: string }>).map((a) => a.title), ["О 13:00", "Уже зроблено"]);
});

test("a held initiative is recorded once with its reason and never retried the same day", async () => {
  const cap = await afterSkipDay({ reserved: 3 });
  await cap.kit.runAt(at(1, "10:00"));
  assert.equal(cap.kit.delivered.length, 0);
  const held = cap.store.listOutreach()[0]!;
  assert.deepEqual([held.status, held.reason], ["held", "cap"]);
  await cap.kit.scheduler.refresh("p1");
  await cap.kit.runAt(at(1, "12:00"));
  assert.equal(cap.kit.delivered.length, 0, "not retried later the same day");
  assert.equal(cap.store.listOutreach().length, 1);

  const quiet = await afterSkipDay({ prefs: { quietHours: { startMinute: 9 * 60, endMinute: 11 * 60 } } });
  await quiet.kit.runAt(at(1, "10:00"));
  assert.deepEqual([quiet.store.listOutreach()[0]!.status, quiet.store.listOutreach()[0]!.reason], ["held", "quiet"]);

  const off = await afterSkipDay({ prefs: { enabled: false } });
  await off.kit.runAt(at(1, "10:00"));
  assert.equal(off.kit.delivered.length, 0);
  assert.deepEqual([off.store.listOutreach()[0]!.status, off.store.listOutreach()[0]!.reason], ["dropped", "disabled"]);
});

test("the cap counts what went out today: two delivered plus one reserved hold the third initiative", async () => {
  const { store, clock, kit } = await afterSkipDay({ reserved: 1 });
  store.createOutreach({ kind: "silence", key: "silence:a", dateKey: "2030-01-02", dueAt: at(1, "07:30"), status: "sent", sentAt: at(1, "07:30") });
  store.createOutreach({ kind: "silence", key: "silence:b", dateKey: "2030-01-02", dueAt: at(1, "07:40"), status: "sent", sentAt: at(1, "07:40") });
  assert.ok(clock.t > 0);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "10:00"));
  assert.equal(kit.delivered.length, 0);
  assert.equal(store.findOutreachByKey(`after-skip:${store.listRoutines("active")[0]!.id}:2030-01-02`)!.reason, "cap");
});

test("a pending after-skip left by a crash is dropped when the rhythm no longer allows it", async () => {
  const { store, kit } = await afterSkipDay();
  const routine = store.listRoutines("active")[0]!;
  store.createOutreach({ kind: "after-skip", key: `after-skip:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "10:00"), payload: { minutes: 5, slotMinute: 780, slotAt: at(1, "13:00"), variant: "noon" } });
  store.updateProfile({ rhythm: "moderate" });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "10:00"));
  assert.equal(kit.delivered.length, 0);
  const row = store.listOutreach()[0]!;
  assert.deepEqual([row.status, row.reason], ["dropped", "rhythm"]);
});

test("easy-later is the person's request: sent at its slot even past the cap and with the rhythm off", async () => {
  const { store, clock } = plannedStore({ startMs: at(1, "06:00"), rhythm: "off" });
  const routine = addRoutine(store, { minute: 9 * 60 });
  clock.t = at(1, "11:00");
  store.createOutreach({ kind: "easy-later", key: `easy-later:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "13:00"), payload: { minutes: 5, slotMinute: 780 }, expiresAt: at(2, "00:00") });
  reserveMoments(store, clock.t, 3);
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "13:00"));
  assert.equal(kit.delivered.length, 1);
  assert.equal(kit.delivered[0]!.title, "Easy version: Morning run");
  assert.equal(kit.delivered[0]!.body, "5 min is enough today");
  assert.deepEqual((kit.delivered[0]!.actions as Array<{ id: string }>).map((a) => a.id), ["start", "done"]);
  assert.equal(store.listOutreach()[0]!.status, "sent");
});

test("easy-later is dropped when too late, when the day is practiced, or the master switch is off", async () => {
  const make = async (mutate: (s: ReturnType<typeof plannedStore>["store"], routineId: string) => void, nowAt: string) => {
    const { store, clock } = plannedStore({ startMs: at(1, "06:00") });
    const routine = addRoutine(store, { minute: 9 * 60 });
    clock.t = at(1, "11:00");
    store.createOutreach({ kind: "easy-later", key: `easy-later:${routine.id}:2030-01-02`, routineId: routine.id, dateKey: "2030-01-02", dueAt: at(1, "13:00"), payload: { minutes: 5, slotMinute: 780 } });
    mutate(store, routine.id);
    const kit = schedulerKit({ store, clock });
    await kit.scheduler.refresh("p1");
    await kit.runAt(at(1, nowAt));
    return { store, kit };
  };
  const late = await make(() => {}, "19:30");
  assert.deepEqual([late.kit.delivered.length, late.store.listOutreach()[0]!.reason], [0, "late"]);
  const practiced = await make((s, id) => { s.savePracticeResult({ kind: "routine", itemId: id, date: "2030-01-02", outcome: "done" }); }, "13:00");
  assert.deepEqual([practiced.kit.delivered.length, practiced.store.listOutreach()[0]!.reason], [0, "stale"]);
  const off = await make((s) => { s.setReminderPrefs({ enabled: false }); }, "13:00");
  assert.deepEqual([off.kit.delivered.length, off.store.listOutreach()[0]!.reason], [0, "disabled"]);
});

test("silence: sent at 10:00 after the quiet days, with the shortest easy version; chat messages hold it back", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  addRoutine(store, { minute: 20 * 60, easy: 5 });
  clock.t = at(3, "20:00");
  let chat: number | undefined;
  const kit = schedulerKit({ store, clock, chatAt: async () => chat });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(4, "10:00"));
  assert.equal(kit.delivered.length, 1);
  assert.equal(kit.delivered[0]!.title, "I'm here whenever you want to come back");
  assert.equal(kit.delivered[0]!.body, "Start with 5 minutes today?");
  assert.deepEqual(kit.delivered[0]!.actions, [
    { id: "start", title: "Start · 5 min", mode: "open" },
    { id: "not-now", title: "Not now", mode: "background" },
  ]);
  assert.equal(store.listOutreach({ kind: "silence" })[0]!.status, "sent");

  // Another project day: the person wrote in a chat on day 5, so day 8 is not yet silent for 3 days.
  const second = plannedStore({ startMs: at(0, "09:00") });
  second.store.recordCheckIn({ mood: 3 });
  second.clock.t = at(3, "20:00");
  chat = at(4, "08:00");
  const kit2 = schedulerKit({ store: second.store, clock: second.clock, chatAt: async () => chat });
  await kit2.scheduler.refresh("p1");
  await kit2.runAt(at(4, "10:00"));
  assert.equal(kit2.delivered.length, 0, "a message in a chat is activity");
  assert.equal(second.store.listOutreach().length, 0, "nothing recorded");
});

test("silence is not decided when the chats cannot be read", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  clock.t = at(3, "20:00");
  const kit = schedulerKit({ store, clock, chatAt: async () => { throw new Error("unreadable"); } });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(4, "10:00"));
  assert.equal(kit.delivered.length, 0);
  assert.equal(store.listOutreach().length, 0);
});

test("silence without any easy version names one small step and opens Today", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  clock.t = at(3, "20:00");
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(4, "10:00"));
  assert.equal(kit.delivered[0]!.body, "Start with one small step today?");
  assert.equal((kit.delivered[0]!.actions as Array<{ title: string }>)[0]!.title, "Open");
});

test("practice reminders carry Start and Easy, expire three hours after the start, and ask for less after a miss", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
  addRoutine(store, { minute: 9 * 60 });
  store.setReminderPrefs({ practiceLeadMinutes: 10 });
  clock.t = at(1, "08:00");
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "08:50"));
  const notice = kit.delivered[0]!;
  assert.match(String(notice.key), /^personal-coach:practice:p1:/);
  assert.equal(notice.title, "Morning run");
  assert.equal(notice.body, "09:00 · 20′ · The easy version is enough today: 5 min", "yesterday had nothing recorded");
  assert.deepEqual(notice.actions, [
    { id: "start", title: "Start", mode: "open" },
    { id: "easy", title: "Easy · 5 min", mode: "open" },
  ]);
  assert.equal(notice.tap, "show");
  assert.equal(notice.expiresAt, at(1, "12:00"));
});

test("a practice with no easy version is reminded of with Start and Already done; what rests for health offers neither done", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
  const routine = addRoutine(store, { minute: 9 * 60, easy: null });
  assert.deepEqual(practiceActions(routine, "en"), [
    { id: "start", title: "Start", mode: "open" }, { id: "done", title: "Already done", mode: "background" },
  ]);
  for (const locale of Object.keys(coachLocales)) assert.doesNotMatch(practiceActions(routine, locale)[1]!.title, /✓|[a-z]\.[a-z]/, locale);
  clock.t = at(1, "10:30");
  for (const kind of ["after-skip", "easy-later"] as const) {
    const { row } = store.createOutreach({ kind, key: kind, routineId: routine.id, dateKey: "2030-01-02", dueAt: clock.t, status: "sent", sentAt: clock.t, payload: { minutes: 5, slotMinute: 780 } });
    const first = kind === "after-skip" ? "later" : "start";
    const ids = () => { const { actions, noticeActions } = outreachContent(store, row, "en"); return [actions, noticeActions!].map((list) => list.map(({ id }) => id)); };
    assert.deepEqual(ids(), [[first, "done", "skip"], [first, "done"]], "the card has all three, a notice two");
    const [hold] = store.holdPractices({ itemIds: [routine.id], scope: "until_better", reason: "the knee", dateKey: "2030-01-02" });
    assert.deepEqual(ids(), [[first, "skip"], [first, "skip"]], "not for what rests");
    store.releasePracticeHold({ itemId: hold!.itemId });
    store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-02", outcome: "done" });
    assert.deepEqual(ids(), [[first, "skip"], [first, "skip"]], "nor for what is written down");
    store.deletePracticeResult(store.findPracticeResult("routine", routine.id, "2030-01-02")!.id);
  }
});

test("a practice reminder keeps the first step when yesterday was practiced or the rhythm is off", async () => {
  for (const setup of ["practiced", "off"] as const) {
    const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
    const routine = addRoutine(store, { minute: 9 * 60 });
    store.setReminderPrefs({ practiceLeadMinutes: 10 });
    if (setup === "practiced") store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2030-01-01", outcome: "done" });
    else store.updateProfile({ rhythm: "off" });
    clock.t = at(1, "08:00");
    const kit = schedulerKit({ store, clock });
    await kit.scheduler.refresh("p1");
    await kit.runAt(at(1, "08:50"));
    assert.equal(kit.delivered[0]!.body, "09:00 · 20′ · Warm up", setup);
  }
});

test("task reminders carry Done and In an hour and expire 12 hours after delivery", async () => {
  const { store, clock } = plannedStore({ startMs: at(1, "06:00") });
  const task = store.createCommitment({ title: "Call the bank" });
  store.setReminder(task.id, iso(at(1, "10:00")));
  clock.t = at(1, "09:00");
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "10:00"));
  assert.deepEqual(kit.delivered[0]!.actions, [
    { id: "done", title: "Done", mode: "background" },
    { id: "in-hour", title: "In an hour", mode: "background" },
  ]);
  assert.equal(kit.delivered[0]!.tap, "show");
  assert.equal(kit.delivered[0]!.expiresAt, at(1, "22:00"));
});

const silentKit = (chatAt: () => Promise<number | undefined | { at?: number; unknown: boolean }>) => {
  const { store, clock } = plannedStore({ startMs: at(0, "09:00") });
  store.recordCheckIn({ mood: 3 });
  clock.t = at(3, "20:00");
  return { store, clock, kit: schedulerKit({ store, clock, chatAt }) };
};

test("silence: an unknown chat answer holds the message; an unreadable one is read three times, then held", async () => {
  const unknown = silentKit(async () => ({ unknown: true }));
  await unknown.kit.scheduler.refresh("p1");
  await unknown.kit.runAt(at(4, "10:00"));
  assert.equal(unknown.kit.delivered.length, 0);
  assert.deepEqual(unknown.store.listOutreach().map((row) => [row.status, row.reason]), [["held", "unknown"]]);

  let reads = 0;
  const broken = silentKit(async () => { reads++; throw new Error("unreadable"); });
  await broken.kit.scheduler.refresh("p1");
  await broken.kit.runAt(at(4, "10:00"));
  for (let step = 1; step <= 8; step++) await broken.kit.runAt(at(4, "10:00") + step * 31 * 60_000);
  assert.equal(reads, 3, "no retry storm");
  assert.equal(broken.kit.delivered.length, 0);
  assert.deepEqual(broken.store.listOutreach().map((row) => [row.status, row.reason]), [["held", "unreadable"]]);
});

test("silence is dropped as late past the initiative limit, and the next day decides again", async () => {
  const { store, clock, kit } = silentKit(async () => undefined);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(4, "13:30"));
  assert.equal(kit.delivered.length, 0);
  assert.deepEqual(store.listOutreach().map((row) => [row.status, row.reason, row.dateKey]), [["dropped", "late", "2030-01-05"]]);
  assert.ok(clock.t > 0);
  const next = kit.armed();
  assert.ok(next, "the next day's silence is armed");
});

test("a practice reminder after a miss with no easy version still says the plain not-twice line", async () => {
  const { store, clock } = plannedStore({ startMs: at(0, "06:00") });
  addRoutine(store, { minute: 9 * 60, easy: null });
  store.setReminderPrefs({ practiceLeadMinutes: 10 });
  clock.t = at(1, "08:00");
  const kit = schedulerKit({ store, clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "08:50"));
  assert.equal(kit.delivered[0]!.body, "09:00 · 20′ · One small step is enough today");
});
