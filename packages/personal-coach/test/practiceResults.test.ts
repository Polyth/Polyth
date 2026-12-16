import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { localDateAt, shiftLocalDate } from "../src/home.ts";
import { personalCoachResultRoutes } from "../src/resultRoutes.ts";
import { buildCoachContext } from "../src/context.ts";
import { parseStep } from "../src/practice.ts";
import { scoped } from "./projectHarness.ts";

const space = (spaceId: string): SpaceContext => ({
  spaceId, spaceSlug: spaceId, userId: "user", role: "owner", deployment: "local-trusted", storageDir: `/tmp/${spaceId}`,
});
const MINE = space("tenant-a");
const THEIRS = space("tenant-b");

function harness() {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-results-"));
  const stores = new Map<string, CoachStore>();
  const coachProject = async (_c: SpaceContext, projectId: unknown): Promise<{ id: string }> => {
    if (typeof projectId !== "string" || !projectId.startsWith("coach-")) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    return { id: projectId };
  };
  const forProject = async (ctx: SpaceContext, projectId: unknown): Promise<CoachStore> => {
    const { id } = await coachProject(ctx, projectId);
    const key = `${ctx.spaceId}/${id}`;
    let store = stores.get(key);
    if (!store) { store = createCoachStore(join(root, ctx.spaceId, id, "coach.db")); stores.set(key, store); }
    return store;
  };
  const route = personalCoachResultRoutes({ coachProject, forProject });
  const store = (ctx = MINE, project = "coach-1"): CoachStore => {
    const key = `${ctx.spaceId}/${project}`;
    let s = stores.get(key);
    if (!s) { s = createCoachStore(join(root, ctx.spaceId, project, "coach.db")); stores.set(key, s); }
    return s;
  };
  return { route, store, close: () => { for (const s of stores.values()) s.close(); } };
}

async function call(route: RouteHandler, target: string, method: string, input: Record<string, unknown> = {}, ctx = MINE, project = "coach-1") {
  let status = 0;
  let value: any;
  const { url, body } = scoped(target, method, input, project);
  const handled = await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space: ctx, requireCapability: () => {}, body: async () => body,
    json: (code, v) => { status = code; value = v; },
  });
  assert.equal(handled, true);
  return { status, value };
}

const todayOf = (s: CoachStore) => localDateAt(Date.now(), s.profile().timeZone);
const R = "/api/personal-coach/results";

const squats = [{ title: "Neck", minutes: 4 }, { title: "Squats", sets: 3, reps: 12 }, { title: "Plank", minutes: 3 }];
function routineWith(s: CoachStore, extra: Record<string, unknown> = {}) {
  return s.createRoutine({ title: "Morning moves", cadence: { kind: "daily" }, minutes: 20, steps: squats, easy: { minutes: 8, summary: "Short" }, ...extra });
}

test("routine done, partial and easy resolve the occurrence with the right reason", async () => {
  const h = harness();
  const s = h.store();
  const r = routineWith(s);
  const day = todayOf(s).key;
  const yesterday = shiftLocalDate(todayOf(s), -1, s.profile().timeZone).key;
  let res = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "done", activeSeconds: 600 });
  assert.equal(res.status, 200);
  assert.equal(res.value.result.date, day);
  assert.equal(res.value.reply.headline.kind, "first");
  assert.equal(res.value.week.length, 7);
  assert.equal(res.value.week[6].state, "done");
  assert.equal(s.getRoutineOccurrence(r.id, day)?.reason, undefined);
  // Idempotent upsert: same id, outcome replaced, one row.
  const id = res.value.result.id;
  res = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "partial", stepsDone: 2, stepsTotal: 3 });
  assert.equal(res.value.result.id, id);
  assert.equal(res.value.reply.headline.kind, "partial");
  assert.deepEqual(res.value.reply.headline, { kind: "partial", stepsDone: 2, stepsTotal: 3 });
  assert.equal(s.getRoutineOccurrence(r.id, day)?.reason, "partial");
  assert.equal(s.listPracticeResults({ itemId: r.id }).length, 1);
  res = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "easy", date: yesterday });
  assert.equal(res.value.week[6].state, "easy", "the strip ends at the result date");
  assert.equal(s.getRoutineOccurrence(r.id, yesterday)?.reason, "easy");
  h.close();
});

test("commitments complete with done/easy, partial is refused, dates are limited", async () => {
  const h = harness();
  const s = h.store();
  const c = s.createCommitment({ title: "Send two applications" });
  let res = await call(h.route, R, "POST", { kind: "commitment", id: c.id, outcome: "partial" });
  assert.deepEqual([res.status, res.value], [400, { error: "partial-not-allowed" }]);
  res = await call(h.route, R, "POST", { kind: "commitment", id: c.id, outcome: "done", date: "2020-01-01" });
  assert.deepEqual([res.status, res.value], [400, { error: "invalid-date" }]);
  assert.equal(s.getCommitment(c.id)?.status, "open");
  res = await call(h.route, R, "POST", { kind: "commitment", id: c.id, outcome: "easy" });
  assert.equal(res.status, 200);
  assert.equal(res.value.week, undefined);
  assert.equal(s.getCommitment(c.id)?.status, "done");
  assert.equal(s.getCommitment(c.id)?.lastReason, "easy");
  const cancelled = s.createCommitment({ title: "Cancelled one" });
  s.cancelCommitment(cancelled.id);
  res = await call(h.route, R, "POST", { kind: "commitment", id: cancelled.id, outcome: "done" });
  assert.deepEqual([res.status, res.value], [409, { error: "not-open" }]);
  const paused = routineWith(s);
  s.updateRoutine(paused.id, { status: "paused" });
  res = await call(h.route, R, "POST", { kind: "routine", id: paused.id, outcome: "done" });
  assert.equal(res.status, 409);
  h.close();
});

test("malformed bodies are 400", async () => {
  const h = harness();
  const r = routineWith(h.store());
  for (const body of [
    { kind: "nope", id: r.id, outcome: "done" }, { kind: "routine", outcome: "done" },
    { kind: "routine", id: r.id, outcome: "great" }, { kind: "routine", id: r.id, outcome: "done", date: "today" },
    { kind: "routine", id: r.id, outcome: "partial", stepsDone: 3, stepsTotal: 2 },
  ]) {
    await assert.rejects(call(h.route, R, "POST", body), (e: { code?: string }) => e.code === "invalid-input");
  }
  h.close();
});

test("PATCH feel, note and the linked measure entry", async () => {
  const h = harness();
  const s = h.store();
  const goal = s.createGoal({ title: "Sleep", measure: { label: "Hours slept", unit: "h", baseline: 6, target: 7.5 } });
  const r = routineWith(s, { goalId: goal.id });
  const res = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "done" });
  assert.equal(res.value.result.measureField.baseline, 6);
  assert.equal(res.value.result.measureField.expanded, false);
  const id = res.value.result.id;
  let p = await call(h.route, `${R}/${id}`, "PATCH", { feel: "ok", note: "  felt fine  ", measureValue: 6.5 });
  assert.equal(p.value.result.feel, "ok");
  assert.equal(p.value.result.note, "felt fine");
  assert.equal(p.value.result.measure.value, 6.5);
  assert.equal(s.listMeasureEntries(goal.id).length, 1);
  p = await call(h.route, `${R}/${id}`, "PATCH", { measureValue: 7 });
  assert.equal(p.value.result.measure.value, 7);
  assert.equal(s.listMeasureEntries(goal.id).length, 1, "updates the linked entry, never adds one");
  p = await call(h.route, `${R}/${id}`, "PATCH", { note: "   ", feel: null, measureValue: null });
  assert.equal(p.value.result.note, undefined);
  assert.equal(p.value.result.feel, undefined);
  assert.equal(p.value.result.measure, undefined);
  assert.equal(s.listMeasureEntries(goal.id).length, 0);
  await assert.rejects(call(h.route, `${R}/${id}`, "PATCH", { note: "x".repeat(281) }), (e: { code?: string }) => e.code === "invalid-input");
  await assert.rejects(call(h.route, `${R}/${id}`, "PATCH", { feel: "meh" }), (e: { code?: string }) => e.code === "invalid-input");
  // A practice whose goal has no measure.
  const plain = routineWith(s);
  const pr = await call(h.route, R, "POST", { kind: "routine", id: plain.id, outcome: "done" });
  p = await call(h.route, `${R}/${pr.value.result.id}`, "PATCH", { measureValue: 3 });
  assert.deepEqual([p.status, p.value], [400, { error: "no-measure" }]);
  h.close();
});

async function easyTwice(h: ReturnType<typeof harness>, s: CoachStore, routineId: string) {
  const yesterday = shiftLocalDate(todayOf(s), -1, s.profile().timeZone).key;
  const a = await call(h.route, R, "POST", { kind: "routine", id: routineId, outcome: "done", date: yesterday });
  await call(h.route, `${R}/${a.value.result.id}`, "PATCH", { feel: "easy" });
  const b = await call(h.route, R, "POST", { kind: "routine", id: routineId, outcome: "done" });
  return call(h.route, `${R}/${b.value.result.id}`, "PATCH", { feel: "easy" });
}

test("an offer: accept applies the steps, mismatch is 409, decline and cooldown", async () => {
  const h = harness();
  const s = h.store();
  const r = routineWith(s);
  const p = await easyTwice(h, s, r.id);
  const offer = p.value.reply.offer;
  assert.deepEqual(offer, { direction: "up", reason: "easyTwice", stepIndex: 1, title: "Squats", from: { reps: 12, sets: 3 }, to: { reps: 14, sets: 3 } });
  const id = p.value.result.id;
  let res = await call(h.route, `${R}/${id}/offer`, "POST", { accept: true, stepIndex: 1, to: { reps: 20, sets: 3 } });
  assert.equal(res.status, 409);
  assert.equal(res.value.error, "offer-changed");
  assert.equal(res.value.reply.offer.to.reps, 14);
  res = await call(h.route, `${R}/${id}/offer`, "POST", { accept: true, stepIndex: 1, to: { reps: 14, sets: 3 } });
  assert.equal(res.status, 200);
  assert.equal(res.value.result.offerState, "accepted");
  assert.equal(res.value.result.adjustment.to.reps, 14);
  assert.equal(s.getRoutine(r.id)?.steps?.[1]?.reps, 14);
  assert.equal(s.getRoutine(r.id)?.steps?.[1]?.sets, 3);
  assert.equal(res.value.reply.offer, undefined, "cooldown after an answered offer");
  res = await call(h.route, `${R}/${id}/offer`, "POST", { accept: true, stepIndex: 1, to: { reps: 16, sets: 3 } });
  assert.equal(res.status, 409);
  h.close();

  const h2 = harness();
  const s2 = h2.store();
  const r2 = routineWith(s2);
  const q = await easyTwice(h2, s2, r2.id);
  const declined = await call(h2.route, `${R}/${q.value.result.id}/offer`, "POST", { accept: false });
  assert.equal(declined.value.result.offerState, "declined");
  assert.equal(s2.getRoutine(r2.id)?.steps?.[1]?.reps, 12);
  assert.equal(declined.value.reply.offer, undefined);
  h2.close();
});

test("a timed-step offer moves the practice minutes by the same delta; a practice without steps uses its minutes", async () => {
  const h = harness();
  const s = h.store();
  const timed = s.createRoutine({ title: "Focus", cadence: { kind: "daily" }, minutes: 30, steps: [{ title: "Deep work", minutes: 25 }, { title: "Review", minutes: 5 }] });
  const p = await easyTwice(h, s, timed.id);
  assert.equal(p.value.reply.offer.stepIndex, 0);
  assert.deepEqual(p.value.reply.offer.to, { minutes: 30 });
  await call(h.route, `${R}/${p.value.result.id}/offer`, "POST", { accept: true, stepIndex: 0, to: { minutes: 30 } });
  assert.equal(s.getRoutine(timed.id)?.steps?.[0]?.minutes, 30);
  assert.equal(s.getRoutine(timed.id)?.minutes, 35);

  const bare = s.createRoutine({ title: "Meditate", cadence: { kind: "daily" }, minutes: 10 });
  const q = await easyTwice(h, s, bare.id);
  assert.equal(q.value.reply.offer.stepIndex, undefined);
  await call(h.route, `${R}/${q.value.result.id}/offer`, "POST", { accept: true, to: { minutes: 12 } });
  assert.equal(s.getRoutine(bare.id)?.minutes, 12);

  const action = s.createRoutine({ title: "Sleep by 23:00", cadence: { kind: "daily" } });
  const t = await easyTwice(h, s, action.id);
  assert.equal(t.value.reply.offer, undefined, "no steps and no minutes: no offer");
  h.close();
});

test("DELETE reopens the item and removes the measure entry; an adjustment stays", async () => {
  const h = harness();
  const s = h.store();
  const goal = s.createGoal({ title: "Push-ups", measure: { label: "Push-ups", baseline: 8, target: 20 } });
  const r = routineWith(s, { goalId: goal.id });
  const day = todayOf(s).key;
  const a = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "done" });
  await call(h.route, `${R}/${a.value.result.id}`, "PATCH", { measureValue: 10 });
  assert.equal((await call(h.route, `${R}/${a.value.result.id}`, "DELETE")).value.ok, true);
  assert.equal(s.getRoutineOccurrence(r.id, day), undefined);
  assert.equal(s.listMeasureEntries(goal.id).length, 0);
  assert.equal(s.getPracticeResult(a.value.result.id), undefined);
  const c = s.createCommitment({ title: "Write to one person" });
  const b = await call(h.route, R, "POST", { kind: "commitment", id: c.id, outcome: "done" });
  await call(h.route, `${R}/${b.value.result.id}`, "DELETE");
  assert.equal(s.getCommitment(c.id)?.status, "open");
  h.close();
});

test("another project's or Space's result id is 404, with a known-valid id", async () => {
  const h = harness();
  const s = h.store();
  const r = routineWith(s);
  const made = await call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "done" });
  const id = made.value.result.id;
  const other = h.store(MINE, "coach-2");
  const foreign = h.store(THEIRS, "coach-1");
  void other; void foreign;
  const notFound = (e: { code?: string }) => e.code === "not-found";
  for (const [ctx, project] of [[MINE, "coach-2"], [THEIRS, "coach-1"]] as const) {
    await assert.rejects(call(h.route, `${R}/${id}`, "PATCH", { feel: "ok" }, ctx, project), notFound);
    await assert.rejects(call(h.route, `${R}/${id}`, "DELETE", {}, ctx, project), notFound);
    await assert.rejects(call(h.route, `${R}/${id}/offer`, "POST", { accept: false }, ctx, project), notFound);
    await assert.rejects(call(h.route, R, "POST", { kind: "routine", id: r.id, outcome: "done" }, ctx, project), notFound);
  }
  assert.equal(s.getPracticeResult(id)?.feel, undefined);
  h.close();
});

test("parseStep: unit, 10000 reps, old plans without a unit", () => {
  assert.deepEqual(parseStep({ title: "Read", reps: 20, unit: " pages " }), { title: "Read", reps: 20, unit: "pages" });
  assert.deepEqual(parseStep({ title: "Walk", reps: 8000, unit: "steps" }), { title: "Walk", reps: 8000, unit: "steps" });
  assert.deepEqual(parseStep({ title: "Old", sets: 3, reps: 12 }), { title: "Old", sets: 3, reps: 12 });
  assert.ok(parseStep({ title: "x", reps: 10001 }) instanceof Error);
  assert.ok(parseStep({ title: "x", reps: 5, unit: "u".repeat(25) }) instanceof Error);
});

test("context carries step units and bounded recentResults", () => {
  const s = createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-ctx-")), "coach.db"));
  const r = s.createRoutine({ title: "Reading", cadence: { kind: "daily" }, steps: [{ title: "Read", reps: 20, unit: "pages" }] });
  const day = todayOf(s);
  for (let i = 0; i < 30; i += 1) s.savePracticeResult({ kind: "routine", itemId: `x${i}`, date: day.key, outcome: "done" });
  s.savePracticeResult({ kind: "routine", itemId: r.id, date: shiftLocalDate(day, -10, s.profile().timeZone).key, outcome: "done" });
  const ctx = JSON.parse(buildCoachContext(s));
  assert.equal(ctx.today.routines[0].steps[0].unit, "pages");
  assert.equal(ctx.recentResults.length, 20);
  assert.ok(ctx.recentResults.every((x: { date: string }) => x.date === day.key), "older than 7 days is left out");
  const reduced = JSON.parse(buildCoachContext(s, { maxChars: 2_000 + 3_500 }));
  if (reduced.recentResults) assert.ok(reduced.recentResults.length <= 5);
  s.close();
});
