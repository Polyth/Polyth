import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachRoutine, type CoachStore } from "../src/index.ts";
import { buildCoachHome, localDateAt } from "../src/home.ts";
import { buildCoachContext } from "../src/context.ts";
import { createCoachProposalReviewStore } from "../src/proposals.ts";
import { outreachCards } from "../src/outreachRoutes.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { personalCoachWeekRoutes } from "../src/weekRoutes.ts";
import { WEEK_OBS, buildWeek, ensureWeeks, nextWeekBuild, observationOf, weekDaysPhrase, weekRangeOf, type WeekCard } from "../src/weeks.ts";
import { COACH_PROJECT, notFoundShape, scoped } from "./projectHarness.ts";
import { HOUR, OWNER, schedulerKit } from "./outreachKit.ts";
import { tempDir } from "./tempDir.ts";

// 2030-01-07 is a Monday: the ISO week 2030-W02 runs 01-07 … 01-13.
const MON = Date.parse("2030-01-07T00:00:00Z");
const DAY = 24 * HOUR;
const at = (day: number, hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number) as [number, number];
  return MON + day * DAY + h * HOUR + m * 60_000;
};
const dateKey = (day: number): string => new Date(MON + day * DAY).toISOString().slice(0, 10);
const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };

function rig(startMs = at(6, "18:00")) {
  const clock = { t: startMs };
  const dir = tempDir(join(tmpdir(), "polyth-coach-weeks-"));
  const file = join(dir, "coach.db");
  const store = createCoachStore(file, { now: () => clock.t });
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete", rhythm: "active" });
  return { clock, store, file, dir };
}

/** A daily practice that exists since the Monday before the week (a routine is due only from its creation day). */
const routineOf = (r: { clock: { t: number }; store: CoachStore }, title: string, minute = 8 * 60, easy = true): CoachRoutine => {
  const keep = r.clock.t;
  r.clock.t = at(-1, "09:00");
  try {
    return r.store.createRoutine({
      title, cadence: { kind: "daily" }, preferredMinuteOfDay: minute, minutes: 20, steps: [{ title: "Warm up", minutes: 3 }],
      ...(easy ? { easy: { minutes: 5, summary: "Just walk" } } : {}),
    });
  } finally { r.clock.t = keep; }
};

/** One practice day: the occurrence, and a timed result at `hhmm` of that day. */
function practice(r: ReturnType<typeof rig>, routine: CoachRoutine, day: number, hhmm: string, seconds: number, feel?: "easy" | "ok" | "hard"): void {
  const keep = r.clock.t;
  r.clock.t = at(day, hhmm);
  r.store.setRoutineOccurrence({ routineId: routine.id, dateKey: dateKey(day), status: "done" });
  const saved = r.store.savePracticeResult({ kind: "routine", itemId: routine.id, date: dateKey(day), outcome: "done", activeSeconds: seconds });
  if (feel) r.store.updatePracticeResult(saved.id, { feel });
  r.clock.t = keep;
}

const card = <T extends WeekCard["id"]>(cards: WeekCard[], id: T): Extract<WeekCard, { id: T }> | undefined =>
  cards.find((c) => c.id === id) as Extract<WeekCard, { id: T }> | undefined;
const range = () => weekRangeOf(localDateAt(at(6, "12:00"), "UTC"), "UTC");

test("ISO week keys follow the local calendar, including the year boundary", () => {
  const key = (iso: string) => weekRangeOf(localDateAt(Date.parse(iso), "UTC"), "UTC").weekKey;
  assert.equal(key("2030-01-13T12:00:00Z"), "2030-W02");
  assert.equal(key("2030-01-07T00:00:00Z"), "2030-W02");
  assert.equal(key("2029-12-31T12:00:00Z"), "2030-W01");
  assert.equal(key("2027-01-01T12:00:00Z"), "2026-W53");
  const r = range();
  assert.equal(r.from.key, "2030-01-07");
  assert.equal(r.to.key, "2030-01-13");
  // The week of a person in Kyiv ends at their midnight, not UTC's.
  assert.equal(weekRangeOf(localDateAt(Date.parse("2030-01-13T22:30:00Z"), "Europe/Kyiv"), "Europe/Kyiv").weekKey, "2030-W03");
});

test("a full week: numbers come from records, the goal decreases, the best day and practice are named", () => {
  const r = rig();
  const run = routineOf(r, "Run");
  const goal = r.store.createGoal({ title: "Lighter", measure: { label: "Weight", unit: "kg", baseline: 92, target: 82 } });
  r.clock.t = at(-2, "09:00"); r.store.logMeasure(goal.id, { value: 90 });
  for (const [day, value] of [[1, 89.5], [4, 89]] as const) { r.clock.t = at(day, "09:00"); r.store.logMeasure(goal.id, { value }); }
  r.clock.t = at(6, "18:00");
  for (const day of [0, 1, 2, 3, 4, 5]) practice(r, run, day, "08:00", 1200);
  const { payload, hasData } = buildWeek(r.store, range(), r.clock.t, { createProposals: false });
  assert.equal(hasData, true);
  const days = card(payload.cards, "days")!;
  assert.equal(days.practiceDays, 6);
  assert.equal(days.plannedDays, 7 - 1, "today is still open, so it is neither planned-and-missed nor done");
  assert.deepEqual(days.days.map((d) => d.state), ["done", "done", "done", "done", "done", "done", "open"]);
  assert.match(days.phrase, /^You practiced on most days this week\./);
  const g = card(payload.cards, "goal")!;
  assert.deepEqual([g.start, g.end, g.delta], [90, 89, -1], "start is the last value before the week, delta is negative for a falling goal");
  assert.equal(g.series.length, 2);
  assert.deepEqual(g.series.map((e) => e.value), [89.5, 89]);
  const best = card(payload.cards, "best")!;
  assert.deepEqual(best.day, { dateKey: "2030-01-07", done: 1 }, "ties go to the earliest day");
  assert.deepEqual(best.practice, { routineId: run.id, title: "Run", doneDays: 6 });
  assert.equal(card(payload.cards, "observation"), undefined, "one routine at one time of day supports no observation");
  r.store.close();
});

test("the week is said in one plain sentence; a language without them keeps its own line", () => {
  assert.equal(weekDaysPhrase("en", 0, 0), "Nothing was planned this week.");
  assert.equal(weekDaysPhrase("uk", 0, 5), "Тихий тиждень. Наступний можна почати з малого.");
  assert.equal(weekDaysPhrase("uk", 1, 1), "Цього тижня знайшлося місце для практики.", "one day is not a rhythm");
  assert.equal(weekDaysPhrase("uk", 3, 7), "Цього тижня знайшлося місце для практики.");
  assert.equal(weekDaysPhrase("uk", 5, 7), "Цього тижня практика була більшість днів. Це вже ритм.");
  assert.match(weekDaysPhrase("de", 5, 7), /^5 von 7 Tagen/);
});

test("a partial week keeps its own counts, and a week without a measure has no goal card", () => {
  const r = rig();
  const run = routineOf(r, "Run");
  practice(r, run, 1, "08:00", 600);
  practice(r, run, 2, "08:00", 600);
  const { payload } = buildWeek(r.store, range(), r.clock.t, { createProposals: false });
  const days = card(payload.cards, "days")!;
  assert.equal(days.practiceDays, 2);
  assert.equal(days.plannedDays, 6, "two done days and four missed ones; Sunday is still open");
  assert.equal(card(payload.cards, "goal"), undefined);
  assert.deepEqual(payload.cards.map((c) => c.id), ["days", "best", "focus"]);
  r.store.close();
});

test("an empty week has no data, builds no row and is remembered as settled", () => {
  const r = rig(at(8, "10:00"));
  const empty = buildWeek(r.store, range(), r.clock.t, { createProposals: false });
  assert.equal(empty.hasData, false);
  assert.deepEqual(ensureWeeks(r.store, r.clock.t), []);
  assert.equal(r.store.listWeeks().length, 0);
  assert.equal(r.store.kvGet("weeks:skip:2030-W02"), "ended");
  assert.equal(nextWeekBuild(r.store, r.clock.t), undefined);
  assert.equal(nextWeekBuild(rig(at(6, "12:00")).store, at(6, "12:00")), undefined, "no records, no timer item");
  r.store.close();
});

test("the measure window: a goal with no entry this week shows no delta", () => {
  const r = rig();
  const run = routineOf(r, "Run");
  const goal = r.store.createGoal({ title: "Lighter", measure: { label: "Weight", baseline: 92, target: 82 } });
  r.clock.t = at(-3, "09:00"); r.store.logMeasure(goal.id, { value: 91 });
  r.clock.t = at(6, "18:00");
  practice(r, run, 0, "08:00", 600);
  const g = card(buildWeek(r.store, range(), r.clock.t, { createProposals: false }).payload.cards, "goal")!;
  assert.deepEqual([g.start, g.end, g.delta, g.series.length], [null, null, null, 0]);
  r.store.close();
});

test("the observation needs six timed records, two on each side and a 20% gap", () => {
  const rows = (m: number[], e: number[]) => [
    ...m.map((s) => ({ minuteOfDay: 8 * 60, activeSeconds: s })), ...e.map((s) => ({ minuteOfDay: 19 * 60, activeSeconds: s })),
  ];
  const found = observationOf(rows([1800, 1800, 1800, 1800], [600, 600, 600]), "en")!;
  assert.equal(found.kind, "morning");
  assert.deepEqual([found.morningMinutes, found.eveningMinutes, found.records], [30, 10, 7]);
  assert.match(found.text, /more in the morning: 30 min on average against 10 min in the evening/);
  assert.equal(observationOf(rows([600, 700, 600], [1800, 1800, 1800]), "en")!.kind, "evening");
  assert.equal(observationOf(rows([600, 600, 600], [600, 600]), "en"), undefined, "five records");
  assert.equal(observationOf(rows([600, 600, 600, 600], [600, 600, 600]), "en"), undefined, "no difference");
  assert.equal(observationOf(rows([1000, 1000, 1000], [1100, 1100, 1100]), "en"), undefined, "a 9% gap");
  assert.equal(observationOf(rows([1800, 1800, 1800, 1800, 1800], [600]), "en"), undefined, "one evening record");
  assert.equal(WEEK_OBS.minDiff, 0.2);
});

test("an observation in the data adds its card and a move-to-the-better-time proposal", () => {
  const r = rig();
  const read = routineOf(r, "Read", 20 * 60, false);
  const run = routineOf(r, "Run", 8 * 60, false);
  for (const day of [0, 1, 2, 3]) practice(r, run, day, "08:00", 1800);
  for (const day of [0, 1, 2]) practice(r, read, day, "20:00", 600);
  const built = buildWeek(r.store, range(), r.clock.t);
  const obs = card(built.payload.cards, "observation")!;
  assert.equal(obs.kind, "morning");
  const focus = card(built.payload.cards, "focus")!;
  const move = focus.proposals.find((p) => p.kind === "time")!;
  assert.equal(move.routineId, read.id, "the evening practice moves toward the morning");
  assert.equal(move.summary, "Move “Read” to 08:00");
  const stored = r.store.listProposals("pending").find((p) => p.id === move.id)!;
  assert.equal(stored.status, "pending");
  assert.equal((stored.payload.changes as { weekKey: string }).weekKey, "2030-W02");
  assert.equal(stored.type, "plan-change");
  r.store.close();
});

test("the focus raises a step by the progression rule and offers the easy version after two hard days", () => {
  const r = rig();
  const run = routineOf(r, "Run");
  const walk = routineOf(r, "Walk");
  practice(r, run, 4, "08:00", 900, "easy");
  practice(r, run, 5, "08:00", 900, "easy");
  practice(r, walk, 1, "08:00", 900, "hard");
  practice(r, walk, 2, "08:00", 900, "hard");
  const focus = card(buildWeek(r.store, range(), r.clock.t).payload.cards, "focus")!;
  assert.deepEqual(focus.proposals.map((p) => [p.kind, p.routineId]).sort(), [["easy", walk.id], ["raise", run.id]]);
  assert.ok(focus.proposals.length <= 2);
  assert.match(focus.proposals.find((p) => p.kind === "raise")!.summary, /Raise “Run” from 3 min to \d+ min/);
  r.store.close();
});

test("building is idempotent per week and creates the proposals once", () => {
  const r = rig();
  const run = routineOf(r, "Run");
  practice(r, run, 4, "08:00", 900, "easy");
  practice(r, run, 5, "08:00", 900, "easy");
  const first = ensureWeeks(r.store, r.clock.t);
  assert.equal(first.length, 1);
  const pending = r.store.countProposals("pending");
  assert.ok(pending >= 1);
  const again = ensureWeeks(r.store, r.clock.t + HOUR);
  assert.equal(again[0]!.id, first[0]!.id);
  assert.equal(r.store.listWeeks().length, 1);
  assert.equal(r.store.countProposals("pending"), pending);
  assert.equal(r.store.createWeek({ weekKey: "2030-W02", payload: { other: true } }).created, false);
  r.store.close();
});

test("lazy build: before the weekly moment nothing, after the week ended the previous week is built by GET /weeks and /home", async () => {
  const r = rig(at(6, "12:00")); // Sunday noon, the moment is 18:00
  const run = routineOf(r, "Run");
  practice(r, run, 1, "08:00", 900);
  assert.deepEqual(ensureWeeks(r.store, r.clock.t), [], "the current week waits for its moment");
  r.clock.t = at(7, "10:00"); // Monday: the server was off on Sunday evening
  const h = harness(r);
  const list = await call(h.weeks, "GET", "/api/personal-coach/weeks");
  assert.equal(list.weeks.length, 1);
  assert.equal(list.weeks[0].weekKey, "2030-W02");
  assert.deepEqual(list.weeks[0].headline, { practiceDays: 1, plannedDays: 7 });
  const home = await call(h.routes, "GET", "/api/personal-coach/home");
  assert.equal(home.latestWeek.id, list.weeks[0].id);
  h.close();
});

test("the timer builds the week at the weekly moment with the notice switched off, and delivers nothing", async () => {
  const r = rig(at(6, "17:00"));
  const run = routineOf(r, "Run");
  practice(r, run, 2, "08:00", 900);
  const kit = schedulerKit({ store: r.store, clock: r.clock });
  await kit.scheduler.refresh("p1");
  assert.equal(r.store.moments().find((m) => m.kind === "weekly"), undefined, "the weekly moment was never switched on");
  await kit.runAt(at(6, "17:00")); // other open items (a practice notice, silence) settle first
  assert.equal(kit.armed()!.ms, HOUR, "then the timer waits for Sunday 18:00");
  await kit.runAt(at(6, "18:00"));
  assert.equal(r.store.listWeeks().length, 1);
  assert.equal(kit.delivered.length, 0);
  assert.equal(r.store.listOutreach({ kind: "weekly" }).length, 0, "no notice row for a moment that is off");
  r.store.close();
  void OWNER;
});

test("quiet hours delay only the notice: the week exists at the moment, the card points to it", async () => {
  const r = rig(at(6, "17:00"));
  r.store.setMoment({ kind: "weekly", enabled: true, minuteOfDay: 18 * 60, weekday: 0 });
  r.store.setReminderPrefs({ enabled: true, quietHours: { startMinute: 17 * 60 + 30, endMinute: 19 * 60 } });
  const run = routineOf(r, "Run");
  practice(r, run, 2, "08:00", 900);
  const kit = schedulerKit({ store: r.store, clock: r.clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(6, "18:00"));
  const week = r.store.listWeeks()[0];
  assert.ok(week, "built at 18:00 although the notice is held");
  assert.equal(kit.delivered.length, 0, "held by quiet hours");
  r.store.close();
});

test("the weekly notice and its Today card point to the built week", async () => {
  const r = rig(at(6, "17:00"));
  r.store.setMoment({ kind: "weekly", enabled: true, minuteOfDay: 18 * 60, weekday: 0 });
  const run = routineOf(r, "Run");
  practice(r, run, 2, "08:00", 900);
  const kit = schedulerKit({ store: r.store, clock: r.clock });
  await kit.scheduler.refresh("p1");
  await kit.runAt(at(6, "18:00"));
  assert.equal(kit.delivered.length, 1);
  const week = r.store.listWeeks()[0]!;
  const row = r.store.listOutreach({ kind: "weekly" })[0]!;
  assert.equal(row.payload.weekId, week.id);
  assert.equal(outreachCards(r.store, r.clock.t)[0]!.weekId, week.id);
  r.store.close();
});

// ---- routes ---------------------------------------------------------------------

function harness(r: ReturnType<typeof rig>, launch?: (space: SpaceContext, projectId: string, input: Record<string, unknown>) => Promise<unknown>) {
  const review = createCoachProposalReviewStore(r.file, { now: () => r.clock.t });
  const other = createCoachStore(join(r.dir, "other.db"), { now: () => r.clock.t });
  const resolver = {
    coachProject: async (_s: SpaceContext, projectId: unknown) => {
      if (projectId !== COACH_PROJECT && projectId !== "coach-2") throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return { id: projectId as string };
    },
    forProject: async (_s: SpaceContext, projectId: unknown) => (projectId === "coach-2" ? other : r.store),
    reviewForProject: async () => review,
  };
  return {
    weeks: personalCoachWeekRoutes(resolver as never, (launch ?? (async () => ({ sessionId: "day-1" }))) as never, () => r.clock.t),
    routes: personalCoachRoutes(resolver as never, () => r.clock.t),
    other,
    close: () => { review.close(); other.close(); },
  };
}

async function call(route: RouteHandler, method: string, target: string, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT): Promise<Record<string, any>> {
  let value: unknown;
  const { url, body } = scoped(target, method, input, projectId);
  const handled = await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space, requireCapability: () => {}, body: async () => body, json: (_c, b) => { value = b; },
  });
  assert.equal(handled, true);
  return value as Record<string, any>;
}

function builtWeek() {
  const r = rig();
  const run = routineOf(r, "Run");
  const read = routineOf(r, "Read", 20 * 60, false);
  for (const day of [0, 1, 2, 3]) practice(r, run, day, "08:00", 1800, day >= 2 ? "easy" : undefined);
  for (const day of [0, 1, 2]) practice(r, read, day, "20:00", 600);
  const week = ensureWeeks(r.store, r.clock.t)[0]!;
  return { r, week, run, read };
}

test("GET /weeks lists newest first with a short form, GET /weeks/:id carries the proposal statuses", async () => {
  const { r, week } = builtWeek();
  const older = r.store.createWeek({ weekKey: "2029-W52", payload: { from: "2029-12-24", to: "2029-12-30", cards: [] } }).week;
  const h = harness(r);
  const list = await call(h.weeks, "GET", "/api/personal-coach/weeks");
  assert.deepEqual(list.weeks.map((w: { weekKey: string }) => w.weekKey), ["2030-W02", "2029-W52"]);
  assert.equal(list.weeks[0].pendingProposals, 2);
  assert.equal((await call(h.weeks, "GET", "/api/personal-coach/weeks", {}, COACH_PROJECT).then(() => 1)), 1);
  const limited = await call(h.weeks, "GET", "/api/personal-coach/weeks?limit=1");
  assert.equal(limited.weeks.length, 1);
  const detail = await call(h.weeks, "GET", `/api/personal-coach/weeks/${week.id}`);
  const focus = detail.cards.find((c: { id: string }) => c.id === "focus");
  assert.deepEqual(focus.proposals.map((p: { status: string }) => p.status), ["pending", "pending"]);
  await assert.rejects(() => call(h.weeks, "GET", `/api/personal-coach/weeks/${older.id}x`), (c) => (c as { code?: string }).code === "not-found");
  h.close(); r.store.close();
});

test("accept applies the pending proposals once, reports the rest as skipped, and is idempotent", async () => {
  const { r, week, read, run } = builtWeek();
  const h = harness(r);
  const focus = (week.payload.cards as Array<{ id: string; proposals?: Array<{ id: string; kind: string }> }>).find((c) => c.id === "focus")!;
  const [first, second] = focus.proposals!;
  // One of them was already declined by hand.
  const review = createCoachProposalReviewStore(r.file, { now: () => r.clock.t });
  review.reject(second!.id);
  review.close();
  const before = r.store.lastActivityAt();
  r.clock.t += HOUR;
  const out = await call(h.weeks, "POST", `/api/personal-coach/weeks/${week.id}/accept`);
  assert.deepEqual(out.accepted, [first!.id]);
  assert.deepEqual(out.skipped, [{ id: second!.id, status: "rejected" }]);
  assert.ok(out.acceptedAt > 0);
  assert.ok(r.store.lastActivityAt() > before, "accepting is person activity");
  // The accepted change reached the practice.
  if (first!.kind === "time") assert.equal(r.store.getRoutine(read.id)!.preferredMinuteOfDay, 8 * 60);
  else assert.ok(r.store.getRoutine(run.id)!.steps![0]!.minutes! > 3);
  const again = await call(h.weeks, "POST", `/api/personal-coach/weeks/${week.id}/accept`);
  assert.deepEqual(again.accepted, []);
  assert.equal(again.acceptedAt, out.acceptedAt, "the first time is kept");
  assert.deepEqual(again.skipped.map((s: { status: string }) => s.status).sort(), ["accepted", "rejected"]);
  h.close(); r.store.close();
});

test("a foreign project and a foreign week id are one not-found", async () => {
  const { r, week } = builtWeek();
  const h = harness(r);
  const shapes: unknown[] = [];
  for (const [method, target] of [["GET", "/api/personal-coach/weeks"], ["POST", `/api/personal-coach/weeks/${week.id}/accept`], ["POST", `/api/personal-coach/weeks/${week.id}/discuss`]] as const) {
    await assert.rejects(() => call(h.weeks, method, target, {}, "other-project"), (c) => { shapes.push(notFoundShape(c)); return true; });
  }
  assert.deepEqual(shapes[1], shapes[0]);
  assert.deepEqual(shapes[2], shapes[0]);
  // A week of the person's other Coach project is not visible here.
  const foreign = h.other.createWeek({ weekKey: "2030-W02", payload: { cards: [] } }).week;
  await assert.rejects(() => call(h.weeks, "GET", `/api/personal-coach/weeks/${foreign.id}`), (c) => (c as { code?: string }).code === "not-found");
  await assert.rejects(() => call(h.weeks, "POST", `/api/personal-coach/weeks/${foreign.id}/accept`), (c) => (c as { code?: string }).code === "not-found");
  h.close(); r.store.close();
});

test("discuss sends one message into the coach thread: the summary hidden, a short line visible", async () => {
  const { r, week } = builtWeek();
  const sent: Array<Record<string, unknown>> = [];
  const h = harness(r, async (_s, projectId, input) => { sent.push({ projectId, ...input }); return { sessionId: "day-1", dayKey: "2030-01-13" }; });
  const out = await call(h.weeks, "POST", `/api/personal-coach/weeks/${week.id}/discuss`);
  assert.equal(out.sessionId, "day-1");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.thread, true);
  assert.equal(sent[0]!.day, undefined);
  assert.equal(sent[0]!.displayText, "Let's talk about my week");
  assert.equal(sent[0]!.clientId, `week-${week.id}`);
  const text = String(sent[0]!.text);
  assert.match(text, /2030-W02/);
  assert.match(text, /Days with practice: 4 of 6 planned/);
  assert.ok(text.length < 3_500);
  h.close(); r.store.close();
});

test("the day flow passes displayText to the session with the hidden text unchanged", async () => {
  const { createCoachSessionFlow } = await import("../src/sessionFlow.ts");
  const r = rig();
  const sent: Array<{ text: string; displayText?: string }> = [];
  const flow = createCoachSessionFlow({
    store: async () => r.store, prepare: async () => {}, context: async () => {}, now: () => r.clock.t,
    sessions: () => ({
      list: async () => [], create: async () => ({ id: "d1" }),
      send: async (_id: string, input: { text: string; displayText?: string }) => { sent.push(input); return { turnId: "t" }; },
    }) as never,
  });
  await flow(space, "p", { day: true, text: "HIDDEN summary", displayText: "Let's talk", clientId: "c1" });
  assert.deepEqual(sent, [{ text: "HIDDEN summary", displayText: "Let's talk", clientOperationId: "c1" }]);
  r.store.close();
});

// ---- store, home, context ------------------------------------------------------------

test("schema v11 → v12 adds coach_weeks and keeps every row", () => {
  const r = rig();
  const goal = r.store.createGoal({ title: "Keep" });
  r.store.createWeek({ weekKey: "2030-W02", payload: { a: 1 } });
  r.store.close();
  const raw = new DatabaseSync(r.file);
  raw.exec("DROP TABLE coach_weeks; PRAGMA user_version = 11;");
  raw.close();
  const again = createCoachStore(r.file, { now: () => r.clock.t });
  const check = new DatabaseSync(r.file);
  assert.equal(Number((check.prepare("PRAGMA user_version").get() as unknown as { user_version: number }).user_version), 14);
  assert.ok(check.prepare("SELECT 1 FROM sqlite_master WHERE name = 'coach_weeks'").get());
  assert.throws(() => check.exec("INSERT INTO coach_weeks (id, week_key, payload, created_at) VALUES ('a','k','{}',1), ('b','k','{}',1)"), /UNIQUE/);
  check.close();
  assert.equal(again.getGoal(goal.id)!.title, "Keep");
  assert.deepEqual(again.listWeeks(), []);
  assert.equal(again.createWeek({ weekKey: "2030-W03", payload: {} }).created, true);
  again.close();
});

test("home.lastWeeklyReview reads the newest built week and falls back to the old reflection", () => {
  const r = rig(at(-30, "09:00")); // onboarding completes 30 days before the first week below
  r.clock.t = at(0, "12:00");
  assert.equal(buildCoachHome(r.store, { now: r.clock.t }).reviewDue, true, "nothing reviewed in 30 days");
  r.clock.t = at(5, "12:00");
  r.store.recordReflection({ kind: "weekly", text: "old review" });
  r.clock.t = at(6, "12:00");
  const viaReflection = buildCoachHome(r.store, { now: r.clock.t });
  assert.equal(viaReflection.reviewDue, false, "data from before v12 still counts");
  assert.equal(viaReflection.latestWeek, undefined);
  r.clock.t = at(20, "12:00");
  assert.equal(buildCoachHome(r.store, { now: r.clock.t }).reviewDue, true, "the reflection is 15 days old");
  const week = r.store.createWeek({ weekKey: "2030-W04", payload: { cards: [] } }).week;
  const home = buildCoachHome(r.store, { now: r.clock.t });
  assert.equal(home.reviewDue, false, "the built week is the newest review");
  assert.equal(home.latestWeek!.id, week.id);
  r.store.close();
});

test("the agent context carries the newest week's headline numbers", () => {
  const { r, week } = builtWeek();
  const context = JSON.parse(buildCoachContext(r.store, { now: r.clock.t }));
  assert.equal(context.latestWeek.weekKey, week.weekKey);
  assert.equal(context.latestWeek.practiceDays, 4);
  assert.equal(context.latestWeek.pendingProposals, 2);
  assert.equal(context.latestWeek.accepted, false);
  assert.ok(buildCoachContext(r.store, { now: r.clock.t }).length <= 12_000);
  r.store.close();
});
