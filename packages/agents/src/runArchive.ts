// The runs an agent's document no longer holds, beside it in one SQLite file
// per Space. It is only read for the past: a damaged file is logged once, and
// the agent goes on with its document alone.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { ScheduleRunRecord } from "./index.ts";
import { runLines, type RunLine } from "./runEntries.ts";

/** The archive that belongs beside an agent document. */
export const archiveFileFor = (documentFile: string): string => join(dirname(documentFile), "runs.sqlite");

/** The version of the file's tables; a file from before versions is 0. */
export const RUNS_SCHEMA_VERSION = 5;

/** The expression must stay as `bySession` and `newestIn` ask for it, or the index is not used. */
const BY_SESSION_INDEX = "CREATE INDEX IF NOT EXISTS runs_session ON runs (agent_id, json_extract(data, '$.sessionId'))";

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS runs (
    agent_id TEXT NOT NULL, run_id TEXT NOT NULL, data TEXT NOT NULL,
    PRIMARY KEY (agent_id, run_id)
  );
  CREATE TABLE IF NOT EXISTS lines (
    agent_id TEXT NOT NULL, id TEXT NOT NULL, run_id TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
    text TEXT, words TEXT, gist TEXT, weight INTEGER NOT NULL,
    PRIMARY KEY (agent_id, id)
  );
  CREATE INDEX IF NOT EXISTS lines_at ON lines (agent_id, at);
  ${BY_SESSION_INDEX};
  CREATE TABLE IF NOT EXISTS cells (
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL, state TEXT NOT NULL,
    opened_at INTEGER NOT NULL, moved_at INTEGER NOT NULL, closed_at INTEGER, closed_reason TEXT,
    capsule TEXT, capsule_source TEXT, digest TEXT,
    digest_attempts INTEGER NOT NULL DEFAULT 0, digest_next_at INTEGER, base_tokens INTEGER, shown TEXT, forgetting TEXT,
    PRIMARY KEY (agent_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS cells_state ON cells (agent_id, state, moved_at);
  CREATE TABLE IF NOT EXISTS cell_budget (
    agent_id TEXT NOT NULL, day TEXT NOT NULL, calls INTEGER NOT NULL,
    PRIMARY KEY (agent_id, day)
  );
`;

const versionOf = (db: DatabaseSync): number => Number(db.prepare("PRAGMA user_version").get()!.user_version);

/** Bring the file to this version, whole or not at all. It only adds tables,
 *  indexes and columns and renames a column nothing had written, so nothing archived is touched. */
export function ensureRunsSchema(db: DatabaseSync): void {
  if (versionOf(db) >= RUNS_SCHEMA_VERSION) return;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Another handle may have done it while this one waited for the lock.
    const version = versionOf(db);
    if (version < RUNS_SCHEMA_VERSION) {
      if (version === 2) db.exec(BY_SESSION_INDEX);
      else if (version < 2) {
        if (version === 1) db.exec("ALTER TABLE cells RENAME COLUMN used_tokens TO base_tokens");
        db.exec(SCHEMA);
      }
      const columns = db.prepare("PRAGMA table_info(cells)").all().map((column) => column.name);
      if (columns.length && !columns.includes("shown")) db.exec("ALTER TABLE cells ADD COLUMN shown TEXT");
      if (columns.length && !columns.includes("forgetting")) db.exec("ALTER TABLE cells ADD COLUMN forgetting TEXT");
      db.exec(`PRAGMA user_version = ${RUNS_SCHEMA_VERSION}`);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function openRunsFile(file: string): DatabaseSync {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 250;");
    ensureRunsSchema(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** Another connection holds the file (SQLITE_BUSY or SQLITE_LOCKED, extended codes included). */
const isLocked = (error: unknown): boolean => {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === "number" && ((code & 0xff) === 5 || (code & 0xff) === 6);
};

/** What was already said of a file: several handles may share one. */
const reportedLocked = new Set<string>();
const reportedBroken = new Set<string>();

/**
 * One store's own handle on the file, and how all of them bear its faults: no
 * call ever throws. A lock costs the call that met it; any other fault stops
 * this handle until it is released.
 */
export class RunsFile {
  private readonly file: string;
  private readonly unusable: string;
  private db: DatabaseSync | null = null;
  private broken = false;
  private readonly statements = new Map<string, StatementSync>();

  /** `unusable` is what to log when the file cannot be used: what is lost without it. */
  constructor(file: string, unusable: string) {
    this.file = file;
    this.unusable = unusable;
  }

  /** There is no file yet, so there is nothing in it. */
  get missing(): boolean { return !this.db && !existsSync(this.file); }

  /** Do the work, or give `nothing`. Reading makes no file: an agent with a short past has none. */
  use<T>(writes: boolean, nothing: T, work: (db: DatabaseSync) => T): T {
    if (this.broken || (!writes && this.missing)) return nothing;
    try {
      return work(this.db ??= openRunsFile(this.file));
    } catch (error) {
      if (isLocked(error)) {
        if (!reportedLocked.has(this.file)) {
          reportedLocked.add(this.file);
          console.warn("[agents] the file of older runs and agent sessions was locked; a read or write of it was skipped", error);
        }
        return nothing;
      }
      this.release();
      this.broken = true;
      const report = `${this.unusable}\n${this.file}`;
      if (!reportedBroken.has(report)) {
        reportedBroken.add(report);
        console.warn(this.unusable, error);
      }
      return nothing;
    }
  }

  /** A prepared statement, kept; only inside `use`. */
  sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db!.prepare(text));
    return statement;
  }

  /** Let go of the file; the next use opens it again. */
  release(): void {
    this.statements.clear();
    try { this.db?.close(); } catch { /* closing never stops a shutdown */ }
    this.db = null;
    this.broken = false;
  }
}

export class RunArchive {
  private readonly file: RunsFile;

  constructor(file: string) {
    this.file = new RunsFile(file, "[agents] the archive of older runs cannot be used; only the newest are shown");
  }

  /** Keep a run with its lines, or replace the copy that is there. False when it could not be written. */
  put(agentId: string, run: ScheduleRunRecord): boolean {
    return this.file.use(true, false, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        this.file.sql("INSERT OR REPLACE INTO runs (agent_id, run_id, data) VALUES (?, ?, ?)").run(agentId, run.runId, JSON.stringify(run));
        this.file.sql("DELETE FROM lines WHERE agent_id = ? AND run_id = ?").run(agentId, run.runId);
        for (const { id, runId, kind, at, text, words, gist, weight } of runLines(run)) {
          this.file.sql("INSERT INTO lines (agent_id, id, run_id, kind, at, text, words, gist, weight) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(agentId, id, runId, kind, at, text || null, words || null, gist ?? null, weight);
        }
        db.exec("COMMIT");
        return true;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  get(agentId: string, runId: string): ScheduleRunRecord | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql("SELECT data FROM runs WHERE agent_id = ? AND run_id = ?").get(agentId, runId);
      return row ? JSON.parse(String(row.data)) as ScheduleRunRecord : undefined;
    });
  }

  /** Lines with from <= at < to, oldest first; only those with words when they are searched. */
  lines(agentId: string, from: number, to: number, worded = false): RunLine[] {
    return this.file.use(false, [], () => this.file.sql(
      `SELECT id, run_id, kind, at, text, words, gist, weight FROM lines
       WHERE agent_id = ? AND at >= ? AND at < ?${worded ? " AND (words IS NOT NULL OR text IS NOT NULL)" : ""} ORDER BY at, id`,
    ).all(agentId, from, to).map((row): RunLine => ({
      runId: String(row.run_id),
      id: String(row.id),
      kind: row.kind as RunLine["kind"],
      at: Number(row.at),
      ...(row.text ? { text: String(row.text) } : {}),
      ...(row.words ? { words: String(row.words) } : {}),
      ...(row.gist ? { gist: String(row.gist) } : {}),
      weight: Number(row.weight),
    })));
  }

  /** The whole runs that have a line there. */
  runs(agentId: string, from: number, to: number): ScheduleRunRecord[] {
    return this.file.use(false, [], () => this.file.sql(
      "SELECT data FROM runs WHERE agent_id = ?1 AND run_id IN (SELECT run_id FROM lines WHERE agent_id = ?1 AND at >= ?2 AND at < ?3)",
    ).all(agentId, from, to).map((row) => JSON.parse(String(row.data)) as ScheduleRunRecord));
  }

  /** Archived runs in the order of their ids, those after `after` (all for ""),
   *  up to the limit; undefined when the file could not be read now. */
  page(agentId: string, after: string, limit: number): ScheduleRunRecord[] | undefined {
    if (this.file.missing) return [];
    return this.file.use(false, undefined, () => this.file.sql(
      "SELECT data FROM runs WHERE agent_id = ? AND run_id > ? ORDER BY run_id LIMIT ?",
    ).all(agentId, after, limit).map((row) => JSON.parse(String(row.data)) as ScheduleRunRecord));
  }

  /** The archived runs of one session; undefined when the file could not be read now. */
  bySession(agentId: string, sessionId: string): ScheduleRunRecord[] | undefined {
    if (this.file.missing) return [];
    return this.file.use(false, undefined, () => this.file.sql(
      "SELECT data FROM runs WHERE agent_id = ? AND json_extract(data, '$.sessionId') = ?",
    ).all(agentId, sessionId).map((row) => JSON.parse(String(row.data)) as ScheduleRunRecord));
  }

  /** The run of one session that was archived last, straight from the index:
   *  it is asked whenever a turn of any chat starts or ends. */
  newestIn(agentId: string, sessionId: string): ScheduleRunRecord | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql(
        "SELECT data FROM runs WHERE agent_id = ? AND json_extract(data, '$.sessionId') = ? ORDER BY rowid DESC LIMIT 1",
      ).get(agentId, sessionId);
      return row ? JSON.parse(String(row.data)) as ScheduleRunRecord : undefined;
    });
  }

  /** When the oldest line was written. */
  oldest(agentId: string): number | null {
    return this.file.use(false, null, () => {
      const at = this.file.sql("SELECT MIN(at) AS at FROM lines WHERE agent_id = ?").get(agentId)?.at;
      return typeof at === "number" ? at : null;
    });
  }

  deleteAgent(agentId: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql("DELETE FROM lines WHERE agent_id = ?").run(agentId);
      this.file.sql("DELETE FROM runs WHERE agent_id = ?").run(agentId);
    });
  }

  /** Let go of the file; the next use opens it again. */
  close(): void { this.file.release(); }
}
