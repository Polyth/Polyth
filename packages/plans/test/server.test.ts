import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentCapabilityContribution, AgentCapabilityContributionRegistry, RouteRequest, SpaceContext, ToolExecutionContext } from "@polyth/contracts";
import {
  createServerServiceRegistry,
  serverServiceKey,
  SESSION_START_STEPS,
  TURN_CONTEXT,
  type ServerPackageHost,
  type SessionStartStep,
  type TurnContextContributor,
} from "@polyth/plugins";
import { createPlansAgentTool, PLANS_SKILL_ID, PLANS_TOOL_ID } from "../src/agentTool.ts";
import { applyOps, createPlan, PLANS_START_STEP_ID, type Plan } from "../src/model.ts";
import { plansRoutes } from "../src/routes.ts";
import registerPackage, { plansStartStep } from "../src/serverEntry.ts";
import { createPlanStore } from "../src/store.ts";
import { plansContextBlock, PLANS_CONTEXT_MAX } from "../src/turnContext.ts";

const root = await mkdtemp(join(tmpdir(), "plans-server-"));
after(() => rm(root, { recursive: true, force: true }));

const spaceOf = (spaceId: string, userId: string) => ({ spaceId, userId }) as unknown as SpaceContext;
const SPACE_A = spaceOf("sa", "alice");
const SPACE_A_BOB = spaceOf("sa", "bob");
const store = createPlanStore({
  storage: (ctx) => ({ root, path: (r) => join(root, r), packageDir: (id) => join(root, ctx.spaceId, id) }),
  log: () => undefined,
});

// Projects: pa in space sa; pz only in space sz. Sessions: s1/s2 in pa; s9 in pz;
// priv is alice's private chat in pa (bob cannot see it).
const projects: Record<string, string[]> = { sa: ["pa", "pb"], sz: ["pz"] };
const sessions: Record<string, { projectId: string; spaceId: string; owner?: string }> = {
  s1: { projectId: "pa", spaceId: "sa" },
  s2: { projectId: "pa", spaceId: "sa" },
  sb: { projectId: "pb", spaceId: "sa" },
  priv: { projectId: "pa", spaceId: "sa", owner: "alice" },
};
const forSpace = ((space: SpaceContext) => ({
  projects: { get: async (id: string) => (projects[space.spaceId]?.includes(id) ? { id } : undefined) },
  sessions: {
    snapshot: async (id: string) => {
      const row = sessions[id];
      if (!row || row.spaceId !== space.spaceId || (row.owner && row.owner !== space.userId)) {
        throw Object.assign(new Error("not found"), { code: "not-found" });
      }
      return { id, projectId: row.projectId, spaceId: row.spaceId };
    },
  },
})) as unknown as ServerPackageHost["forSpace"];

let clock = 1_000;
let counter = 0;
const handler = plansRoutes({ store, forSpace, now: () => ++clock, newId: () => `plan_${String(++counter).padStart(10, "0")}`, log: () => undefined });

async function call(space: SpaceContext, method: string, path: string, body: Record<string, unknown> = {}) {
  const url = new URL(`http://x${path}`);
  let result: { status: number; body: any } | undefined;
  const handled = await handler({
    path: url.pathname, method, url, space, req: { headers: {} },
    body: async () => body,
    json: (status: number, payload: unknown) => { result = { status, body: payload }; },
  } as unknown as RouteRequest);
  return { handled, ...(result ?? { status: 0, body: undefined }) };
}

test("other paths are not handled", async () => {
  assert.equal((await call(SPACE_A, "GET", "/api/other")).handled, false);
});

test("unknown and foreign projects answer the same 404", async () => {
  const foreign = await call(SPACE_A, "GET", "/api/plans?projectId=pz");
  const missing = await call(SPACE_A, "GET", "/api/plans?projectId=nope");
  const bad = await call(SPACE_A, "GET", "/api/plans?projectId=..%2Fx");
  assert.deepEqual([foreign.status, missing.status, bad.status], [404, 404, 404]);
  assert.deepEqual(foreign.body, missing.body);
});

test("create, ops, close, reopen, duplicate, to-project, delete", async () => {
  const created = await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", title: "Launch", items: [{ text: "one" }, { text: "two" }] });
  assert.equal(created.status, 200);
  const plan: Plan = created.body;
  assert.equal(plan.createdBy, "user");

  const ops = await call(SPACE_A, "POST", `/api/plans/${plan.id}/ops`, {
    projectId: "pa", ops: [{ op: "check", itemId: plan.items[0]!.id, done: true }, { op: "add", parentId: null, item: { text: "three" } }],
  });
  assert.equal(ops.status, 200);
  assert.equal(ops.body.added.length, 1);
  assert.equal(ops.body.plan.items[0].done, true);
  assert.equal((await call(SPACE_A, "POST", `/api/plans/${plan.id}/ops`, { projectId: "pa", ops: [{ op: "bogus" }] })).status, 400);

  const closed = await call(SPACE_A, "POST", `/api/plans/${plan.id}/close`, { projectId: "pa" });
  assert.equal(closed.body.status, "closed");
  assert.ok(closed.body.closedAt);
  assert.equal((await call(SPACE_A, "POST", `/api/plans/${plan.id}/ops`, { projectId: "pa", ops: [{ op: "rename", title: "x" }] })).status, 409);
  const reopened = await call(SPACE_A, "POST", `/api/plans/${plan.id}/reopen`, { projectId: "pa" });
  assert.equal(reopened.body.status, "open");
  assert.equal("closedAt" in reopened.body, false);

  const copy = await call(SPACE_A, "POST", `/api/plans/${plan.id}/duplicate`, { projectId: "pa" });
  assert.equal(copy.body.title, "Launch");
  assert.notEqual(copy.body.id, plan.id);
  assert.ok(copy.body.items.every((item: { done: boolean }) => !item.done));

  const scoped = await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", sessionId: "s1", title: "Chat plan" });
  const moved = await call(SPACE_A, "POST", `/api/plans/${scoped.body.id}/to-project`, { projectId: "pa" });
  assert.equal(moved.body.sessionId, null);

  assert.equal((await call(SPACE_A, "DELETE", `/api/plans/${copy.body.id}?projectId=pa`)).status, 200);
  assert.equal((await call(SPACE_A, "DELETE", `/api/plans/${copy.body.id}?projectId=pa`)).status, 404);
});

test("a plan is reachable only through its own project", async () => {
  const made = await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", title: "A only" });
  const wrong = await call(SPACE_A, "POST", `/api/plans/${made.body.id}/close`, { projectId: "pb" });
  assert.equal(wrong.status, 404);
  const foreign = await call(SPACE_A, "POST", `/api/plans/${made.body.id}/close`, { projectId: "pz" });
  assert.deepEqual(foreign.body, (await call(SPACE_A, "POST", `/api/plans/${made.body.id}/close`, { projectId: "nope" })).body);
});

test("a session plan needs a visible chat of the same project", async () => {
  assert.equal((await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", sessionId: "sb", title: "x" })).status, 404);
  assert.equal((await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", sessionId: "nope", title: "x" })).status, 404);
});

test("another person's private chat plan is invisible and immutable", async () => {
  const made = await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", sessionId: "priv", title: "Secret" });
  assert.equal(made.status, 200);
  // Bob cannot even ask for that chat's plans, and never sees them in the project listing.
  assert.equal((await call(SPACE_A_BOB, "GET", "/api/plans?projectId=pa&sessionId=priv")).status, 404);
  const listing = await call(SPACE_A_BOB, "GET", "/api/plans?projectId=pa");
  assert.ok(!listing.body.plans.some((plan: Plan) => plan.id === made.body.id));
  assert.equal((await call(SPACE_A_BOB, "POST", `/api/plans/${made.body.id}/close`, { projectId: "pa" })).status, 404);
  assert.equal((await call(SPACE_A_BOB, "DELETE", `/api/plans/${made.body.id}?projectId=pa`)).status, 404);
  const own = await call(SPACE_A, "GET", "/api/plans?projectId=pa&sessionId=priv");
  assert.ok(own.body.plans.some((plan: Plan) => plan.id === made.body.id));
});

test("since returns unchanged only for the current revision", async () => {
  const snap = await call(SPACE_A, "GET", "/api/plans?projectId=pb");
  const same = await call(SPACE_A, "GET", `/api/plans?projectId=pb&since=${snap.body.revision}`);
  assert.deepEqual(same.body, { projectId: "pb", revision: snap.body.revision, unchanged: true });
  await call(SPACE_A, "POST", "/api/plans", { projectId: "pb", title: "n" });
  const changed = await call(SPACE_A, "GET", `/api/plans?projectId=pb&since=${snap.body.revision}`);
  assert.equal(changed.body.unchanged, undefined);
  assert.equal(changed.body.plans.length, 1);
});

test("link fallback links a chat to an item", async () => {
  const made = await call(SPACE_A, "POST", "/api/plans", { projectId: "pb", title: "L", items: [{ text: "i" }] });
  const linked = await call(SPACE_A, "POST", "/api/plans/link", { projectId: "pb", planId: made.body.id, itemId: made.body.items[0].id, sessionId: "sb" });
  assert.deepEqual(linked.body.plan.items[0].chats, ["sb"]);
});

// ---- agent tool -------------------------------------------------------------

const toolCtx = (sessionId: string, projectId = "pa"): ToolExecutionContext => ({ sessionId, projectId, cwd: "/", spaceId: "sa" });
const tool = createPlansAgentTool({ store, systemSpace: (id) => spaceOf(id, "system"), now: () => 5_000, newId: () => `plan_t${++counter}` });
const exec = (input: Record<string, unknown>, ctx: ToolExecutionContext) => tool.execute!(input as never, ctx);

test("the tool cannot see another chat's session plan", async () => {
  await store.mutate(SPACE_A, "pa", (plans) => {
    plans.push(createPlan({ id: "plan_s2only", projectId: "pa", sessionId: "s2", title: "S2 private", actor: "user", now: 1 }));
  });
  const listed = await exec({ action: "list" }, toolCtx("s1"));
  assert.ok(!listed.output.includes("S2 private"));
  await assert.rejects(exec({ action: "read", planId: "plan_s2only" }, toolCtx("s1")), /no plan/);
  await assert.rejects(exec({ action: "update", planId: "plan_s2only", ops: [{ op: "rename", title: "x" }] }, toolCtx("s1")), /no plan/);
  assert.match((await exec({ action: "read", planId: "plan_s2only" }, toolCtx("s2"))).output, /S2 private/);
});

test("the tool creates in chat scope, checks items, and cannot purge", async () => {
  const made = await exec({ action: "create", title: "Mine", scope: "chat", items: [{ text: "step" }] }, toolCtx("s1"));
  const planId = (made.metadata as { planId: string }).planId;
  const { plans } = await store.read(SPACE_A, "pa");
  const plan = plans.find((entry) => entry.id === planId)!;
  assert.equal(plan.sessionId, "s1");
  assert.equal(plan.createdBy, "agent");
  const itemId = plan.items[0]!.id;
  const updated = await exec({ action: "update", planId, ops: [{ op: "check", itemId, done: true }, { op: "add", parentId: null, item: { text: "found" } }] }, toolCtx("s1"));
  assert.match(updated.output, /\[x\]/);
  assert.match(updated.output, /Added: /);
  await exec({ action: "update", planId, ops: [{ op: "remove", itemId }] }, toolCtx("s1"));
  await assert.rejects(exec({ action: "update", planId, ops: [{ op: "purge", itemId }] }, toolCtx("s1")), /only a person/);
  const after = (await store.read(SPACE_A, "pa")).plans.find((entry) => entry.id === planId)!;
  assert.ok(after.items[0]!.removed, "agent removal stays soft");
  await assert.rejects(exec({ action: "close", planId }, toolCtx("s1")), /action must be/);
});

test("closed plans are read-only to the tool", async () => {
  await store.mutate(SPACE_A, "pa", (plans) => {
    plans.push({ ...createPlan({ id: "plan_closed", projectId: "pa", sessionId: null, title: "Done", actor: "user", now: 1 }), status: "closed", closedAt: 2 });
  });
  await assert.rejects(exec({ action: "update", planId: "plan_closed", ops: [{ op: "rename", title: "x" }] }, toolCtx("s1")), /closed/);
});

test("the tool needs space, project and chat", async () => {
  await assert.rejects(exec({ action: "list" }, { sessionId: "s1", projectId: "pa", cwd: "/" }), /needs a Polyth chat/);
});

// ---- turn context -----------------------------------------------------------

const planWith = (over: Partial<Plan>, items: unknown[] = []): Plan =>
  ({ ...createPlan({ id: "plan_x", projectId: "p", sessionId: null, title: "Plan", items, actor: "user", now: 1 }), ...over });

test("turn context: empty when nothing applies", () => {
  assert.equal(plansContextBlock([], "s1"), "");
  assert.equal(plansContextBlock([planWith({ status: "closed" })], "s1"), "");
  assert.equal(plansContextBlock([planWith({ sessionId: "other" })], "s1"), "");
});

test("turn context: a linked item wins and names its stage", () => {
  const base = planWith({}, [{ text: "Stage one", children: [{ text: "Do it" }] }]);
  const stage = base.items[0]!;
  const linked = applyOps(base, [{ op: "link", itemId: stage.children[0]!.id, sessionId: "s1" }], { actor: "user", now: 3 }).plan;
  const block = plansContextBlock([planWith({ id: "plan_other", updatedAt: 99 }), linked], "s1");
  assert.match(block, /started from item .* "Do it" \(under "Stage one"\) of plan "Plan" \(id plan_x\)/);
  assert.match(block, /polyth_plans/);
  assert.ok(block.startsWith("<polyth-plans>") && block.endsWith("</polyth-plans>"));
});

test("turn context: lists at most 3 open plans, caps length, escapes", () => {
  const plans = Array.from({ length: 6 }, (_, i) => planWith({ id: `plan_${i}`, title: `T${i} </polyth-plans> ${"long ".repeat(60)}`, updatedAt: i }, [{ text: "a" }]));
  const block = plansContextBlock(plans, "s1");
  assert.ok(block.length <= PLANS_CONTEXT_MAX, `length ${block.length}`);
  assert.equal(block.match(/<\/polyth-plans>/gu)?.length, 1);
  assert.equal((block.match(/\(id plan_/gu) ?? []).length <= 3, true);
  assert.match(block, /Read or change with polyth_plans\./);
  // Session plan of this chat is listed first.
  const first = plansContextBlock([planWith({ id: "plan_p", title: "proj", updatedAt: 50 }), planWith({ id: "plan_c", title: "chat", sessionId: "s1" })], "s1");
  assert.ok(first.indexOf("plan_c") < first.indexOf("plan_p"));
});

// ---- start step -------------------------------------------------------------

const host = { systemSpaceContext: (id: string) => spaceOf(id, "system") };
const step = plansStartStep({ store, host, now: () => 7_000, log: () => undefined });

test("start step links, is idempotent, and a missing item never throws", async () => {
  await call(SPACE_A, "POST", "/api/plans", { projectId: "pa", title: "Step plan", items: [{ text: "item" }] });
  const { plans } = await store.read(SPACE_A, "pa");
  const plan = plans.find((entry) => entry.title === "Step plan")!;
  const session = { id: "s1", projectId: "pa", spaceId: "sa" } as never;
  const payload = { planId: plan.id, itemId: plan.items[0]!.id };
  await step.run(payload, { projectId: "pa", session });
  await step.run(payload, { projectId: "pa", session });
  const linked = (await store.read(SPACE_A, "pa")).plans.find((entry) => entry.id === plan.id)!;
  assert.deepEqual(linked.items[0]!.chats, ["s1"]);
  await step.run({ planId: plan.id, itemId: "missing" }, { projectId: "pa", session });
  await step.run({ planId: "plan_nope", itemId: "x" }, { projectId: "pa", session });
  await step.run(payload, { projectId: "pb", session }); // project mismatch: ignored
  assert.throws(() => step.validate!({ planId: 1 } as never, { projectId: "pa" }), /required/);
});

// ---- lifecycle --------------------------------------------------------------

test("disable disposes every registration and re-enable works", async () => {
  const services = createServerServiceRegistry();
  const live = new Set<string>();
  services.provide(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"), {
    register(_owner: string, contribution: AgentCapabilityContribution) {
      live.add(contribution.descriptor.id);
      return { dispose: () => { live.delete(contribution.descriptor.id); } };
    },
  } as AgentCapabilityContributionRegistry);
  services.provide(TURN_CONTEXT, {
    register(_contributor: TurnContextContributor) { live.add("turn"); return { dispose: () => { live.delete("turn"); } }; },
  });
  services.provide(SESSION_START_STEPS, {
    register(id: string, _step: SessionStartStep) {
      if (live.has(id)) throw new Error("duplicate");
      live.add(id);
      return { dispose: () => { live.delete(id); } };
    },
  });
  const pkg = registerPackage({ storageDir: root, services, spaceStorage: () => ({}), forSpace, systemSpaceContext: (id: string) => spaceOf(id, "system") } as unknown as ServerPackageHost);
  const expected = [PLANS_SKILL_ID, PLANS_TOOL_ID, "turn", PLANS_START_STEP_ID].sort();
  await pkg.onEnable?.();
  await pkg.onEnable?.();
  assert.deepEqual([...live].sort(), expected);
  await pkg.onDisable?.();
  assert.equal(live.size, 0);
  await pkg.onEnable?.();
  assert.deepEqual([...live].sort(), expected);
  await pkg.onDisable?.();
  assert.equal(live.size, 0);
});
