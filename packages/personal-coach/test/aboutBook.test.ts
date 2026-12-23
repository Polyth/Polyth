import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext, SpaceRole } from "@polyth/contracts";
import { startOfDay, shiftDay } from "@polyth/standing-chat";
import { standingSearch } from "@polyth/standing-chat/server";
import { matterPurpose } from "@polyth/contracts/standing";
import { fakeSessions, message } from "../../standing-chat/test/fakeSaid.ts";
import { createCoachStore } from "../src/index.ts";
import { bookFacts, bookRecords, coachBookSessions, createCoachBook, personalCoachStandingRoutes } from "../src/book.ts";
import { createPersonalCoachService } from "../src/service.ts";
import { fakePeople } from "./fakePeople.ts";
import { coachRow, fakeProjects, ordinaryRow, scoped } from "./projectHarness.ts";

const TZ = "Europe/Kyiv";
const file = () => join(mkdtempSync(join(tmpdir(), "polyth-coach-book-")), "coach.db");

function filled() {
  const clock = { t: Date.parse("2026-01-10T12:00:00+02:00") };
  const store = createCoachStore(file(), { now: () => clock.t });
  store.updateProfile({ timeZone: TZ, onboardingState: "complete" });
  store.setLocale("uk");
  const goal = store.createGoal({ title: "Бігати", priority: 3, measure: { label: "Відстань", unit: "км", baseline: 0, target: 10 } });
  // Five entries: the fifth is the first new best with at least three before it; it crosses 50%.
  clock.t = Date.parse("2026-01-10T08:00:00+02:00");
  store.logMeasure(goal.id, { value: 1 });
  clock.t += 60_000;
  store.logMeasure(goal.id, { value: 2 });
  clock.t += 60_000;
  store.logMeasure(goal.id, { value: 3 });
  clock.t += 60_000;
  store.logMeasure(goal.id, { value: 4 });
  clock.t += 60_000;
  store.logMeasure(goal.id, { value: 6.5 });
  const routine = store.createRoutine({ title: "Ранкова ходьба", cadence: { kind: "daily" }, minutes: 20, steps: [{ title: "Крок", minutes: 20 }] });
  clock.t = Date.parse("2026-01-10T09:00:00+02:00");
  store.savePracticeResult({ kind: "routine", itemId: routine.id, date: "2026-01-10", outcome: "done", activeSeconds: 1200, stepsDone: 1, stepsTotal: 1 });
  store.updatePracticeResult(store.findPracticeResult("routine", routine.id, "2026-01-10")!.id, { feel: "ok", note: "Легко" });
  clock.t = Date.parse("2026-01-10T10:00:00+02:00");
  const task = store.createCommitment({ title: "Зробити звіт", plannedFor: clock.t });
  store.completeCommitment(task.id);
  clock.t = Date.parse("2026-01-10T10:15:00+02:00");
  const proposal = store.createProposal({
    type: "plan-change",
    payload: { title: "Додати практику", summary: "Додати практику", hiddenInternal: "НЕ ПОКАЗУВАТИ" },
    reason: "Бо так краще",
  });
  store.createWeek({
    weekKey: "2026-W02",
    payload: {
      weekKey: "2026-W02", from: "2026-01-05", to: "2026-01-11",
      cards: [
        { id: "days", practiceDays: 3, plannedDays: 5, phrase: "Три з пʼяти днів із практикою", days: [{ dateKey: "2026-01-10", state: "done" }] },
        { id: "focus", proposals: [{ summary: "Додати одну практику" }] },
      ],
    },
  });
  clock.t = Date.parse("2026-01-10T11:00:00+02:00");
  const fact = store.rememberAbout({ topic: "conditions", text: "Болить праве коліно", source: "talk", sessionId: "s1" });
  clock.t += 60_000;
  store.rememberAbout({ topic: "limits", text: "Без стрибків", source: "talk", sessionId: "s1" });
  const ask = store.ask({ topic: "sleep", question: "Коли лягаєте?", answers: ["о 22", "пізніше"], sessionId: "s1" });
  clock.t = Date.parse("2026-01-10T11:30:00+02:00");
  const cheer = store.createCheer({ dateKey: "2026-01-10", phraseId: "record", text: "Новий найкращий результат!", aboutDay: "2026-01-10" });
  store.recordCheckIn({ mood: 3, note: "Спокійно" });
  const checkin = store.listCheckIns({ limit: 1 })[0]!;
  clock.t = Date.parse("2026-01-10T11:45:00+02:00");
  const morning = store.createOutreach({
    kind: "morning", key: "morning:2026-01-10", dateKey: "2026-01-10",
    dueAt: Date.parse("2026-01-10T08:00:00+02:00"), status: "sent", sentAt: Date.parse("2026-01-10T08:00:00+02:00"),
    payload: {},
  });
  store.answerOutreach(morning.row.id, { action: "mood-3", message: "Добре" });
  store.createOutreach({
    kind: "silence", key: "silence:2026-01-01", dateKey: "2026-01-01",
    dueAt: clock.t, status: "dropped", reason: "late",
  });
  const goalCompleted = store.createGoal({ title: "Стара ціль" });
  clock.t = Date.parse("2026-01-10T11:50:00+02:00");
  store.updateGoal(goalCompleted.id, { status: "completed" });
  return { store, clock, goal, routine, task, proposal, fact, ask, cheer, checkin, goalCompleted };
}

const dayRange = (day: string, tz = TZ) => ({ from: startOfDay(day, tz), to: startOfDay(shiftDay(day, 1), tz) });

test("every record kind and its listed data comes from a filled store, with stable ids across reads", () => {
  const f = filled();
  try {
    const range = dayRange("2026-01-10");
    const records = bookRecords(f.store, TZ, range.from, range.to);
    assert.deepEqual([...new Set(records.map((record) => record.kind))].sort(), ["ask", "cheer", "checkin", "fact", "measure", "milestone", "moment", "practice", "proposal", "task", "week"].sort());
    for (const record of records) assert.ok(record.id.startsWith(`${record.kind}:`), record.id);
    assert.deepEqual(bookRecords(f.store, TZ, range.from, range.to).map((record) => record.id), records.map((record) => record.id), "ids are stable");

    const one = (kind: string) => records.find((record) => record.kind === kind) as any;
    assert.equal(one("moment").data.moment, "morning");
    assert.equal(one("moment").data.outreachId.startsWith(""), true);
    assert.ok(Array.isArray(one("moment").data.actions));
    assert.equal(one("moment").data.action, "mood-3");
    assert.equal(one("moment").data.outcome, "Добре");
    assert.equal(records.filter((record) => record.kind === "moment").length, 1, "dropped rows are not moments");

    const practice = one("practice").data;
    assert.equal(practice.resultId, f.store.findPracticeResult("routine", f.routine.id, "2026-01-10")!.id);
    assert.equal(practice.itemKind, "routine");
    assert.equal(practice.itemId, f.routine.id);
    assert.equal(practice.title, "Ранкова ходьба");
    assert.equal(practice.outcome, "done");
    assert.equal(practice.activeSeconds, 1200);
    assert.equal(practice.stepsDone, 1);
    assert.equal(practice.stepsTotal, 1);
    assert.equal(practice.feel, "ok");
    assert.equal(practice.note, "Легко");

    const task = one("task").data;
    assert.deepEqual(task, { itemId: f.task.id, title: "Зробити звіт" });

    const measures = records.filter((record) => record.kind === "measure").map((record) => record.data as any);
    const best = measures.filter((item) => item.best).at(-1);
    assert.equal(best.label, "Відстань");
    assert.equal(best.goal, "Бігати");
    assert.equal(best.unit, "км");
    assert.equal(best.baseline, 0);
    assert.equal(best.target, 10);
    assert.equal(best.value, 6.5);
    assert.equal(best.previous, 4);
    assert.equal(best.series.length, 5);
    assert.equal("turn" in best, true);
    assert.ok(Array.isArray(best.series));
    const drawn = measures.filter((item) => item.series);
    assert.ok(measures.length > drawn.length, "measurements of one day share a chart");
    assert.equal(drawn.at(-1), measures.at(-1), "the chart comes with the day's last measurement");

    const milestone = one("milestone").data;
    assert.equal(milestone.goalId, f.goal.id);
    assert.equal(milestone.goal, "Бігати");
    assert.ok([25, 50, 75, 100].includes(milestone.pct));

    const week = one("week").data;
    assert.equal(week.headline, "Три з пʼяти днів із практикою");
    assert.equal(week.next, "Додати одну практику");
    assert.equal(week.done, 3);
    assert.equal(week.planned, 5);
    assert.deepEqual(week.days, [{ day: "2026-01-10", state: "done" }]);

    const proposal = one("proposal").data;
    assert.deepEqual(proposal, { proposalId: f.proposal.id, type: "plan-change", title: "Додати практику", note: "Бо так краще", state: "pending" });

    const facts = records.filter((record) => record.kind === "fact");
    assert.equal(facts.length, 1, "facts saved within 90 seconds in one chat are one record");
    const factData = facts[0]!.data as any;
    assert.equal(factData.facts.length, 2);
    assert.equal(factData.pending, true, "a sensitive fact stays pending");
    assert.deepEqual(factData.facts.map((item: any) => item.topic), ["conditions", "limits"]);

    const ask = one("ask").data;
    assert.equal(ask.askId, f.ask.id);
    assert.equal(ask.topic, "sleep");
    assert.equal(ask.question, "Коли лягаєте?");
    assert.deepEqual(ask.answers, ["о 22", "пізніше"]);
    assert.equal(ask.state, "open");

    const cheers = records.filter((record) => record.kind === "cheer").map((record) => record.data as any);
    assert.ok(cheers.some((item) => item.phrase === "Новий найкращий результат!" && item.about === "2026-01-10"));

    const checkin = one("checkin").data;
    assert.equal(checkin.kind, "mood");
    assert.equal(checkin.note, "Спокійно");

    // Internal payload fields never reach data or words.
    const serialized = JSON.stringify(records.map((record) => ({ data: record.data, words: record.words })));
    assert.ok(!serialized.includes("НЕ ПОКАЗУВАТИ"));
    assert.ok(serialized.includes("Болить праве коліно"), "the person's own fact words are kept");
  } finally { f.store.close(); }
});

test("range edges fall at local midnight in Europe/Kyiv", () => {
  const clock = { t: 0 };
  const store = createCoachStore(file(), { now: () => clock.t });
  try {
    store.updateProfile({ timeZone: TZ });
    const midnight = startOfDay("2026-01-10", TZ);
    assert.equal(new Date(midnight).toISOString(), "2026-01-09T22:00:00.000Z");
    clock.t = midnight - 1;
    store.recordCheckIn({ mood: 1, note: "до півночі" });
    clock.t = midnight;
    store.recordCheckIn({ mood: 3, note: "після півночі" });
    const range = { from: midnight, to: startOfDay("2026-01-11", TZ) };
    const records = bookRecords(store, TZ, range.from, range.to);
    assert.deepEqual(records.map((record) => (record.data as any).note), ["після півночі"]);
    const facts = bookFacts(store, TZ, { ...range, from: "2026-01-10", to: "2026-01-10", days: ["2026-01-10", "2026-01-09"] });
    assert.equal(facts.days?.["2026-01-10"], undefined, "a check-in gives no gist; the day edge still resolves");
  } finally { store.close(); }
});

test("book facts: day gist priority, practice, stored week span, month gist and a day with nothing to say", () => {
  const clock = { t: 0 };
  const store = createCoachStore(file(), { now: () => clock.t });
  try {
    store.updateProfile({ timeZone: TZ, onboardingState: "complete" });
    store.setLocale("uk");
    const goal = store.createGoal({ title: "Дистанція", measure: { label: "Відстань", unit: "км", baseline: 0, target: 10 } });
    // Day with a best measure: 1,2,3, then 6.5 on 2026-01-10.
    clock.t = Date.parse("2026-01-07T08:00:00+02:00"); store.logMeasure(goal.id, { value: 1 });
    clock.t = Date.parse("2026-01-08T08:00:00+02:00"); store.logMeasure(goal.id, { value: 2 });
    clock.t = Date.parse("2026-01-09T08:00:00+02:00"); store.logMeasure(goal.id, { value: 3 });
    clock.t = Date.parse("2026-01-10T08:00:00+02:00"); store.logMeasure(goal.id, { value: 6.5 });
    // A health fact on the next day.
    clock.t = Date.parse("2026-01-11T09:00:00+02:00");
    store.rememberAbout({ topic: "injuries", text: "Тягне литку", source: "talk", sessionId: "s" });
    // Practice done on the next day (health fact outranks it as gist).
    const run = store.createRoutine({ title: "Прогулянка", cadence: { kind: "daily" }, minutes: 10 });
    clock.t = Date.parse("2026-01-11T10:00:00+02:00");
    store.savePracticeResult({ kind: "routine", itemId: run.id, date: "2026-01-11", outcome: "easy" });
    // A completed task on the next day.
    clock.t = Date.parse("2026-01-12T10:00:00+02:00");
    const task = store.createCommitment({ title: "Купити кросівки", plannedFor: clock.t });
    store.completeCommitment(task.id);
    // A stored week with its own headline.
    clock.t = Date.parse("2026-01-11T18:00:00+02:00");
    store.createWeek({
      weekKey: "2026-W02",
      payload: {
        weekKey: "2026-W02", from: "2026-01-05", to: "2026-01-11",
        cards: [{ id: "days", practiceDays: 2, plannedDays: 4, phrase: "Два з чотирьох днів", days: [] }],
      },
    });
    const facts = bookFacts(store, TZ, {
      from: "2026-01-09", to: "2026-01-12", days: ["2026-01-09", "2026-01-10", "2026-01-11", "2026-01-12"],
    });
    assert.equal(facts.days?.["2026-01-10"]?.gist, "6,5 км");
    assert.equal(facts.days?.["2026-01-11"]?.gist, "Тягне литку");
    assert.equal(facts.days?.["2026-01-11"]?.practice, "easy");
    assert.equal(facts.days?.["2026-01-12"]?.gist, "Купити кросівки");
    assert.equal(facts.spans?.["week:2026-01-05"]?.gist, "Два з чотирьох днів");
    assert.equal(typeof facts.spans?.["week:2026-01-05"]?.weekId, "string");
    assert.equal(facts.spans?.["week:2026-01-05"]?.done, 2);
    assert.equal(facts.spans?.["week:2026-01-05"]?.planned, 4);
    assert.equal(facts.spans?.["week:2026-01-12"]?.gist, "Купити кросівки", "a week without a stored summary uses its most telling day");
    assert.equal(typeof facts.spans?.["month:2026-01"]?.gist, "string");
    assert.equal(facts.spans?.["month:2026-01"]?.gist, "6,5 км");

    // A day with nothing coach-made has no line at all.
    const empty = bookFacts(store, TZ, { from: "2026-01-13", to: "2026-01-13", days: ["2026-01-13"] });
    assert.deepEqual(empty, { days: {} });
  } finally { store.close(); }
});

test("book search finds the person's record words and never hidden payload text", async () => {
  const f = filled();
  try {
    const book = createCoachBook({ store: f.store, userId: "u", timeZone: TZ, sessions: [] });
    const sessions = { said: async () => ({ messages: [], before: null }), searchSaid: async () => ({ hits: [], total: 0, before: null }), saidDays: async () => [] } as never;
    const found = await standingSearch(book, sessions, Date.parse("2026-01-10T13:00:00+02:00"), { q: "Болить" });
    assert.ok(found.hits.some((hit) => hit.kind === "fact"));
    const hidden = await standingSearch(book, sessions, Date.parse("2026-01-10T13:00:00+02:00"), { q: "НЕ ПОКАЗУВАТИ" });
    assert.equal(hidden.total, 0);
    const ids = bookRecords(f.store, TZ, dayRange("2026-01-10").from, dayRange("2026-01-10").to).map((record) => record.id);
    assert.ok(ids.includes(f.fact.id) === false, "prefix with the kind");
    assert.ok(ids.includes(`fact:${f.fact.id}`));
  } finally { f.store.close(); }
});

test("the book sessions are the thread and the person's own Coach chats, newest first", async () => {
  const store = createCoachStore(file());
  store.kvSet("thread:alice", "thread-1");
  const sessions = {
    list: async () => [
      { id: "thread-1", projectId: "p1", spaceId: "s1", title: "Coach", createdAt: 1, updatedAt: 10, status: "idle" } as any,
      { id: "day-1", projectId: "p1", spaceId: "s1", title: "Day", createdAt: 2, updatedAt: 9, status: "idle", actor: { userId: "alice" } } as any,
      { id: "foreign", projectId: "p1", spaceId: "s1", title: "Bob", createdAt: 3, updatedAt: 11, status: "idle", actor: { userId: "bob" } } as any,
      { id: "other-project", projectId: "p2", spaceId: "s1", title: "Other", createdAt: 4, updatedAt: 12, status: "idle" } as any,
      { id: "child", projectId: "p1", spaceId: "s1", title: "Child", createdAt: 5, updatedAt: 13, status: "idle", parentId: "day-1" } as any,
    ],
  };
  const ids = await coachBookSessions(store, sessions as never, { spaceId: "s1", userId: "alice" }, "p1");
  assert.deepEqual(ids, ["thread-1", "day-1"]);
  store.close();
});

/** The standing routes of alice's and bob's Coach projects over these sessions. */
function standingRig(session: Record<string, unknown>) {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-book-routes-"));
  const coach = createPersonalCoachService({
    projectsFor: fakeProjects({
      alice: [coachRow("coach-a1", "space-a"), ordinaryRow("plain", "space-a")],
      bob: [coachRow("coach-b1", "space-a")],
    }),
    people: () => fakePeople(root),
  });
  const route: RouteHandler = personalCoachStandingRoutes({
    coach,
    sessions: () => session as never,
    now: () => Date.parse("2026-01-10T12:00:00+02:00"),
  });
  const person = (userId: string): SpaceContext => ({ spaceId: "space-a", spaceSlug: "space-a", userId, role: "member" as SpaceRole, deployment: "local-trusted", storageDir: root });
  const call = async (space: SpaceContext, target: string, method = "GET", input: Record<string, unknown> = {}, projectId: string | null = "coach-a1") => {
    let status = 0;
    let value: unknown;
    const { url, body } = scoped(target, method, input, projectId);
    const handled = await route({
      req: {} as never, res: {} as never, path: url.pathname, method, url,
      ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
      space, requireCapability: () => {}, body: async () => body,
      json: (code: number, payload: unknown) => { status = code; value = payload; },
    } as never);
    return { handled, status, value };
  };
  return { coach, person, call };
}

test("standing routes: another person's project and an ordinary project are 404, own project answers", async () => {
  const { coach, person, call } = standingRig({ said: async () => ({ messages: [], before: null }), searchSaid: async () => ({ hits: [], total: 0, before: null }), saidDays: async () => [], list: async () => [] });
  const alice = person("alice");
  const own = await call(alice, "/api/personal-coach/standing/contents");
  assert.equal(own.status, 200);
  assert.equal((own.value as any).timeZone, "UTC");
  assert.equal((await call(person("bob"), "/api/personal-coach/standing/contents", "GET", {}, "coach-a1")).status, 404);
  assert.equal((await call(alice, "/api/personal-coach/standing/contents", "GET", {}, "coach-b1")).status, 404);
  assert.equal((await call(alice, "/api/personal-coach/standing/contents", "GET", {}, "plain")).status, 404);
  assert.equal((await call(alice, "/api/personal-coach/standing/contents", "GET", {}, "missing")).status, 404);
  coach.close();
});

test("reading the conversation reads its chats: their unread counts end with it, and only up to what was on the page", async () => {
  const at = Date.parse("2026-01-10T09:00:00+02:00");
  const chat = (id: string, unread: number, extra: Record<string, unknown> = {}) => ({
    id, projectId: "coach-a1", spaceId: "space-a", title: id, createdAt: 1, updatedAt: 1, status: "idle", attention: { questions: 0, permissions: 0, unread }, ...extra,
  });
  const talk = [
    message(new Date(at).toISOString(), "assistant", "Доброго ранку", { sessionId: "thread", seq: 40 }),
    message(new Date(at).toISOString(), "assistant", "Як спалося?", { sessionId: "behind", seq: 7 }),
    message(new Date(at + 60_000).toISOString(), "assistant", "Щойно надійшло", { sessionId: "behind", seq: 12 }),
  ];
  const marks: Array<[string, number]> = [];
  const { coach, person, call } = standingRig({
    ...fakeSessions(talk),
    list: async () => [
      chat("thread", 42), chat("behind", 2), chat("read", 0), chat("put-away", 3, { status: "archived" }),
      chat("matter", 1, { purpose: matterPurpose("personal-coach") }), chat("bobs", 5, { actor: { userId: "bob" } }),
    ],
    // What follows the last words (the turn's end, a checkpoint) belongs to them.
    events: async (id: string) => [{ seq: id === "thread" ? 45 : 14 }],
    markRead: async (id: string, seq: number) => { marks.push([id, seq]); },
  });
  const seen = await call(person("alice"), "/api/personal-coach/standing/seen", "POST", { at });
  assert.equal(seen.status, 200);
  assert.deepEqual(marks.sort(), [["behind", 11], ["thread", 45]]);
  coach.close();
});
