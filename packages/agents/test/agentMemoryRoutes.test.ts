// The owner's routes over an agent's memory, with the real store and cells.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Project, SpaceContext, SpaceRole } from "@polyth/contracts";
import { agentUpkeepScope, createMemoryStore } from "@polyth/memory/store";
import { planUpkeep } from "@polyth/memory/upkeep";
import { MEMORY_UPKEEP_DEFAULTS } from "@polyth/memory/contracts";
import { createScheduleService, type ScheduleTask } from "../src/index.ts";
import { scheduleRoutes } from "../src/serverEntry.ts";
import { createAgentMemory, eraseForAccount, type AgentMemoryService, type AgentRecordInput } from "../src/agentMemory.ts";
import { CellStore } from "../src/cellStore.ts";

const project: Project = { id: "prj_a", path: "/a", name: "A", createdAt: 1, spaceId: "spc_a" };
const as = (userId: string, role: SpaceRole = "member", spaceId = "spc_a"): SpaceContext => ({
  spaceId, spaceSlug: "a", userId, role, deployment: "server-trusted", storageDir: "/tmp/a",
});
const ada = as("usr_ada");

interface Reply { status: number; data: any }

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "agent-memory-routes-"));
  const db = new DatabaseSync(":memory:");
  const cells = new CellStore(join(root, "runs.sqlite"));
  t.after(() => { cells.release(); db.close(); rmSync(root, { recursive: true, force: true }); });
  let clock = 1_000;
  const store = createMemoryStore(db, "spc_a", () => clock++);
  const project_ = { spaceId: "spc_a", projectId: project.id, principalId: "usr_ada" };
  const scopeOf = (agentId: string) => ({ ...project_, principalId: `agent:${agentId}`, layers: [{ layer: "agent" as const, agentId }] });
  const service = {
    agentAccess: async (_s: unknown, _p: string, agentId: string) => ({ store, scope: scopeOf(agentId) }),
    eraseAgent: async (_s: unknown, _p: string, agentId: string) => store.purgeAgent({ ...scopeOf(agentId), principalId: "system" }, agentId),
  } as unknown as AgentMemoryService;
  const memory = createAgentMemory({ service: () => service, spaceOf: () => ({}), erasures: () => join(root, "erase.json") });
  const schedule = createScheduleService({ file: join(root, "schedule.json"), runner: { async run() {} }, now: () => 1_000 });
  const agent = (ownerUserId: string | undefined, title: string) => schedule.create({
    projectId: project.id, spaceId: "spc_a", ...(ownerUserId ? { ownerUserId } : {}), prompt: title, kind: "every", everyMinutes: 60, title,
  });
  const mine = agent("usr_ada", "mine");
  const routes = scheduleRoutes({
    schedule,
    forSpace: (space: SpaceContext) => ({
      projects: { list: async () => [project], get: async (id: string) => space.spaceId === "spc_a" && id === project.id ? project : undefined },
      sessions: { snapshot: async () => { throw Object.assign(new Error("not found"), { code: "not-found" }); } },
    }) as never,
    memory,
    cells: () => cells,
    sessionRuns: (_task, sessionId) => sessionId === "s1" ? 2 : 0,
  });
  const call = async (path: string, body?: Record<string, unknown>, space = ada): Promise<Reply> => {
    let status = 0;
    let data: any;
    const url = new URL(`http://localhost${path}`);
    await routes({
      path: url.pathname, method: body ? "POST" : "GET", url, body: async () => body,
      json(code: number, value: unknown) { status = code; data = value; }, space,
    } as never);
    return { status, data };
  };
  const base = `/api/schedule/${mine.id}/memory`;
  const record = (body: string, over: Partial<AgentRecordInput> = {}): AgentRecordInput =>
    ({ key: `k:${body}`, title: body, body, tags: [], lifecycle: "active", sessionId: "s1", ...over });
  const save = (body: string, over: Partial<AgentRecordInput> = {}, task: ScheduleTask = mine) => memory.save(task, [record(body, over)]);
  const thread = (text: string) => save(text, { key: `thread:s1:${text}`, tags: ["kind:thread", "open"] });
  const items = async (query = "") => (await call(`${base}/items${query}`)).data.items as any[];
  const find = async (title: string) => [...await items("?limit=50"), ...await items("?limit=50&review=true")].find((item) => item.title === title);
  const act = async (title: string, action: string, more: Record<string, unknown> = {}) => {
    const item = await find(title);
    return call(`${base}/items/${item.id}`, { action, expectedRevision: item.revision, ...more });
  };
  const memoryOff = () => {
    const { settingsRevision } = store.getPolicy(project_);
    store.updatePolicy(project_, { projectId: project.id, expectedSettingsRevision: settingsRevision, patch: { mode: "off" } });
  };
  const forget = async (title: string) => {
    const { id, revision } = await find(title);
    store.forget(scopeOf(mine.id), { id, projectId: project.id, expectedRevision: revision });
  };
  const stored = (id: string, agentId = mine.id) => store.get(scopeOf(agentId), id)!;
  return { store, project_, scopeOf, memory, cells, schedule, agent, mine, call, base, record, save, thread, items, find, act, memoryOff, forget, stored };
}

const ROUTES = (base: string): [string, Record<string, unknown>?][] => [
  [base], [`${base}/items`], [`${base}/segments`],
];

test("only the owner reads an agent's memory: an admin and a member get 403 or 404, another Space 404", async (t) => {
  const { call, base, save } = setup(t);
  await save("The secret words");
  for (const [path, body] of ROUTES(base)) {
    const admin = await call(path, body, as("usr_admin", "admin"));
    assert.equal(admin.status, 403, path);
    assert.ok(!JSON.stringify(admin.data).includes("secret"));
    assert.equal((await call(path, body, as("usr_bob"))).status, 404, path);
    assert.equal((await call(path, body, as("usr_ada", "owner", "spc_b"))).status, 404, path);
    assert.equal((await call(path.replace(/schedule\/[^/]+/, "schedule/nobody"), body)).status, 404, path);
    assert.equal((await call(path, body)).status, 200, path);
  }
});

test("the overview counts what is kept, the notebook's size and what the last runs and summaries cost", async (t) => {
  const { call, base, save, thread, cells, schedule, mine } = setup(t);
  await save("A fact");
  await save("A guess", { lifecycle: "candidate" });
  await thread("Renew the domain");
  cells.open(mine.id, "s1", 10);
  cells.open(mine.id, "gone", 20);
  cells.forget(mine.id, "gone");
  cells.spend(mine.id, new Date().toISOString().slice(0, 10), 20);
  schedule.update(mine.id, { notebook: "123456789" });
  schedule.get(mine.id)!.history = Array.from({ length: 35 }, (_, index) =>
    ({ runId: `r${index}`, startedAt: index, status: "completed", promptBytes: index, ...(index % 2 ? { recallBytes: index } : {}) })) as never;
  const { status, data } = await call(base);
  assert.equal(status, 200);
  assert.equal(data.available, true);
  assert.equal(data.reason, undefined);
  assert.deepEqual(data.core, { chars: 9, tokens: 3 });
  assert.deepEqual(data.counts, { facts: 1, review: 1, threads: 1, segments: 1 });
  assert.deepEqual(data.costs.promptBytes, Array.from({ length: 30 }, (_, index) => index + 5));
  assert.deepEqual(data.costs.recallBytes, Array.from({ length: 15 }, (_, index) => index * 2 + 5));
  assert.equal(data.costs.summaryCallsToday, 1);
  assert.equal(data.costs.summaryCallsLimit, 20);
});

test("items: by kind, in review, searched and paged; limit is at most 50 and bad input is 400", async (t) => {
  const { call, base, save, thread, items } = setup(t);
  for (let index = 0; index < 55; index++) await save(`Fact number ${index}`);
  await save("Only a guess", { lifecycle: "candidate" });
  await thread("Renew the domain");
  await save("What was talked about", { key: "episode:s1", tags: ["kind:episode"] });

  const all = (await call(`${base}/items?limit=500`)).data;
  assert.equal(all.total, 57);
  assert.equal(all.items.length, 50);
  assert.equal((await call(`${base}/items?limit=0`)).data.items.length, 1);
  assert.equal((await items("?offset=55")).length, 2);
  assert.ok(!all.items.some((item: any) => item.title === "Only a guess"));

  assert.equal((await call(`${base}/items?kind=fact`)).data.total, 55);
  const [open] = await items("?kind=thread");
  assert.deepEqual({ kind: open.kind, open: open.open, lifecycle: open.lifecycle, sessionId: open.sessionId, pinned: open.pinned, revision: open.revision },
    { kind: "thread", open: true, lifecycle: "active", sessionId: "s1", pinned: false, revision: 1 });
  assert.equal(typeof open.at, "number");
  assert.deepEqual((await items("?kind=summary")).map((item) => [item.kind, item.body]), [["summary", "What was talked about"]]);
  assert.deepEqual((await items("?review=true")).map((item) => [item.title, item.lifecycle]), [["Only a guess", "candidate"]]);
  assert.deepEqual((await items("?q=number%2054")).map((item) => item.title), ["Fact number 54"]);

  for (const query of ["kind=note", "limit=ten", "offset=-1", "offset=1000000", "review=yes", `q=${"x".repeat(201)}`]) {
    assert.equal((await call(`${base}/items?${query}`)).status, 400, query);
    if (!query.startsWith("kind") && !query.startsWith("q=") && !query.startsWith("review")) {
      assert.equal((await call(`${base}/segments?${query}`)).status, 400, query);
    }
  }
});

test("segments are newest first, without forgotten conversations or forgotten words", async (t) => {
  const { call, base, save, thread, forget, cells, mine } = setup(t);
  for (const [sessionId, at] of [["s1", 10], ["s2", 20], ["s3", 30], ["s4", 40]] as const) cells.open(mine.id, sessionId, at);
  cells.close(mine.id, "s2", 25, "idle");
  cells.setCapsule(mine.id, "s2", "About the launch", "model", {
    digest: { capsule: "About the launch", threads: [{ text: "Order flowers", open: true }, { text: "Forgotten thing", open: true }], facts: [], keywords: [] },
  });
  cells.close(mine.id, "s3", 35, "idle");
  cells.setCapsule(mine.id, "s3", "From its runs", "runs");
  cells.forget(mine.id, "s4");
  cells.open(mine.id, "s1", 10);
  cells.close(mine.id, "s1", 15, "idle");
  cells.setCapsule(mine.id, "s1", "Domain talk", "model");
  await save("Domain talk", { key: "episode:s1", tags: ["kind:episode"] });
  await thread("Renew the domain");
  await thread("Forgotten thing");
  await forget("Forgotten thing");
  await forget("Domain talk");

  const { data } = await call(`${base}/segments`);
  assert.equal(data.total, 3);
  assert.deepEqual(data.items, [
    { sessionId: "s3", openedAt: 30, closedAt: 35, state: "closed", summary: "From its runs", threads: [], runs: 0 },
    { sessionId: "s2", openedAt: 20, closedAt: 25, state: "summarised", summary: "About the launch", threads: ["Order flowers"], runs: 0 },
    { sessionId: "s1", openedAt: 10, closedAt: 15, state: "summarised", threads: ["Renew the domain"], runs: 2 },
  ]);
  assert.deepEqual((await call(`${base}/segments?limit=1&offset=1`)).data.items.map((item: any) => item.sessionId), ["s2"]);
  assert.ok(!JSON.stringify([await call(`${base}/items?limit=50`), await call(`${base}/items?review=true`)]).includes("Forgotten thing"));
});

test("an agent with no single owner, or memory off, shows nothing and says why", async (t) => {
  const { call, base, save, agent, memoryOff } = setup(t);
  const shared = agent(undefined, "shared");
  const admin = as("usr_admin", "admin");
  const ownerless = await call(`/api/schedule/${shared.id}/memory`, undefined, admin);
  assert.deepEqual([ownerless.data.available, ownerless.data.reason], [false, "no-owner"]);
  const nothing = await call(`/api/schedule/${shared.id}/memory/items`, undefined, admin);
  assert.deepEqual(nothing.data, { available: false, reason: "no-owner", items: [], total: 0 });

  await save("Kept before");
  memoryOff();
  const off = await call(base);
  assert.deepEqual([off.data.available, off.data.reason, off.data.counts.facts], [false, "memory-off", 0]);
  for (const path of [`${base}/items`, `${base}/segments`]) {
    assert.deepEqual((await call(path)).data, { available: false, reason: "memory-off", items: [], total: 0 });
  }
});

const ACTIONS = ["pin", "unpin", "edit", "forget", "accept", "reject", "close-thread"];

test("only the owner acts on a memory, whatever the action", async (t) => {
  const { call, base, save, find, stored } = setup(t);
  await save("Left alone");
  const item = await find("Left alone");
  for (const action of ACTIONS) {
    const body = { action, expectedRevision: item.revision, body: "secret rewrite" };
    const admin = await call(`${base}/items/${item.id}`, body, as("usr_admin", "admin"));
    assert.equal(admin.status, 403, action);
    assert.ok(!JSON.stringify(admin.data).includes("Left alone"));
    assert.equal((await call(`${base}/items/${item.id}`, body, as("usr_bob"))).status, 404, action);
    assert.equal((await call(`${base}/items/${item.id}`, body, as("usr_ada", "owner", "spc_b"))).status, 404, action);
  }
  assert.equal(stored(item.id).revision, item.revision);
});

test("a record of another agent, of the person's own memory or of the project is as unknown as none at all", async (t) => {
  const { call, base, save, agent, store, project_, scopeOf, mine } = setup(t);
  const sibling = agent("usr_ada", "sibling");
  await save("The sibling's", {}, sibling);
  const theirs = store.list(scopeOf(sibling.id)).items[0]!;
  const note = (scope: object, placement: object | undefined, body: string) => store.create(scope as never, {
    projectId: project.id, title: body, body, category: "observation", evidence: "user-stated", tags: [], sources: [],
    lifecycle: "active", idempotencyKey: body, requestFingerprint: body,
  }, placement ? { placement: placement as never } : {}).memoryId!;
  const person = { ...project_, layers: [{ layer: "person", userId: "usr_ada" }] };
  const personal = note(person, { layer: "person", userId: "usr_ada" }, "My own note");
  const shared = note(project_, undefined, "A project note");

  const unknown = await call(`${base}/items/00000000-0000-0000-0000-000000000000`, { action: "forget", expectedRevision: 1 });
  assert.equal(unknown.status, 404);
  for (const id of [theirs.id, personal, shared, "..%2F..", "x".repeat(200)]) {
    for (const action of ["pin", "edit", "forget"]) {
      const reply = await call(`${base}/items/${id}`, { action, expectedRevision: 1, body: "changed" });
      assert.deepEqual(reply, unknown, `${action} ${id}`);
    }
  }
  assert.equal(store.get(scopeOf(sibling.id), theirs.id)!.revision, 1);
  assert.equal(store.get(person as never, personal)!.revision, 1);
  assert.equal(store.get(project_, shared)!.revision, 1);
  assert.equal(store.list(scopeOf(mine.id)).total, 0);
});

test("pin and unpin, and a pinned record is the person's", async (t) => {
  const { save, act, stored } = setup(t);
  await save("Keep me");
  const pinned = await act("Keep me", "pin");
  assert.equal(pinned.status, 200);
  assert.equal(pinned.data.ok, true);
  assert.deepEqual([pinned.data.item.pinned, pinned.data.item.revision], [true, 2]);
  assert.equal(stored(pinned.data.item.id).userLocked, true);
  assert.equal((await act("Keep me", "unpin")).data.item.pinned, false);
});

test("an edit is the person's: cut to size, locked, approved by them and never by a name from the body", async (t) => {
  const { save, thread, act, stored, memory, mine } = setup(t);
  await save("Deploys on Friday", { key: "fact:one" });
  const edited = await act("Deploys on Friday", "edit", { body: `Deploys on Monday ${"x".repeat(400)}`, userId: "usr_bob", authoredBy: { kind: "person", userId: "usr_bob" } });
  assert.equal(edited.status, 200);
  assert.equal(edited.data.item.body.length, 300);
  assert.ok(edited.data.item.title.startsWith("Deploys on Monday"));
  const kept = stored(edited.data.item.id);
  assert.equal(kept.userLocked, true);
  assert.equal(kept.approvedBy?.userId, "usr_ada");
  // The agent no longer rewrites it.
  await memory.upsert(mine, "fact:one", { title: "Deploys on Sunday", body: "Deploys on Sunday", tags: [], lifecycle: "active", sessionId: "s1" });
  assert.equal(stored(kept.id).body, kept.body);

  await thread("Order flowers");
  assert.equal((await act("Order flowers", "edit", { title: "Flowers", body: "Order tulips" })).data.item.title, "Flowers");
});

test("a candidate is accepted with the person as approver, or rejected for good", async (t) => {
  const { save, act, stored, items } = setup(t);
  await save("A good guess", { lifecycle: "candidate" });
  await save("A bad guess", { lifecycle: "candidate" });
  await save("Already known");
  assert.equal((await act("Already known", "accept")).status, 409);
  assert.equal((await act("Already known", "reject")).status, 409);
  const accepted = await act("A good guess", "accept");
  assert.equal(accepted.data.item.lifecycle, "active");
  assert.equal(stored(accepted.data.item.id).approvedBy?.userId, "usr_ada");
  assert.deepEqual((await act("A bad guess", "reject")).data, { ok: true });
  assert.deepEqual(await items("?review=true"), []);
  assert.deepEqual(await save("A bad guess", { key: "again" }), { refused: [0], failed: [] });
});

test("a closed thread is no longer open; only a thread can be closed", async (t) => {
  const { save, thread, act, call, base, memory, mine } = setup(t);
  await thread("Order flowers");
  await save("Not a thread");
  assert.equal((await act("Not a thread", "close-thread")).status, 400);
  assert.equal((await act("Order flowers", "close-thread")).data.item.open, false);
  assert.equal((await call(base)).data.counts.threads, 0);
  assert.equal((await memory.recall(mine, "flowers", { records: 6, bytes: 2400 }))!.find((item) => item.kind === "thread")?.closed, true);
});

test("a forgotten fact is gone, and refused when a Remember: line repeats it", async (t) => {
  const { save, act, items } = setup(t);
  await save("Salary talk with Bob");
  assert.deepEqual((await act("Salary talk with Bob", "forget")).data, { ok: true });
  assert.deepEqual(await items(), []);
  assert.deepEqual(await save("salary  talk with BOB", { key: "remember:r2" }), { refused: [0], failed: [] });
});

test("a stale revision is 409 and changes nothing", async (t) => {
  const { call, base, save, find, stored } = setup(t);
  await save("Unchanged", { lifecycle: "candidate" });
  const item = await find("Unchanged");
  for (const action of ACTIONS) {
    const reply = await call(`${base}/items/${item.id}`, { action, expectedRevision: item.revision + 1, body: "rewrite" });
    assert.deepEqual([reply.status, reply.data.error], [409, "conflict"], action);
  }
  assert.deepEqual([stored(item.id).revision, stored(item.id).body, stored(item.id).lifecycle], [1, "Unchanged", "candidate"]);
});

test("a bad action, revision, title or body is 400 and changes nothing", async (t) => {
  const { call, base, save, find, stored } = setup(t);
  await save("As it was");
  const item = await find("As it was");
  const expectedRevision = item.revision;
  for (const body of [
    {}, { action: "delete", expectedRevision }, { action: "pin" }, { action: "pin", expectedRevision: "1" }, { action: "pin", expectedRevision: 1.5 },
    { action: "edit", expectedRevision }, { action: "edit", expectedRevision, body: 5 }, { action: "edit", expectedRevision, body: "   " },
    { action: "edit", expectedRevision, body: "x".repeat(4001) }, { action: "edit", expectedRevision, title: "x".repeat(201) },
  ]) assert.equal((await call(`${base}/items/${item.id}`, body as never)).status, 400, JSON.stringify(body).slice(0, 80));
  assert.equal(stored(item.id).revision, expectedRevision);
});

test("an edited record survives an upkeep pass that expires its untouched neighbour", async (t) => {
  const { save, act, stored, store, scopeOf, mine, find } = setup(t);
  await save("Edited guess", { lifecycle: "candidate" });
  await save("Untouched guess", { lifecycle: "candidate" });
  const untouched = await find("Untouched guess");
  const edited = (await act("Edited guess", "edit", { body: "The person's words" })).data.item;
  const before = stored(edited.id);
  const scope = agentUpkeepScope("spc_a", mine.id);
  const plan = planUpkeep({
    records: store.list(scopeOf(mine.id), { limit: 200 }).items.map((item) => ({ ...stored(item.id), uses: 0 })),
    settings: MEMORY_UPKEEP_DEFAULTS, now: 400 * 86_400_000, trackingSince: 0,
    flaggedByUpkeep: new Map(), held: new Set(), layer: "agent",
  });
  store.applyUpkeep(scope, "run-1", plan.changes);
  assert.equal(stored(untouched.id).lifecycle, "archived", "upkeep did its work");
  assert.deepEqual(stored(edited.id), before);
});

test("memory off: forget still works, every other write is refused with its own code", async (t) => {
  const { call, base, save, find, memoryOff, stored, agent } = setup(t);
  await save("Old fact");
  const item = await find("Old fact");
  memoryOff();
  for (const action of ACTIONS.filter((name) => name !== "forget")) {
    const reply = await call(`${base}/items/${item.id}`, { action, expectedRevision: item.revision, body: "rewrite" });
    assert.deepEqual([reply.status, reply.data.error], [409, "memory-off"], action);
  }
  const created = await call(`${base}/items`, { title: "New", body: "New" });
  assert.deepEqual([created.status, created.data.error], [409, "memory-off"]);
  assert.equal((await call(`${base}/items/${item.id}`, { action: "forget", expectedRevision: item.revision })).status, 200);
  assert.equal(stored(item.id).lifecycle, "forgotten");

  const shared = agent(undefined, "shared");
  const reply = await call(`/api/schedule/${shared.id}/memory/items`, { body: "x" }, as("usr_admin", "admin"));
  assert.deepEqual([reply.status, reply.data.error], [409, "no-owner"]);
});

test("the person adds a fact of their own: active, locked, theirs", async (t) => {
  const { call, base, stored, items } = setup(t);
  const reply = await call(`${base}/items`, { title: "Rent", body: "Rent is due on the 5th", userId: "usr_bob" });
  assert.equal(reply.status, 200);
  const kept = stored(reply.data.item.id);
  assert.deepEqual(
    [kept.lifecycle, kept.userLocked, kept.authoredBy, kept.approvedBy?.userId, kept.title],
    ["active", true, { kind: "person", userId: "usr_ada" }, "usr_ada", "Rent"],
  );
  const long = await call(`${base}/items`, { body: "y".repeat(400) });
  assert.deepEqual([long.status, long.data.error], [400, "invalid-input"], "too long is told, never cut");
  assert.equal((await items("?kind=fact")).length, 1);
  for (const bad of [{}, { body: "" }, { body: 1 }, { body: "x".repeat(4001) }, { body: "x", title: 2 }]) {
    assert.equal((await call(`${base}/items`, bad as never)).status, 400);
  }
  assert.equal((await call(`${base}/items`, { body: "x" }, as("usr_admin", "admin"))).status, 403);
  assert.equal((await call(`${base}/items`, { body: "x" }, as("usr_bob"))).status, 404);
});

test("adding words a waiting guess already has makes that guess an approved fact", async (t) => {
  const { call, base, save, stored, find } = setup(t);
  await save("Gym on Tuesdays", { lifecycle: "candidate" });
  const guess = await find("Gym on Tuesdays");
  const reply = await call(`${base}/items`, { title: "Gym on Tuesdays", body: "Gym on Tuesdays" });
  assert.equal(reply.data.item.id, guess.id);
  assert.deepEqual([stored(guess.id).lifecycle, stored(guess.id).approvedBy?.userId], ["active", "usr_ada"]);
});

test("the store refuses a forgotten fact's words from the person too, and says so", async (t) => {
  const { call, base, save, act, items } = setup(t);
  await save("Salary talk with Bob");
  await act("Salary talk with Bob", "forget");
  const reply = await call(`${base}/items`, { body: "Salary talk with Bob" });
  assert.deepEqual([reply.status, reply.data.error], [409, "forgotten"]);
  assert.deepEqual(await items(), []);
});

test("an agent erased with its owner's account shows nothing and takes no write", async (t) => {
  const { memory, mine, base, call, save, find, store, scopeOf } = setup(t);
  await save("A fact from before");
  const { id, revision } = await find("A fact from before");
  // Marked, its purge not done yet: the mark alone must shut every route.
  memory.markOwnerRemoved(mine);
  const overview = (await call(base)).data;
  assert.deepEqual([overview.available, overview.reason, overview.counts], [false, "memory-off", { facts: 0, review: 0, threads: 0, segments: 0 }]);
  for (const part of ["items", "segments"]) {
    const { data } = await call(`${base}/${part}`);
    assert.deepEqual([data.available, data.items], [false, []]);
  }
  for (const action of ["pin", "unpin", "edit", "forget", "accept", "reject", "close-thread"]) {
    const reply = await call(`${base}/items/${id}`, { action, expectedRevision: revision, body: "new words" });
    assert.deepEqual([action, reply.status, reply.data.error], [action, 409, "memory-off"]);
  }
  assert.equal((await call(`${base}/items`, { body: "Told anew" })).status, 409);
  assert.deepEqual(store.list(scopeOf(mine.id), {}).items.map((item) => [item.id, item.revision]), [[id, revision]]);
});

test("an agent erased for one owner is written by the next one's routes", async (t) => {
  const { memory, mine } = setup(t);
  await eraseForAccount([mine], memory, () => {});
  assert.equal(await memory.add(mine, { body: "Told anew" }, "usr_ada"), "memory-off");
  const next = await memory.add({ ...mine, ownerUserId: "usr_bob" }, { body: "Told anew" }, "usr_bob");
  assert.equal(typeof next, "object", JSON.stringify(next));
});

test("while a forget is unfinished the owner is not shown its records, nor can act on them", async (t) => {
  const { memory, mine, base, call, save, items, find, cells, store, scopeOf } = setup(t);
  await save("Secret from s1");
  await save("Waiting guess from s1", { lifecycle: "candidate" });
  await save("Thread of s1", { tags: ["kind:thread", "open"] });
  await save("Kept from s2", { sessionId: "s2" });
  assert.ok(await memory.writeMonth(mine, "month:2026-01", { month: "2026-01", body: "Month holding s1", aliases: [], sessionIds: ["s1", "s2"] }));
  const hidden = [await find("Secret from s1"), await find("Waiting guess from s1"), (await items("?kind=summary"))[0]];
  // The person forgot s1; its records could not be taken out yet.
  cells.open(mine.id, "s1", 1);
  assert.equal(cells.forget(mine.id, "s1"), true);
  assert.deepEqual((await items("?limit=50")).map((item) => item.title), ["Kept from s2"]);
  assert.equal((await call(`${base}/items`)).data.total, 1);
  assert.deepEqual((await items("?review=true")), []);
  assert.deepEqual((await call(base)).data.counts, { facts: 1, review: 0, threads: 0, segments: 0 });
  for (const { id, revision } of hidden) {
    for (const action of ["pin", "edit", "forget", "accept"]) {
      const reply = await call(`${base}/items/${id}`, { action, expectedRevision: revision, body: "x" });
      assert.deepEqual([action, reply.status], [action, 404]);
    }
    assert.equal(store.get(scopeOf(mine.id), id)!.revision, revision);
  }
});

test("a conversation start is costed only from runs that began their session", async (t) => {
  const { call, base, schedule, mine } = setup(t);
  schedule.get(mine.id)!.history = [
    { runId: "a", startedAt: 1, status: "ok", sessionId: "s1", promptBytes: 4000, recallBytes: 40 },
    { runId: "b", startedAt: 2, status: "ok", sessionId: "s1", promptBytes: 10, continued: true },
    { runId: "c", startedAt: 3, status: "ok", sessionId: "s1", promptBytes: 20 },
    { runId: "d", startedAt: 4, status: "ok", sessionId: "s2", promptBytes: 30, continued: true },
    { runId: "e", startedAt: 5, status: "ok", sessionId: "s3", promptBytes: 8000, fresh: "idle", recallBytes: 80 },
  ] as never;
  const { data } = await call(base);
  assert.deepEqual(data.costs.promptBytes, [4000, 8000]);
  assert.deepEqual(data.costs.recallBytes, [40, 80]);
});

test("the person's search looks at title and body only", async (t) => {
  const { call, base, save } = setup(t);
  await save("Ships on Fridays", { sessionId: "cafe" });
  await save("The kind of tea");
  for (const [q, found] of [["cell", []], ["cafe", []], ["kind", ["The kind of tea"]], ["fridays ships", ["Ships on Fridays"]]] as const) {
    const { data } = await call(`${base}/items?q=${encodeURIComponent(q)}`);
    assert.deepEqual(data.items.map((item: { title: string }) => item.title), found, q);
    assert.equal(data.total, found.length, q);
  }
});

test("one conversation can be asked for by its session, and says when its text is gone", async (t) => {
  const { call, base, cells, mine, memory, save } = setup(t);
  cells.open(mine.id, "s1", 10);
  cells.open(mine.id, "s2", 20);
  await save("What s1 came to", { key: "episode:s1", tags: ["kind:episode"] });
  const one = async (query: string) => (await call(`${base}/segments?${query}`)).data;
  assert.deepEqual((await one("sessionId=s1")).items.map((item: { sessionId: string }) => item.sessionId), ["s1"]);
  assert.equal((await one("sessionId=s1")).total, 1);
  assert.deepEqual((await one("sessionId=nobody")).items, []);
  assert.equal((await call(`${base}/segments?sessionId=${"x".repeat(201)}`)).status, 400);
  assert.equal((await one("sessionId=s1")).items[0].sourceDeleted, undefined);
  await memory.sourceDeleted(mine, "s1");
  assert.equal((await one("sessionId=s1")).items[0].sourceDeleted, true);
  cells.forget(mine.id, "s2");
  assert.deepEqual((await one("sessionId=s2")).items, []);
});
