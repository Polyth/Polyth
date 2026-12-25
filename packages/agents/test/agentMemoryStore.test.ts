// The adapter over the memory package's real store: what a fake would only repeat.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMemoryStore } from "../../memory/src/store.ts";
import { createLibrarian } from "../src/agentLibrarian.ts";
import { CellStore } from "../src/cellStore.ts";
import { createAgentMemory, eraseAgents, eraseForAccount, recallKey, type AgentMemoryService, type AgentRecordInput } from "../src/agentMemory.ts";
import type { ScheduleTask } from "../src/index.ts";

const SESSION = "11111111-2222-3333-4444-555555555555";
const task = { id: "a1", projectId: "p", ownerUserId: "u" } as unknown as ScheduleTask;
const record = (body: string, over: Partial<AgentRecordInput> = {}): AgentRecordInput =>
  ({ key: "remember:a1:r1", title: body, body, tags: [], lifecycle: "active", sessionId: SESSION, ...over });

function real(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let clock = 1_000;
  const store = createMemoryStore(db, "s", () => clock++);
  const base = { spaceId: "s", projectId: "p", principalId: "u" };
  const scope = { ...base, principalId: "agent:a1", layers: [{ layer: "agent" as const, agentId: "a1" }] };
  const service = { agentAccess: async () => ({ store, scope }) } as unknown as AgentMemoryService;
  const memory = createAgentMemory({ service: () => service, spaceOf: () => ({}) });
  const all = () => store.list(scope, { limit: 100 }).items;
  const named = (title: string) => all().find((item) => item.title === title)!;
  return {
    store, base, scope, memory, all, named,
    forget: (title: string) => { store.forget(scope, { id: named(title).id, projectId: "p", expectedRevision: named(title).revision }); },
    recall: async (words: string, over = {}) => (await memory.recall(task, words, { records: 6, bytes: 2400, ...over }))!.map((item) => item.body),
  };
}

test("what is saved is recalled by its words, once a session, and stays out of the project's memory", async (t) => {
  const { store, base, memory } = real(t);
  await memory.save(task, [record("The deploy runs on Fridays"), record("Ann owns billing")]);
  await memory.save(task, [record("The deploy runs on Fridays")]);
  const found = (await memory.recall(task, "when does the deploy run", { records: 6, bytes: 2400 }))!;
  assert.deepEqual(found.map((item) => item.body), ["The deploy runs on Fridays"]);
  assert.deepEqual(await memory.recall(task, "deploy", { records: 6, bytes: 2400, shown: new Set(found.map(recallKey)) }), []);
  assert.equal(store.list(base).total, 0);
});

test("words the person made it forget come back by no way of writing", async (t) => {
  const { memory, forget, recall } = real(t);
  await memory.save(task, [record("Salary talk with Bob")]);
  await memory.upsert(task, "thread:S:one", record("Renew the domain", { tags: ["kind:thread", "open"] }));
  forget("Salary talk with Bob");
  assert.deepEqual(await memory.save(task, [record("salary  talk with BOB")]), { refused: [0], failed: [] });
  assert.equal(await memory.upsert(task, "thread:S:two", record("Salary talk with Bob")), true);
  assert.equal(await memory.upsert(task, "thread:S:one", record("Salary talk with Bob", { tags: ["kind:thread", "open"] })), true);
  assert.deepEqual(await recall("salary Bob"), []);
  assert.deepEqual(await recall("domain"), ["Renew the domain"]);
});

test("a guess the agent is then told to remember is known; what a person put away stays away", async (t) => {
  const { store, scope, memory, named, recall } = real(t);
  const words = "Deploys happen on Friday";
  await memory.save(task, [record(words, { key: "fact:a1:S:0", lifecycle: "candidate" })]);
  assert.deepEqual(await recall("deploys"), []);
  assert.deepEqual(await memory.save(task, [record(words)]), { refused: [], failed: [] });
  assert.deepEqual(await recall("deploys"), [words]);
  assert.equal(named(words).revision, 2);
  await memory.save(task, [record(words, { key: "fact:a1:S:0", lifecycle: "candidate" })]);
  assert.deepEqual(await recall("deploys"), [words], "a later guess does not undo it");

  store.review(scope, named(words).id, named(words).revision, "archived");
  await memory.save(task, [record(words, { key: "remember:a1:r2" })]);
  assert.deepEqual(await recall("deploys"), []);
});

test("a new session gets every fact, those that bear on it first, but none of a session the project left out", async (t) => {
  const { store, base, memory, recall } = real(t);
  await memory.save(task, [record("The codename is bluebird")]);
  await memory.save(task, Array.from({ length: 7 }, (_, index) => record(`Item ${index}`, { sessionId: "other" })));
  await memory.upsert(task, "episode:other", record("A summary", { tags: ["kind:episode"], sessionId: "other" }));
  assert.deepEqual(await recall("codename", { factChars: 6000 }), ["The codename is bluebird", ...[6, 5, 4, 3, 2, 1, 0].map((index) => `Item ${index}`)]);
  const { settingsRevision } = store.getPolicy(base);
  store.updatePolicy(base, { projectId: "p", expectedSettingsRevision: settingsRevision, patch: { exclusions: { sessions: [SESSION], sources: [], paths: [] } } });
  assert.deepEqual(await recall("codename", { factChars: 6000 }), [6, 5, 4, 3, 2, 1, 0].map((index) => `Item ${index}`));
});

test("a list longer than a recall's few records reaches a new session whole, within the notebook's size", async (t) => {
  const { memory, recall } = real(t);
  const dates = Array.from({ length: 24 }, (_, index) => `Bill ${index}: due on day ${index + 1}, every month, remind three days before`);
  for (let from = 0; from < dates.length; from += 8) await memory.save(task, dates.slice(from, from + 8).map((body) => record(body)));
  await memory.upsert(task, "episode:S", record(`Bills were discussed. ${"x".repeat(1100)}`, { tags: ["kind:episode"] }));
  const all = await recall("bills", { factChars: 6000 });
  assert.deepEqual(all.filter((body) => body.startsWith("Bill ")).sort(), [...dates].sort());
  assert.ok(all.some((body) => body.startsWith("Bills were discussed.")), "facts take no place from a summary");

  const few = await recall("", { factChars: 200 });
  assert.deepEqual(few, dates.slice(-3).reverse(), "whole facts only, the newest");
});

test("the same summary with a repeated keyword makes no new revision", async (t) => {
  const { memory, all } = real(t);
  for (let time = 0; time < 3; time++) {
    await memory.upsert(task, "episode:S", record("Summary", { tags: ["kind:episode"], aliases: ["dns", " dns ", "x".repeat(100)] }));
  }
  assert.deepEqual(all().map((item) => item.revision), [1]);
});

test("a record is found and fetched by the short id it is shown with, in the agent's layer only", async (t) => {
  const { store, base, memory } = real(t);
  await memory.save(task, [record("The deploy runs on Fridays")]);
  const [found] = (await memory.find(task, "deploy", 8))!;
  assert.ok(found!.handle!.length < found!.id.length);
  assert.equal((await memory.get(task, found!.handle!))!.id, found!.id);
  store.create(base, {
    projectId: "p", title: "The deploy of the project", body: "The deploy of the project", category: "observation", evidence: "inferred",
    tags: [], sources: [], lifecycle: "active", idempotencyKey: "k", requestFingerprint: "f",
  });
  const other = store.list(base, { limit: 10 }).items[0]!;
  assert.equal(await memory.get(task, other.id), undefined);
  assert.deepEqual((await memory.find(task, "deploy", 8))!.map((item) => item.id), [found!.id]);
});

/** Two agents' layers over one real store, with erasing that can be made to fail. */
function erasable(t: TestContext) {
  const db = new DatabaseSync(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "agent-erase-"));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = createMemoryStore(db, "s");
  const scopeOf = (agentId: string) => ({ spaceId: "s", projectId: "p", principalId: `agent:${agentId}`, layers: [{ layer: "agent" as const, agentId }] });
  const state = { down: false };
  const service = {
    agentAccess: async (_space: unknown, _project: string, agentId: string) => ({ store, scope: scopeOf(agentId) }),
    eraseAgent: async (_space: unknown, _project: string, agentId: string) => {
      if (state.down) throw Object.assign(new Error("secret words"), { code: "unavailable" });
      return store.purgeAgent(scopeOf(agentId), agentId);
    },
  } as unknown as AgentMemoryService;
  /** A new one is what a restart leaves: nothing but the file. */
  const start = () => createAgentMemory({ service: () => service, spaceOf: () => ({}), erasures: () => join(dir, "erase.json") });
  const agent = (id: string, ownerUserId = "u") => ({ ...task, id, ownerUserId, spaceId: "s" }) as ScheduleTask;
  const owners = () => store.agentUpkeepOwners().sort();
  return { state, start, agent, owners };
}

test("removing agents erases their layers and cells and nobody else's, and they write no more", async (t) => {
  const { start, agent, owners } = erasable(t);
  const memory = start();
  for (const id of ["a1", "a2", "a3"]) await memory.save(agent(id), [record(`Note of ${id}`, { key: `k:${id}` })]);
  const cells: string[] = [];
  await eraseAgents([agent("a1"), agent("a2")], memory, (gone) => cells.push(gone.id));
  assert.deepEqual(cells, ["a1", "a2"]);
  assert.deepEqual(owners(), ["a3"]);
  assert.equal(await memory.save(agent("a1"), [record("A late report")]), undefined);
  assert.equal(await memory.upsert(agent("a1"), "episode:x", record("A late summary")), undefined);
  assert.equal(await memory.find(agent("a1"), "note", 8), undefined);
  assert.equal(await memory.get(agent("a1"), "any"), undefined);
  assert.deepEqual(owners(), ["a3"]);
});

test("an erase that fails is kept without any words and done after a restart", async (t) => {
  const { state, start, agent, owners } = erasable(t);
  await start().save(agent("a1"), [record("Private words")]);
  state.down = true;
  const lines: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args); };
  try {
    await assert.rejects(eraseAgents([agent("a1")], start(), () => {}));
    await start().retryErases(["s"]);
  } finally { console.warn = warn; }
  assert.deepEqual(owners(), ["a1"]);
  assert.ok(!JSON.stringify(lines).includes("words"));
  state.down = false;
  await start().retryErases(["s"]);
  assert.deepEqual(owners(), []);
});

test("summaries brought back after a forget are not locked, and can be folded again", async (t) => {
  const { store, scope, memory, all } = real(t);
  const sessions = ["s1", "s2", "s3"];
  for (const sessionId of sessions) {
    await memory.upsert(task, `episode:${sessionId}`, { title: sessionId, body: `Note of ${sessionId}`, tags: ["kind:episode"], lifecycle: "active", sessionId });
  }
  assert.ok(await memory.writeMonth(task, "month:2026-01", { month: "2026-01", body: "The month", aliases: [], sessionIds: sessions }));
  for (const item of (await memory.episodes(task))!) assert.ok(await memory.retire(task, item.id, item.revision));
  assert.deepEqual(await memory.episodes(task), []);
  // No rebuild follows: the model failed.
  const gone = (await memory.forgetCell(task, "s1"))!;
  assert.deepEqual(gone.rebuild.map((group) => group.items.map((item) => item.sessionId).sort()), [["s2", "s3"]]);
  const back = all().filter((item) => item.lifecycle === "active").map((item) => store.get(scope, item.id)!);
  assert.deepEqual(back.map((item) => [item.title, item.userLocked]).sort(), [["s2", false], ["s3", false]]);
  assert.deepEqual((await memory.episodes(task))!.map((item) => item.sessionId).sort(), ["s2", "s3"]);
});

test("nothing is written, folded or marked for an erased agent, one erased meanwhile included", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const store = createMemoryStore(db, "s");
  const scope = { spaceId: "s", projectId: "p", principalId: "agent:a1", layers: [{ layer: "agent" as const, agentId: "a1" }] };
  let held: Promise<void> | undefined;
  const service = {
    agentAccess: async () => { await held; return { store, scope }; },
    eraseAgent: async () => 0,
  } as unknown as AgentMemoryService;
  const memory = createAgentMemory({ service: () => service, spaceOf: () => ({}) });
  await memory.upsert(task, "episode:s1", { title: "s1", body: "Note", tags: ["kind:episode"], lifecycle: "active", sessionId: "s1" });
  const before = store.list(scope, {}).items.map((item) => [item.id, item.revision, item.lifecycle]);
  const [only] = store.list(scope, {}).items;
  let release!: () => void;
  held = new Promise<void>((resolve) => { release = resolve; });
  const writes = [
    memory.writeMonth(task, "month:2026-01", { month: "2026-01", body: "The month", aliases: [], sessionIds: ["s1"] }),
    memory.retire(task, only!.id, only!.revision),
    memory.sourceDeleted(task, "s1"),
    memory.forgetCell(task, "s1"),
  ];
  await memory.erase({ ...task, spaceId: "s" } as ScheduleTask);
  release();
  await Promise.all(writes);
  assert.deepEqual(store.list(scope, {}).items.map((item) => [item.id, item.revision, item.lifecycle]), before);
});

// ── what forgetting and account removal leave behind ──

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 1);
const ran = (sessionId: string, input: string, startedAt: number) =>
  ({ runId: `r-${sessionId}-${startedAt}`, sessionId, startedAt, finishedAt: startedAt + 1000, status: "ok", trigger: "manual", input, headline: input }) as any;

/** The librarian and adapter over the real stores; `restart` gives both anew. */
function lived(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-memory-lived-"));
  const file = join(dir, "runs.sqlite");
  const db = new DatabaseSync(":memory:");
  const cells = new CellStore(file);
  t.after(() => { cells.release(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  let clock = 1_000;
  const store = createMemoryStore(db, "s", () => clock++);
  const scope = { spaceId: "s", projectId: "p", principalId: "agent:a1", layers: [{ layer: "agent" as const, agentId: "a1" }] };
  const state = { failForget: false, failAfter: Infinity, now: NOW };
  const wrapped = new Proxy(store, { get: (s, k) => (k !== "forget" ? (s as any)[k]
    : (...args: [any, any]) => (state.failForget || state.failAfter-- <= 0 ? { status: "conflict" } : s.forget(...args))) });
  const service = {
    agentAccess: async () => ({ store: wrapped, scope }),
    eraseAgent: async () => store.purgeAgent({ ...scope, principalId: "system" }, "a1"),
  } as unknown as AgentMemoryService;
  const runs = [ran("s1", "my salary is 5000 zorblat", NOW - 3 * DAY)];
  const agent = (over: Partial<ScheduleTask> = {}) =>
    ({ id: "a1", spaceId: "s", projectId: "p", ownerUserId: "u", target: { mode: "new-session-per-run" }, history: runs, ...over }) as unknown as ScheduleTask;
  const restart = () => {
    const memory = createAgentMemory({ service: () => service, spaceOf: () => ({}), erasures: () => join(dir, "erase.json"), now: () => state.now });
    const librarian = createLibrarian({
      cells, memory,
      runsOf: (task, sessionId) => ({ runs: (task.history ?? []).filter((run) => run.sessionId === sessionId), whole: true }),
      archived: () => [], complete: async () => undefined, now: () => state.now,
    });
    return { memory, librarian };
  };
  const bodies = () => store.list(scope, { limit: 100 }).items.filter((item) => item.lifecycle === "active")
    .map((item) => store.get(scope, item.id)!.body);
  return { store, scope, cells, state, runs, agent, restart, bodies };
}

test("memory erased with its owner's account stays erased after a restart, until the agent has another owner", async (t) => {
  const { store, scope, cells, state, runs, agent, restart, bodies } = lived(t);
  const first = restart();
  await first.librarian.tick([agent()]);
  assert.ok(bodies().length > 0);
  await eraseForAccount([agent()], first.memory, (task) => first.librarian.agentRemoved(task.id));
  assert.equal(store.list(scope, {}).total, 0);

  const { memory, librarian } = restart();
  await librarian.tick([agent()]);
  librarian.runStarted(agent(), "s2", NOW);
  assert.equal(memory.serves(agent()), false);
  assert.equal(librarian.eligible(agent()), true, "still an agent that would keep cells");
  assert.equal(await memory.save(agent(), [record("new words")]), undefined);
  assert.equal(await memory.recall(agent(), "zorblat", { records: 6, bytes: 2400 }), undefined);
  assert.equal(await librarian.handover(agent(), "s9"), undefined);
  assert.equal(cells.sessionIds("a1")!.size, 0);
  assert.equal(store.list(scope, {}).total, 0);

  // Another owner: memory works anew, with nothing from before the removal.
  state.now = NOW + 2 * DAY;
  runs.push(ran("s3", "water the plants quokka", NOW + DAY));
  const next = agent({ ownerUserId: "u2" });
  const after = restart();
  await after.librarian.tick([next]);
  assert.equal(after.memory.serves(next), true);
  assert.deepEqual([...cells.sessionIds("a1")!], ["s3"]);
  assert.ok(bodies().some((body) => body.includes("quokka")));
  assert.ok(!bodies().some((body) => body.includes("zorblat")));

  after.memory.dropMark(agent());
  assert.equal(restart().memory.serves(agent()), true);
});

test("another owner gets memory in the same process too", async (t) => {
  const { runs, agent, restart, bodies, state } = lived(t);
  const { memory, librarian } = restart();
  await librarian.tick([agent()]);
  await eraseForAccount([agent()], memory, (task) => librarian.agentRemoved(task.id, task.ownerUserId));
  state.now = NOW + 2 * DAY;
  runs.push(ran("s3", "water the plants quokka", NOW + DAY));
  await librarian.tick([agent({ ownerUserId: "u2" })]);
  assert.ok(bodies().some((body) => body.includes("quokka")));
  assert.ok(!bodies().some((body) => body.includes("zorblat")));
});

test("a forget that did not finish is left out of recall and finished by a later tick, restart included", async (t) => {
  const { cells, state, agent, restart, bodies } = lived(t);
  const first = restart();
  await first.librarian.tick([agent()]);
  state.failForget = true;
  assert.equal(await first.librarian.forget(agent(), "s1"), "failed");
  assert.ok(bodies().length > 0);
  assert.deepEqual(await first.memory.recall(agent(), "zorblat", { records: 6, bytes: 2400, forgotten: cells.forgottenIds("a1") }), []);
  assert.deepEqual(await first.memory.recall(agent(), "zorblat", { records: 6, bytes: 2400, factChars: 6000, forgotten: cells.forgottenIds("a1") }), []);

  const { librarian } = restart();
  await librarian.tick([agent()]);
  assert.ok(bodies().length > 0, "still cannot be forgotten");
  state.failForget = false;
  await librarian.tick([agent()]);
  assert.deepEqual(bodies(), []);
  assert.deepEqual(cells.unfinished("a1"), []);
});

/** Two summaries of January, folded into its month. */
async function folded(t: TestContext) {
  const rig = lived(t);
  const { memory, librarian } = rig.restart();
  const task = rig.agent({ history: [] });
  for (const id of ["s1", "s2"]) {
    rig.cells.open("a1", id, NOW - 90 * DAY);
    await memory.upsert(task, `episode:${id}`, { title: `about ${id}`, body: `about ${id} wombat`, tags: ["kind:episode"], lifecycle: "active", sessionId: id });
  }
  assert.ok(await memory.writeMonth(task, "month:2026-01", { month: "2026-01", body: "Month with wombat", aliases: [], sessionIds: ["s1", "s2"] }));
  for (const item of (await memory.episodes(task))!) await memory.retire(task, item.id, item.revision);
  const month = () => rig.store.list(rig.scope, { q: "kind:summary" }).items.find((item) => item.lifecycle === "active");
  return { ...rig, memory, librarian, task, month };
}

test("forgetting a conversation does not bring back a month the person had forgotten", async (t) => {
  const { store, scope, memory, librarian, task, month, bodies } = await folded(t);
  store.forget(scope, { id: month()!.id, projectId: "p", expectedRevision: month()!.revision });
  assert.deepEqual((await memory.forgetCell(task, "s1"))!.rebuild, []);
  assert.deepEqual(await librarian.forget(task, "s1"), { records: 0 });
  assert.deepEqual(bodies(), []);
});

test("a retry of an unfinished forget still brings back the other summaries of its month", async (t) => {
  const { state, cells, librarian, task, restart, bodies } = await folded(t);
  // The month goes, then the conversation's own record cannot.
  state.failAfter = 1;
  assert.equal(await librarian.forget(task, "s1"), "failed");
  state.failAfter = Infinity;
  await restart().librarian.tick([task]);
  assert.deepEqual(bodies(), ["about s2 wombat"]);
  assert.deepEqual(cells.unfinished("a1"), []);
});

test("a folded conversation that goes on keeps its new words, once, and they can be folded later", async (t) => {
  const { memory, task, bodies, month } = await folded(t);
  const more = (body: string) => ({ title: body, body, tags: ["kind:episode"], lifecycle: "active" as const, sessionId: "s1" });
  assert.equal(await memory.upsert(task, "episode:s1", more("about s1 wombat")), true);
  assert.deepEqual(bodies(), ["Month with wombat"], "the same words make nothing new");
  assert.equal(await memory.upsert(task, "episode:s1", more("Restored chat: decided quokka")), true);
  assert.equal(await memory.upsert(task, "episode:s1", more("Restored chat: decided quokka twice")), true);
  assert.deepEqual(bodies().sort(), ["Month with wombat", "Restored chat: decided quokka twice"]);
  const [episode] = (await memory.episodes(task))!;
  assert.equal(episode!.after, 1, "the month written before it does not stand for it");
  assert.ok(month());
  assert.ok(await memory.writeMonth(task, "month:2026-01:2", { month: "2026-01", body: "Later month", aliases: [], sessionIds: ["s1"] }));
  await memory.retire(task, episode!.id, episode!.revision);
  assert.deepEqual(bodies().sort(), ["Later month", "Month with wombat"]);
});

test("the librarian does not retire the new summary of a folded conversation", async (t) => {
  const { memory, librarian, task, bodies } = await folded(t);
  await memory.upsert(task, "episode:s1", { title: "n", body: "decided quokka", tags: ["kind:episode"], lifecycle: "active", sessionId: "s1" });
  await librarian.tick([task]);
  assert.ok(bodies().includes("decided quokka"));
});

test("a summary the person edited does not keep its deleted conversation from being archived", async (t) => {
  const { store, scope, restart, agent } = lived(t);
  const { memory } = restart();
  for (const key of ["episode:s1", "episode:s1:again"]) {
    await memory.upsert(agent(), key, { title: key, body: key, tags: ["kind:episode"], lifecycle: "active", sessionId: "s1" });
  }
  const items = () => store.list(scope, {}).items;
  const [first] = items();
  store.update(scope, { id: first!.id, projectId: "p", expectedRevision: first!.revision, patch: { body: "edited by me" } }, "user");
  assert.equal(await memory.sourceDeleted(agent(), "s1"), true);
  assert.equal(store.get(scope, first!.id)!.body, "edited by me");
  assert.ok(!items().find((item) => item.id === first!.id)!.tags.includes("source-deleted"));
  assert.ok(items().find((item) => item.id !== first!.id)!.tags.includes("source-deleted"));
});
