import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ScheduleRunRecord, ScheduleTask } from "../src/index.ts";
import { DIGEST_TIMEOUT_MS } from "../src/agentDigest.ts";
import { LIBRARIAN_DAILY_CALLS, createLibrarian } from "../src/agentLibrarian.ts";
import { FOLLOW_UP_WINDOW_MS } from "../src/agentThread.ts";
import { CellStore } from "../src/cellStore.ts";
import { RunArchive, archiveFileFor } from "../src/runArchive.ts";

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 24, 9);
const flush = () => new Promise((resolve) => setImmediate(resolve));

const run = (runId: string, sessionId: string, at: number, over: Partial<ScheduleRunRecord> = {}): ScheduleRunRecord => ({
  runId, sessionId, startedAt: at, finishedAt: at + 1_000, status: "ok", trigger: "schedule",
  signal: "update", headline: `Report ${runId}`, ...over,
} as ScheduleRunRecord);
const said = (runId: string, sessionId: string, at: number, input: string): ScheduleRunRecord =>
  run(runId, sessionId, at, { input, trigger: "manual" });

const agentOf = (history: ScheduleRunRecord[] = [], over: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "a1", projectId: "p", ownerUserId: "u1", prompt: "Watch.", target: { mode: "new-session-per-run" }, history, ...over,
} as ScheduleTask);

const answer = (capsule: string) => JSON.stringify({
  capsule, threads: [{ text: "Reply to Ann", open: true }, { text: "Old matter", open: false }], facts: [], keywords: [],
});

/** The librarian over a real store, with a clock and a small model the test holds. */
function library(t: TestContext, archiveName = "runs.sqlite") {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-librarian-"));
  const file = archiveFileFor(join(dir, "schedule.json"));
  const cells = new CellStore(file);
  const archiveFile = join(dir, archiveName);
  const archive = new RunArchive(archiveFile);
  t.after(() => { cells.release(); archive.close(); rmSync(dir, { recursive: true, force: true }); });
  const clock = { now: START };
  const model = {
    calls: [] as { agentId: string; system: string; prompt: string; timeoutMs: number }[],
    reply: async (): Promise<string | undefined> => answer("From the model"),
  };
  const librarian = createLibrarian({
    cells,
    runsOf: (task, sessionId) =>
      [...(task.history ?? []).filter((item) => item.sessionId === sessionId), ...archive.bySession(task.id, sessionId)],
    allRuns: (task) => {
      const older = archive.all(task.id);
      return { runs: [...(task.history ?? []), ...(older ?? [])], whole: older !== undefined };
    },
    complete: async (task, system, prompt, timeoutMs) => {
      model.calls.push({ agentId: task.id, system, prompt, timeoutMs });
      return model.reply();
    },
    now: () => clock.now,
  });
  t.after(() => librarian.stop());
  return { file, archiveFile, cells, archive, clock, model, librarian };
}

/** A conversation the agent has just left for `s2`. */
function leftConversation(t: TestContext) {
  const lib = library(t);
  const task = agentOf([said("r1", "s1", START, "Book the train")]);
  lib.librarian.runStarted(task, "s1", START);
  lib.clock.now = START + MINUTE;
  lib.librarian.runStarted(task, "s2", lib.clock.now, { sessionId: "s1", reason: "asked" });
  return { ...lib, task };
}

test("a run in a new session opens its cell and closes the one it left with a capsule", (t) => {
  const { cells, model } = leftConversation(t);
  assert.equal(cells.get("a1", "s2")!.state, "open");
  const left = cells.get("a1", "s1")!;
  assert.deepEqual([left.state, left.closedReason, left.capsuleSource], ["closed", "asked", "runs"]);
  assert.match(left.capsule!, /Book the train/);
  assert.equal(model.calls.length, 0);
});

test("a single scheduled run's cell is digested without a model call", async (t) => {
  const { cells, clock, librarian, model } = library(t);
  const task = agentOf([run("r1", "s1", START)]);
  librarian.runStarted(task, "s1", START);
  clock.now = START + FOLLOW_UP_WINDOW_MS + 1;
  await librarian.tick([task]);
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.closedReason, cell.capsuleSource], ["digested", "idle", "runs"]);
  assert.match(cell.capsule!, /Report r1/);
  assert.equal(model.calls.length, 0);
});

test("a cell of quiet runs leaves nothing to hand over and asks no model", async (t) => {
  const { cells, clock, librarian, model } = library(t);
  const task = agentOf([run("r1", "s1", START, { signal: "quiet" })]);
  librarian.runStarted(task, "s1", START);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "context-full" });
  assert.equal(cells.get("a1", "s1")!.state, "digested");
  assert.equal(await librarian.handover(task, "s2", "s1", true), undefined);
  assert.equal(model.calls.length, 0);
});

test("a conversation cell is digested by the model and keeps threads", async (t) => {
  const { cells, librarian, model, task } = leftConversation(t);
  assert.equal(await librarian.tick([task]), true);
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.capsule, cell.capsuleSource], ["digested", "From the model", "model"]);
  assert.equal(cell.digest!.threads.length, 2);
  assert.equal(model.calls[0]!.timeoutMs, DIGEST_TIMEOUT_MS);
  assert.match(model.calls[0]!.prompt, /Book the train/);
  assert.deepEqual(await librarian.handover(task, "s2"), {
    sessionId: "s1", capsule: "From the model", threads: ["Reply to Ann"], at: START,
  });
  await librarian.tick([task]);
  assert.equal(model.calls.length, 1, "digested once");
});

test("a failed model call keeps the deterministic capsule and retries later", async (t) => {
  const { cells, clock, librarian, model, task } = leftConversation(t);
  model.reply = async () => { throw new Error("no model"); };
  await librarian.tick([task]);
  let cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.capsuleSource, cell.digestAttempts, cell.digestNextAt], ["closed", "runs", 1, clock.now + 5 * MINUTE]);
  await librarian.tick([task]);
  assert.equal(model.calls.length, 1, "not before its time");

  model.reply = async () => "Sorry, I cannot do that.";
  for (const wait of [5, 10, 20, 40, 80]) {
    clock.now += wait * MINUTE - 1;
    await librarian.tick([task]);
    const before: number = model.calls.length;
    clock.now += 1;
    await librarian.tick([task]);
    assert.equal(model.calls.length, before + 1, `tried again after ${wait} minutes`);
  }
  cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.capsuleSource, model.calls.length], ["digested", "runs", 6]);
  assert.match(cell.capsule!, /Book the train/);
});

test("the 21st model call of a day is not made", async (t) => {
  const { cells, clock, librarian, model } = library(t);
  const history = Array.from({ length: LIBRARIAN_DAILY_CALLS + 1 }, (_, i) => said(`r${i}`, `s${i}`, START + i, `Question ${i}`));
  const task = agentOf(history);
  for (const { sessionId, startedAt } of history) {
    librarian.runStarted(task, sessionId!, startedAt);
    librarian.runStarted(task, "now", startedAt, { sessionId: sessionId!, reason: "asked" });
  }
  clock.now += MINUTE;
  for (let i = 0; i < LIBRARIAN_DAILY_CALLS + 3; i += 1) await librarian.tick([task]);
  assert.equal(model.calls.length, LIBRARIAN_DAILY_CALLS);
  const [left] = cells.dueForDigest("a1", clock.now, 9);
  assert.deepEqual([left!.capsuleSource, left!.digestAttempts], ["runs", 0]);
  assert.match((await librarian.handover(task, "now", left!.sessionId, true))!.capsule, /Question/);
  assert.equal(model.calls.length, LIBRARIAN_DAILY_CALLS);

  clock.now += 24 * 60 * MINUTE;
  await librarian.tick([task]);
  assert.equal(model.calls.length, LIBRARIAN_DAILY_CALLS + 1, "the next day it goes on");
});

test("one tick asks the model once, whatever is due", async (t) => {
  const { clock, librarian, model } = library(t);
  const tasks = ["a1", "a2"].map((id) => agentOf([said("r1", "s1", START, "Hello")], { id }));
  for (const task of tasks) librarian.runStarted(task, "s1", START);
  clock.now = START + FOLLOW_UP_WINDOW_MS + 1;
  await librarian.tick(tasks, false);
  assert.equal(model.calls.length, 0, "another Space had this tick's call");
  await librarian.tick(tasks);
  await librarian.tick(tasks);
  assert.deepEqual(model.calls.map((call) => call.agentId), ["a1", "a2"]);
});

test("handover prefers the named session, else the newest cell with a capsule", async (t) => {
  const { clock, librarian } = library(t);
  const task = agentOf([run("r2", "s2", START + MINUTE), run("r1", "s1", START)]);
  librarian.runStarted(task, "s1", START);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "idle" });
  librarian.runStarted(task, "s3", clock.now += MINUTE, { sessionId: "s2", reason: "idle" });
  assert.equal((await librarian.handover(task, "s3"))!.sessionId, "s2");
  const named = (await librarian.handover(task, "s3", "s1"))!;
  assert.deepEqual([named.sessionId, named.threads, named.at], ["s1", [], START]);
  assert.equal((await librarian.handover(task, "s3", "missing"))!.sessionId, "s2");
});

test("a scheduled agent's next run starts from the report of the one before, still open", async (t) => {
  const { cells, clock, librarian, model } = library(t);
  const task = agentOf([]);
  librarian.runStarted(task, "s1", START);
  task.history = [run("r1", "s1", START)];
  librarian.runStarted(task, "s2", clock.now += 60 * MINUTE);
  const handed = (await librarian.handover(task, "s2", undefined, true))!;
  assert.deepEqual([handed.sessionId, handed.threads, handed.at], ["s1", [], START]);
  assert.match(handed.capsule, /Report r1/);
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.capsule], ["open", undefined], "nothing is stored of a conversation that may go on");

  // Also one the person spoke in, which would merit the model once closed.
  task.history.unshift(said("r2", "s2", clock.now, "Book the train"));
  librarian.runStarted(task, "s3", clock.now += 60 * MINUTE);
  assert.match((await librarian.handover(task, "s3", undefined, true))!.capsule, /Book the train/);
  assert.match((await librarian.handover(task, "s3", "s1", true))!.capsule, /Report r1/, "a named one wins");
  assert.equal(model.calls.length, 0);
});

test("an open cell of quiet runs hands over what the one before it left, no more than three cells back", async (t) => {
  const { clock, librarian, model, task } = leftConversation(t);
  const quiet = (id: string) => {
    task.history!.unshift(run(`q-${id}`, id, clock.now, { signal: "quiet" }));
    librarian.runStarted(task, id, clock.now += MINUTE);
  };
  quiet("s2");
  assert.equal((await librarian.handover(task, "now"))!.sessionId, "s1");
  quiet("s3");
  assert.equal((await librarian.handover(task, "now"))!.sessionId, "s1");
  quiet("s4");
  assert.equal(await librarian.handover(task, "now"), undefined);
  assert.equal(model.calls.length, 0);
});

test("handover with wait asks the model first", async (t) => {
  const { librarian, model, task } = leftConversation(t);
  assert.match((await librarian.handover(task, "s2"))!.capsule, /Book the train/, "without it nobody waits");
  assert.equal(model.calls.length, 0);
  assert.equal((await librarian.handover(task, "s2", undefined, true))!.capsule, "From the model");
});

test("handover with wait returns the deterministic capsule when the model times out", async (t) => {
  const { cells, librarian, model, task } = leftConversation(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let late!: (text: string) => void;
  model.reply = () => new Promise((resolve) => { late = resolve; });
  const waiting = librarian.handover(task, "s2", "s1", true);
  const ticking = librarian.tick([task]);
  await flush();
  assert.equal(model.calls.length, 1, "the tick does not ask a second time for the same cell");
  t.mock.timers.tick(DIGEST_TIMEOUT_MS);
  const handed = (await waiting)!;
  await ticking;
  assert.match(handed.capsule, /Book the train/);
  assert.deepEqual(handed.threads, []);
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.digestAttempts], ["closed", 1]);
  late(answer("Late but good"));
  await flush();
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.capsule], ["digested", "Late but good"]);
});

test("a digest under way does not overwrite a conversation that went on", async (t) => {
  const { cells, clock, librarian, model, task } = leftConversation(t);
  let end!: (text: string) => void;
  model.reply = () => new Promise((resolve) => { end = resolve; });
  const ticking = librarian.tick([task]);
  await flush();
  task.history!.unshift(said("r2", "s1", clock.now, "And the hotel"));
  librarian.runStarted(task, "s1", clock.now += MINUTE);
  librarian.runStarted(task, "s3", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  end(answer("Without the hotel"));
  await ticking;
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.digestAttempts], ["closed", 0]);
  assert.match(cell.capsule!, /And the hotel/);
});

test("two sessions started together both keep their cells open while their runs are running", async (t) => {
  const { cells, clock, librarian } = library(t);
  const task = agentOf([
    run("r2", "s2", START, { status: "running", finishedAt: undefined }),
    run("r1", "s1", START, { status: "running", finishedAt: undefined }),
  ]);
  librarian.runStarted(task, "s1", START);
  librarian.runStarted(task, "s2", START, { sessionId: "s1", reason: "asked" });
  clock.now = START + FOLLOW_UP_WINDOW_MS + 1;
  await librarian.tick([task]);
  assert.deepEqual(["s1", "s2"].map((id) => cells.get("a1", id)!.state), ["open", "open"]);
});

test("an agent with history and no cells is backfilled once, with no model call", async (t) => {
  const { cells, archive, librarian, model } = library(t);
  const task = agentOf([said("r2", "s2", START, "Newer"), run("r3", "s2", START + MINUTE)]);
  archive.put("a1", said("r1", "s1", START - MINUTE, "Older"));
  await librarian.tick([task]);
  const [old, recent] = ["s1", "s2"].map((id) => cells.get("a1", id)!);
  assert.deepEqual([old!.state, old!.capsuleSource], ["digested", "runs"]);
  assert.match(old!.capsule!, /Older/);
  assert.deepEqual([recent!.openedAt, recent!.movedAt], [START, START + MINUTE + 1_000]);
  assert.equal(model.calls.length, 0);
  task.history!.push(run("r4", "s4", START));
  await librarian.tick([task]);
  assert.equal(cells.get("a1", "s4"), undefined, "once");
});

test("backfill is not done until the archive could be read too", async (t) => {
  // The archive in a file of its own, so that only it is locked.
  const { archiveFile, cells, archive, librarian, model } = library(t, "older.sqlite");
  t.mock.method(console, "warn", () => {});
  const task = agentOf([said("r2", "s2", START, "Newer")]);
  archive.put("a1", said("r1", "s1", START - MINUTE, "Older"));
  archive.close();
  const other = new DatabaseSync(archiveFile);
  t.after(() => { if (other.isOpen) other.close(); });
  // In WAL mode only an exclusive holder keeps readers out.
  other.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;");
  assert.equal(archive.all("a1"), undefined, "a read that did not happen is not an empty archive");
  await librarian.tick([task]);
  assert.ok(cells.get("a1", "s2"));
  assert.equal(cells.get("a1", "s1"), undefined);

  other.close();
  await librarian.tick([task]);
  assert.match(cells.get("a1", "s1")!.capsule!, /Older/);
  assert.equal(model.calls.length, 0);
});

test("an agent's first run with cells still knows the session it leaves", async (t) => {
  const { clock, librarian } = library(t);
  const task = agentOf([said("r1", "s1", START, "Before there were cells")]);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  assert.match((await librarian.handover(task, "s2"))!.capsule, /Before there were cells/);
});

test("a locked file costs the call that met it, never the run or the capsule", async (t) => {
  const { file, cells, clock, librarian, model, task } = leftConversation(t);
  t.mock.method(console, "warn", () => {});
  const capsule = cells.get("a1", "s1")!.capsule;
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  other.exec("BEGIN IMMEDIATE");
  librarian.runStarted(task, "s3", clock.now, { sessionId: "s2", reason: "asked" });
  await librarian.tick([task]);
  assert.equal(model.calls.length, 0, "no call that cannot be counted");
  other.exec("COMMIT");
  assert.equal(cells.get("a1", "s1")!.capsule, capsule);
  await librarian.tick([task]);
  assert.equal(cells.get("a1", "s1")!.capsule, "From the model");
});

test("a closed cell whose runs cannot be read is tried again, not emptied", async (t) => {
  const { cells, librarian, model, task } = leftConversation(t);
  const history = task.history;
  task.history = [];
  await librarian.tick([task]);
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.digestAttempts, model.calls.length], ["closed", 1, 0]);
  assert.match(cell.capsule!, /Book the train/);
  task.history = history;
});

test("runStarted never throws into a run", (t) => {
  const cells = library(t).cells;
  const warn = t.mock.method(console, "warn", () => {});
  const librarian = createLibrarian({
    cells, runsOf: () => { throw new Error("unreadable"); }, allRuns: () => { throw new Error("unreadable"); }, complete: async () => undefined, now: () => START,
  });
  librarian.runStarted(agentOf(), "s2", START, { sessionId: "s1", reason: "asked" });
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /^\[schedule\] librarian /);
  assert.equal(cells.get("a1", "s2")!.state, "open", "its own cell does not depend on the one it left");
});

test("a removed agent leaves no cells, and a stopped librarian writes none", async (t) => {
  const { cells, librarian, model, task } = leftConversation(t);
  let end!: (text: string) => void;
  model.reply = () => new Promise((resolve) => { end = resolve; });
  const ticking = librarian.tick([task]);
  await flush();
  librarian.stop();
  end(answer("Too late"));
  await ticking;
  assert.equal(cells.get("a1", "s1")!.capsuleSource, "runs");
  librarian.agentRemoved("a1");
  assert.equal(cells.get("a1", "s1"), undefined);
});

test("a loop-file agent and an ownerless agent are not eligible", async (t) => {
  const { cells, librarian, model } = library(t);
  const history = [said("r1", "s1", START, "Hello")];
  assert.equal(librarian.eligible(agentOf()), true);
  for (const task of [
    agentOf(history, { source: "loop-file" }),
    agentOf(history, { ownerUserId: undefined }),
    agentOf(history, { target: { mode: "existing-session", sessionId: "s1" } }),
    agentOf(history, { target: undefined, sessionId: "s1" }),
  ]) {
    assert.equal(librarian.eligible(task), false);
    librarian.runStarted(task, "s1", START);
    await librarian.tick([task]);
    assert.equal(await librarian.handover(task, "s2", "s1", true), undefined);
  }
  assert.equal(cells.get("a1", "s1"), undefined);
  assert.equal(model.calls.length, 0);
});

test("the archive finds a session's runs", (t) => {
  const { archive } = library(t);
  archive.put("a1", run("r1", "s1", START));
  archive.put("a1", run("r2", "s2", START));
  archive.put("a2", run("r3", "s1", START));
  assert.deepEqual(archive.bySession("a1", "s1").map((item) => item.runId), ["r1"]);
  assert.deepEqual(archive.all("a1")!.map((item) => item.runId), ["r1", "r2"]);
  assert.deepEqual(archive.all("a3"), []);
});
