import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOps, createPlan, PLAN_DEPTH_MAX, PlanError, type Plan, type PlanOp } from "../src/model.ts";

const make = (items: unknown[] = []): Plan =>
  createPlan({ id: "plan_a", projectId: "p", sessionId: null, title: "T", items, actor: "user", now: 1 });
const run = (plan: Plan, ops: PlanOp[], actor: "user" | "agent" = "user") => applyOps(plan, ops, { actor, now: 2, sessionId: "s1" });
const code = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (error) { return (error as PlanError).code; }
  return undefined;
};

test("an agent's remove is soft; a person's remove deletes", () => {
  const plan = make([{ text: "a" }, { text: "b" }]);
  const [a, b] = plan.items.map((item) => item.id);
  const soft = run(plan, [{ op: "remove", itemId: a! }], "agent").plan;
  assert.equal(soft.items.length, 2);
  assert.equal(soft.items[0]!.removed?.sessionId, "s1");
  const hard = run(plan, [{ op: "remove", itemId: b! }]).plan;
  assert.deepEqual(hard.items.map((item) => item.id), [a]);
});

test("restore and purge are person only", () => {
  const base = make([{ text: "a" }]);
  const id = base.items[0]!.id;
  const plan = run(base, [{ op: "remove", itemId: id }], "agent").plan;
  assert.equal(code(() => run(plan, [{ op: "purge", itemId: id }], "agent")), "forbidden");
  assert.equal(code(() => run(plan, [{ op: "restore", itemId: id }], "agent")), "forbidden");
  assert.equal(run(plan, [{ op: "restore", itemId: id }]).plan.items[0]!.removed, undefined);
  assert.equal(run(plan, [{ op: "purge", itemId: id }]).plan.items.length, 0);
});

test("checking a group checks its steps", () => {
  const plan = make([{ text: "g", children: [{ text: "x" }, { text: "y" }] }]);
  const done = run(plan, [{ op: "check", itemId: plan.items[0]!.id, done: true }]).plan;
  assert.ok(done.items[0]!.children.every((child) => child.done));
});

test("moving an item into its own subtree is rejected", () => {
  const plan = make([{ text: "g", children: [{ text: "x" }] }]);
  const g = plan.items[0]!;
  assert.equal(code(() => run(plan, [{ op: "move", itemId: g.id, parentId: g.children[0]!.id, index: 0 }])), "invalid-input");
});

test("depth limit", () => {
  let nested: Record<string, unknown> = { text: "leaf" };
  for (let i = 0; i < PLAN_DEPTH_MAX + 1; i += 1) nested = { text: `n${i}`, children: [nested] };
  assert.equal(code(() => make([nested])), "invalid-input");
});

test("a closed plan rejects ops", () => {
  const closed: Plan = { ...make([{ text: "a" }]), status: "closed", closedAt: 5 };
  assert.equal(code(() => run(closed, [{ op: "rename", title: "x" }])), "conflict");
});

test("ops are all or nothing", () => {
  const plan = make([{ text: "a" }]);
  const before = structuredClone(plan);
  assert.throws(() => run(plan, [{ op: "rename", title: "new" }, { op: "check", itemId: "missing", done: true }]));
  assert.deepEqual(plan, before);
});

test("titles are trimmed, and long whitespace runs stay fast", () => {
  const padded = createPlan({ id: "plan_a", projectId: "p", sessionId: null, title: ` \t T \n`, actor: "user", now: 1 });
  assert.equal(padded.title, "T");
  const ws = "\t".repeat(100_000);
  const started = Date.now();
  assert.equal(createPlan({ id: "plan_b", projectId: "p", sessionId: null, title: `${ws}x${ws}`, actor: "user", now: 1 }).title, "x");
  assert.equal(code(() => createPlan({ id: "plan_c", projectId: "p", sessionId: null, title: `${ws}`, actor: "user", now: 1 })), "invalid-input");
  assert.ok(Date.now() - started < 1_000);
});
