import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ScheduleRunRecord } from "../src/index.ts";
import { CellStore } from "../src/cellStore.ts";
import { RUNS_SCHEMA_VERSION, RunArchive, archiveFileFor, ensureRunsSchema } from "../src/runArchive.ts";

type Cleanup = { after(fn: () => void): void };

function runsFile(t: Cleanup): string {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agent-cells-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return archiveFileFor(join(dir, "schedule.json"));
}

function storeAt(t: Cleanup, file = runsFile(t)): CellStore {
  const cells = new CellStore(file);
  t.after(() => cells.release());
  return cells;
}

const digest = { capsule: "Digest", threads: [{ text: "Reply to Ann", open: true }], facts: [{ text: "Ann is away", fromPerson: true }], keywords: ["ann"] };
const none: ReadonlySet<string> = new Set();

test("touch opens a cell, a second touch only moves it", (t) => {
  const cells = storeAt(t);
  assert.deepEqual(cells.touch("a1", "s1", 10), {
    agentId: "a1", sessionId: "s1", state: "open", openedAt: 10, movedAt: 10, digestAttempts: 0,
  });
  assert.equal(cells.setBase("a1", "s1", 500), 500);
  const moved = cells.touch("a1", "s1", 20);
  assert.deepEqual([moved.state, moved.openedAt, moved.movedAt, moved.baseTokens], ["open", 10, 20, 500]);
  assert.deepEqual(cells.get("a1", "s1"), moved);
  assert.equal(cells.get("a2", "s1"), undefined, "another agent has its own cells");
});

test("setBase keeps the first value, and makes no cell", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "s1", 10);
  assert.equal(cells.get("a1", "s1")!.baseTokens, undefined);
  assert.equal(cells.setBase("a1", "s1", 70_000), 70_000);
  assert.equal(cells.setBase("a1", "s1", 90_000), 70_000, "written once");
  assert.equal(cells.get("a1", "s1")!.baseTokens, 70_000);
  assert.equal(cells.setBase("a1", "s2", 5), undefined);
  assert.equal(cells.get("a1", "s2"), undefined);
});

test("close moves open to closed once and keeps the first reason", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "s1", 10);
  cells.close("a1", "s1", 20, "budget");
  cells.close("a1", "s1", 30, "idle");
  const cell = cells.get("a1", "s1")!;
  assert.deepEqual([cell.state, cell.closedAt, cell.closedReason, cell.digestNextAt], ["closed", 20, "budget", 20]);
  cells.close("a1", "missing", 30, "idle");
  assert.equal(cells.get("a1", "missing"), undefined);
});

test("open adds a cell that is not there and leaves one that is", (t) => {
  const cells = storeAt(t);
  assert.deepEqual([...cells.sessionIds("a1")!], []);
  cells.open("a1", "s1", 10);
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.movedAt], ["open", 10]);
  cells.close("a1", "s1", 20, "idle");
  cells.open("a1", "s1", 30);
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.movedAt], ["closed", 10]);
  assert.deepEqual([...cells.sessionIds("a1")!], ["s1"]);
});

test("a digest can be put off without an attempt, and a call given back", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "s1", 10);
  cells.digestLater("a1", "s1", 50);
  assert.equal(cells.get("a1", "s1")!.digestNextAt, undefined, "an open cell has none to put off");
  cells.close("a1", "s1", 20, "idle");
  cells.digestLater("a1", "s1", 50);
  assert.deepEqual([cells.get("a1", "s1")!.digestAttempts, cells.get("a1", "s1")!.digestNextAt], [0, 50]);
  cells.refund("a1", "2026-12-24");
  assert.equal(cells.spend("a1", "2026-12-24", 1), true);
  assert.equal(cells.spend("a1", "2026-12-24", 1), false);
  cells.refund("a1", "2026-12-24");
  assert.equal(cells.spend("a1", "2026-12-24", 1), true);
});

test("a run that continues a closed cell opens it again", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "s1", 10);
  cells.close("a1", "s1", 20, "idle");
  cells.digestFailed("a1", "s1", 25);
  cells.setCapsule("a1", "s1", "From the runs", "runs");
  const reopened = cells.touch("a1", "s1", 30);
  assert.deepEqual(reopened, {
    agentId: "a1", sessionId: "s1", state: "open", openedAt: 10, movedAt: 30,
    capsule: "From the runs", capsuleSource: "runs", digestAttempts: 0,
  });

  cells.close("a1", "s1", 40, "idle");
  cells.setCapsule("a1", "s1", "Digest", "model", { digest });
  assert.equal(cells.get("a1", "s1")!.state, "digested");
  const again = cells.touch("a1", "s1", 50);
  assert.deepEqual([again.state, again.capsule, again.capsuleSource, again.closedAt], ["open", "Digest", "model", undefined]);
  assert.deepEqual(again.digest, digest);
});

test("touch leaves a forgotten or archived cell in its state", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  for (const state of ["forgotten", "archived"]) {
    cells.touch("a1", state, 10);
    cells.close("a1", state, 20, "idle");
    setState(file, state, state);
    const cell = cells.touch("a1", state, 30);
    assert.deepEqual([cell.state, cell.movedAt, cell.closedAt, cell.closedReason], [state, 30, 20, "idle"]);
  }
});

test("closeIdle closes cells idle past the window, never a running session", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "idle", 100);
  cells.touch("a1", "running", 100);
  cells.touch("a1", "fresh", 900);
  cells.touch("a2", "other", 100);
  assert.deepEqual(cells.closeIdle("a1", 1_000, 500, new Set(["running"])), ["idle"]);
  assert.deepEqual(["idle", "running", "fresh"].map((id) => cells.get("a1", id)!.state), ["closed", "open", "open"]);
  assert.equal(cells.get("a2", "other")!.state, "open");
  assert.deepEqual([cells.get("a1", "idle")!.closedAt, cells.get("a1", "idle")!.closedReason], [1_000, "idle"]);
  assert.deepEqual(cells.closeIdle("a1", 1_000, 500, new Set(["running"])), []);
});

test("setCapsule finishes a closed cell only when it is done, and never changes another state", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  cells.touch("a1", "s1", 10);
  cells.setCapsule("a1", "s1", "Early", "model");
  assert.equal(cells.get("a1", "s1")!.state, "open");
  cells.close("a1", "s1", 20, "idle");
  cells.setCapsule("a1", "s1", "Runs", "runs");
  assert.equal(cells.get("a1", "s1")!.state, "closed", "a capsule from the runs still waits for the model");
  cells.setCapsule("a1", "s1", "Runs", "runs", { done: true });
  const done = cells.get("a1", "s1")!;
  assert.deepEqual([done.state, done.capsule, done.digestNextAt], ["digested", "Runs", undefined]);

  cells.touch("a1", "s2", 10);
  setState(file, "s2", "forgotten");
  cells.setCapsule("a1", "s2", "Too late", "model");
  assert.deepEqual([cells.get("a1", "s2")!.state, cells.get("a1", "s2")!.capsule], ["forgotten", undefined]);
});

test("recent gives the cells that moved last, without forgotten ones and the named session", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  for (const [id, at] of [["old", 10], ["middle", 20], ["gone", 30], ["current", 40]] as const) {
    cells.touch("a1", id, at);
    cells.setCapsule("a1", id, `Capsule ${id}`, "runs");
  }
  cells.touch("a1", "bare", 50);
  setState(file, "gone", "forgotten");
  const recent = (limit: number, except?: string) => cells.recent("a1", limit, except).map((cell) => cell.sessionId);
  assert.deepEqual(recent(9), ["bare", "current", "middle", "old"], "whatever their state, with or without a capsule");
  assert.deepEqual(recent(2, "current"), ["bare", "middle"]);
  assert.deepEqual(cells.recent("a2", 9), []);
});

test("dueForDigest gives closed cells whose time has come, up to the limit", (t) => {
  const cells = storeAt(t);
  for (const [id, at] of [["s1", 10], ["s2", 20], ["s3", 30]] as const) {
    cells.touch("a1", id, at);
    cells.close("a1", id, at, "idle");
  }
  cells.touch("a1", "open", 5);
  const due = (now: number, limit = 10) => cells.dueForDigest("a1", now, limit).map((cell) => cell.sessionId);
  assert.deepEqual(due(20), ["s1", "s2"], "due as soon as it is closed");
  assert.deepEqual(due(30, 2), ["s1", "s2"]);
  cells.digestFailed("a1", "s1", 100);
  assert.equal(cells.get("a1", "s1")!.digestAttempts, 1);
  assert.deepEqual(due(30), ["s2", "s3"]);
  assert.deepEqual(due(100), ["s2", "s3", "s1"]);
  cells.setCapsule("a1", "s2", "Digest", "model", { digest });
  assert.deepEqual(due(100), ["s3", "s1"]);
});

test("spend allows 20 calls a day and refuses the 21st", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  for (let call = 1; call <= 20; call += 1) assert.equal(cells.spend("a1", "2026-12-24", 20), true, `call ${call}`);
  assert.equal(cells.spend("a1", "2026-12-24", 20), false);
  assert.equal(cells.spend("a1", "2026-12-24", 21), true, "a refusal is not counted");
  assert.equal(cells.spend("a1", "2026-12-25", 20), true);
  assert.equal(cells.spend("a2", "2026-12-24", 20), true);
  assert.equal(cells.spend("a3", "2026-12-24", 0), false);
});

test("a runs.sqlite written before cells existed is migrated in place", (t) => {
  const file = runsFile(t);
  const run = { runId: "r1", status: "ok" };
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE runs (
      agent_id TEXT NOT NULL, run_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (agent_id, run_id)
    );
    CREATE TABLE lines (
      agent_id TEXT NOT NULL, id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
      text TEXT, words TEXT, gist TEXT, weight INTEGER NOT NULL,
      PRIMARY KEY (agent_id, id)
    );
    CREATE INDEX lines_at ON lines (agent_id, at);
  `);
  old.prepare("INSERT INTO runs VALUES (?, ?, ?)").run("a1", "r1", JSON.stringify(run));
  old.prepare("INSERT INTO lines VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run("a1", "r1:report", "r1", "report", 5, "Done", null, null, 1);
  old.close();

  // Whichever handle opens first migrates; both stay open on the one file.
  const cells = storeAt(t, file);
  assert.equal(cells.touch("a1", "s1", 1).state, "open");
  const archive = new RunArchive(file);
  t.after(() => archive.close());
  assert.deepEqual(archive.get("a1", "r1"), run as unknown as ScheduleRunRecord);
  assert.equal(archive.lines("a1", 0, 10).length, 1);
  assert.equal(cells.get("a1", "s1")?.state, "open");

  const db = new DatabaseSync(file);
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, RUNS_SCHEMA_VERSION, "opening the store set it");
  ensureRunsSchema(db);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, RUNS_SCHEMA_VERSION);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()!.n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cells").get()!.n, 1);
});

test("a version 1 file gets the renamed column, with its rows", (t) => {
  const file = runsFile(t);
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE cells (
      agent_id TEXT NOT NULL, session_id TEXT NOT NULL, state TEXT NOT NULL,
      opened_at INTEGER NOT NULL, moved_at INTEGER NOT NULL, closed_at INTEGER, closed_reason TEXT,
      capsule TEXT, capsule_source TEXT, digest TEXT,
      digest_attempts INTEGER NOT NULL DEFAULT 0, digest_next_at INTEGER, used_tokens INTEGER,
      PRIMARY KEY (agent_id, session_id)
    );
    CREATE INDEX cells_state ON cells (agent_id, state, moved_at);
    INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, capsule, capsule_source)
      VALUES ('a1', 's1', 'digested', 3, 4, 'Earlier', 'runs');
    PRAGMA user_version = 1;
  `);
  old.close();
  const read = () => {
    const db = new DatabaseSync(file);
    try {
      return {
        version: db.prepare("PRAGMA user_version").get()!.user_version,
        columns: db.prepare("PRAGMA table_info(cells)").all().map((column) => column.name),
        rows: db.prepare("SELECT * FROM cells").all(),
      };
    } finally {
      db.close();
    }
  };
  assert.deepEqual(storeAt(t, file).get("a1", "s1"), {
    agentId: "a1", sessionId: "s1", state: "digested", openedAt: 3, movedAt: 4,
    capsule: "Earlier", capsuleSource: "runs", digestAttempts: 0,
  });
  const once = read();
  assert.equal(once.version, RUNS_SCHEMA_VERSION);
  assert.ok(once.columns.includes("base_tokens") && !once.columns.includes("used_tokens"));
  const again = storeAt(t, file);
  assert.equal(again.get("a1", "s1")?.capsule, "Earlier");
  assert.deepEqual(read(), once, "opening it again changes nothing");
  assert.equal(again.setBase("a1", "s1", 9), 9);
});

test("a version 2 file gets the index for reading runs by session, with its rows", (t) => {
  const file = runsFile(t);
  const run = { runId: "r1", sessionId: "s1", status: "ok" };
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE runs (
      agent_id TEXT NOT NULL, run_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (agent_id, run_id)
    );
    PRAGMA user_version = 2;
  `);
  old.prepare("INSERT INTO runs VALUES (?, ?, ?)").run("a1", "r1", JSON.stringify(run));
  old.close();

  const prepare = t.mock.method(DatabaseSync.prototype, "prepare");
  const archive = new RunArchive(file);
  t.after(() => archive.close());
  assert.deepEqual(archive.bySession("a1", "s1"), [run as unknown as ScheduleRunRecord]);
  const query = prepare.mock.calls.map((call) => String(call.arguments[0])).find((sql) => sql.includes("json_extract") && sql.startsWith("SELECT"))!;
  prepare.mock.restore();

  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const schema = () => ({
    version: db.prepare("PRAGMA user_version").get()!.user_version,
    objects: db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY name").all(),
    rows: db.prepare("SELECT * FROM runs").all(),
  });
  const once = schema();
  assert.equal(once.version, RUNS_SCHEMA_VERSION);
  assert.equal(once.rows.length, 1);
  assert.ok(!once.objects.some((object) => object.name === "cells"), "the step from 2 only adds the index");
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${query}`).all("a1", "s1").map((row) => String(row.detail)).join("\n");
  assert.match(plan, /runs_session/);

  const again = new RunArchive(file);
  t.after(() => again.close());
  assert.equal(again.bySession("a1", "s1")?.length, 1);
  ensureRunsSchema(db);
  assert.deepEqual(schema(), once, "opening it again changes nothing");
});

test("the archive makes the cell tables too, and a newer version is not lowered", (t) => {
  const file = runsFile(t);
  const archive = new RunArchive(file);
  t.after(() => archive.close());
  archive.put("a1", { runId: "r1", status: "ok", startedAt: 1 } as unknown as ScheduleRunRecord);
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cells").get()!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM cell_budget").get()!.n, 0);
  db.exec("PRAGMA user_version = 7");
  ensureRunsSchema(db);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 7);
});

test("a damaged file leaves the store empty instead of throwing", (t) => {
  const file = runsFile(t);
  writeFileSync(file, "this is not a database, only bytes that stand where one should be ".repeat(20));
  const warn = t.mock.method(console, "warn", () => {});
  assertEmpty(storeAt(t, file));
  assertEmpty(storeAt(t, file));
  assert.equal(warn.mock.callCount(), 1, "said once for the file");
});

test("a file locked while it is opened leaves the store empty until it is free", (t) => {
  const file = runsFile(t);
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  ensureRunsSchema(other);
  other.exec("BEGIN EXCLUSIVE");
  t.mock.method(console, "warn", () => {});
  const cells = storeAt(t, file);
  assertEmpty(cells);
  other.exec("ROLLBACK");
  cells.touch("a1", "s1", 1);
  assert.equal(cells.get("a1", "s1")?.state, "open");
});

test("a lock costs only the calls made under it, in both stores", (t) => {
  const file = runsFile(t);
  const run = (runId: string) => ({ runId, status: "ok", startedAt: 1 }) as unknown as ScheduleRunRecord;
  const cells = storeAt(t, file);
  const archive = new RunArchive(file);
  t.after(() => archive.close());
  cells.touch("a1", "s1", 1);
  archive.put("a1", run("r1"));
  const other = new DatabaseSync(file);
  t.after(() => other.close());
  const warn = t.mock.method(console, "warn", () => {});

  other.exec("BEGIN IMMEDIATE");
  assert.equal(cells.spend("a1", "2026-12-24", 20), false);
  assert.equal(cells.backfill("a1", [{ sessionId: "s2", openedAt: 1, movedAt: 1 }]), 0);
  archive.put("a1", run("r2"));
  assert.equal(cells.get("a1", "s1")?.state, "open", "reading goes on under the lock");
  assert.equal(archive.get("a1", "r1")?.runId, "r1");
  assert.equal(warn.mock.callCount(), 1, "said once for the file");
  other.exec("ROLLBACK");

  assert.equal(cells.spend("a1", "2026-12-24", 20), true);
  assert.equal(cells.backfill("a1", [{ sessionId: "s2", openedAt: 1, movedAt: 1 }]), 1);
  archive.put("a1", run("r2"));
  assert.equal(archive.get("a1", "r2")?.runId, "r2");
});

test("a digest that cannot be read is absent, and the store goes on", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  cells.touch("a1", "s1", 1);
  cells.setCapsule("a1", "s1", "Capsule", "model", { digest });
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  for (const bad of ["{ cut off", "null"]) {
    db.prepare("UPDATE cells SET digest = ?").run(bad);
    const cell = cells.get("a1", "s1");
    assert.deepEqual([cell?.capsule, cell?.digest], ["Capsule", undefined], bad);
  }
  assert.equal(cells.touch("a1", "s2", 2).state, "open");
  assert.equal(cells.get("a1", "s2")?.state, "open");
});

test("reading makes no file", (t) => {
  const file = runsFile(t);
  const cells = storeAt(t, file);
  assert.equal(cells.get("a1", "s1"), undefined);
  assert.deepEqual(cells.recent("a1", 3), []);
  assert.equal(existsSync(file), false);
});

test("backfill inserts only sessions that have no row", (t) => {
  const cells = storeAt(t);
  cells.touch("a1", "s1", 100);
  assert.equal(cells.backfill("a1", [
    { sessionId: "s1", openedAt: 1, movedAt: 2, capsule: "Never" },
    { sessionId: "s2", openedAt: 3, movedAt: 4, capsule: "Earlier" },
    { sessionId: "s3", openedAt: 5, movedAt: 6 },
  ]), 2);
  assert.deepEqual([cells.get("a1", "s1")!.state, cells.get("a1", "s1")!.capsule], ["open", undefined]);
  assert.deepEqual(cells.get("a1", "s2"), {
    agentId: "a1", sessionId: "s2", state: "digested", openedAt: 3, movedAt: 4,
    capsule: "Earlier", capsuleSource: "runs", digestAttempts: 0,
  });
  assert.deepEqual(cells.get("a1", "s3"), {
    agentId: "a1", sessionId: "s3", state: "digested", openedAt: 5, movedAt: 6, digestAttempts: 0,
  });
  assert.equal(cells.backfill("a1", [{ sessionId: "s2", openedAt: 9, movedAt: 9, capsule: "Again" }]), 0);
});

test("removeAgent takes the agent's cells and budget, and nobody else's", (t) => {
  const cells = storeAt(t);
  for (const id of ["a1", "a2"]) {
    cells.touch(id, "s1", 1);
    cells.spend(id, "2026-12-24", 1);
  }
  cells.removeAgent("a1");
  assert.equal(cells.get("a1", "s1"), undefined);
  assert.equal(cells.spend("a1", "2026-12-24", 1), true);
  assert.equal(cells.get("a2", "s1")?.state, "open");
  assert.equal(cells.spend("a2", "2026-12-24", 1), false);
});

/** Later plans archive and forget cells; until then a test puts them there by hand. */
function setState(file: string, sessionId: string, state: string): void {
  const db = new DatabaseSync(file);
  try {
    db.prepare("UPDATE cells SET state = ? WHERE session_id = ?").run(state, sessionId);
  } finally {
    db.close();
  }
}

/** Every method gives its empty value. */
function assertEmpty(cells: CellStore): void {
  assert.deepEqual(cells.touch("a1", "s1", 5), {
    agentId: "a1", sessionId: "s1", state: "open", openedAt: 5, movedAt: 5, digestAttempts: 0,
  });
  assert.equal(cells.setBase("a1", "s1", 7), undefined);
  cells.close("a1", "s1", 6, "idle");
  cells.setCapsule("a1", "s1", "Text", "runs");
  cells.digestFailed("a1", "s1", 7);
  cells.removeAgent("a1");
  assert.deepEqual(cells.closeIdle("a1", 100, 1, none), []);
  assert.equal(cells.get("a1", "s1"), undefined);
  assert.deepEqual(cells.recent("a1", 3), []);
  assert.deepEqual(cells.dueForDigest("a1", 100, 5), []);
  assert.equal(cells.spend("a1", "2026-12-24", 20), false);
  assert.equal(cells.backfill("a1", [{ sessionId: "s1", openedAt: 1, movedAt: 1 }]), 0);
}

test("a version 3 file gets the column for shown records, with its rows", (t) => {
  const file = runsFile(t);
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE cells (
      agent_id TEXT NOT NULL, session_id TEXT NOT NULL, state TEXT NOT NULL,
      opened_at INTEGER NOT NULL, moved_at INTEGER NOT NULL, closed_at INTEGER, closed_reason TEXT,
      capsule TEXT, capsule_source TEXT, digest TEXT,
      digest_attempts INTEGER NOT NULL DEFAULT 0, digest_next_at INTEGER, base_tokens INTEGER,
      PRIMARY KEY (agent_id, session_id)
    );
    INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, capsule, capsule_source, base_tokens)
      VALUES ('a1', 's1', 'digested', 3, 4, 'Earlier', 'runs', 9);
    PRAGMA user_version = 3;
  `);
  old.close();
  const store = storeAt(t, file);
  assert.deepEqual(store.get("a1", "s1"), {
    agentId: "a1", sessionId: "s1", state: "digested", openedAt: 3, movedAt: 4,
    capsule: "Earlier", capsuleSource: "runs", digestAttempts: 0, baseTokens: 9,
  });
  assert.deepEqual(store.shown("a1", "s1"), { keys: [], at: 0 });
  store.markShown("a1", "s1", ["m1@1"], 5);
  assert.deepEqual(storeAt(t, file).shown("a1", "s1"), { keys: ["m1@1"], at: 5 }, "opening it again keeps them");
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  assert.equal(RUNS_SCHEMA_VERSION, 5);
  assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 5);
});

test("a version 4 file gets the column for unfinished forgets, with its rows", (t) => {
  const file = runsFile(t);
  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE cells (
      agent_id TEXT NOT NULL, session_id TEXT NOT NULL, state TEXT NOT NULL,
      opened_at INTEGER NOT NULL, moved_at INTEGER NOT NULL, closed_at INTEGER, closed_reason TEXT,
      capsule TEXT, capsule_source TEXT, digest TEXT,
      digest_attempts INTEGER NOT NULL DEFAULT 0, digest_next_at INTEGER, base_tokens INTEGER, shown TEXT,
      PRIMARY KEY (agent_id, session_id)
    );
    INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at) VALUES ('a1', 's1', 'forgotten', 3, 4);
    PRAGMA user_version = 4;
  `);
  old.close();
  const store = storeAt(t, file);
  assert.equal(store.get("a1", "s1")!.state, "forgotten");
  assert.deepEqual(store.unfinished("a1"), [], "one forgotten before is taken as done");
  assert.equal(store.forget("a1", "s1"), true);
  store.planForget("a1", "s1", ["m1"]);
  assert.deepEqual(storeAt(t, file).unfinished("a1"), ["s1"]);
  assert.deepEqual(store.forgetPlan("a1", "s1"), ["m1"]);
  store.forgetDone("a1", "s1");
  assert.deepEqual(store.unfinished("a1"), []);
});

test("a session's shown records add up to the newest two hundred, or start over", (t) => {
  const store = storeAt(t, runsFile(t));
  store.touch("a1", "s1", 1);
  store.touch("a2", "s1", 1);
  store.markShown("a1", "s1", Array.from({ length: 150 }, (_, index) => `m${index}@1`), 2);
  store.markShown("a1", "s1", ["m0@1", ...Array.from({ length: 100 }, (_, index) => `n${index}@1`)], 3);
  const { keys, at } = store.shown("a1", "s1");
  assert.equal(keys.length, 200);
  assert.equal(at, 3);
  assert.ok(keys.includes("n99@1") && !keys.includes("m1@1"));
  assert.deepEqual(store.shown("a2", "s1").keys, []);
  store.markShown("a1", "s1", ["x@1"], 4, true);
  assert.deepEqual(store.shown("a1", "s1"), { keys: ["x@1"], at: 4 });
  assert.deepEqual(store.shown("a1", "none"), { keys: [], at: 0 });
});
