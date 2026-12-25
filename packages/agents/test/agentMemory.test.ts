import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentMemory, recallKey, type AgentRecordInput } from "../src/agentMemory.ts";
import { fakeMemory as memory } from "./fakeMemory.ts";
import { createScheduleService, type ScheduleServiceOptions, type ScheduleTask } from "../src/index.ts";

const agent = (over: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "a1", projectId: "p", spaceId: "s", ownerUserId: "u1", prompt: "Watch.", target: { mode: "new-session-per-run" }, ...over,
} as ScheduleTask);
const fact = (body: string, over: Partial<AgentRecordInput> = {}): AgentRecordInput =>
  ({ key: "remember:a1:r1", title: body, body, tags: [], lifecycle: "active", ...over });

const quietly = async (run: (lines: unknown[][]) => Promise<void>): Promise<void> => {
  const lines: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { lines.push(args); };
  try { await run(lines); } finally { console.warn = warn; }
};

test("an agent several people see, or one outside a Space, never reaches memory", async () => {
  const { agentMemory, asked } = memory();
  for (const task of [agent({ ownerUserId: undefined }), agent({ source: "loop-file" } as Partial<ScheduleTask>), agent({ spaceId: undefined }), agent({ projectId: "" })]) {
    assert.equal(await agentMemory.save(task, [fact("x")]), undefined);
    assert.equal(await agentMemory.upsert(task, "k", fact("x")), undefined);
    assert.equal(await agentMemory.recall(task, "x", { records: 6, bytes: 2400 }), undefined);
  }
  assert.deepEqual(asked, []);
});

test("without the memory package, or with memory turned off, callers are told so", async () => {
  const none = createAgentMemory({ service: () => undefined, spaceOf: () => ({}) });
  assert.equal(none.serves(agent()), false);
  assert.equal(await none.save(agent(), [fact("x")]), undefined);
  assert.equal(await none.recall(agent(), "x", { records: 6, bytes: 2400 }), undefined);

  const { agentMemory, state, creates } = memory();
  assert.deepEqual(await agentMemory.save(agent(), [fact("one")]), { refused: [], failed: [] });
  state.mode = "off";
  assert.equal(await agentMemory.save(agent(), [fact("two")]), undefined);
  assert.equal(await agentMemory.upsert(agent(), "k", fact("two")), undefined);
  assert.equal(await agentMemory.recall(agent(), "one", { records: 6, bytes: 2400 }), undefined);
  state.mode = "read-only";
  assert.equal(await agentMemory.save(agent(), [fact("two")]), undefined, "a read-only memory takes nothing from an agent");
  assert.equal((await agentMemory.recall(agent(), "one", { records: 6, bytes: 2400 }))?.length, 1);
  assert.equal(creates.length, 1);
});

test("a record goes into the agent's own layer, signed by it, with no secret in it", async () => {
  const { agentMemory, asked, creates } = memory();
  await agentMemory.save(agent(), [fact("Log in with password=hunter2 on staging", { sessionId: "ses1" })]);
  assert.deepEqual(asked, [[{ spaceId: "s" }, "p", "a1"]]);
  const { input, options } = creates[0]!;
  assert.deepEqual(options, { placement: { layer: "agent", agentId: "a1" }, authoredBy: { kind: "agent", agentId: "a1", sessionId: "ses1" } });
  assert.deepEqual(input.sources, [{ kind: "session", sessionId: "ses1" }]);
  assert.deepEqual(input.tags, ["cell:ses1"]);
  assert.ok(!JSON.stringify(input).includes("hunter2"));
  assert.ok(input.body.includes("staging"));
});

test("a store that fails loses no line silently and tells the log nothing of it", async () => {
  await quietly(async (lines) => {
    const { agentMemory } = memory({ broken: new Error("could not write: my private words") });
    assert.deepEqual(await agentMemory.save(agent(), [fact("my private words"), fact("more")]), { refused: [], failed: [0, 1] });
    assert.equal(await agentMemory.upsert(agent(), "k", fact("my private words")), false);
    assert.equal(lines.length, 1);
    assert.ok(!JSON.stringify(lines).includes("private"));
  });
});

test("what the person made it forget is refused, not failed", async () => {
  const { agentMemory } = memory({ forgotten: ["old"] });
  assert.deepEqual(await agentMemory.save(agent(), [fact("new"), fact("old")]), { refused: [1], failed: [] });
});

test("upsert writes once, rewrites changed words, and leaves the person's decisions alone", async () => {
  const { agentMemory, rows, creates, updates } = memory();
  const summary = (body: string) => ({ title: body, body, tags: ["kind:episode"], lifecycle: "active" as const, sessionId: "ses1" });
  assert.equal(await agentMemory.upsert(agent(), "episode:ses1", summary("First")), true);
  assert.equal(await agentMemory.upsert(agent(), "episode:ses1", summary("First")), true);
  assert.equal(updates.length, 0, "the same words make no new revision");
  assert.equal(await agentMemory.upsert(agent(), "episode:ses1", summary("Better")), true);
  assert.equal(creates.length, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].actor, "agent");
  assert.equal(updates[0].expectedRevision, 1);
  assert.deepEqual(rows[0].tags, ["kind:episode", "key:episode:ses1", "cell:ses1"]);
  await agentMemory.upsert(agent(), "episode:ses1:9", summary("A part"));
  assert.equal(rows.length, 2, "a longer key is another record");

  rows[0].userLocked = true;
  assert.equal(await agentMemory.upsert(agent(), "episode:ses1", summary("Mine again")), true);
  rows[0].userLocked = false;
  for (const lifecycle of ["forgotten", "archived"]) {
    rows[0].lifecycle = lifecycle;
    assert.equal(await agentMemory.upsert(agent(), "episode:ses1", summary("In other words")), true);
  }
  assert.equal(rows[0].body, "Better");
  assert.equal(rows.length, 2);
});

test("recall keeps to its records and bytes, and to what the session has not seen", async () => {
  const { agentMemory, rows } = memory();
  await agentMemory.save(agent(), Array.from({ length: 9 }, (_, index) => fact(`Факт ${index} ${"я".repeat(200)}`)));
  const first = (await agentMemory.recall(agent(), "факт", { records: 6, bytes: 2400 }))!;
  assert.ok(first.length <= 6);
  assert.ok(first.reduce((sum, item) => sum + Buffer.byteLength(item.body), 0) <= 2400);
  assert.ok(first.every((item) => !item.body.includes("\ufffd")));

  const shown = new Set(first.map(recallKey));
  const next = (await agentMemory.recall(agent(), "факт", { records: 6, bytes: 1200, shown }))!;
  assert.ok(next.length > 0 && next.every((item) => !shown.has(recallKey(item))));
  rows[0].revision = 2;
  assert.ok((await agentMemory.recall(agent(), "факт", { records: 6, bytes: 1200, shown }))!.some((item) => item.id === "m1"), "an edited record is shown again");
  assert.deepEqual(await agentMemory.recall(agent(), "  ", { records: 6, bytes: 1200 }), [], "no words, nothing to look for");
});

test("recall leaves out candidates and the session the handover tells of, but not its facts", async () => {
  const { agentMemory } = memory();
  await agentMemory.save(agent(), [fact("Doubtful", { lifecycle: "candidate" }), fact("Said there", { sessionId: "ses1" })]);
  await agentMemory.upsert(agent(), "episode:ses1", { title: "S", body: "Summary", tags: ["kind:episode"], lifecycle: "active", sessionId: "ses1" });
  await agentMemory.upsert(agent(), "thread:ses2:0", { title: "T", body: "Answered", tags: ["kind:thread", "closed"], lifecycle: "active", sessionId: "ses2" });
  const found = (await agentMemory.recall(agent(), "x", { records: 6, bytes: 2400, toldOf: ["ses1"] }))!;
  assert.deepEqual(found.map((item) => [item.body, item.kind, item.closed]), [["Said there", "fact", undefined], ["Answered", "thread", true]]);
});

test("a new session gets the agent's facts without words to search by; a session is not told what it said itself", async () => {
  const { agentMemory } = memory();
  await agentMemory.save(agent(), [fact("Last seen id is 41", { sessionId: "ses1" }), fact("Doubtful", { lifecycle: "candidate" })]);
  await agentMemory.upsert(agent(), "episode:ses1", { title: "S", body: "Summary", tags: ["kind:episode"], lifecycle: "active", sessionId: "ses1" });
  const bodies = async (intent: string, over = {}) => (await agentMemory.recall(agent(), intent, { records: 6, bytes: 2400, ...over }))!.map((item) => item.body);
  assert.deepEqual(await bodies("", { factChars: 6000 }), ["Last seen id is 41"], "facts alone, and only active ones");
  assert.deepEqual(await bodies("seen", { factChars: 6000 }), ["Last seen id is 41", "Summary"], "nothing twice");
  assert.deepEqual(await bodies("seen", { sessionId: "ses1" }), []);
});

/** An agent whose one run ends with `summary`, over a document on disk. */
function scheduler(t: TestContext, memory: ScheduleServiceOptions["memory"], over: { file?: string; ownerUserId?: string } = {}) {
  let file = over.file;
  if (!file) {
    const dir = mkdtempSync(join(tmpdir(), "polyth-agent-memory-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    file = join(dir, "schedule.json");
  }
  const said = { summary: "" };
  const service = createScheduleService({
    file, now: () => 1_000, ...(memory ? { memory } : {}),
    runner: { run: async () => ({ sessionId: "ses1", markerSeq: 1 }), settle: async () => ({ status: "ok", summary: said.summary }) },
  });
  t.after(() => service.stop());
  const ends = async (summary: string): Promise<ScheduleTask> => {
    said.summary = summary;
    const task = service.list()[0] ?? service.create({ projectId: "p", prompt: "Watch.", cadence: { kind: "every", everyMinutes: 60 }, ownerUserId: "ownerUserId" in over ? over.ownerUserId : "u1" });
    service.start();
    await service.runNow(task.id);
    await settled();
    return service.get(task.id)!;
  };
  return { file, service, ends };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 30));
const THREE = "Done.\n\nRemember: likes tea\nRemember: train at nine\nRemember: old address\nReport: update — Done";

test("Remember lines become records, and the notebook stays as it was", async (t) => {
  const saved: AgentRecordInput[] = [];
  const { ends } = scheduler(t, { serves: () => true, save: async (_task, records) => { saved.push(...records); return { refused: [], failed: [] }; } });
  const task = await ends(THREE);
  const run = task.history![0]!;
  assert.deepEqual(saved.map((record) => [record.body, record.lifecycle, record.key, record.sessionId]),
    ["likes tea", "train at nine", "old address"].map((body) => [body, "active", `remember:${task.id}:${run.runId}`, "ses1"]));
  assert.equal(task.notebook, undefined);
  assert.equal(task.notebookRev, undefined);
  assert.deepEqual(run.remembered, ["likes tea", "train at nine", "old address"]);
  assert.equal(run.remembering, undefined);
});

test("a line the memory could not take goes into the notebook; one the person forgot goes nowhere", async (t) => {
  const { ends } = scheduler(t, { serves: () => true, save: async () => ({ refused: [2], failed: [1] }) });
  const task = await ends(THREE);
  assert.match(task.notebook!, /train at nine/);
  assert.doesNotMatch(task.notebook!, /tea|address/);
  assert.deepEqual(task.history![0]!.remembered, ["likes tea", "train at nine"]);
});

test("memory turned off, broken or not serving the agent: every line goes into the notebook", async (t) => {
  for (const memory of [
    { serves: () => true, save: async () => undefined },
    { serves: () => true, save: async () => { throw new Error("no"); } },
    { serves: () => false, save: async () => assert.fail("not this agent's") },
    undefined,
  ]) {
    const task = await scheduler(t, memory).ends(THREE);
    for (const words of ["likes tea", "train at nine", "old address"]) assert.ok(task.notebook?.includes(words));
    assert.equal(task.notebookRev, 1);
    assert.equal(task.history![0]!.remembering, undefined);
  }
});

test("notes on their way when Polyth stops are kept after the restart", async (t) => {
  const first = scheduler(t, { serves: () => true, save: () => new Promise(() => {}) });
  const task = await first.ends(THREE);
  assert.equal(task.history![0]!.remembering?.length, 3);
  first.service.stop();
  const saved: string[] = [];
  const second = scheduler(t, { serves: () => true, save: async (_task, records) => { saved.push(...records.map((record) => record.body)); return { refused: [], failed: [] }; } }, { file: first.file });
  second.service.start();
  await settled();
  assert.deepEqual(saved, ["likes tea", "train at nine", "old address"]);
  assert.equal(second.service.get(task.id)!.history![0]!.remembering, undefined);
});

test("find and get answer with the agent's own active records only", async () => {
  const { agentMemory, asked, rows } = memory();
  await agentMemory.save(agent(), Array.from({ length: 10 }, (_, index) => fact(`Fact ${index}`, { sessionId: "ses1", tags: ["kind:episode"] })));
  rows[0].lifecycle = "candidate";
  rows[1].lifecycle = "forgotten";
  asked.length = 0;
  const found = (await agentMemory.find(agent(), "fact", 50))!;
  assert.equal(found.length, 8);
  assert.deepEqual(asked, [[{ spaceId: "s" }, "p", "a1"]]);
  assert.ok(found.every((item) => item.id !== "m1" && item.id !== "m2" && item.handle === item.id && item.kind === "episode"));
  assert.deepEqual(await agentMemory.find(agent(), "  ", 8), []);
  assert.deepEqual((await agentMemory.get(agent(), "m3"))!.tags, ["kind:episode", "cell:ses1"]);
  for (const id of ["m1", "m2", "nothing"]) assert.equal(await agentMemory.get(agent(), id), undefined);
  asked.length = 0;
  const shared = agent({ ownerUserId: undefined });
  assert.equal(await agentMemory.find(shared, "fact", 8), undefined);
  assert.equal(await agentMemory.get(shared, "m3"), undefined);
  assert.deepEqual(asked, []);
});
