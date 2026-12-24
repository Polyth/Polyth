// The sessions of an agent as cells: where each stands and what it hands over
// to the next. They live in the run archive's file, through a handle of their
// own. A damaged file is logged once, and the agent runs without them.
import type { SQLOutputValue } from "node:sqlite";
import type { CellDigest } from "./agentDigest.ts";
import { RunsFile } from "./runArchive.ts";

export type CellState = "open" | "closed" | "digested" | "archived" | "forgotten";
export type CapsuleSource = "runs" | "model";

export interface AgentCell {
  agentId: string;
  sessionId: string;
  state: CellState;
  openedAt: number;
  movedAt: number;
  closedAt?: number;
  closedReason?: string;
  capsule?: string;
  capsuleSource?: CapsuleSource;
  /** The parsed model digest, kept whole. */
  digest?: CellDigest;
  digestAttempts: number;
  digestNextAt?: number;
  usedTokens?: number;
}

/** A digest that cannot be read is absent: one bad row must not cost the others. */
function digestOf(value: SQLOutputValue | undefined): CellDigest | undefined {
  if (typeof value !== "string") return undefined;
  try {
    return (JSON.parse(value) as CellDigest | null) ?? undefined;
  } catch {
    return undefined;
  }
}

const cellOf = (row: Record<string, SQLOutputValue>): AgentCell => {
  const digest = digestOf(row.digest);
  return {
    agentId: String(row.agent_id),
    sessionId: String(row.session_id),
    state: row.state as CellState,
    openedAt: Number(row.opened_at),
    movedAt: Number(row.moved_at),
    ...(row.closed_at !== null ? { closedAt: Number(row.closed_at) } : {}),
    ...(row.closed_reason !== null ? { closedReason: String(row.closed_reason) } : {}),
    ...(row.capsule !== null ? { capsule: String(row.capsule) } : {}),
    ...(row.capsule_source !== null ? { capsuleSource: row.capsule_source as CapsuleSource } : {}),
    ...(digest ? { digest } : {}),
    digestAttempts: Number(row.digest_attempts),
    ...(row.digest_next_at !== null ? { digestNextAt: Number(row.digest_next_at) } : {}),
    ...(row.used_tokens !== null ? { usedTokens: Number(row.used_tokens) } : {}),
  };
};

export class CellStore {
  private readonly file: RunsFile;

  constructor(file: string) {
    this.file = new RunsFile(file, "[agents] the record of agent sessions cannot be used; agents go on without their handover");
  }

  /**
   * A run is in this session: open its cell, or move the one there. A closed or
   * digested cell opens again with its capsule; a forgotten or archived one
   * stays as it is.
   */
  touch(agentId: string, sessionId: string, at: number, usedTokens?: number): AgentCell {
    const fresh: AgentCell = {
      agentId, sessionId, state: "open", openedAt: at, movedAt: at, digestAttempts: 0,
      ...(usedTokens !== undefined ? { usedTokens } : {}),
    };
    return this.file.use(true, fresh, () => cellOf(this.file.sql(
      `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, used_tokens) VALUES (?, ?, 'open', ?, ?, ?)
       ON CONFLICT (agent_id, session_id) DO UPDATE SET
         state = CASE WHEN state IN ('closed', 'digested') THEN 'open' ELSE state END,
         closed_at = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE closed_at END,
         closed_reason = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE closed_reason END,
         digest_attempts = CASE WHEN state IN ('closed', 'digested') THEN 0 ELSE digest_attempts END,
         digest_next_at = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE digest_next_at END,
         moved_at = excluded.moved_at,
         used_tokens = COALESCE(excluded.used_tokens, used_tokens)
       RETURNING *`,
    ).get(agentId, sessionId, at, at, usedTokens ?? null)!));
  }

  /** Close an open cell; it is due for its digest at once. */
  close(agentId: string, sessionId: string, at: number, reason: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql(
        `UPDATE cells SET state = 'closed', closed_at = ?1, closed_reason = ?2, digest_next_at = ?1
         WHERE agent_id = ?3 AND session_id = ?4 AND state = 'open'`,
      ).run(at, reason, agentId, sessionId);
    });
  }

  /** Close the open cells nothing moved for longer than that, and name them. */
  closeIdle(agentId: string, now: number, idleMs: number, runningSessionIds: ReadonlySet<string>): string[] {
    return this.file.use(false, [], () => this.file.sql(
      `UPDATE cells SET state = 'closed', closed_at = ?1, closed_reason = 'idle', digest_next_at = ?1
       WHERE agent_id = ?2 AND state = 'open' AND moved_at < ?3 AND session_id NOT IN (SELECT value FROM json_each(?4))
       RETURNING session_id`,
    ).all(now, agentId, now - idleMs, JSON.stringify([...runningSessionIds])).map((row) => String(row.session_id)));
  }

  /**
   * Keep what the cell hands over. Done (by default when a model wrote it), a
   * closed cell is digested; no other state changes. A forgotten cell takes
   * nothing: a digest that was under way must not bring its text back.
   */
  setCapsule(
    agentId: string, sessionId: string, capsule: string, source: CapsuleSource,
    { digest, done = source === "model" }: { digest?: CellDigest; done?: boolean } = {},
  ): void {
    this.file.use(false, undefined, () => {
      this.file.sql(
        `UPDATE cells SET capsule = ?1, capsule_source = ?2, digest = COALESCE(?3, digest),
           digest_next_at = CASE WHEN ?4 AND state = 'closed' THEN NULL ELSE digest_next_at END,
           state = CASE WHEN ?4 AND state = 'closed' THEN 'digested' ELSE state END
         WHERE agent_id = ?5 AND session_id = ?6 AND state <> 'forgotten'`,
      ).run(capsule, source, digest ? JSON.stringify(digest) : null, done ? 1 : 0, agentId, sessionId);
    });
  }

  /** Try a closed cell again later. One a run has opened since starts over when it closes. */
  digestFailed(agentId: string, sessionId: string, nextAt: number): void {
    this.file.use(false, undefined, () => {
      this.file.sql(
        `UPDATE cells SET digest_attempts = digest_attempts + 1, digest_next_at = ?
         WHERE agent_id = ? AND session_id = ? AND state = 'closed'`,
      ).run(nextAt, agentId, sessionId);
    });
  }

  get(agentId: string, sessionId: string): AgentCell | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql("SELECT * FROM cells WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId);
      return row && cellOf(row);
    });
  }

  /** The cell that moved last and has something to hand over. */
  latestWithCapsule(agentId: string, exceptSessionId?: string): AgentCell | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql(
        `SELECT * FROM cells WHERE agent_id = ? AND state <> 'forgotten' AND capsule <> '' AND session_id IS NOT ?
         ORDER BY moved_at DESC, opened_at DESC LIMIT 1`,
      ).get(agentId, exceptSessionId ?? null);
      return row && cellOf(row);
    });
  }

  /** Closed cells whose digest may be tried now, the longest waiting first. */
  dueForDigest(agentId: string, now: number, limit: number): AgentCell[] {
    return this.file.use(false, [], () => this.file.sql(
      `SELECT * FROM cells WHERE agent_id = ? AND state = 'closed' AND digest_next_at <= ?
       ORDER BY digest_next_at, session_id LIMIT ?`,
    ).all(agentId, now, limit).map(cellOf));
  }

  /** Take one of the day's model calls (`day` is YYYY-MM-DD); false when they are used up. */
  spend(agentId: string, day: string, max: number): boolean {
    return this.file.use(true, false, () => this.file.sql(
      `INSERT INTO cell_budget (agent_id, day, calls) SELECT ?1, ?2, 1 WHERE ?3 > 0
       ON CONFLICT (agent_id, day) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`,
    ).run(agentId, day, max).changes === 1);
  }

  /** Add sessions from before there were cells; one that has a row keeps it. Returns how many were added. */
  backfill(agentId: string, cells: readonly Pick<AgentCell, "sessionId" | "openedAt" | "movedAt" | "capsule">[]): number {
    return this.file.use(true, 0, (db) => {
      let added = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { sessionId, openedAt, movedAt, capsule } of cells) {
          added += Number(this.file.sql(
            `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, capsule, capsule_source)
             VALUES (?, ?, 'digested', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          ).run(agentId, sessionId, openedAt, movedAt, capsule || null, capsule ? "runs" : null).changes);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return added;
    });
  }

  removeAgent(agentId: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql("DELETE FROM cells WHERE agent_id = ?").run(agentId);
      this.file.sql("DELETE FROM cell_budget WHERE agent_id = ?").run(agentId);
    });
  }

  /** Let go of the file; the next use opens it again. */
  release(): void { this.file.release(); }
}
