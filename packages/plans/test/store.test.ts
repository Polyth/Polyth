import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { SpaceContext } from "@polyth/contracts";
import { createPlan, PLAN_HISTORY_MAX } from "../src/model.ts";
import { createPlanStore, newPlanId } from "../src/store.ts";

const root = await mkdtemp(join(tmpdir(), "plans-store-"));
after(() => rm(root, { recursive: true, force: true }));
const space = { spaceId: "s1", userId: "u1" } as unknown as SpaceContext;
const logs: string[] = [];
const store = createPlanStore({
  storage: (ctx) => ({ root, path: (r) => join(root, r), packageDir: (id) => join(root, ctx.spaceId, id) }),
  log: (message) => logs.push(message),
});
const plan = (id: string, over: Record<string, unknown> = {}) =>
  ({ ...createPlan({ id, projectId: "p", sessionId: null, title: id, actor: "user", now: 1 }), ...over });
const file = join(root, "s1", "plans", "projects", "p.json");

test("missing file reads as empty; writes bump the revision atomically", async () => {
  assert.deepEqual(await store.read(space, "p"), { revision: 0, plans: [] });
  const first = await store.mutate(space, "p", (plans) => { plans.push(plan("a")); });
  assert.equal(first.revision, 1);
  assert.equal((await store.mutate(space, "p", () => undefined)).revision, 2);
  assert.deepEqual((JSON.parse(await readFile(file, "utf8")) as { revision: number }).revision, 2);
  assert.deepEqual((await readdir(join(root, "s1", "plans", "projects"))).filter((name) => name.endsWith(".tmp")), []);
});

test("a throwing change writes nothing", async () => {
  const before = await readFile(file, "utf8");
  await assert.rejects(store.mutate(space, "p", (plans) => { plans.length = 0; throw new Error("no"); }));
  assert.equal(await readFile(file, "utf8"), before);
});

test("concurrent writes serialize", async () => {
  const start = (await store.read(space, "q")).revision;
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.mutate(space, "q", async (plans) => {
    await new Promise((r) => setTimeout(r, 1));
    plans.push(plan(`c${i}`));
  })));
  const after = await store.read(space, "q");
  assert.equal(after.plans.length, 20);
  assert.equal(after.revision, start + 20);
});

test("history keeps the newest closed plans, never open ones", async () => {
  await store.mutate(space, "h", (plans) => {
    plans.push(plan("open"));
    for (let i = 0; i < PLAN_HISTORY_MAX + 5; i += 1) plans.push(plan(`c${i}`, { status: "closed", closedAt: 100 + i }));
  });
  const { plans } = await store.read(space, "h");
  const closed = plans.filter((entry) => entry.status === "closed");
  assert.equal(closed.length, PLAN_HISTORY_MAX);
  assert.ok(!closed.some((entry) => entry.id === "c0"));
  assert.ok(closed.some((entry) => entry.id === `c${PLAN_HISTORY_MAX + 4}`));
  assert.ok(plans.some((entry) => entry.id === "open"));
});

test("unsafe project ids are rejected", async () => {
  for (const bad of ["", "..", "a/b", "a\\b", "a\0b", "x".repeat(129), "a..b"]) {
    await assert.rejects(store.read(space, bad), { code: "invalid-input" });
  }
});

test("a corrupt file is reported and never overwritten", async () => {
  await mkdir(join(root, "s1", "plans", "projects"), { recursive: true });
  await writeFile(join(root, "s1", "plans", "projects", "bad.json"), "{nope", "utf8");
  await assert.rejects(store.mutate(space, "bad", (plans) => { plans.push(plan("x")); }), { code: "unavailable" });
  assert.equal(await readFile(join(root, "s1", "plans", "projects", "bad.json"), "utf8"), "{nope");
  assert.ok(logs.length > 0);
});

test("plan ids look like plan_ + 10 base36 chars", () => {
  assert.match(newPlanId(), /^plan_[0-9a-z]{10}$/u);
});
