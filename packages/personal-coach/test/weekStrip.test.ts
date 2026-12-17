import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { buildCoachHome } from "../src/home.ts";
import { buildCoachContext, COACH_CONTEXT_MAX_CHARS } from "../src/context.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { COACH_PROJECT, scoped } from "./projectHarness.ts";

const DAY = 86_400_000;
// A Friday, noon UTC.
const NOW = Date.parse("2030-01-04T12:00:00Z");
const fresh = (now: () => number = () => NOW) =>
  createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-week-")), "coach.db"), { now });

test("week: 7 days oldest first, last is today, with the rules for due / done / status", () => {
  let clock = NOW - 10 * DAY;
  const store = fresh(() => clock);
  // Created 10 days ago: due every day of the strip. Daily, so 1 due per day.
  const daily = store.createRoutine({ title: "Stretch", cadence: { kind: "daily" } });
  const weekdays = store.createRoutine({ title: "Run", cadence: { kind: "weekly", days: [1, 3] } }); // Mon, Wed
  const paused = store.createRoutine({ title: "Paused", cadence: { kind: "daily" } });
  store.updateRoutine(paused.id, { status: "paused" });
  // Day keys: Sat 12-29 .. Fri 01-04.
  store.setRoutineOccurrence({ routineId: daily.id, dateKey: "2030-01-01", status: "done" }); // Tue: daily done
  store.setRoutineOccurrence({ routineId: daily.id, dateKey: "2030-01-02", status: "done" }); // Wed: daily done, Run missing
  store.setRoutineOccurrence({ routineId: weekdays.id, dateKey: "2030-01-02", status: "skipped" });
  store.setRoutineOccurrence({ routineId: daily.id, dateKey: "2030-01-03", status: "skipped" }); // Thu: skipped → missed
  // A commitment planned for today, still open.
  const planned = store.createCommitment({ title: "Call", plannedFor: Date.parse("2030-01-04T15:00:00Z") });
  // A cancelled one is not due.
  const cancelled = store.createCommitment({ title: "Never", plannedFor: Date.parse("2030-01-03T10:00:00Z") });
  store.cancelCommitment(cancelled.id);
  clock = NOW;
  const week = buildCoachHome(store, { now: NOW }).week;
  assert.equal(week.length, 7);
  assert.deepEqual(week.map((d) => d.dateKey), ["2029-12-29", "2029-12-30", "2029-12-31", "2030-01-01", "2030-01-02", "2030-01-03", "2030-01-04"]);
  assert.deepEqual(week.map((d) => d.weekday), [6, 0, 1, 2, 3, 4, 5]);
  const by = Object.fromEntries(week.map((d) => [d.dateKey, d]));
  assert.deepEqual(by["2029-12-29"], { dateKey: "2029-12-29", weekday: 6, due: 1, done: 0, status: "missed" });
  assert.equal(by["2029-12-31"]!.due, 2); // Monday: daily + weekly
  assert.equal(by["2030-01-01"]!.status, "done");
  assert.deepEqual([by["2030-01-02"]!.due, by["2030-01-02"]!.done, by["2030-01-02"]!.status], [2, 1, "partial"]);
  assert.equal(by["2030-01-03"]!.status, "missed"); // cancelled commitment excluded, skipped routine
  assert.equal(by["2030-01-03"]!.due, 1);
  // Today: daily routine + planned commitment, nothing done yet.
  assert.deepEqual(by["2030-01-04"], { dateKey: "2030-01-04", weekday: 5, due: 2, done: 0, status: "open" });
  store.completeCommitment(planned.id);
  assert.equal(buildCoachHome(store, { now: NOW }).week[6]!.done, 1);
  assert.equal(buildCoachHome(store, { now: NOW }).week[6]!.status, "partial");
  store.close();
});

test("a routine created yesterday is not due before it existed; an empty strip is all rest", () => {
  const store = fresh(() => NOW - DAY);
  store.createRoutine({ title: "New", cadence: { kind: "daily" } });
  const week = buildCoachHome(store, { now: NOW }).week;
  assert.deepEqual(week.map((d) => d.due), [0, 0, 0, 0, 0, 1, 1]);
  assert.deepEqual(week.slice(0, 5).map((d) => d.status), ["rest", "rest", "rest", "rest", "rest"]);
  store.close();
});

test("a legacy complete profile without any new field renders home and context", () => {
  const store = fresh();
  store.updateProfile({ onboardingState: "complete" });
  store.createGoal({ title: "Old goal" });
  store.createRoutine({ title: "Old routine", cadence: { kind: "daily" } });
  const home = buildCoachHome(store, { now: NOW });
  assert.equal(home.profile.rhythm, undefined);
  assert.equal(home.activeGoals[0]?.measure, undefined);
  assert.equal(home.today.routines[0]?.routine.steps, undefined);
  assert.equal(home.week.length, 7);
  const context = JSON.parse(buildCoachContext(store, { now: NOW }));
  assert.equal(context.intake, undefined);
  assert.equal(context.week.length, 7);
  store.close();
});

test("context carries truncated intake, goal measures with current, week and mood check-ins", () => {
  const store = fresh();
  store.setIntake({ goal: "g".repeat(900), obstacles: ["time"], style: "direct", completedAt: 5 });
  const goal = store.createGoal({ title: "Run", measure: { label: "Distance", unit: "km", baseline: 0, target: 5 } });
  store.logMeasure(goal.id, { value: 2 });
  store.recordCheckIn({ mood: 1 });
  store.recordCheckIn({ mood: 4 });
  const context = JSON.parse(buildCoachContext(store, { now: NOW }));
  assert.ok(context.intake.goal.length <= 300);
  assert.equal(context.intake.style, "direct");
  assert.deepEqual(context.activeGoals[0].measure, { label: "Distance", unit: "km", baseline: 0, target: 5, current: 2, currentAt: context.activeGoals[0].measure.currentAt });
  assert.equal(context.week.length, 7);
  assert.deepEqual(context.recentCheckIns.map((c: { mood?: string }) => c.mood), ["great", "low"]);
  assert.ok(buildCoachContext(store, { now: NOW }).length <= COACH_CONTEXT_MAX_CHARS);
  // Still inside the budget with a lot of state.
  for (let i = 0; i < 10; i++) store.recordReflection({ text: `r${i} ${"x".repeat(7000)}` });
  const big = buildCoachContext(store, { now: NOW });
  assert.ok(big.length <= COACH_CONTEXT_MAX_CHARS);
  JSON.parse(big);
  store.close();
});

const space: SpaceContext = { spaceId: "s", spaceSlug: "s", userId: "u", role: "owner", deployment: "local-trusted", storageDir: "/tmp/s" };
async function call(route: RouteHandler, target: string, method: string, input: Record<string, unknown>) {
  let value: unknown;
  const { url, body } = scoped(target, method, input);
  await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "t" }, principal: { kind: "internal-service", serviceId: "t" },
    space, requireCapability: () => {}, body: async () => body, json: (_c, v) => { value = v; },
  });
  return value as Record<string, any>;
}

test("check-in route takes { mood }; the complete route takes variant easy", async () => {
  const store = fresh();
  const route = personalCoachRoutes({
    coachProject: async () => ({ id: COACH_PROJECT }),
    forProject: async () => store as CoachStore,
  });
  const mood = await call(route, "/api/personal-coach/checkins", "POST", { mood: 3 });
  assert.equal(mood.kind, "mood");
  assert.equal(mood.energy, 4);
  assert.equal(mood.focus, 4);
  const full = await call(route, "/api/personal-coach/checkins", "POST", { energy: 2, focus: 5 });
  assert.equal(full.kind, "full");
  await assert.rejects(() => call(route, "/api/personal-coach/checkins", "POST", { mood: 5 }), (e: { code?: string }) => e.code === "invalid-input");

  const c = store.createCommitment({ title: "Stretch", easy: { minutes: 3, summary: "One stretch" } });
  const done = await call(route, `/api/personal-coach/commitments/${c.id}/complete`, "POST", { variant: "easy" });
  assert.equal(done.status, "done");
  assert.equal(done.lastReason, "easy");
  const plain = store.createCommitment({ title: "Other" });
  assert.equal((await call(route, `/api/personal-coach/commitments/${plain.id}/complete`, "POST", {})).lastReason, undefined);
  await assert.rejects(() => call(route, `/api/personal-coach/commitments/${plain.id}/complete`, "POST", { variant: "hard" }), (e: { code?: string }) => e.code === "invalid-input");
  store.close();
});
