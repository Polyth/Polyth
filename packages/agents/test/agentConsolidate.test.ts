import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createMemoryStore } from "@polyth/memory/store";
import {
  CONSOLIDATE_INPUT_CHARS, consolidatePrompt, monthOf, parseConsolidation, pickMonth,
} from "../src/agentConsolidate.ts";
import { createLibrarian } from "../src/agentLibrarian.ts";
import { createAgentMemory, type AgentMemory, type AgentMemoryService } from "../src/agentMemory.ts";
import { CellStore } from "../src/cellStore.ts";
import type { ScheduleTask } from "../src/index.ts";

const DAY = 86_400_000;
const JAN = Date.UTC(2026, 0, 2);
const NOW = Date.UTC(2026, 5, 1);
const task = { id: "a1", projectId: "p", ownerUserId: "u", target: { mode: "new-session-per-run" }, history: [] } as unknown as ScheduleTask;
const items = (count: number, at = JAN) => Array.from({ length: count }, (_, index) => ({ sessionId: `s${index}`, at: at + index, body: `Note ${index}` }));

test("a month is picked only when more than thirty summaries are old", () => {
  assert.equal(pickMonth(items(30), NOW, "UTC"), undefined);
  const picked = pickMonth([...items(20), ...items(11, Date.UTC(2026, 1, 3))], NOW, "UTC")!;
  assert.deepEqual([picked.month, picked.items.length], ["2026-01", 20]);
  assert.equal(monthOf(Date.UTC(2026, 0, 31, 23), "Europe/Kyiv"), "2026-02");
  const long = pickMonth(items(60).map((item) => ({ ...item, body: "x".repeat(1200) })), NOW, "UTC")!;
  assert.ok(consolidatePrompt(long.month, long.items).length <= CONSOLIDATE_INPUT_CHARS);
  assert.ok(consolidatePrompt(long.month, long.items).includes("x".repeat(1200)));
  assert.equal(parseConsolidation("nonsense"), undefined);
  assert.equal(parseConsolidation('{"summary":" ","keywords":[]}'), undefined);
});

/** The librarian over the real cell store and the real memory store. */
function library(t: TestContext, count = 31, wrap = (memory: AgentMemory): AgentMemory => memory) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-consolidate-"));
  const cells = new CellStore(join(dir, "runs.sqlite"));
  const db = new DatabaseSync(":memory:");
  t.after(() => { cells.release(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  let ticks = 0;
  const store = createMemoryStore(db, "s", () => 1_000 + ticks++);
  const scope = { spaceId: "s", projectId: "p", principalId: "agent:a1", layers: [{ layer: "agent" as const, agentId: "a1" }] };
  const service = { agentAccess: async () => ({ store, scope }) } as unknown as AgentMemoryService;
  const memory = createAgentMemory({ service: () => service, spaceOf: () => ({}) });
  const clock = { now: NOW };
  const model = {
    prompts: [] as string[],
    reply: async (): Promise<string | undefined> => JSON.stringify({ summary: "January in short", keywords: ["january"] }),
  };
  const start = () => createLibrarian({
    cells, memory: wrap(memory),
    runsOf: () => ({ runs: [], whole: true }),
    archived: () => [],
    complete: async (_task, _system, prompt) => { model.prompts.push(prompt); return model.reply(); },
    now: () => clock.now,
  });
  const fill = async () => {
    cells.backfill("a1", items(count).map(({ sessionId, at }) => ({ sessionId, openedAt: at, movedAt: at })));
    for (const { sessionId, body } of items(count)) {
      await memory.upsert(task, `episode:${sessionId}`, { title: body, body, tags: ["kind:episode"], lifecycle: "active", sessionId });
    }
  };
  const tick = async (librarian = start()) => { await librarian.tick([task]); clock.now += 2 * DAY; };
  const all = () => store.list(scope, { limit: 200 }).items;
  const active = (kind: string) => all().filter((item) => item.lifecycle === "active" && item.tags.includes(kind));
  return { cells, store, scope, memory, clock, model, fill, tick, all, active };
}

test("a valid answer writes one monthly record and then retires its sources", async (t) => {
  const kit = library(t);
  await kit.fill();
  await kit.tick();
  assert.equal(kit.active("kind:summary").length, 1);
  assert.equal(kit.active("kind:episode").length, 0);
  const found = await kit.memory.recall(task, "january", { records: 6, bytes: 2400, factChars: 6000 });
  assert.deepEqual(found!.map((item) => [item.kind, item.body]), [["episode", "January in short"]]);
});

test("thirty old summaries are left as they are", async (t) => {
  const kit = library(t, 30);
  await kit.fill();
  await kit.tick();
  assert.deepEqual([kit.model.prompts.length, kit.active("kind:episode").length], [0, 30]);
});

test("a failed or useless answer, no model or a failed write retires nothing", async (t) => {
  for (const reply of [async () => { throw new Error("no"); }, async () => "nonsense", async () => undefined]) {
    const kit = library(t);
    await kit.fill();
    kit.model.reply = reply;
    await kit.tick();
    assert.deepEqual([kit.model.prompts.length, kit.active("kind:episode").length, kit.active("kind:summary").length], [1, 31, 0]);
  }
  const kit = library(t, 31, (memory) => ({ ...memory, writeMonth: async () => false }));
  await kit.fill();
  await kit.tick();
  assert.equal(kit.active("kind:episode").length, 31);
});

test("a crash between the record and the retiring neither loses nor doubles anything", async (t) => {
  let crash = true;
  const kit = library(t, 31, (memory) => ({ ...memory, retire: async (...args) => (crash ? false : memory.retire(...args)) }));
  await kit.fill();
  await kit.tick();
  assert.deepEqual([kit.active("kind:summary").length, kit.active("kind:episode").length], [1, 31]);
  crash = false;
  await kit.tick();
  assert.deepEqual([kit.active("kind:summary").length, kit.active("kind:episode").length, kit.model.prompts.length], [1, 0, 1]);
});

test("pinned, edited and forgotten conversations stay out of the month", async (t) => {
  const kit = library(t, 34);
  await kit.fill();
  const of = (sessionId: string) => kit.all().find((item) => item.tags.includes(`cell:${sessionId}`))!;
  const patch = (sessionId: string, change: object) => kit.store.update(kit.scope,
    { id: of(sessionId).id, projectId: "p", expectedRevision: of(sessionId).revision, patch: change }, "user");
  patch("s0", { body: "Note 0, as I put it" });
  patch("s1", { pinned: true });
  const db = kit.cells as unknown as { file: { sql(text: string): { run(...values: string[]): void } } };
  db.file.sql("UPDATE cells SET state = 'forgotten' WHERE session_id = ?").run("s2");
  await kit.tick();
  assert.doesNotMatch(kit.model.prompts[0]!, /Note [012]\b/);
  assert.deepEqual(kit.active("kind:episode").map((item) => item.tags.find((tag) => tag.startsWith("cell:"))).sort(),
    ["cell:s0", "cell:s1", "cell:s2"]);
});

const recalled = async (kit: ReturnType<typeof library>) =>
  (await kit.memory.recall(task, "note january secretword", { records: 8, bytes: 6000, factChars: 6000 }))!.map((item) => item.body);

test("forgetting a conversation takes its records and rebuilds the month that held it", async (t) => {
  const kit = library(t);
  await kit.fill();
  await kit.memory.save(task, [{ key: "f", title: "secretword fact", body: "secretword fact", tags: [], lifecycle: "active", sessionId: "s3" }]);
  await kit.tick();
  kit.model.reply = async () => JSON.stringify({ summary: "January without it", keywords: ["january"] });
  const librarian = createLibrarian({
    cells: kit.cells, memory: kit.memory, runsOf: () => ({ runs: [], whole: true }), archived: () => [],
    complete: async (_task, _system, prompt) => { kit.model.prompts.push(prompt); return kit.model.reply(); },
    now: () => kit.clock.now,
  });
  assert.deepEqual(await librarian.forget(task, "s3"), { records: 3 });
  assert.doesNotMatch(kit.model.prompts.at(-1)!, /Note 3\b/);
  assert.deepEqual(await recalled(kit), ["January without it"]);
  assert.equal(kit.cells.get("a1", "s3")!.state, "forgotten");
  kit.cells.touch("a1", "s3", NOW + 10 * DAY);
  kit.cells.setCapsule("a1", "s3", "Again", "runs");
  assert.deepEqual([kit.cells.get("a1", "s3")!.state, kit.cells.get("a1", "s3")!.capsule], ["forgotten", undefined]);
  const again = await memoryRefuses(kit, "secretword fact");
  assert.deepEqual(again, [0]);
  assert.deepEqual(await librarian.forget(task, "s3"), { records: 0 });
  assert.equal(kit.active("kind:summary").length, 1);
  assert.equal(await librarian.forget(task, "nobody"), "not-found");
});

const memoryRefuses = async (kit: ReturnType<typeof library>, body: string) =>
  (await kit.memory.save(task, [{ key: "g", title: body, body, tags: [], lifecycle: "active", sessionId: "s4" }]))!.refused;

test("without a model the month is dropped and the other summaries come back", async (t) => {
  const kit = library(t);
  await kit.fill();
  await kit.tick();
  const librarian = createLibrarian({
    cells: kit.cells, memory: kit.memory, runsOf: () => ({ runs: [], whole: true }), archived: () => [],
    complete: async () => undefined, now: () => kit.clock.now,
  });
  await librarian.forget(task, "s3");
  assert.equal(kit.active("kind:summary").length, 0);
  assert.equal(kit.active("kind:episode").length, 30);
  assert.ok(!kit.active("kind:episode").some((item) => item.tags.includes("cell:s3")));
});

test("the conversation is deleted only when asked, once, and only when it is the agent's", async (t) => {
  const kit = library(t, 2);
  await kit.fill();
  const deleted: string[] = [];
  let state: { state: "idle"; lastAt: number } | { state: "gone" } | undefined = { state: "idle", lastAt: 0 };
  const librarian = createLibrarian({
    cells: kit.cells, memory: kit.memory, runsOf: () => ({ runs: [], whole: true }), archived: () => [],
    complete: async () => undefined, now: () => kit.clock.now,
    sessions: {
      state: async () => state, archive: async () => true,
      delete: async (_task, sessionId) => { deleted.push(sessionId); state = { state: "gone" }; },
    },
  });
  await librarian.forget(task, "s0");
  assert.deepEqual(deleted, []);
  await librarian.forget(task, "s0", { deleteConversation: true });
  await librarian.forget(task, "s0", { deleteConversation: true });
  assert.deepEqual(deleted, ["s0"]);
  state = undefined;
  assert.equal(await librarian.forget(task, "s1", { deleteConversation: true }), "failed");
  assert.deepEqual(deleted, ["s0"]);
});

test("a deleted conversation leaves its summary, marked, and is not archived", async (t) => {
  const kit = library(t, 1);
  await kit.fill();
  const archived: string[] = [];
  const librarian = createLibrarian({
    cells: kit.cells, memory: kit.memory, runsOf: () => ({ runs: [], whole: true }), archived: () => [],
    complete: async () => undefined, now: () => kit.clock.now,
    sessions: { state: async () => ({ state: "gone" }), archive: async (_task, sessionId) => { archived.push(sessionId); return true; } },
  });
  await librarian.tick([task]);
  assert.deepEqual([archived, kit.cells.get("a1", "s0")!.state], [[], "archived"]);
  assert.equal(kit.active("source-deleted").length, 1);
});

test("a conversation that is running is forgotten but not deleted", async (t) => {
  const kit = library(t, 2);
  await kit.fill();
  const deleted: string[] = [];
  const start = (state: object, history: object[] = []) => ({
    forget: (sessionId: string) => createLibrarian({
      cells: kit.cells, memory: kit.memory, runsOf: () => ({ runs: [], whole: true }), archived: () => [],
      complete: async () => undefined, now: () => kit.clock.now,
      sessions: { state: async () => state as never, archive: async () => true, delete: async (_task, id) => { deleted.push(id); } },
    }).forget({ ...task, history } as ScheduleTask, sessionId, { deleteConversation: true }),
  });
  assert.deepEqual(await start({ state: "busy", running: true }).forget("s0"), { records: 1, running: true });
  assert.deepEqual(await start({ state: "idle", lastAt: 0 }, [{ sessionId: "s1", status: "running" }]).forget("s1"), { records: 1, running: true });
  assert.deepEqual([deleted, kit.cells.get("a1", "s0")!.state], [[], "forgotten"]);
  // Busy for another reason (pinned, say) is the person's to delete.
  assert.deepEqual(await start({ state: "busy" }).forget("s0"), { records: 0 });
  assert.deepEqual(deleted, ["s0"]);
});

test("parseConsolidation reads a fenced answer and answers at once on a fence with a long run of spaces", { timeout: 10_000 }, () => {
  assert.equal(parseConsolidation('```json\n{"summary":"Done","keywords":["a"]}\n```')?.summary, "Done");
  const started = performance.now();
  assert.equal(parseConsolidation(`\`\`\`${" ".repeat(3_000)}x`), undefined);
  assert.ok(performance.now() - started < 1_000);
});
