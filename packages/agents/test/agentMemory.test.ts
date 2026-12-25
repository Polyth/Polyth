import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentMemory, recallKey, type AgentMemoryService, type AgentRecordInput } from "../src/agentMemory.ts";
import type { ScheduleTask } from "../src/index.ts";

const agent = (over: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "a1", projectId: "p", spaceId: "s", ownerUserId: "u1", prompt: "Watch.", target: { mode: "new-session-per-run" }, ...over,
} as ScheduleTask);
const fact = (body: string, over: Partial<AgentRecordInput> = {}): AgentRecordInput =>
  ({ key: "remember:a1:r1", title: body, body, tags: [], lifecycle: "active", ...over });

/** The memory service over a list, recording what it is asked. */
function memory(over: { mode?: "auto" | "read-only" | "off"; broken?: Error; forgotten?: string[] } = {}) {
  const rows: any[] = [];
  const asked: unknown[][] = [];
  const creates: { input: any; options: any }[] = [];
  const updates: any[] = [];
  const state = { mode: over.mode ?? "auto", broken: over.broken };
  const store = {
    getPolicy: () => ({ mode: state.mode }),
    list: (_scope: unknown, { q }: { q?: string }) => ({ items: rows.filter((row) => !q || row.tags.some((tag: string) => tag.includes(q))) }),
    search: (_scope: unknown, { limit, accept }: any) => ({ items: rows.filter((row) => row.lifecycle === "active" && (accept?.(row) ?? true)).slice(0, limit) }),
    get: (_scope: unknown, id: string) => rows.find((row) => row.id === id),
    create(_scope: unknown, input: any, options: any) {
      if (state.broken) throw state.broken;
      creates.push({ input, options });
      if (over.forgotten?.includes(input.body)) return { status: "denied", message: "forgotten" };
      rows.push({ id: `m${rows.length + 1}`, revision: 1, updatedAt: rows.length, ...input });
      return { status: "committed" };
    },
    update(_scope: unknown, input: any, actor: string) {
      updates.push({ ...input, actor });
      const row = rows.find((item) => item.id === input.id);
      Object.assign(row, input.patch, { revision: row.revision + 1 });
      return { status: "committed" };
    },
  };
  const service = {
    async agentAccess(...args: unknown[]) { asked.push(args); return { store, scope: { projectId: "p" } }; },
  } as unknown as AgentMemoryService;
  return { rows, asked, creates, updates, state, agentMemory: createAgentMemory({ service: () => service, spaceOf: (task) => task.spaceId && { spaceId: task.spaceId } }) };
}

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
  assert.equal(await agentMemory.recall(agent(), "  ", { records: 6, bytes: 1200 }), undefined);
});

test("recall leaves out candidates and the session the handover tells of, but not its facts", async () => {
  const { agentMemory } = memory();
  await agentMemory.save(agent(), [fact("Doubtful", { lifecycle: "candidate" }), fact("Said there", { sessionId: "ses1" })]);
  await agentMemory.upsert(agent(), "episode:ses1", { title: "S", body: "Summary", tags: ["kind:episode"], lifecycle: "active", sessionId: "ses1" });
  await agentMemory.upsert(agent(), "thread:ses2:0", { title: "T", body: "Answered", tags: ["kind:thread", "closed"], lifecycle: "active", sessionId: "ses2" });
  const found = (await agentMemory.recall(agent(), "x", { records: 6, bytes: 2400, exceptSessionId: "ses1" }))!;
  assert.deepEqual(found.map((item) => [item.body, item.kind, item.closed]), [["Said there", "fact", undefined], ["Answered", "thread", true]]);
});
