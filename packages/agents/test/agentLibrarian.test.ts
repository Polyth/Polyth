import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ScheduleRunRecord, ScheduleTask } from "../src/index.ts";
import { DIGEST_TIMEOUT_MS } from "../src/agentDigest.ts";
import {
  ARCHIVE_DAILY_CAP, LIBRARIAN_DAILY_CALLS, OPEN_QUESTION_WAIT_MS, createLibrarian,
  type LibrarianSessions, type SessionState,
} from "../src/agentLibrarian.ts";
import { agentSessionState } from "../src/agentArchive.ts";
import { FOLLOW_UP_WINDOW_MS } from "../src/agentThread.ts";
import { CellStore } from "../src/cellStore.ts";
import type { AgentMemory, AgentRecordInput } from "../src/agentMemory.ts";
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
function library(t: TestContext, archiveName = "runs.sqlite", memory?: AgentMemory, sessions?: LibrarianSessions) {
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
  /** Pages of the archive's whole run list that were read. */
  const pages = { read: 0 };
  /** A librarian with nothing remembered, as after a restart. */
  const start = () => createLibrarian({
    cells,
    runsOf: (task, sessionId) => {
      const older = archive.bySession(task.id, sessionId);
      return { runs: [...(task.history ?? []).filter((item) => item.sessionId === sessionId), ...(older ?? [])], whole: older !== undefined };
    },
    archived: (task, after, limit) => {
      pages.read += 1;
      return archive.page(task.id, after, limit);
    },
    complete: async (task, system, prompt, timeoutMs) => {
      model.calls.push({ agentId: task.id, system, prompt, timeoutMs });
      return model.reply();
    },
    ...(memory ? { memory } : {}),
    ...(sessions ? { sessions } : {}),
    now: () => clock.now,
  });
  const librarian = start();
  t.after(() => librarian.stop());
  return { file, archiveFile, cells, archive, clock, model, pages, librarian, start };
}

/** Keep everyone else out of a file, readers too: in WAL mode only an exclusive holder does. */
function lockOut(t: TestContext, file: string): DatabaseSync {
  const other = new DatabaseSync(file);
  t.after(() => { if (other.isOpen) other.close(); });
  other.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;");
  return other;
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
  // The window counts from the end of the last run, not from its start.
  clock.now = START + FOLLOW_UP_WINDOW_MS + 1_000;
  await librarian.tick([task]);
  assert.equal(cells.get("a1", "s1")!.state, "open");
  clock.now += 1;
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
  const share = { ask: true, backfill: true };
  await librarian.tick([task], share);
  assert.deepEqual(share, { ask: false, backfill: false }, "what it used up of the tick");
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.capsule, cell.capsuleSource], ["digested", "From the model", "model"]);
  assert.equal(cell.digest!.threads.length, 2);
  assert.equal(model.calls[0]!.timeoutMs, DIGEST_TIMEOUT_MS);
  assert.match(model.calls[0]!.prompt, /Book the train/);
  assert.deepEqual(await librarian.handover(task, "s2"), {
    sessionId: "s1", capsule: "From the model", threads: ["Reply to Ann"], at: START + 1_000,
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
  clock.now = START + FOLLOW_UP_WINDOW_MS + MINUTE;
  await librarian.tick(tasks, { ask: false, backfill: true });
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
  assert.deepEqual([named.sessionId, named.threads, named.at], ["s1", [], START + 1_000]);
  assert.equal((await librarian.handover(task, "s3", "missing"))!.sessionId, "s2");
});

test("a scheduled agent's next run starts from the report of the one before, still open", async (t) => {
  const { cells, clock, librarian, model } = library(t);
  const task = agentOf([]);
  librarian.runStarted(task, "s1", START);
  task.history = [run("r1", "s1", START)];
  librarian.runStarted(task, "s2", clock.now += 60 * MINUTE);
  const handed = (await librarian.handover(task, "s2", undefined, true))!;
  assert.deepEqual([handed.sessionId, handed.threads, handed.at], ["s1", [], START + 1_000]);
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

test("starts that failed do not hide the last real conversation", async (t) => {
  const { clock, librarian } = library(t);
  const task = agentOf([run("r1", "s1", START)]);
  librarian.runStarted(task, "s1", START);
  for (const id of ["f1", "f2", "f3", "f4"]) {
    librarian.runStarted(task, id, clock.now += MINUTE);
    // The send was refused, so the run's record names no session.
    const { sessionId: _, ...failed } = run(`r-${id}`, id, clock.now, { status: "failed", signal: undefined, headline: undefined });
    task.history!.unshift(failed);
  }
  librarian.runStarted(task, "now", clock.now += MINUTE);
  const handed = (await librarian.handover(task, "now"))!;
  assert.equal(handed.sessionId, "s1");
  assert.match(handed.capsule, /Report r1/);
});

test("only the person's message gets the newest report of the conversation it leaves, and it is not told twice", async (t) => {
  const { clock, cells, librarian, model } = library(t);
  const task = agentOf([run("r2", "s2", START + MINUTE, { summary: "Other." }), run("r1", "s1", START, { summary: "Item one.\nItem two." })]);
  librarian.runStarted(task, "s1", START);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "idle" });
  librarian.runStarted(task, "s3", clock.now += MINUTE, { sessionId: "s2", reason: "idle" });
  const handed = (await librarian.handover(task, "s3", "s1", true))!;
  assert.equal(handed.report, "Report r1\nItem one.\nItem two.");
  assert.match(handed.capsule, /report quoted below/);
  assert.doesNotMatch(handed.capsule, /Item one/);
  assert.match(cells.get("a1", "s1")!.capsule!, /Item one/, "the stored summary keeps it");
  assert.equal((await librarian.handover(task, "s3", "s1"))!.report, undefined, "nobody wrote");
  assert.equal((await librarian.handover(task, "s3", undefined, true))!.report, undefined, "not a conversation they left");
  assert.equal((await librarian.handover(task, "s3", "missing", true))!.report, undefined, "from another conversation");
  task.history!.unshift(said("r3", "s1", clock.now, "And three?"));
  librarian.runStarted(task, "s1", clock.now);
  librarian.runStarted(task, "s4", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  librarian.digestSoon(task, "s1");
  await flush();
  const told = (await librarian.handover(task, "s4", "s1", true))!;
  assert.deepEqual([told.capsule, told.report], ["From the model", "Report r3"], "beside a model's summary too");
  assert.equal(model.calls.length, 1);
});

test("a handover never asks the model; the summary it is asked for afterwards serves the next one", async (t) => {
  const { librarian, model, task } = leftConversation(t);
  assert.match((await librarian.handover(task, "s2"))!.capsule, /Book the train/);
  assert.match((await librarian.handover(task, "s2", "s1", true))!.capsule, /Book the train/, "nor for a person");
  assert.equal(model.calls.length, 0);
  librarian.digestSoon(task, "s1");
  librarian.digestSoon(task, "s1");
  await flush();
  assert.equal(model.calls.length, 1, "once");
  assert.equal((await librarian.handover(task, "s2", "s1", true))!.capsule, "From the model");
  librarian.digestSoon(task, "s1");
  assert.equal(model.calls.length, 1, "one that is summarised is left alone");
});

test("a handover is there while the model hangs, and a late summary is still kept", async (t) => {
  const { cells, librarian, model, task } = leftConversation(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let late!: (text: string) => void;
  model.reply = () => new Promise((resolve) => { late = resolve; });
  librarian.digestSoon(task, "s1");
  const ticking = librarian.tick([task]);
  await flush();
  assert.equal(model.calls.length, 1, "the tick does not ask a second time for the same cell");
  const handed = (await librarian.handover(task, "s2", "s1", true))!;
  assert.match(handed.capsule, /Book the train/);
  assert.deepEqual(handed.threads, []);
  t.mock.timers.tick(DIGEST_TIMEOUT_MS);
  await ticking;
  await flush();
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
  archive.put("a1", said("r0", "s2", START - MINUTE, "How it began"));
  archive.close();
  const other = lockOut(t, archiveFile);
  assert.equal(archive.page("a1", "", 9), undefined, "a read that did not happen is not an empty archive");
  await librarian.tick([task]);
  assert.ok(cells.get("a1", "s2"));
  assert.equal(cells.get("a1", "s1"), undefined);

  other.close();
  // The agent that could not be read waits its turn.
  for (let i = 0; i < 10; i += 1) await librarian.tick([task]);
  assert.match(cells.get("a1", "s1")!.capsule!, /Older/);
  assert.match(cells.get("a1", "s2")!.capsule!, /How it began[^]*Newer/, "what was made without the archive is made again");
  assert.equal(model.calls.length, 0);
});

test("a summary backfilled without the archive is made again after a restart", async (t) => {
  const { archiveFile, cells, archive, librarian, model, start } = library(t, "older.sqlite");
  t.mock.method(console, "warn", () => {});
  // s3 has nothing to say without the archive.
  const task = agentOf([said("r2", "s2", START, "Newer"), run("r3", "s3", START, { signal: "quiet" })]);
  archive.put("a1", said("r0", "s2", START - MINUTE, "How it began"));
  archive.put("a1", said("r1", "s3", START - MINUTE, "What was asked"));
  archive.close();
  const other = lockOut(t, archiveFile);
  await librarian.tick([task]);
  const read = () => ["s2", "s3"].map((id) => cells.get("a1", id)!);
  assert.deepEqual(read().map((cell) => cell.capsuleSource), ["runs-partial", "runs-partial"]);
  librarian.stop();

  other.close();
  const restarted = start();
  t.after(() => restarted.stop());
  await restarted.tick([task]);
  const [began, asked] = read();
  assert.match(began!.capsule!, /How it began[^]*Newer/);
  assert.match(asked!.capsule!, /What was asked/);
  assert.deepEqual([began!.capsuleSource, asked!.capsuleSource], ["runs", "runs"]);
  assert.equal(model.calls.length, 0);
});

test("an agent whose archive cannot be read does not hold the backfill, and is tried every 10th tick", async (t) => {
  const { cells, archive, librarian } = library(t);
  const page = archive.page.bind(archive);
  const tried: string[] = [];
  t.mock.method(archive, "page", (agentId: string, after: string, limit: number) => {
    tried.push(agentId);
    return agentId === "a1" ? undefined : page(agentId, after, limit);
  });
  const [x, y] = ["a1", "a2"].map((id) => agentOf([run("r1", "s1", START)], { id }));
  // As the server ticks: one agent at a time, all of them sharing what one tick may do.
  const serverTick = async () => {
    const share = { ask: true, backfill: true };
    for (const task of [x!, y!]) await librarian.tick([task], share);
  };
  await serverTick();
  await serverTick();
  assert.equal(cells.get("a2", "s1")?.state, "digested");
  for (let i = 2; i < 10; i += 1) await serverTick();
  assert.deepEqual(tried, ["a1", "a2"], "not again within ten ticks");
  await serverTick();
  assert.deepEqual(tried, ["a1", "a2", "a1"]);
});

test("backfill makes summaries only for sessions without a cell, and lets others work in between", async (t) => {
  const { cells, archive, librarian, model, pages } = library(t);
  for (let i = 0; i < 1_000; i += 1) archive.put("a1", run(`r${i}`, `s${i}`, START - i * MINUTE));
  cells.backfill("a1", Array.from({ length: 990 }, (_, i) => ({ sessionId: `s${i}`, openedAt: 1, movedAt: 1 })));
  const inserts = t.mock.method(cells, "backfill");
  const task = agentOf([]);
  librarian.runStarted(task, "now", START);
  await librarian.handover(task, "now", undefined, true);
  assert.equal(pages.read, 0, "a run never waits for the archive's whole list");

  let turns = 0;
  let turn = setImmediate(function again() { turns += 1; turn = setImmediate(again); });
  await librarian.tick([task]);
  clearImmediate(turn);
  assert.ok(turns >= 5, `the event loop went round ${turns} times`);
  assert.equal(inserts.mock.calls.reduce((sum, call) => sum + call.arguments[1].length, 0), 10);
  assert.match(cells.get("a1", "s999")!.capsule!, /Report r999/);
  assert.equal(cells.get("a1", "s0")!.capsule, undefined, "a cell that is there is left alone");
  const read = pages.read;
  await librarian.tick([task]);
  assert.equal(pages.read, read, "once");
  assert.equal(model.calls.length, 0);
});

test("one tick backfills one agent, and an agent removed meanwhile gets nothing back", async (t) => {
  const { cells, archive, librarian } = library(t);
  const tasks = ["a1", "a2"].map((id) => agentOf([run("r1", "s1", START)], { id }));
  await librarian.tick(tasks);
  assert.deepEqual(["a1", "a2"].map((id) => cells.get(id, "s1")?.state), ["digested", undefined]);
  await librarian.tick(tasks);
  assert.equal(cells.get("a2", "s1")!.state, "digested");

  for (let i = 0; i < 250; i += 1) archive.put("a3", run(`r${i}`, `s${i}`, START));
  const ticking = librarian.tick([agentOf([], { id: "a3" })]);
  librarian.agentRemoved("a3");
  await ticking;
  assert.equal(cells.sessionIds("a3")!.size, 0);
});

test("a summary made while the archive was locked is not the last word", async (t) => {
  const { archiveFile, cells, archive, clock, librarian, model } = library(t, "older.sqlite");
  t.mock.method(console, "warn", () => {});
  const task = agentOf([run("r2", "s1", START)]);
  archive.put("a1", said("r1", "s1", START - MINUTE, "How it began"));
  archive.close();
  librarian.runStarted(task, "s1", START);
  const other = lockOut(t, archiveFile);
  assert.equal(archive.bySession("a1", "s1"), undefined);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.capsuleSource], ["closed", "runs"]);
  for (let i = 0; i < 7; i += 1) {
    await librarian.tick([task]);
    clock.now += 160 * MINUTE;
  }
  assert.equal(cells.get("a1", "s1")!.state, "closed", "however long the lock lasts");
  assert.equal(model.calls.length, 0, "nor is the model asked about half of it");
  other.close();
  // The idle s2, which has no runs, is due too: a tick takes one cell.
  await librarian.tick([task]);
  await librarian.tick([task]);
  assert.match(model.calls[0]!.prompt, /How it began/);
  assert.equal(cells.get("a1", "s1")!.capsule, "From the model");
});

test("ticks that could not ask the model for a locked archive use up none of its attempts", async (t) => {
  const { archiveFile, cells, archive, clock, librarian, model } = library(t, "older.sqlite");
  t.mock.method(console, "warn", () => {});
  const task = agentOf([said("r1", "s1", START, "Book the train")]);
  archive.put("a1", run("r0", "s0", START));
  archive.close();
  cells.open("a1", "s1", START);
  cells.close("a1", "s1", START, "asked");
  const other = lockOut(t, archiveFile);
  for (let i = 0; i < 5; i += 1) {
    await librarian.tick([task]);
    assert.ok(cells.get("a1", "s1")!.digestNextAt! > clock.now, "put off all the same");
    clock.now += 160 * MINUTE;
  }
  assert.equal(model.calls.length, 0);
  other.close();
  model.reply = async () => { throw new Error("no model"); };
  // The backfill that met the lock has its own wait; this one is about the digest.
  await librarian.tick([task]);
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([model.calls.length, cell.state, cell.digestAttempts], [1, "closed", 1]);
});

test("without a small model no attempt or call is used up, and it is tried in an hour", async (t) => {
  const { cells, clock, librarian, model, task } = leftConversation(t);
  model.reply = async () => undefined;
  assert.match((await librarian.handover(task, "s2", "s1", true))!.capsule, /Book the train/);
  librarian.digestSoon(task, "s1");
  await flush();
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.digestAttempts, cell.digestNextAt], ["closed", 0, clock.now + 60 * MINUTE]);
  librarian.digestSoon(task, "s1");
  await librarian.tick([task]);
  assert.equal(model.calls.length, 1, "a waiting person does not bring it forward");
  const day = new Date(clock.now).toISOString().slice(0, 10);
  assert.equal(cells.spend("a1", day, 1), true, "the day's calls are all there");
  clock.now += 60 * MINUTE;
  model.reply = async () => answer("From the model");
  await librarian.tick([task]);
  assert.equal(cells.get("a1", "s1")!.capsule, "From the model");
});

test("a session closed and summarised before the run that leaves it keeps its digest", async (t) => {
  const { cells, clock, librarian, model, task } = leftConversation(t);
  await librarian.tick([task]);
  librarian.runStarted(task, "s3", clock.now += MINUTE, { sessionId: "s1", reason: "idle" });
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.capsule], ["digested", "From the model"]);
  assert.equal(model.calls.length, 1);
});

test("a damaged file stops nothing: no handover, no model call, no reading over and over", async (t) => {
  const { file, clock, librarian, model, pages } = library(t);
  writeFileSync(file, "not a sqlite database at all");
  const warn = t.mock.method(console, "warn", () => {});
  const task = agentOf([said("r1", "s1", START, "Hello")]);
  librarian.runStarted(task, "s1", START);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  assert.equal(await librarian.handover(task, "s2", "s1", true), undefined);
  for (let i = 0; i < 3; i += 1) await librarian.tick([task]);
  assert.deepEqual([model.calls.length, pages.read], [0, 0]);
  assert.equal(warn.mock.callCount(), 2, "each store says so once");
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
    cells, runsOf: () => { throw new Error("unreadable"); }, archived: () => { throw new Error("unreadable"); }, complete: async () => undefined, now: () => START,
  });
  librarian.runStarted(agentOf(), "s2", START, { sessionId: "s1", reason: "asked" });
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /^\[schedule\] librarian /);
  assert.equal(cells.get("a1", "s2")!.state, "open", "its own cell does not depend on the one it left");
});

const KEY = "sk-ant-api03-Zk9wQ2xLm8Rt5VbN";
const PASSWORD = "hunter2correct";
const leaks = (value: unknown): string[] => {
  const text = JSON.stringify(value);
  return [KEY, "Zk9wQ2xL", PASSWORD].filter((secret) => text.includes(secret));
};
/** A conversation whose words, report, headline and need each hold a secret, left for `s2`. */
function secretConversation(t: TestContext) {
  const lib = library(t);
  const task = agentOf([said("r1", "s1", START, `use password=${PASSWORD} for the test site`)]);
  Object.assign(task.history![0]!, {
    headline: `Signed in with ${KEY}`,
    summary: `Set up the site.\nThe key is ${KEY}\npassword: ${PASSWORD}`,
    needs: [{ text: `Rotate ${KEY}` }],
  });
  lib.librarian.runStarted(task, "s1", START);
  return { ...lib, task };
}

test("no secret reaches a summary made from the runs, stored or handed over", async (t) => {
  const { cells, clock, librarian, task } = secretConversation(t);
  const open = (await librarian.handover(task, "s2"))!;
  assert.match(open.capsule, /for the test site/);
  assert.match(open.capsule, /Still open: Rotate \[redacted token\]/);
  assert.deepEqual(leaks(open), []);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  assert.match(cells.get("a1", "s1")!.capsule!, /password=\[redacted\]/);
  assert.deepEqual(leaks(cells.get("a1", "s1")), []);
});

test("no secret reaches a backfilled summary", async (t) => {
  const { cells, librarian, archive } = library(t);
  archive.put("a1", said("r1", "s1", START, `use password=${PASSWORD} with ${KEY}`));
  await librarian.tick([agentOf([])]);
  assert.match(cells.get("a1", "s1")!.capsule!, /password=\[redacted\]/);
  assert.deepEqual(leaks(cells.get("a1", "s1")), []);
});

test("no secret is sent to the small model", async (t) => {
  const { clock, librarian, model, task } = secretConversation(t);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  await librarian.tick([task]);
  assert.match(model.calls[0]!.prompt, /for the test site/);
  assert.deepEqual(leaks(model.calls), []);
});

test("no secret in the small model's answer is stored or handed over", async (t) => {
  const { cells, clock, librarian, model, task } = secretConversation(t);
  // The key stands where the summary is cut: it is cleaned before that.
  const edge = "x".repeat(1_190);
  model.reply = async () => JSON.stringify({
    capsule: `${edge} ${KEY}`,
    threads: [{ text: `Test password=${PASSWORD}`, open: true }],
    facts: [{ text: `The key is ${KEY}`, fromPerson: true }],
    keywords: [KEY, "site"],
  });
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  await librarian.tick([task]);
  const cell = cells.get("a1", "s1")!;
  assert.equal(cell.capsuleSource, "model");
  assert.doesNotMatch(cell.capsule!, /sk-/);
  assert.deepEqual([cell.digest!.threads[0]!.text, cell.digest!.facts, cell.digest!.keywords],
    ["Test password=[redacted]", [{ text: "The key is [redacted token]", fromPerson: true }], ["[redacted token]", "site"]]);
  assert.deepEqual(leaks([cell, await librarian.handover(task, "s2", "s1", true)]), []);
});

test("no secret reaches the quoted report", async (t) => {
  const { clock, librarian, task } = secretConversation(t);
  librarian.runStarted(task, "s2", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  const handed = (await librarian.handover(task, "s2", "s1", true))!;
  assert.equal(handed.report, "Signed in with [redacted token]\nSet up the site.\nThe key is [redacted token]\npassword: [redacted]");
  assert.deepEqual(leaks(handed), []);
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
  assert.deepEqual(archive.bySession("a1", "s1")!.map((item) => item.runId), ["r1"]);
  assert.deepEqual(archive.page("a1", "", 1)!.map((item) => item.runId), ["r1"]);
  assert.deepEqual(archive.page("a1", "r1", 5)!.map((item) => item.runId), ["r2"]);
  assert.deepEqual([archive.page("a3", "", 5), archive.bySession("a3", "s1")], [[], []]);
});

/** A memory that notes what it is given. `upsertAnswer`: what it says of a record. */
function remembering() {
  const upserts: (Omit<AgentRecordInput, "key"> & { key: string })[] = [];
  const saved: AgentRecordInput[] = [];
  const state: { upsertAnswer: () => Promise<boolean | undefined>; saveFails: boolean } = { upsertAnswer: async () => true, saveFails: false };
  const memory: AgentMemory = {
    serves: (task) => Boolean(task.ownerUserId),
    upsert: async (_task, key, record) => { upserts.push({ ...record, key }); return state.upsertAnswer(); },
    save: async (_task, records) => {
      saved.push(...records);
      return { refused: [], failed: state.saveFails ? records.map((_, index) => index) : [] };
    },
    reader: async () => undefined,
    recall: async () => undefined,
    episodes: async () => [],
    months: async () => [],
    writeMonth: async () => false,
    retire: async () => false,
    forgetCell: async () => ({ records: 0, rebuild: [] }),
    sourceDeleted: async () => true,
    find: async () => undefined,
    get: async () => undefined,
    erase: async () => {},
    retryErases: async () => {},
    mark: () => undefined,
    markOwnerRemoved: () => {},
    dropMark: () => {},
  };
  const of = (key: string) => upserts.filter((item) => item.key === key);
  return { memory, upserts, saved, state, of };
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await flush(); };

const withFacts = (threads = [{ text: "Reply to Ann", open: true }, { text: "Old matter", open: false }]) => JSON.stringify({
  capsule: "From the model", threads, keywords: ["ann"],
  facts: [{ text: "Ann is away", fromPerson: true }, { text: "The page says so", fromPerson: false }],
});

/** A conversation with a memory, left for `s2`. */
function leftWithMemory(t: TestContext, history = [said("r1", "s1", START, "Book the train")], over: Partial<ScheduleTask> = {}) {
  const kept = remembering();
  const lib = library(t, "runs.sqlite", kept.memory);
  const task = agentOf(history, over);
  lib.librarian.runStarted(task, "s1", START);
  lib.clock.now = START + MINUTE;
  lib.librarian.runStarted(task, "s2", lib.clock.now, { sessionId: "s1", reason: "asked" });
  return { ...lib, ...kept, task };
}

test("a summary from the runs is mirrored as the session's one episode, with no facts", async (t) => {
  const { upserts, saved, cells } = leftWithMemory(t);
  assert.equal(upserts.length, 0, "the run is not held up");
  await settle();
  const capsule = cells.get("a1", "s1")!.capsule!;
  assert.deepEqual(upserts, [{
    key: "episode:s1", title: capsule, body: capsule, tags: ["kind:episode"], aliases: [], lifecycle: "active", sessionId: "s1",
  }]);
  assert.deepEqual(saved, []);
});

test("a model's summary updates the episode under the same key and keeps threads and facts", async (t) => {
  const { model, librarian, task, of, saved, upserts } = leftWithMemory(t);
  model.reply = async () => withFacts();
  await librarian.tick([task]);
  await settle();
  const episode = of("episode:s1").at(-1)!;
  assert.deepEqual([episode.title, episode.body, episode.aliases], ["Reply to Ann", "From the model", ["ann"]]);
  const threads = upserts.filter((item) => item.key.startsWith("thread:s1:"));
  assert.deepEqual(threads.map((item) => [item.body, item.tags, item.sessionId]), [
    ["Reply to Ann", ["kind:thread", "open"], "s1"], ["Old matter", ["kind:thread", "closed"], "s1"],
  ]);
  assert.deepEqual(saved.map((item) => [item.key, item.body, item.lifecycle, item.sessionId, item.tags]), [
    ["fact:a1:s1:0", "Ann is away", "active", "s1", []],
    ["fact:a1:s1:1", "The page says so", "candidate", "s1", []],
  ]);
});

test("without the person's words in the session every fact waits for them", async (t) => {
  const { model, librarian, task, saved } = leftWithMemory(t, [run("r1", "s1", START), run("r2", "s1", START + 1_000)]);
  model.reply = async () => withFacts();
  await librarian.tick([task]);
  await settle();
  assert.deepEqual(saved.map((item) => item.lifecycle), ["candidate", "candidate"]);
});

test("a thread the newer summary no longer has is closed", async (t) => {
  const { model, librarian, task, clock, upserts } = leftWithMemory(t);
  model.reply = async () => withFacts();
  await librarian.tick([task]);
  await settle();
  const first = upserts.length;
  // The conversation goes on and is left again; the model now finds one thread.
  librarian.runStarted(task, "s1", clock.now);
  librarian.runStarted(task, "s3", clock.now += MINUTE, { sessionId: "s1", reason: "asked" });
  model.reply = async () => withFacts([{ text: "Reply to Bo", open: true }]);
  await librarian.tick([task]);
  await settle();
  const keyOf = (body: string) => new Set(upserts.filter((item) => item.body === body && item.key.startsWith("thread:")).map((item) => item.key));
  const last = (body: string) => upserts.slice(first).findLast((item) => item.body === body)!.tags;
  assert.deepEqual(last("Reply to Bo"), ["kind:thread", "open"]);
  assert.deepEqual(last("Reply to Ann"), ["kind:thread", "closed"], "its record is closed, not given to the new thread");
  assert.deepEqual(last("Old matter"), ["kind:thread", "closed"]);
  assert.equal(keyOf("Reply to Ann").size, 1, "a thread keeps its record");
  assert.notDeepEqual(keyOf("Reply to Bo"), keyOf("Reply to Ann"));
});

test("a mirror that fails leaves the capsule and is tried on the next tick", async (t) => {
  for (const failure of [async () => false, async () => { throw new Error("locked"); }]) {
    const { cells, librarian, task, state, upserts } = leftWithMemory(t, [run("r1", "s1", START)]);
    state.upsertAnswer = failure;
    await settle();
    assert.match(cells.get("a1", "s1")!.capsule!, /Report r1/);
    state.upsertAnswer = async () => true;
    const before = upserts.length;
    await librarian.tick([task], { ask: false, backfill: false });
    await settle();
    assert.equal(upserts.length, before + 1);
    await librarian.tick([task], { ask: false, backfill: false });
    assert.equal(upserts.length, before + 1, "not again once it is kept");
  }
});

test("facts that were not kept are tried again", async (t) => {
  const { model, librarian, task, state, saved } = leftWithMemory(t);
  await settle();
  state.saveFails = true;
  model.reply = async () => withFacts();
  await librarian.tick([task]);
  await settle();
  state.saveFails = false;
  await librarian.tick([task]);
  assert.equal(saved.length, 4);
});

test("memory that is not available is not asked again", async (t) => {
  const { librarian, task, state, upserts } = leftWithMemory(t);
  state.upsertAnswer = async () => undefined;
  await settle();
  await librarian.tick([task], { ask: false, backfill: false });
  assert.equal(upserts.length, 1);
});

test("a forgotten cell mirrors nothing, also when it is forgotten while being mirrored", async (t) => {
  const early = leftWithMemory(t);
  const forget = (file: string) => {
    const db = new DatabaseSync(file);
    db.prepare("UPDATE cells SET state = 'forgotten', capsule = NULL WHERE session_id = 's1'").run();
    db.close();
  };
  forget(early.file);
  await settle();
  assert.deepEqual(early.upserts, []);

  const late = leftWithMemory(t);
  await settle();
  late.upserts.length = 0;
  late.model.reply = async () => withFacts();
  late.state.upsertAnswer = async () => { forget(late.file); return true; };
  // The runs' summary is mirrored again by the tick, and the cell goes meanwhile.
  await late.librarian.tick([late.task], { ask: false, backfill: false });
  late.librarian.runStarted(late.task, "s1", late.clock.now);
  await settle();
  const one = leftWithMemory(t, [run("r1", "s1", START)]);
  one.state.upsertAnswer = async () => false;
  await settle();
  forget(one.file);
  one.upserts.length = 0;
  await one.librarian.tick([one.task], { ask: false, backfill: false });
  assert.deepEqual(one.upserts, []);

  const amid = leftWithMemory(t);
  await settle();
  amid.upserts.length = 0;
  amid.saved.length = 0;
  amid.model.reply = async () => withFacts();
  amid.state.upsertAnswer = async () => { forget(amid.file); return true; };
  await amid.librarian.tick([amid.task]);
  await settle();
  assert.deepEqual([amid.upserts.length, amid.saved.length], [1, 0], "nothing after the person forgot it");
});

test("the backfill mirrors what it summarises", async (t) => {
  const kept = remembering();
  const { librarian } = library(t, "runs.sqlite", kept.memory);
  await librarian.tick([agentOf([said("r1", "s1", START - 1_000_000, "Old words")])]);
  await settle();
  assert.equal(kept.of("episode:s1").length > 0, true);
  assert.match(kept.of("episode:s1")[0]!.body, /Old words/);
});

test("each compaction of a session is kept as a part of its own", async (t) => {
  const kept = remembering();
  const { librarian } = library(t, "runs.sqlite", kept.memory);
  const task = agentOf();
  await librarian.compacted(task, "s1", "We booked the train. token=ghp_0123456789abcdefghijABCDEFGHIJ012345", 7);
  await librarian.compacted(task, "s1", "x".repeat(3_000), 19);
  assert.deepEqual(kept.upserts.map((item) => [item.key, item.tags, item.sessionId, item.lifecycle]), [
    ["episode:s1:7", ["kind:episode", "part"], "s1", "active"],
    ["episode:s1:19", ["kind:episode", "part"], "s1", "active"],
  ]);
  assert.ok(!kept.upserts[0]!.body.includes("ghp_0123456789"));
  assert.equal(kept.upserts[1]!.body.length, 1200);
  await librarian.compacted(agentOf([], { ownerUserId: undefined }), "s1", "No owner", 3);
  assert.equal(kept.upserts.length, 2);
});

const HOUR = 60 * MINUTE;

/** Sessions as the session service would answer for them. */
function sessionsFake() {
  const fake = {
    states: new Map<string, SessionState | undefined>(),
    archived: [] as string[],
    refuse: false,
    service: {
      state: async (_task: ScheduleTask, sessionId: string) =>
        (fake.states.has(sessionId) ? fake.states.get(sessionId) : { state: "idle", lastAt: START } satisfies SessionState),
      archive: async (_task: ScheduleTask, sessionId: string) => {
        if (fake.refuse) throw new Error("no");
        fake.archived.push(sessionId);
        return true;
      },
    } as LibrarianSessions,
  };
  return fake;
}

/** One finished, digested conversation `s1` started at START. */
function finished(t: TestContext, history: ScheduleRunRecord[] = [run("r1", "s1", START)], over: Partial<ScheduleTask> = {}) {
  const sessions = sessionsFake();
  const kit = library(t, "runs.sqlite", undefined, sessions.service);
  const task = agentOf(history, over);
  kit.librarian.runStarted(task, "s1", START);
  kit.cells.close(task.id, "s1", START, "idle");
  kit.cells.setCapsule(task.id, "s1", "Summary", "runs", { done: true });
  const at = async (ms: number) => { kit.clock.now = START + ms; await kit.librarian.tick([task]); };
  return { ...kit, sessions, task, at };
}
const stateOf = (kit: { cells: CellStore }, sessionId = "s1") => kit.cells.get("a1", sessionId)!.state;

test("a summarised session is archived after 24 hours, not before", async (t) => {
  const kit = finished(t);
  await kit.at(23 * HOUR);
  assert.deepEqual([kit.sessions.archived, stateOf(kit)], [[], "digested"]);
  await kit.at(25 * HOUR);
  assert.deepEqual([kit.sessions.archived, stateOf(kit)], [["s1"], "archived"]);
});

test("the current, a busy, a lately restored or a foreign session is not archived", async (t) => {
  const current = finished(t, [run("r1", "s1", START)], { lastSessionId: "s1" });
  await current.at(25 * HOUR);
  assert.deepEqual(current.sessions.archived, []);
  for (const state of [{ state: "busy" }, { state: "idle", lastAt: START + 24 * HOUR }, undefined] as const) {
    const kit = finished(t);
    kit.sessions.states.set("s1", state);
    await kit.at(25 * HOUR);
    assert.deepEqual([kit.sessions.archived, stateOf(kit)], [[], "digested"]);
  }
});

test("a light check's session is archived by age and is none of the conversations to go on from", async (t) => {
  const sessions = sessionsFake();
  const kit = library(t, "runs.sqlite", undefined, sessions.service);
  const check = run("r1", "s1", START, { light: true });
  const task = agentOf([check]);
  assert.equal(await kit.librarian.lightSettled(task, check), false);
  assert.deepEqual([sessions.archived, stateOf(kit)], [[], "light"]);
  const at = async (ms: number) => { kit.clock.now = START + ms; await kit.librarian.tick([task]); };
  await at(23 * HOUR);
  assert.deepEqual([sessions.archived, stateOf(kit)], [[], "light"]);
  assert.deepEqual(kit.cells.recent("a1", 5), []);
  await at(25 * HOUR);
  assert.deepEqual([sessions.archived, stateOf(kit)], [["s1"], "archived"]);
  assert.deepEqual(kit.cells.recent("a1", 5), []);
  assert.equal(await kit.librarian.handover(task, "s9", undefined, true), undefined);
  assert.equal(kit.model.calls.length, 0, "it gets no summary");
});

test("only a quiet light check that ended well is put away at once", async (t) => {
  const sessions = sessionsFake();
  const asked: string[] = [];
  sessions.service.deleteLight = async (_task, check) => { asked.push(check.runId); return true; };
  const { librarian, cells } = library(t, "runs.sqlite", undefined, sessions.service);
  const checks = [
    run("news", "s1", START, { light: true }), run("failed", "s2", START, { light: true, signal: "quiet", status: "failed" }),
    run("steered", "s3", START, { light: true, signal: "quiet", steered: true }), run("quiet", "s4", START, { light: true, signal: "quiet" }),
  ];
  const task = agentOf(checks);
  const gone: boolean[] = [];
  for (const check of checks) gone.push(await librarian.lightSettled(task, check));
  assert.deepEqual([gone, asked, sessions.archived], [[false, false, false, true], ["quiet"], []]);
  assert.deepEqual(["s1", "s2", "s3", "s4"].map((id) => cells.get("a1", id)?.state), ["light", "light", "light", undefined]);
});

test("a light check's session can be forgotten, archived or not", async (t) => {
  for (const archived of [false, true]) {
    const { librarian, cells } = library(t, "runs.sqlite", remembering().memory);
    const check = run("r1", "s1", START, { light: true });
    const task = agentOf([check]);
    await librarian.lightSettled(task, check);
    if (archived) cells.archived("a1", "s1", START + MINUTE);
    assert.deepEqual(await librarian.forget(task, "s1"), { records: 0 });
    assert.equal(cells.get("a1", "s1")!.state, "forgotten");
  }
});

test("a restored session waits a full day again", async (t) => {
  const kit = finished(t);
  kit.sessions.states.set("s1", { state: "idle", lastAt: START + 30 * HOUR });
  await kit.at(40 * HOUR);
  assert.deepEqual(kit.sessions.archived, []);
  await kit.at(55 * HOUR);
  assert.deepEqual(kit.sessions.archived, ["s1"]);
  kit.librarian.runStarted(kit.task, "s1", START + 60 * HOUR);
  assert.equal(stateOf(kit), "open");
});

test("an open question waits seven days, unless the person wrote since", async (t) => {
  const asks = run("r1", "s1", START, { needs: [{ text: "Which?", kind: "question" }] });
  const kit = finished(t, [asks]);
  await kit.at(25 * HOUR);
  assert.deepEqual(kit.sessions.archived, []);
  await kit.at(OPEN_QUESTION_WAIT_MS + MINUTE);
  assert.deepEqual(kit.sessions.archived, ["s1"]);
  const answered = finished(t, [said("r2", "s2", START + HOUR, "That one"), asks]);
  await answered.at(26 * HOUR);
  assert.deepEqual(answered.sessions.archived, ["s1"]);
});

test("a refused archive is tried again an hour later", async (t) => {
  const kit = finished(t);
  kit.sessions.refuse = true;
  await kit.at(25 * HOUR);
  kit.sessions.refuse = false;
  await kit.at(25 * HOUR + MINUTE);
  assert.deepEqual([kit.sessions.archived, stateOf(kit)], [[], "digested"]);
  await kit.at(27 * HOUR);
  assert.deepEqual(kit.sessions.archived, ["s1"]);
});

test("closed cells: without a summary never, with one from the runs when the model is put off", async (t) => {
  const kit = finished(t);
  for (const sessionId of ["bare", "waiting"]) {
    kit.cells.touch("a1", sessionId, START);
    kit.cells.close("a1", sessionId, START, "idle");
  }
  kit.cells.setCapsule("a1", "waiting", "From the runs", "runs", { done: false });
  kit.cells.digestLater("a1", "waiting", START + 30 * 24 * HOUR);
  kit.cells.digestLater("a1", "bare", START + 30 * 24 * HOUR);
  for (let minute = 0; minute < 4; minute += 1) await kit.at(25 * HOUR + minute * MINUTE);
  assert.deepEqual(kit.sessions.archived.sort(), ["s1", "waiting"]);
  assert.equal(stateOf(kit, "bare"), "closed");
});

test("one session a tick, a day's cap for each agent, none for an ineligible one", async (t) => {
  const sessions = sessionsFake();
  const kit = library(t, "runs.sqlite", undefined, sessions.service);
  kit.cells.backfill("a1", Array.from({ length: ARCHIVE_DAILY_CAP + 5 }, (_, index) => (
    { sessionId: `s${index}`, openedAt: START, movedAt: START })));
  kit.clock.now = START + 25 * HOUR;
  await kit.librarian.tick([agentOf([], { source: "loop-file" })]);
  await kit.librarian.tick([agentOf()]);
  assert.equal(sessions.archived.length, 1);
  for (let index = 0; index < ARCHIVE_DAILY_CAP + 4; index += 1) await kit.librarian.tick([agentOf()]);
  assert.equal(sessions.archived.length, ARCHIVE_DAILY_CAP);
});

test("conversations that can never be archived do not starve the later ones", async (t) => {
  const held: string[] = [];
  const sessions = sessionsFake();
  const service = { ...sessions.service, state: async (task: ScheduleTask, id: string): Promise<SessionState | undefined> =>
    (id.startsWith("pinned") ? (held.push(id), { state: "busy" }) : sessions.service.state(task, id)) };
  const kit = library(t, "runs.sqlite", undefined, service);
  kit.cells.backfill("a1", [
    ...Array.from({ length: 210 }, (_, index) => ({ sessionId: `pinned${index}`, openedAt: START, movedAt: START })),
    { sessionId: "later", openedAt: START, movedAt: START + MINUTE },
  ]);
  kit.clock.now = START + 25 * HOUR;
  for (let index = 0; index < 215; index += 1) {
    kit.clock.now += MINUTE;
    await kit.librarian.tick([agentOf()]);
  }
  assert.deepEqual(sessions.archived, ["later"]);
});

test("only this agent's own agent session is told of", async () => {
  const projection = { id: "s1", projectId: "p", purpose: "agent", status: "idle", updatedAt: 5 } as never;
  const service = (over: object = {}, maker = "a1") => async () => ({
    events: async () => [{ type: "schedule/run-started", data: { taskId: maker } }],
    snapshot: async () => ({ ...(projection as object), ...over }),
    queueList: async () => [],
  }) as never;
  const task = { id: "a1", projectId: "p" } as ScheduleTask;
  assert.deepEqual(await agentSessionState(task, "s1", projection, service()), { state: "idle", lastAt: 5 });
  assert.equal(await agentSessionState(task, "s1", projection, service({}, "a2")), undefined);
  assert.equal(await agentSessionState(task, "s1", { ...(projection as object), purpose: undefined } as never, service()), undefined);
  assert.deepEqual(await agentSessionState(task, "s1", projection, service({ status: "waiting" })), { state: "busy", running: true });
  for (const over of [{ attention: { questions: 0, permissions: 1 } }, { pinned: { position: 0 } }]) {
    assert.deepEqual(await agentSessionState(task, "s1", projection, service(over)), { state: "busy" });
  }
  assert.deepEqual(await agentSessionState(task, "s1", undefined, service()), { state: "gone" });
});
