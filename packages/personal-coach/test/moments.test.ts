import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createCoachStore, type CoachMomentKind, type CoachStore } from "../src/index.ts";
import { createCoachActionHandler, type CoachActionOutcome } from "../src/outreachActions.ts";
import { outreachCards } from "../src/outreachRoutes.ts";
import { momentCandidates, reservedMoments, weekIntent } from "../src/moments.ts";
import { bookRecords } from "../src/book.ts";
import { answerLine, hurtsLine } from "../src/lines.ts";
import { startIntent } from "../src/outreachNotice.ts";
import { addRoutine, at, plannedStore, schedulerKit, HOUR } from "./outreachKit.ts";

const ACCOUNT = { userId: "alice", spaceId: "space-a" };
const moment = (store: CoachStore, kind: CoachMomentKind, minuteOfDay: number, extra: { weekday?: number; enabled?: boolean } = {}) =>
  store.setMoment({ kind, enabled: extra.enabled ?? true, minuteOfDay, ...(kind === "weekly" ? { weekday: extra.weekday ?? 2 } : {}) });
const actionIds = (list: unknown): string[] => (list as Array<{ id: string }>).map((action) => action.id);

/** A store at 2030-01-01 (a Tuesday) 20:00, with a kit over it. */
function evening(options: { rhythm?: "active" | "off" } = {}) {
  const { store, clock } = plannedStore({ startMs: at(0, "20:00"), rhythm: options.rhythm ?? "active" });
  const kit = schedulerKit({ store, clock });
  const handler = createCoachActionHandler({ storeFor: async () => store, now: () => clock.t });
  const press = (id: string, actionId: string): Promise<CoachActionOutcome> =>
    handler.handle({ account: ACCOUNT, projectId: "p1", target: { type: "outreach", outreachId: id }, actionId });
  return { store, clock, kit, press };
}

// ---- the morning ---------------------------------------------------------------

test("morning: sent at its time with the mood buttons, answered by a check-in, recorded as the row's action", async () => {
  const { store, clock, kit, press } = evening();
  clock.t = at(1, "07:00");
  moment(store, "morning", 8 * 60);
  await kit.scheduler.refresh("p1");
  assert.equal(kit.armed()!.ms, HOUR, "the timer waits for 08:00");
  await kit.runAt(at(1, "08:00"));
  assert.equal(kit.delivered.length, 1);
  assert.equal(kit.delivered[0]!.title, "Good morning");
  assert.equal(kit.delivered[0]!.body, "How are you today?");
  assert.deepEqual((kit.delivered[0]!.actions as Array<{ id: string; title: string }>).map((a) => [a.id, a.title]), [["mood-3", "Good"], ["mood-1", "Hard"]]);
  const row = store.listOutreach({ kind: "morning" })[0]!;
  assert.equal(row.status, "sent");
  assert.deepEqual(actionIds(outreachCards(store, clock.t)[0]!.actions), ["mood-1", "mood-2", "mood-3", "mood-4"], "the card carries the four states");

  const outcome = await press(row.id, "mood-1");
  assert.equal(outcome.status, "done");
  assert.equal(store.listCheckIns({ limit: 1 })[0]!.kind, "mood");
  assert.equal(store.listCheckIns({ limit: 1 })[0]!.energy, 1, "Hard is the low mood");
  assert.equal(store.getOutreach(row.id)!.action, "mood-1");
  assert.equal((await press(row.id, "mood-3")).status, "answered", "the first answer wins");
  assert.equal(store.listCheckIns().length, 1);
});

test("morning answered with Good records the good mood", async () => {
  const { store, clock, kit, press } = evening();
  clock.t = at(1, "07:00");
  moment(store, "morning", 8 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "08:00"));
  await press(store.listOutreach({ kind: "morning" })[0]!.id, "mood-3");
  assert.equal(store.listCheckIns({ limit: 1 })[0]!.energy, 4);
});

// ---- gates, cap and slot release ------------------------------------------------

test("gates: the master switch, quiet hours and the daily cap each hold or drop a moment with their reason", async () => {
  for (const [name, arrange, status, reason] of [
    ["master switch", (s: CoachStore) => { s.setReminderPrefs({ enabled: false }); }, "dropped", "disabled"],
    ["quiet hours", (s: CoachStore) => { s.setReminderPrefs({ quietHours: { startMinute: 7 * 60 + 30, endMinute: 9 * 60 } }); }, "held", "quiet"],
    ["daily cap", (s: CoachStore) => {
      for (let i = 0; i < 3; i++) s.createOutreach({ kind: "silence", key: `silence:${i}`, dateKey: "2030-01-02", dueAt: at(1, "06:00"), status: "sent", sentAt: at(1, "06:30") });
    }, "held", "cap"],
  ] as const) {
    const { store, clock, kit } = evening();
    clock.t = at(1, "07:00");
    moment(store, "morning", 8 * 60);
    arrange(store);
    await kit.scheduler.refresh("p1");
    await kit.runAt(at(1, "08:00"));
    assert.equal(kit.delivered.length, 0, name);
    const row = store.listOutreach({ kind: "morning" })[0]!;
    assert.deepEqual([row.status, row.reason], [status, reason], name);
  }
});

test("a late moment is dropped, not sent, and frees its cap slot", async () => {
  const { store, clock, kit } = evening();
  clock.t = at(1, "07:00");
  moment(store, "morning", 8 * 60);
  assert.equal(reservedMoments(store, clock.t), 1, "counted while still to come");
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "11:00")); // the server was down: three hours late
  assert.equal(kit.delivered.length, 0);
  assert.deepEqual([store.listOutreach({ kind: "morning" })[0]!.status, store.listOutreach({ kind: "morning" })[0]!.reason], ["dropped", "late"]);
  clock.t = at(1, "07:30");
  assert.equal(reservedMoments(store, clock.t), 0, "its row exists: the slot is free");
});

test("reservedToday reads coach_moments: enabled ones still to come count, disabled, passed and master-off ones do not", () => {
  const { store, clock } = evening();
  clock.t = at(1, "10:00");
  moment(store, "morning", 8 * 60);
  moment(store, "evening", 21 * 60);
  moment(store, "weekly", 18 * 60, { weekday: 3 });
  assert.equal(reservedMoments(store, clock.t), 2, "the morning has passed");
  moment(store, "evening", 21 * 60, { enabled: false });
  assert.equal(reservedMoments(store, clock.t), 1, "a disabled moment frees its slot");
  moment(store, "weekly", 18 * 60, { weekday: 4 });
  assert.equal(reservedMoments(store, clock.t), 0, "another weekday does not count");
  moment(store, "weekly", 18 * 60, { weekday: 3 });
  store.setReminderPrefs({ enabled: false });
  assert.equal(reservedMoments(store, clock.t), 0);
});

// ---- the evening -----------------------------------------------------------------

test("evening: silent when the day has no records, and its row says why", async () => {
  const { store, kit } = evening();
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  assert.equal(kit.delivered.length, 0);
  const row = store.listOutreach({ kind: "evening" })[0]!;
  assert.deepEqual([row.status, row.reason], ["dropped", "no-data"]);
});

function dayWithRecords(store: CoachStore) {
  const done = store.createCommitment({ title: "Call the dentist", plannedFor: at(0, "09:00") });
  store.completeCommitment(done.id);
  const left = store.createCommitment({ title: "Write the report", plannedFor: at(0, "15:00"), dueAt: at(0, "17:00") });
  return { done, left };
}

test("evening: the summary of the day, one offer, and the card and notice buttons differ", async () => {
  const { store, clock, kit } = evening();
  const { left } = dayWithRecords(store);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  assert.equal(kit.delivered.length, 1);
  assert.equal(kit.delivered[0]!.title, "Your day");
  assert.equal(kit.delivered[0]!.body, "Done: Call the dentist. Left: Write the report. Move what is left to tomorrow?");
  assert.deepEqual((kit.delivered[0]!.actions as Array<{ id: string; title: string }>).map((a) => [a.id, a.title]), [["move-tomorrow", "Tomorrow"], ["open", "Open"]]);
  const [card] = outreachCards(store, clock.t);
  assert.deepEqual(actionIds(card!.actions), ["move-tomorrow", "dismiss"], "a commitment cannot be run, so no open-run");
  assert.equal(store.getCommitment(left.id)!.plannedFor, at(0, "15:00"));
});

test("evening: «move to tomorrow» moves what is left (with its time), once", async () => {
  const { store, kit, press } = evening();
  const { left } = dayWithRecords(store);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  const row = store.listOutreach({ kind: "evening" })[0]!;
  const outcome = await press(row.id, "move-tomorrow");
  assert.deepEqual([outcome.status, outcome.message], ["done", "Moved to tomorrow: 1."]);
  const moved = store.getCommitment(left.id)!;
  assert.equal(moved.plannedFor, at(1, "00:00"));
  assert.equal(moved.dueAt, at(1, "17:00"), "the time of day is kept");
  assert.equal(store.getOutreach(row.id)!.action, "move-tomorrow");
  assert.equal((await press(row.id, "move-tomorrow")).status, "answered");
});

test("evening: «no» is recorded and changes nothing", async () => {
  const { store, kit, press } = evening();
  const { left } = dayWithRecords(store);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  const row = store.listOutreach({ kind: "evening" })[0]!;
  const outcome = await press(row.id, "dismiss");
  assert.equal(outcome.status, "done");
  assert.equal(store.getOutreach(row.id)!.action, "dismiss");
  assert.equal(store.getCommitment(left.id)!.plannedFor, at(0, "15:00"));
});

test("evening: with exactly one routine left the card offers to run it; the notice opens Today", async () => {
  const { store, clock, kit, press } = evening();
  const routine = addRoutine(store, { minute: 18 * 60, easy: null });
  const done = store.createCommitment({ title: "Pay the bill", plannedFor: at(0, "09:00") });
  store.completeCommitment(done.id);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  const [card] = outreachCards(store, clock.t);
  assert.deepEqual(actionIds(card!.actions), ["move-tomorrow", "open-run", "dismiss"]);
  assert.deepEqual(actionIds(kit.delivered[0]!.actions), ["move-tomorrow", "open"]);
  const row = store.listOutreach({ kind: "evening" })[0]!;
  const outcome = await press(row.id, "open-run");
  assert.deepEqual(outcome.open, { projectId: "p1", intent: `run:${routine.id}:full` });
  // Opening it afterwards still shows it; only an answer is given once.
  const place = { projectId: "p1", intent: `moment:2030-01-01:${row.id}` };
  assert.deepEqual(await press(row.id, "open"), { status: "done", open: place });
  assert.deepEqual([(await press(row.id, "move-tomorrow")).status, (await press(row.id, "open-run")).open], ["answered", place]);
  assert.equal(store.getOutreach(row.id)!.action, "open-run");
});

test("evening: moving a routine skips today's occurrence with a reason", async () => {
  const { store, kit, press } = evening();
  const routine = addRoutine(store, { minute: 18 * 60, easy: null });
  const done = store.createCommitment({ title: "Pay the bill", plannedFor: at(0, "09:00") });
  store.completeCommitment(done.id);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  await press(store.listOutreach({ kind: "evening" })[0]!.id, "move-tomorrow");
  assert.equal(store.getRoutineOccurrence(routine.id, "2030-01-01")?.status, "skipped");
});

test("evening: the notice button «Open» opens that evening, also the next morning", async () => {
  const { store, clock, kit, press } = evening();
  dayWithRecords(store);
  moment(store, "evening", 21 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(0, "21:00"));
  const { id } = store.listOutreach({ kind: "evening" })[0]!;
  clock.t = at(1, "09:00");
  for (let time = 0; time < 2; time += 1) assert.deepEqual((await press(id, "open")).open, { projectId: "p1", intent: `moment:2030-01-01:${id}` });
  assert.equal(store.getOutreach(id)!.action, undefined, "looking answers nothing: its buttons stay");
});

// ---- the week ----------------------------------------------------------------------

test("weekly: on its weekday only, a notice that opens the week; silent without a week of records", async () => {
  const { store, clock, kit, press } = evening();
  moment(store, "weekly", 18 * 60, { weekday: 0 });
  clock.t = at(5, "08:00"); // Sunday 2030-01-06
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(5, "18:00"));
  assert.equal(kit.delivered.length, 0, "no record in the week: silent");
  assert.equal(store.listOutreach({ kind: "weekly" })[0]!.reason, "no-data");

  const second = evening();
  moment(second.store, "weekly", 18 * 60, { weekday: 0 });
  second.store.recordCheckIn({ mood: 3 });
  second.clock.t = at(5, "08:00");
  await second.kit.scheduler.refresh("p1");
  await second.kit.runAt(at(5, "18:00"));
  assert.equal(second.kit.delivered.length, 1);
  assert.equal(second.kit.delivered[0]!.title, "Your week's summary is ready");
  assert.deepEqual((second.kit.delivered[0]!.actions as Array<{ id: string; title: string; mode: string }>).map((a) => [a.id, a.title, a.mode]), [["open", "View", "open"]]);
  const outcome = await second.press(second.store.listOutreach({ kind: "weekly" })[0]!.id, "open");
  assert.deepEqual(outcome.open, { projectId: "p1", intent: "week" });

  const other = evening();
  moment(other.store, "weekly", 18 * 60, { weekday: 0 });
  other.store.recordCheckIn({ mood: 3 });
  other.clock.t = at(4, "08:00"); // Saturday
  assert.deepEqual(momentCandidates(other.store, other.clock.t), [], "nothing is due on another weekday");
  void press;
});

// ---- language ----------------------------------------------------------------------

test("a moment is written in the person's language", async () => {
  const { store, clock, kit } = evening();
  store.setLocale("uk");
  clock.t = at(1, "07:00");
  moment(store, "morning", 8 * 60);
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "08:00"));
  assert.equal(kit.delivered[0]!.title, "Добрий ранок");
  assert.deepEqual(actionIds(kit.delivered[0]!.actions), ["mood-3", "mood-1"]);
  assert.deepEqual((kit.delivered[0]!.actions as Array<{ title: string }>).map((a) => a.title), ["Добре", "Важко"]);
});

// ---- the store ---------------------------------------------------------------------

test("moments validate and replace by kind; the weekday only belongs to the weekly one", () => {
  const { store } = evening();
  store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 450 });
  store.setMoment({ kind: "morning", enabled: false, minuteOfDay: 500 });
  store.setMoment({ kind: "weekly", enabled: true, minuteOfDay: 1080, weekday: 6 });
  assert.deepEqual(store.moments(), [
    { kind: "morning", enabled: false, minuteOfDay: 500 },
    { kind: "weekly", enabled: true, minuteOfDay: 1080, weekday: 6 },
  ]);
  for (const bad of [{ kind: "daily" }, { enabled: "yes" }, { minuteOfDay: 1440 }, { minuteOfDay: -1 }, { kind: "weekly", weekday: 7 }]) {
    assert.throws(() => store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 0, ...bad } as never), (cause: Error & { code?: string }) => cause.code === "invalid-input");
  }
});

// ---- schema v10 -> v11 ----------------------------------------------------------------

test("schema v10 upgrades to v11 keeping every outreach row, which now may be a moment; the moments table starts empty", () => {
  const path = join(mkdtempSync(join(tmpdir(), "polyth-coach-v11-")), "coach.db");
  createCoachStore(path).close();
  const raw = new DatabaseSync(path);
  raw.exec(`
    DROP TABLE coach_outreach; DROP TABLE coach_moments;
    CREATE TABLE coach_outreach (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('after-skip','easy-later','silence')),
      key TEXT NOT NULL UNIQUE, routine_id TEXT, date_key TEXT NOT NULL, due_at INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','sent','held','dropped')), reason TEXT,
      payload TEXT NOT NULL DEFAULT '{}', sent_at INTEGER, expires_at INTEGER, action TEXT, acted_at INTEGER, outcome_message TEXT
    );
    CREATE INDEX idx_coach_outreach_date ON coach_outreach(date_key DESC, due_at DESC);
    INSERT INTO coach_outreach VALUES ('o1','silence','silence:2030-01-03',NULL,'2030-01-03',1000,'sent',NULL,'{"days":3}',1100,2000,'not-now',1200,'ok');
    INSERT INTO coach_outreach VALUES ('o2','after-skip','after-skip:r:2030-01-02','r','2030-01-02',500,'dropped','late','{}',NULL,NULL,NULL,NULL,NULL);
    PRAGMA user_version = 10;
  `);
  assert.throws(() => raw.exec("INSERT INTO coach_outreach (id, kind, key, date_key, due_at, status) VALUES ('x','evening','e','2030-01-01',1,'sent')"), /CHECK/);
  raw.close();

  const store = createCoachStore(path);
  const version = new DatabaseSync(path);
  assert.equal(Number((version.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version), 14);
  version.close();
  const rows = store.listOutreach();
  assert.deepEqual(rows.map((row) => [row.id, row.kind, row.status, row.action ?? null, row.reason ?? null]).sort(), [["o1", "silence", "sent", "not-now", null], ["o2", "after-skip", "dropped", null, "late"]]);
  assert.deepEqual(store.getOutreach("o1")!.payload, { days: 3 });
  assert.equal(store.getOutreach("o1")!.outcomeMessage, "ok");
  assert.deepEqual(store.moments(), []);
  assert.equal(store.createOutreach({ kind: "evening", key: "evening:2030-01-01", dateKey: "2030-01-01", dueAt: 1 }).created, true, "the new kinds are accepted");
  assert.equal(store.createOutreach({ kind: "weekly", key: "weekly:2030-01-06", dateKey: "2030-01-06", dueAt: 2 }).created, true);
  store.close();
  // Opening it again changes nothing.
  const again = createCoachStore(path);
  assert.equal(again.listOutreach().length, 4);
  again.close();
});

test("a fresh database is v11 with an empty moments table", () => {
  const { store } = evening();
  assert.deepEqual(store.moments(), []);
  assert.equal(store.momentsMigrated(), false);
  store.markMomentsMigrated();
  store.markMomentsMigrated();
  assert.equal(store.momentsMigrated(), true);
});

test("the weekly notice opens the story of the week it names, and the Week tab without one", () => {
  const row = (payload: Record<string, unknown>) => ({ kind: "weekly", payload }) as unknown as Parameters<typeof weekIntent>[0];
  assert.equal(weekIntent(row({ weekId: "w-42", weekKey: "2030-W01" })), "week:w-42");
  assert.equal(weekIntent(row({})), "week");
  assert.equal(weekIntent(row({ weekId: "" })), "week");
  assert.equal(startIntent(row({ weekId: "w-42" })), "week:w-42");
});

test("a server nobody touches writes every morning, not only on the day it was last looked at", async () => {
  for (const rhythm of ["off", "active"] as const) {
    const { store, clock } = plannedStore({ startMs: at(0, "20:00"), rhythm });
    store.setMoment({ kind: "morning", enabled: true, minuteOfDay: 510 });
    const kit = schedulerKit({ store, clock });
    await kit.scheduler.refresh("p1");
    // Only the timer that is armed runs.
    for (let timer = kit.armed(); timer && clock.t + timer.ms <= at(3, "12:00"); timer = kit.armed()) await kit.runAt(clock.t + timer.ms);
    const mornings = store.listOutreach({ kind: "morning", limit: 10 }).filter(({ status }) => status === "sent").map(({ sentAt }) => sentAt).toSorted();
    assert.deepEqual(mornings, [at(1, "08:30"), at(2, "08:30"), at(3, "08:30")], rhythm);
    store.close();
  }
});

// ---- the morning after strong pain ----------------------------------------------

/** Strong pain said in the evening of day 0; the morning message is at 08:00. */
function strongPain() {
  const own = evening();
  const { store, clock } = own;
  const run = addRoutine(store, { minute: 13 * 60 });
  clock.t = at(0, "20:00");
  const say = (reply: string): void => { answerLine({ store, locale: "en", now: clock.t }, { line: store.openLine()!.id, reply, clientId: `said:${clock.t}` }); };
  hurtsLine({ store, locale: "en", now: clock.t }, { itemKind: "routine", itemId: run.id });
  say("strong");
  moment(store, "morning", 8 * 60);
  const mornings = () => own.kit.delivered.filter(({ title }) => title === "Good morning");
  return { ...own, say, mornings };
}

test("after strong pain the morning message asks how it is now, in place of the mood, each morning until the answer", async () => {
  const { store, clock, kit, press, say, mornings } = strongPain();
  await kit.scheduler.refresh("p1");
  const lines: string[] = [];
  for (const day of [1, 2, 3]) {
    await kit.runAt(at(day, "08:00"));
    assert.equal(mornings().length, day, "one notice a morning");
    const notice = mornings().at(-1)!;
    assert.equal(notice.body, "How is it now?");
    assert.deepEqual((notice.actions as Array<{ id: string; mode: string }>).map((a) => [a.id, a.mode]), [["open", "open"]], "nothing is lifted from a locked screen");
    const line = store.openLine()!;
    assert.equal(line.text, "How is it now?");
    lines.push(line.id);
    const row = store.listOutreach({ kind: "morning" }).find(({ dateKey }) => dateKey === `2030-01-0${day + 1}`)!;
    for (const actionId of ["open", "show"]) assert.equal((await press(row.id, actionId)).open?.intent, `line:2030-01-0${day + 1}:${line.id}`);
    assert.equal((await press(row.id, "mood-3")).status, "stale");
    assert.equal(store.getOutreach(row.id)!.action, undefined, "looking is no answer");
    const shown = bookRecords(store, "UTC", at(1, "00:00"), at(day + 1, "00:00"));
    assert.deepEqual(shown.filter(({ kind }) => kind === "moment" || kind === "them").map(({ id }) => id), [`line:${line.id}`], "one question, and no mood beside it");
  }
  assert.equal(new Set(lines).size, 3);
  const first = store.listOutreach({ kind: "morning" }).find(({ dateKey }) => dateKey === "2030-01-02")!;
  assert.equal((await press(first.id, "show")).open?.intent, `line:2030-01-04:${lines[2]}`, "an older notice leads to the question of today");
  clock.t = at(3, "09:00");
  say("fine");
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(4, "08:00"));
  assert.equal(mornings().at(-1)!.body, "How are you today?", "answered, the ordinary morning is back");
});

test("with the morning message off, how it is now is asked in the conversation and no notice comes", async () => {
  const { store, kit, mornings } = strongPain();
  store.setMoment({ kind: "morning", enabled: false, minuteOfDay: 8 * 60 });
  await kit.scheduler.refresh("p1");
  const before = kit.delivered.length;
  await kit.runAt(at(1, "08:00"));
  assert.equal(store.openLine()!.text, "How is it now?");
  assert.equal(kit.delivered.length, before);
  assert.equal(mornings().length, 0);
});

test("answered before the delivery is tried again: nothing is sent, and no mood question instead", async () => {
  const { store, clock, kit, say, mornings } = strongPain();
  await kit.scheduler.refresh("p1");
  kit.failing.deliver = 1;
  await kit.runAt(at(1, "08:00"));
  assert.equal(mornings().length, 0);
  clock.t = at(1, "08:00") + 5_000;
  say("fine");
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(1, "08:10"));
  assert.equal(mornings().length, 0);
  assert.equal(store.listOutreach({ kind: "morning" })[0]!.status, "dropped");
});
