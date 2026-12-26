// The sessions of an agent as cells: where each stands and what it hands over
// to the next. They live in the run archive's file, through a handle of their
// own. A damaged file is logged once, and the agent runs without them.
import type { SQLOutputValue } from "node:sqlite";
import type { CellDigest } from "./agentDigest.ts";
import { RunsFile } from "./runArchive.ts";

/** `light`: the session of a light check, kept only to archive or forget it. It
 *  has no summary, and `closed_reason` tells it from the others ever after. */
export type CellState = "light" | "open" | "closed" | "digested" | "archived" | "forgotten";
/** "runs-partial": backfilled while the archive could not be read, so it is made again. */
export type CapsuleSource = "runs" | "runs-partial" | "model";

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
  /** What the session held when it was first measured: its growth counts from here. */
  baseTokens?: number;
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
    ...(row.base_tokens !== null ? { baseTokens: Number(row.base_tokens) } : {}),
  };
};

/** The records of its memory a session was shown, and when it was last shown any. */
export interface ShownRecords { keys: string[]; at: number }
/** The oldest are let go of past this many. */
const SHOWN_LIMIT = 200;

function shownOf(value: SQLOutputValue | undefined): ShownRecords {
  try {
    const { keys, at } = JSON.parse(String(value ?? "{}")) as Partial<ShownRecords>;
    if (Array.isArray(keys) && typeof at === "number") return { keys: keys.filter((key) => typeof key === "string"), at };
  } catch { /* unreadable is not shown: a record told twice does no harm */ }
  return { keys: [], at: 0 };
}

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
  touch(agentId: string, sessionId: string, at: number): AgentCell {
    const fresh: AgentCell = { agentId, sessionId, state: "open", openedAt: at, movedAt: at, digestAttempts: 0 };
    return this.file.use(true, fresh, () => cellOf(this.file.sql(
      `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at) VALUES (?, ?, 'open', ?, ?)
       ON CONFLICT (agent_id, session_id) DO UPDATE SET
         state = CASE WHEN state IN ('closed', 'digested') THEN 'open' ELSE state END,
         closed_at = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE closed_at END,
         closed_reason = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE closed_reason END,
         digest_attempts = CASE WHEN state IN ('closed', 'digested') THEN 0 ELSE digest_attempts END,
         digest_next_at = CASE WHEN state IN ('closed', 'digested') THEN NULL ELSE digest_next_at END,
         moved_at = excluded.moved_at
       RETURNING *`,
    ).get(agentId, sessionId, at, at)!));
  }

  /** Keep what the session holds now as its baseline, unless it has one. Gives
   *  the one kept; undefined when there is no cell. */
  setBase(agentId: string, sessionId: string, tokens: number): number | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql(
        `UPDATE cells SET base_tokens = COALESCE(base_tokens, ?) WHERE agent_id = ? AND session_id = ?
         RETURNING base_tokens`,
      ).get(tokens, agentId, sessionId);
      return row && Number(row.base_tokens);
    });
  }

  shown(agentId: string, sessionId: string): ShownRecords {
    return this.file.use(false, shownOf(undefined), () => shownOf(
      this.file.sql("SELECT shown FROM cells WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId)?.shown,
    ));
  }

  /** The session was sent these records. `anew`: it no longer holds what it was shown before. */
  markShown(agentId: string, sessionId: string, keys: readonly string[], at: number, anew = false): void {
    const before = anew ? [] : this.shown(agentId, sessionId).keys;
    const all = [...new Set([...before, ...keys])].slice(-SHOWN_LIMIT);
    this.file.use(false, undefined, () => {
      this.file.sql("UPDATE cells SET shown = ? WHERE agent_id = ? AND session_id = ?")
        .run(JSON.stringify({ keys: all, at } satisfies ShownRecords), agentId, sessionId);
    });
  }

  /** Add an open cell for a session that has none; one that is there stays as it is. */
  open(agentId: string, sessionId: string, at: number): void {
    this.file.use(true, undefined, () => {
      this.file.sql(
        `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at) VALUES (?1, ?2, 'open', ?3, ?3)
         ON CONFLICT DO NOTHING`,
      ).run(agentId, sessionId, at);
    });
  }

  /** Note the session of a light check that ended. */
  light(agentId: string, sessionId: string, at: number): void {
    this.file.use(true, undefined, () => {
      this.file.sql(
        `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, closed_at, closed_reason) VALUES (?1, ?2, 'light', ?3, ?3, ?3, 'light')
         ON CONFLICT DO NOTHING`,
      ).run(agentId, sessionId, at);
    });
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

  /** Try a closed cell again later, without counting an attempt. */
  digestLater(agentId: string, sessionId: string, nextAt: number): void {
    this.file.use(false, undefined, () => {
      this.file.sql("UPDATE cells SET digest_next_at = ? WHERE agent_id = ? AND session_id = ? AND state = 'closed'")
        .run(nextAt, agentId, sessionId);
    });
  }

  /** The sessions that have a cell, in any state; undefined when the file could not be read now. */
  sessionIds(agentId: string): ReadonlySet<string> | undefined {
    if (this.file.missing) return new Set();
    return this.file.use(false, undefined, () => new Set(
      this.file.sql("SELECT session_id FROM cells WHERE agent_id = ?").all(agentId).map((row) => String(row.session_id)),
    ));
  }

  /** The sessions whose summary was made without the archive; undefined when the file could not be read now. */
  partialIds(agentId: string): ReadonlySet<string> | undefined {
    if (this.file.missing) return new Set();
    return this.file.use(false, undefined, () => new Set(
      this.file.sql("SELECT session_id FROM cells WHERE agent_id = ? AND capsule_source = 'runs-partial'")
        .all(agentId).map((row) => String(row.session_id)),
    ));
  }

  get(agentId: string, sessionId: string): AgentCell | undefined {
    return this.file.use(false, undefined, () => {
      const row = this.file.sql("SELECT * FROM cells WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId);
      return row && cellOf(row);
    });
  }

  /** The cells that moved last, newest first, in any state but forgotten.
   *  A light check is none of the conversations one goes on from. */
  recent(agentId: string, limit: number, exceptSessionId?: string): AgentCell[] {
    return this.file.use(false, [], () => this.file.sql(
      `SELECT * FROM cells WHERE agent_id = ? AND state <> 'forgotten' AND closed_reason IS NOT 'light' AND session_id IS NOT ?
       ORDER BY moved_at DESC, opened_at DESC LIMIT ?`,
    ).all(agentId, exceptSessionId ?? null, limit).map(cellOf));
  }

  /** A page of the agent's conversations, newest first, none of those forgotten.
   *  Undefined when the file could not be read now. */
  page(agentId: string, offset: number, limit: number): { cells: AgentCell[]; total: number } | undefined {
    if (this.file.missing) return { cells: [], total: 0 };
    return this.file.use(false, undefined, () => ({
      cells: this.file.sql(
        `SELECT * FROM cells WHERE agent_id = ? AND state <> 'forgotten'
         ORDER BY opened_at DESC, session_id LIMIT ? OFFSET ?`,
      ).all(agentId, limit, offset).map(cellOf),
      total: Number(this.file.sql("SELECT count(*) AS n FROM cells WHERE agent_id = ? AND state <> 'forgotten'").get(agentId)!.n),
    }));
  }

  /** The model calls taken on `day` (YYYY-MM-DD). */
  spent(agentId: string, day: string): number {
    return this.file.use(false, 0, () => Number(
      this.file.sql("SELECT calls FROM cell_budget WHERE agent_id = ? AND day = ?").get(agentId, day)?.calls ?? 0,
    ));
  }

  /** Closed cells whose digest may be tried now, the longest waiting first. */
  dueForDigest(agentId: string, now: number, limit: number): AgentCell[] {
    return this.file.use(false, [], () => this.file.sql(
      `SELECT * FROM cells WHERE agent_id = ? AND state = 'closed' AND digest_next_at <= ?
       ORDER BY digest_next_at, session_id LIMIT ?`,
    ).all(agentId, now, limit).map(cellOf));
  }

  /**
   * Cells to archive the session of, the longest quiet first: not moved since
   * `before`, and with the summary they will keep. A digested one, or one
   * closed with the summary from its runs whose model call is put off or long
   * overdue (no small model, or one that keeps failing). A light check has none.
   */
  dueForArchive(agentId: string, now: number, before: number, limit: number): AgentCell[] {
    return this.file.use(false, [], () => this.file.sql(
      `SELECT * FROM cells WHERE agent_id = ?1 AND moved_at <= ?3 AND (
         state = 'light'
         OR (state = 'digested' AND capsule_source IS NOT 'runs-partial')
         OR (state = 'closed' AND capsule_source = 'runs' AND capsule <> '' AND (digest_next_at > ?2 OR closed_at <= ?3)))
       ORDER BY moved_at, session_id LIMIT ?4`,
    ).all(agentId, now, before, limit).map(cellOf));
  }

  /** Its session is in the archive, or gone. A forgotten cell stays forgotten. */
  archived(agentId: string, sessionId: string, at: number): void {
    this.file.use(false, undefined, () => {
      this.file.sql(
        `UPDATE cells SET state = 'archived', closed_at = COALESCE(closed_at, ?), digest_next_at = NULL
         WHERE agent_id = ? AND session_id = ? AND state IN ('closed', 'digested', 'light')`,
      ).run(at, agentId, sessionId);
    });
  }

  /** A run goes on in an archived conversation, so the person restored it. */
  reopen(agentId: string, sessionId: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql(
        `UPDATE cells SET state = 'open', closed_at = NULL, closed_reason = NULL, digest_attempts = 0
         WHERE agent_id = ? AND session_id = ? AND state = 'archived'`,
      ).run(agentId, sessionId);
    });
  }

  /** The person forgot this conversation: nothing is kept of it, and no state
   *  change or summary reaches it again. False when that was not written. */
  forget(agentId: string, sessionId: string): boolean {
    return this.file.use(false, false, () => this.file.sql(
      `UPDATE cells SET state = 'forgotten', capsule = NULL, capsule_source = NULL, digest = NULL, digest_next_at = NULL,
         forgetting = COALESCE(forgetting, '[]')
       WHERE agent_id = ? AND session_id = ?`,
    ).run(agentId, sessionId).changes === 1);
  }

  /** The conversations of this agent the person forgot. */
  forgottenIds(agentId: string): ReadonlySet<string> {
    return this.file.use(false, new Set<string>(), () => new Set(
      this.file.sql("SELECT session_id FROM cells WHERE agent_id = ? AND state = 'forgotten'").all(agentId).map((row) => String(row.session_id)),
    ));
  }

  /** The forgotten conversations whose records may not all be gone yet. */
  unfinished(agentId: string): string[] {
    return this.file.use(false, [], () => this.file.sql(
      "SELECT session_id FROM cells WHERE agent_id = ? AND state = 'forgotten' AND forgetting IS NOT NULL ORDER BY session_id",
    ).all(agentId).map((row) => String(row.session_id)));
  }

  /** The monthly records an unfinished forget set out to make again. */
  forgetPlan(agentId: string, sessionId: string): string[] {
    return this.file.use(false, [], () => {
      const value = this.file.sql("SELECT forgetting FROM cells WHERE agent_id = ? AND session_id = ?").get(agentId, sessionId)?.forgetting;
      try {
        const ids = JSON.parse(String(value ?? "[]")) as unknown;
        return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
      } catch {
        return [];
      }
    });
  }

  /** Keep them until the forget is done. False when that was not written. */
  planForget(agentId: string, sessionId: string, monthIds: readonly string[]): boolean {
    return this.file.use(false, false, () => this.file.sql(
      "UPDATE cells SET forgetting = ? WHERE agent_id = ? AND session_id = ? AND state = 'forgotten'",
    ).run(JSON.stringify(monthIds), agentId, sessionId).changes === 1);
  }

  forgetDone(agentId: string, sessionId: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql("UPDATE cells SET forgetting = NULL WHERE agent_id = ? AND session_id = ?").run(agentId, sessionId);
    });
  }

  /** Take one of the day's model calls (`day` is YYYY-MM-DD); false when they are used up. */
  spend(agentId: string, day: string, max: number): boolean {
    return this.file.use(true, false, () => this.file.sql(
      `INSERT INTO cell_budget (agent_id, day, calls) SELECT ?1, ?2, 1 WHERE ?3 > 0
       ON CONFLICT (agent_id, day) DO UPDATE SET calls = calls + 1 WHERE calls < ?3`,
    ).run(agentId, day, max).changes === 1);
  }

  /** Give back a call that was taken and not made. */
  refund(agentId: string, day: string): void {
    this.file.use(false, undefined, () => {
      this.file.sql("UPDATE cell_budget SET calls = calls - 1 WHERE agent_id = ? AND day = ? AND calls > 0").run(agentId, day);
    });
  }

  /** Add sessions from before there were cells; one that has a row keeps it. Returns how many were added. */
  backfill(
    agentId: string,
    cells: readonly Pick<AgentCell, "sessionId" | "openedAt" | "movedAt" | "capsule" | "capsuleSource">[],
  ): number {
    return this.file.use(true, 0, (db) => {
      let added = 0;
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const { sessionId, openedAt, movedAt, capsule, capsuleSource = capsule ? "runs" : undefined } of cells) {
          added += Number(this.file.sql(
            `INSERT INTO cells (agent_id, session_id, state, opened_at, moved_at, capsule, capsule_source)
             VALUES (?, ?, 'digested', ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
          ).run(agentId, sessionId, openedAt, movedAt, capsule || null, capsuleSource ?? null).changes);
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
      // Its other daily counts are kept under `<what>:<agent>`.
      this.file.sql("DELETE FROM cell_budget WHERE agent_id = ?1 OR agent_id IN ('archive:' || ?1, 'month:' || ?1)").run(agentId);
    });
  }

  /** Let go of the file; the next use opens it again. */
  release(): void { this.file.release(); }
}
