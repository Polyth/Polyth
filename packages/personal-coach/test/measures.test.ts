import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { registerCoachCapabilities } from "../src/capabilities.ts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { COACH_PROJECT, scoped } from "./projectHarness.ts";

const fresh = () => createCoachStore(join(mkdtempSync(join(tmpdir(), "polyth-coach-measure-")), "coach.db"));
const space: SpaceContext = { spaceId: "space-a", spaceSlug: "space-a", userId: "user", role: "owner", deployment: "local-trusted", storageDir: "/tmp/space-a" };

function routes(store: CoachStore): RouteHandler {
  return personalCoachRoutes({
    coachProject: async (_ctx, projectId) => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return { id: COACH_PROJECT };
    },
    forProject: async (_ctx, projectId) => {
      if (projectId !== COACH_PROJECT) throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
      return store;
    },
  });
}

async function call(route: RouteHandler, target: string, method: string, input: Record<string, unknown> = {}, projectId: string | null = COACH_PROJECT) {
  let status = 0;
  let value: unknown;
  const { url, body } = scoped(target, method, input, projectId);
  await route({
    req: {} as never, res: {} as never, path: url.pathname, method, url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space, requireCapability: () => {}, body: async () => body,
    json: (code, payload) => { status = code; value = payload; },
  });
  return { status, value: value as Record<string, any> };
}

test("logging values keeps the latest as current, newest first, raw values, decimals", () => {
  const store = fresh();
  const goal = store.createGoal({ title: "Lose weight", measure: { label: "Weight", unit: "kg", baseline: 90, target: 80 } });
  store.logMeasure(goal.id, { value: 89 });
  store.logMeasure(goal.id, { value: 88.5, note: "after trip" });
  const last = store.logMeasure(goal.id, { value: 72.5 });
  assert.equal(last.goal.measure?.current, 72.5);
  assert.equal(typeof last.goal.measure?.currentAt, "number");
  assert.equal(store.getGoal(goal.id)?.measure?.current, 72.5);
  assert.equal(store.listGoals()[0]?.measure?.current, 72.5);
  const entries = store.listMeasureEntries(goal.id);
  assert.deepEqual(entries.map((e) => e.value), [72.5, 88.5, 89]);
  assert.equal(entries[1]?.note, "after trip");
  assert.equal(store.listMeasureEntries(goal.id, 2).length, 2);
  assert.ok(store.listEvents().some((e) => e.eventType === "goal.measure-logged" && e.entityId === goal.id));
  store.close();
});

test("a goal without a measure refuses a value; clearing keeps entries but hides current", () => {
  const store = fresh();
  const plain = store.createGoal({ title: "Plain" });
  assert.throws(() => store.logMeasure(plain.id, { value: 1 }), (e: Error & { code?: string }) => e.code === "no-measure");
  const goal = store.createGoal({ title: "Run", measure: { label: "Distance", unit: "km", baseline: 0, target: 5 } });
  store.logMeasure(goal.id, { value: 2 });
  assert.equal(store.updateGoal(goal.id, { measure: null }).measure, undefined);
  assert.equal(store.listMeasureEntries(goal.id).length, 1);
  const again = store.updateGoal(goal.id, { measure: { label: "Distance", unit: "km", baseline: 0, target: 10 } });
  assert.equal(again.measure?.current, 2);
  assert.throws(() => store.updateGoal(goal.id, { measure: { label: "x", baseline: 3, target: 3 } }), (e: Error & { code?: string }) => e.code === "invalid-input");
  store.close();
});

test("routes: log, list, update measure, no-measure, foreign project", async () => {
  const store = fresh();
  const route = routes(store);
  const goal = store.createGoal({ title: "Run" });
  const none = await call(route, `/api/personal-coach/goals/${goal.id}/measure`, "POST", { value: 3 });
  assert.equal(none.status, 400);
  assert.deepEqual(none.value, { error: "no-measure" });

  const patched = await call(route, `/api/personal-coach/goals/${goal.id}`, "PATCH", { measure: { label: "Distance", unit: "km", baseline: 0, target: 5 } });
  assert.equal(patched.value.measure.target, 5);
  const logged = await call(route, `/api/personal-coach/goals/${goal.id}/measure`, "POST", { value: 1.5, note: "easy" });
  assert.equal(logged.status, 200);
  assert.equal(logged.value.goal.measure.current, 1.5);
  assert.equal(logged.value.entry.goalId, goal.id);
  await call(route, `/api/personal-coach/goals/${goal.id}/measure`, "POST", { value: 2 });
  const listed = await call(route, `/api/personal-coach/goals/${goal.id}/measure?limit=1`, "GET");
  assert.deepEqual(listed.value.entries.map((e: { value: number }) => e.value), [2]);
  const bad = await call(route, `/api/personal-coach/goals/${goal.id}/measure`, "POST", { value: "abc" }).catch((e) => e);
  assert.equal((bad as { code?: string }).code, "invalid-input");
  const cleared = await call(route, `/api/personal-coach/goals/${goal.id}`, "PATCH", { measure: null });
  assert.equal(cleared.value.measure, undefined);

  await assert.rejects(() => call(route, `/api/personal-coach/goals/${goal.id}/measure`, "POST", { value: 1 }, "other-project"), (e: { code?: string }) => e.code === "not-found");
  await assert.rejects(() => call(route, `/api/personal-coach/goals/${goal.id}/measure`, "GET", {}, "other-project"), (e: { code?: string }) => e.code === "not-found");
  store.close();
});

test("coach_log_measure records a value through the tool", async () => {
  const store = fresh();
  const projectId = "__polyth_pkg_0123456789abcdef0123456789abcdef";
  const registry = createCapabilityContributionRegistry();
  registerCoachCapabilities({ registry, space: { spaceId: "space-a" }, projectId, storeFor: async () => store });
  const ctx = { spaceId: "space-a", projectId, cwd: "/tmp/x" };
  const tool = registry.resolve(ctx).find((item) => item.kind === "tool" && item.name === "coach_log_measure")!;
  assert.ok(tool);
  const goal = store.createGoal({ title: "Run", measure: { label: "Distance", baseline: 0, target: 5 } });
  const result = await registry.executor(tool.id)!({ goalId: goal.id, value: 2.5 }, { sessionId: "s1", ...ctx });
  assert.equal(JSON.parse(result.output).goal.measure.current, 2.5);
  store.close();
});
