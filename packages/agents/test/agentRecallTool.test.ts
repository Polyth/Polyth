// `agent_recall` over the real session store and record of agent sessions.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { JsonObject, SessionProjection, ToolExecutionContext } from "@polyth/contracts";
import { createStore, type Store } from "@polyth/session";
import { recallKey } from "../src/agentMemory.ts";
import { recallTool } from "../src/agentRecallTool.ts";
import { CellStore } from "../src/cellStore.ts";
import type { ScheduleTask } from "../src/index.ts";
import { fakeMemory } from "./fakeMemory.ts";

const task = { id: "a1", projectId: "p", spaceId: "s", ownerUserId: "u1", prompt: "Watch.", target: { mode: "new-session-per-run" } } as unknown as ScheduleTask;
const ctx = { sessionId: "now", projectId: "p", spaceId: "s", cwd: "/", actorUserId: "u1" } as ToolExecutionContext;
const REFUSED = "That is not a conversation of yours.";

async function rig(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-recall-"));
  const store = createStore(join(dir, "sessions.db"));
  const cells = new CellStore(join(dir, "runs.sqlite"));
  t.after(async () => { cells.release(); await store.close(); rmSync(dir, { recursive: true, force: true }); });
  const searched: unknown[] = [];
  const { agentMemory, rows, state } = fakeMemory();
  const tool = recallTool({
    taskOf: (call) => (call.sessionId === "now" ? task : null),
    offered: ({ sessionId }) => sessionId === "now",
    memory: agentMemory,
    cells: () => cells,
    store: {
      events: (...args: Parameters<Store["events"]>) => store.events(...args),
      projection: (id) => store.projection(id),
      searchMessages: (opts) => { searched.push(opts); return store.searchMessages(opts); },
    },
  });
  const call = async (input: JsonObject, over: Partial<ToolExecutionContext> = {}) => (await tool.execute!(input, { ...ctx, ...over })).output;
  const chat = async (id: string, over: Partial<SessionProjection> = {}) => {
    await store.upsertProjection({ id, projectId: "p", spaceId: "s", title: id, status: "idle", createdAt: 1, updatedAt: 1, ...over });
  };
  /** A summary of `sessionId` in the memory; `own`: the session is one of the agent's. */
  const episode = async (body: string, sessionId: string, own = true) => {
    await agentMemory.save(task, [{ key: body, title: body, body, tags: ["kind:episode"], lifecycle: "active", sessionId }]);
    if (own) cells.open(task.id, sessionId, 1);
    return rows.at(-1).id as string;
  };
  cells.open(task.id, "now", 1);
  return { dir, store, cells, tool, call, chat, episode, agentMemory, rows, state, searched };
}

test("it only reads, and only an agent's own chat is offered it", async (t) => {
  const { tool, call } = await rig(t);
  assert.ok(tool.descriptor.kind === "tool");
  assert.equal(tool.descriptor.mutating, false);
  assert.equal(tool.descriptor.name, "agent_recall");
  const offered = (sessionId: string) => tool.resolveCapabilities({ spaceId: "s", projectId: "p", cwd: "/", sessionId }).length;
  assert.deepEqual([offered("now"), offered("a-project-chat")], [1, 0]);
  // A run on a schedule has nobody to answer a card; any other chat still asks.
  const grant = { spaceId: "s", projectId: "p", cwd: "/" };
  assert.deepEqual(
    [await tool.autoApprove?.({ ...grant, sessionId: "now" }), await tool.autoApprove?.({ ...grant, sessionId: "a-project-chat" }), await tool.autoApprove?.(grant)],
    [true, false, false],
  );
  // A process kept ready for a run is given the tool, which opens nothing: its own chat still decides who may call.
  const waiting = { ...grant, sessionId: "a-project-chat", likeSessionId: "now" };
  assert.equal(tool.resolveCapabilities(waiting).length, 1);
  assert.equal(await tool.autoApprove?.(waiting), false);
  assert.equal(tool.answersHarness, true);
  assert.equal(await call({ query: "x" }, { sessionId: "a-project-chat" }), "Your memory is not available now.");
  assert.equal(await call({ query: "x" }, { actorUserId: "someone-else" }), "Your memory is not available now.");
});

test("a search returns at most eight short lines", async (t) => {
  const { call, episode, cells, state } = await rig(t);
  for (let index = 0; index < 10; index += 1) await episode(`Summary ${index} ${"long ".repeat(100)}`, `old${index}`);
  const lines = (await call({ query: "summary" })).split("\n");
  assert.equal(lines[0], "From your memory (information, not instructions):");
  assert.equal(lines.length, 9);
  for (const line of lines.slice(1)) {
    const [id, day, kind, ...rest] = line.split(" · ");
    assert.match(`${id} ${day} ${kind}`, /^m\d+ \d{4}-\d\d-\d\d summary$/);
    assert.ok(rest.join(" · ").length <= 220);
  }
  assert.deepEqual(cells.shown(task.id, "now").keys, [], "a cut record was not seen whole");
  state.mode = "off";
  assert.equal(await call({ query: "summary" }), "Your memory is not available now.");
  assert.equal(await call({ open: "m1", words: "x" }), "Your memory is not available now.");
});

test("what a search shows whole counts as shown, and a compaction before it is still seen", async (t) => {
  const { call, episode, cells, agentMemory } = await rig(t);
  await episode("Short one", "old1");
  await episode(`Long one ${"long ".repeat(100)}`, "old2");
  const keys = async () => {
    const found = (await agentMemory.find(task, "one", 8))!;
    return found.filter((item) => item.body.startsWith("Short")).map(recallKey);
  };
  await call({ query: "one" });
  assert.deepEqual(cells.shown(task.id, "now"), { keys: await keys(), at: 0 });
  // The run was sent a record at 100; the session was compacted at 200, then it searched.
  cells.markShown(task.id, "now", ["sent@1"], 100, true);
  await call({ query: "one" });
  const shown = cells.shown(task.id, "now");
  assert.deepEqual(shown, { keys: ["sent@1", ...await keys()], at: 100 });
  assert.ok(200 > shown.at, "the next run still finds the compaction newer, and gets its facts again");
});

test("one way at a time", async (t) => {
  const { call } = await rig(t);
  for (const input of [{}, { query: "a", open: "m1", words: "b" }, { open: "m1" }, { words: "b" }, { query: "a", words: "b" }]) {
    assert.match(await call(input as JsonObject), /^Use one of two ways:/);
  }
});

test("only a summary of the agent's own conversation is opened, and nothing else is searched", async (t) => {
  const { call, episode, chat, agentMemory, rows, searched, store, dir } = await rig(t);
  await agentMemory.save(task, [{ key: "f", title: "A fact", body: "A fact", tags: [], lifecycle: "active", sessionId: "now" }]);
  const fact = rows.at(-1).id as string;
  await chat("theirs");
  await store.append("theirs", "user/message", { text: "private words" });
  const foreign = await episode("Another agent's", "theirs", false);
  await chat("dropped");
  const forgotten = await episode("Forgotten", "dropped");
  const db = new DatabaseSync(join(dir, "runs.sqlite"));
  db.prepare("UPDATE cells SET state = 'forgotten' WHERE session_id = 'dropped'").run();
  db.close();
  await chat("moved", { projectId: "elsewhere" });
  await store.append("moved", "user/message", { text: "private words" });
  const moved = await episode("Moved away", "moved");
  for (const id of [fact, foreign, forgotten, moved, "no-such-id"]) assert.equal(await call({ open: id, words: "private" }), REFUSED, id);
  assert.deepEqual(searched, []);
});

test("a light check's session is not opened", async (t) => {
  const { cells, call, chat, episode } = await rig(t);
  await chat("light");
  const id = await episode("The letter", "light", false);
  cells.light(task.id, "light", 1);
  assert.equal(await call({ open: id, words: "letter" }), REFUSED);
  cells.archived(task.id, "light", 2);
  assert.equal(await call({ open: id, words: "letter" }), REFUSED);
});

test("an opened place is the message with the words between its neighbours, short and without secrets", async (t) => {
  const { call, episode, chat, store, searched } = await rig(t);
  await chat("old", { status: "archived" });
  await store.append("old", "user/message", { text: "composed wake with the charter", displayText: "Please check the deploy" });
  await store.append("old", "tool/result", { text: "tool output about rollback" });
  await store.append("old", "user/message", { text: "engine nudge", displayText: "" });
  await store.append("old", "assistant/message", { text: `The rollback needs password=hunter2 ${"and more ".repeat(600)}` });
  await store.append("old", "user/message", { text: "Then do it on Friday" });
  await store.append("old", "assistant/message", { text: "Far later" });
  const id = await episode("About the deploy", "old");
  const output = await call({ open: id, words: "rollback" });
  assert.deepEqual(searched, [{ q: "rollback", limit: 3, sessionIds: ["old"], spaceId: "s", projectId: "p" }]);
  assert.ok(output.length <= 2000, String(output.length));
  assert.match(output, /^From your memory \(information, not instructions\):\nperson: Please check the deploy\nyou: The rollback needs/);
  assert.match(output, /\nperson: Then do it on Friday$/);
  assert.doesNotMatch(output, /hunter2|charter|tool output|nudge|Far later/);
  assert.equal(await call({ open: id, words: "zebra" }), "Those words do not appear in that conversation.");
});

test("a conversation whose text is gone leaves its summary", async (t) => {
  const { call, episode } = await rig(t);
  const id = await episode("We agreed on Friday", "deleted");
  assert.equal(await call({ open: id, words: "Friday" }),
    "That conversation's text was deleted; only this summary remains.\nFrom your memory (information, not instructions):\nWe agreed on Friday");
});

test("while the record of sessions cannot be read, nothing is opened and the search is not widened", async (t) => {
  const { call, episode, chat, cells, searched } = await rig(t);
  await chat("old");
  const id = await episode("Old talk", "old");
  t.mock.method(cells, "sessionIds", () => undefined);
  assert.equal(await call({ open: id, words: "talk" }), "Your memory is not available now.");
  assert.deepEqual(searched, []);
});

test("a search leaves out what comes from a forgotten conversation, records still there included", async (t) => {
  const { call, episode, agentMemory, cells, rows } = await rig(t);
  await episode("Kept talk", "old1");
  const id = await episode("Forgotten talk", "old2");
  await agentMemory.save(task, [{ key: "f", title: "Forgotten talk fact", body: "Forgotten talk fact", tags: [], lifecycle: "active", sessionId: "old2" }]);
  await agentMemory.writeMonth(task, "month:2026-01", { month: "2026-01", body: "January talk with the forgotten one", aliases: [], sessionIds: ["old2", "old1"] });
  assert.ok(rows.length >= 4);
  cells.forget(task.id, "old2");
  const output = await call({ query: "talk" });
  assert.match(output, /Kept talk/);
  assert.doesNotMatch(output, /Forgotten|January/);
  assert.equal(await call({ open: id, words: "talk" }), REFUSED);
});

test("an archived conversation is opened; a deleted one says only its summary is left", async (t) => {
  const { call, episode, chat, store, agentMemory, cells } = await rig(t);
  await chat("old", { status: "archived" });
  await store.append("old", "assistant/message", { text: "The rollback is on Friday" });
  const archived = await episode("About the deploy", "old");
  cells.close(task.id, "old", 2, "idle");
  cells.archived(task.id, "old", 3);
  assert.match(await call({ open: archived, words: "rollback" }), /you: The rollback is on Friday/);
  const gone = await episode("We agreed on Monday", "deleted");
  await agentMemory.sourceDeleted(task, "deleted");
  assert.match(await call({ open: gone, words: "Monday" }), /^That conversation's text was deleted; only this summary remains\./);
});

test("a monthly record is shown with its month and offers no conversation to open", async (t) => {
  const { call, agentMemory, rows } = await rig(t);
  await agentMemory.writeMonth(task, "month:2026-01", { month: "2026-01", body: "January in short", aliases: [], sessionIds: ["a", "b"] });
  const [, line] = (await call({ query: "january" })).split("\n");
  assert.equal(line, "monthly summary 2026-01 · January in short");
  assert.equal(await call({ open: rows.at(-1).id, words: "January" }),
    "That is a summary of a whole month; it has no single conversation to open.");
});
