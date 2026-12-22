// The runs an agent's document no longer holds, beside it in one SQLite file
// per Space. It is only read for the past: a damaged or locked file is logged
// once, and the agent goes on with its document alone.
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { ScheduleRunRecord } from "./index.ts";
import { runLines, type RunLine } from "./runEntries.ts";

/** The archive that belongs beside an agent document. */
export const archiveFileFor = (documentFile: string): string => join(dirname(documentFile), "runs.sqlite");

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
`;

/** Files already reported as unusable: several handles may share one. */
const reported = new Set<string>();

export class RunArchive {
  private readonly file: string;
  private db: DatabaseSync | null = null;
  private broken = false;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) { this.file = file; }

  /** Keep a run with its lines, or replace the copy that is there. */
  put(agentId: string, run: ScheduleRunRecord): void {
    this.use(true, undefined, (db) => {
      db.exec("BEGIN IMMEDIATE");
      try {
        this.sql("INSERT OR REPLACE INTO runs (agent_id, run_id, data) VALUES (?, ?, ?)").run(agentId, run.runId, JSON.stringify(run));
        this.sql("DELETE FROM lines WHERE agent_id = ? AND run_id = ?").run(agentId, run.runId);
        for (const { id, runId, kind, at, text, words, gist, weight } of runLines(run)) {
          this.sql("INSERT INTO lines (agent_id, id, run_id, kind, at, text, words, gist, weight) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(agentId, id, runId, kind, at, text || null, words || null, gist ?? null, weight);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  get(agentId: string, runId: string): ScheduleRunRecord | undefined {
    return this.use(false, undefined, () => {
      const row = this.sql("SELECT data FROM runs WHERE agent_id = ? AND run_id = ?").get(agentId, runId);
      return row ? JSON.parse(String(row.data)) as ScheduleRunRecord : undefined;
    });
  }

  /** Lines with from <= at < to, oldest first; only those with words when they are searched. */
  lines(agentId: string, from: number, to: number, worded = false): RunLine[] {
    return this.use(false, [], () => this.sql(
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
    return this.use(false, [], () => this.sql(
      "SELECT data FROM runs WHERE agent_id = ?1 AND run_id IN (SELECT run_id FROM lines WHERE agent_id = ?1 AND at >= ?2 AND at < ?3)",
    ).all(agentId, from, to).map((row) => JSON.parse(String(row.data)) as ScheduleRunRecord));
  }

  /** When the oldest line was written. */
  oldest(agentId: string): number | null {
    return this.use(false, null, () => {
      const at = this.sql("SELECT MIN(at) AS at FROM lines WHERE agent_id = ?").get(agentId)?.at;
      return typeof at === "number" ? at : null;
    });
  }

  deleteAgent(agentId: string): void {
    this.use(false, undefined, () => {
      this.sql("DELETE FROM lines WHERE agent_id = ?").run(agentId);
      this.sql("DELETE FROM runs WHERE agent_id = ?").run(agentId);
    });
  }

  /** Let go of the file; the next use opens it again. */
  close(): void {
    this.statements.clear();
    try { this.db?.close(); } catch { /* closing never stops a shutdown */ }
    this.db = null;
    this.broken = false;
  }

  /** Reading makes no file: an agent with a short past has none. */
  private use<T>(writes: boolean, nothing: T, work: (db: DatabaseSync) => T): T {
    if (this.broken || (!writes && !this.db && !existsSync(this.file))) return nothing;
    try {
      return work(this.db ??= this.open());
    } catch (error) {
      this.close();
      this.broken = true;
      if (!reported.has(this.file)) {
        reported.add(this.file);
        console.warn("[agents] the archive of older runs cannot be used; only the newest are shown", error);
      }
      return nothing;
    }
  }

  private open(): DatabaseSync {
    mkdirSync(dirname(this.file), { recursive: true });
    const db = new DatabaseSync(this.file);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 250;");
      db.exec(SCHEMA);
    } catch (error) {
      db.close();
      throw error;
    }
    return db;
  }

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) this.statements.set(text, statement = this.db!.prepare(text));
    return statement;
  }
}
