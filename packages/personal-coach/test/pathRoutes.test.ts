import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { createCoachStore, type CoachStore } from "../src/index.ts";
import { personalCoachRoutes } from "../src/routes.ts";
import { COACH_PROJECT, notFoundShape, scoped } from "./projectHarness.ts";

const space = (spaceId: string): SpaceContext => ({
  spaceId, spaceSlug: spaceId, userId: "user", role: "owner", deployment: "local-trusted", storageDir: `/tmp/${spaceId}`,
});

function harness(now: () => number = Date.now, clock?: () => number) {
  const root = mkdtempSync(join(tmpdir(), "polyth-coach-path-"));
  const stores = new Map<string, CoachStore>();
  const coachProject = async (_c: SpaceContext, projectId: unknown): Promise<{ id: string }> => {
    if (typeof projectId !== "string" || !projectId.startsWith("coach-")) {
      throw Object.assign(new Error("Coach project not found"), { code: "not-found" });
    }
    return { id: projectId };
  };
  const forProject = async (ctx: SpaceContext, projectId: unknown): Promise<CoachStore> => {
    const { id } = await coachProject(ctx, projectId);
    const key = `${ctx.spaceId}/${id}`;
    let store = stores.get(key);
    if (!store) { store = createCoachStore(join(root, ctx.spaceId, id, "coach.db"), clock ? { now: clock } : {}); stores.set(key, store); }
    return store;
  };
  return {
    route: personalCoachRoutes({ coachProject, forProject }, now),
    store: (ctx: SpaceContext, id = COACH_PROJECT) => forProject(ctx, id),
    close: () => { for (const s of stores.values()) s.close(); },
  };
}

async function get(route: RouteHandler, ctx: SpaceContext, target: string, projectId: string | null = COACH_PROJECT) {
  let value: unknown;
  const { url } = scoped(target, "GET", {}, projectId);
  const handled = await route({
    req: {} as never, res: {} as never, path: url.pathname, method: "GET", url,
    ingress: { kind: "internal", serviceId: "test" }, principal: { kind: "internal-service", serviceId: "test" },
    space: ctx, requireCapability: () => {}, body: async () => ({}), json: (_c, body) => { value = body; },
  });
  assert.equal(handled, true);
  return value as Record<string, any>;
}

test("path is scoped by project: missing, foreign and non-Coach ids give one not-found", async () => {
  const h = harness();
  const a = space("space-a");
  const shapes: unknown[] = [];
  for (const projectId of [null, "other-project"]) {
    await assert.rejects(() => get(h.route, a, "/api/personal-coach/path", projectId), (c) => { shapes.push(notFoundShape(c)); return true; });
  }
  assert.deepEqual(shapes[0], { code: "not-found", message: "Coach project not found" });
  assert.deepEqual(shapes[1], shapes[0]);
  h.close();
});

test("a goal of another project is not found, even with a valid own project", async () => {
  const h = harness();
  const a = space("space-a");
  const otherStore = await h.store(a, "coach-2");
  const foreignGoal = otherStore.createGoal({ title: "Elsewhere", measure: { label: "kg", baseline: 90, target: 80 } });
  await assert.rejects(
    () => get(h.route, a, `/api/personal-coach/path?goalId=${foreignGoal.id}`),
    (c) => (c as { code?: string }).code === "not-found",
  );
  h.close();
});

test("path without a goal still answers regularity, month and practices", async () => {
  const h = harness();
  const out = await get(h.route, space("space-a"), "/api/personal-coach/path");
  assert.equal(out.goal, null);
  assert.equal(out.regularity.last30.pct, null);
  assert.ok(out.month.days.length >= 28);
  assert.deepEqual(out.practices, []);
  h.close();
});

test("path names the steps finished this week, each with its day", async () => {
  let now = Date.parse("2026-12-20T09:00:00Z"); // the Sunday before
  const h = harness(() => now, () => now);
  const store = await h.store(space("space-a"));
  const goal = store.createGoal({ title: "Read" });
  const done = (title: string, goalId?: string) => store.completeCommitment(store.createCommitment({ title, ...(goalId ? { goalId } : {}) }).id).id;
  done("Last week", goal.id);
  now = Date.parse("2026-12-22T09:00:00Z");
  const [mine, free] = [done("Choose a book", goal.id), done("Call")];
  now = Date.parse("2026-12-23T09:00:00Z");
  const { finished } = await get(h.route, space("space-a"), "/api/personal-coach/path");
  assert.deepEqual(new Set(finished.map(JSON.stringify)), new Set([{ id: mine, goalId: goal.id, dateKey: "2026-12-22" }, { id: free, dateKey: "2026-12-22" }].map((one) => JSON.stringify(one))));
  h.close();
});

test("path returns the measured goal with series, milestones and a refused projection", async () => {
  const h = harness();
  const a = space("space-a");
  const store = await h.store(a);
  const goal = store.createGoal({ title: "Lighter", measure: { label: "Weight", unit: "kg", baseline: 92, target: 82 } });
  store.logMeasure(goal.id, { value: 90 });
  store.logMeasure(goal.id, { value: 89.5 });
  const out = await get(h.route, a, "/api/personal-coach/path");
  assert.equal(out.goal.id, goal.id);
  assert.equal(out.goal.current, 89.5);
  assert.equal(out.goal.series.length, 2);
  assert.equal(out.goal.progressPct, 25);
  assert.equal(out.goal.milestones[0].pct, 25);
  assert.ok(out.goal.milestones[0].dateKey);
  assert.equal(out.goal.milestones[1].dateKey, null);
  assert.equal(out.goal.projection.dateKey, null);
  assert.equal(out.goal.projection.reason, "too-few-entries");
  h.close();
});

test("home carries the ring from today.count and a phrase that is remembered in coach_kv", async () => {
  const h = harness();
  const a = space("space-a");
  const first = await get(h.route, a, "/api/personal-coach/home");
  assert.deepEqual(first.ring, { done: first.today.count.done, due: first.today.count.total });
  assert.equal(first.phrase.id, "nothingPlanned", "an empty day says so");
  const store = await h.store(a);
  assert.equal(store.kvGet("phrase:last:nothingPlanned"), first.date);
  const again = await get(h.route, a, "/api/personal-coach/home");
  assert.deepEqual(again.phrase, first.phrase, "a refresh keeps the line");
  store.setLocale("uk");
  const uk = await get(h.route, a, "/api/personal-coach/home");
  assert.match(uk.phrase.text, /нічого не заплановано/);
  // Another person's project has its own history.
  const other = await get(h.route, space("space-b"), "/api/personal-coach/home");
  assert.equal(other.phrase.id, "nothingPlanned");
  h.close();
});
