/**
 * Every chat row, kept parsed between reads.
 *
 * Lists, turn starts and turn ends all read the rows of a whole project. With
 * thousands of chats, reading and parsing them held the event loop for 50-90 ms
 * each time, although almost none had changed since the read before.
 *
 * Rows are kept for one catalog revision. Triggers move it with every write to
 * `projections`, whichever connection writes, so an equal revision means equal
 * rows. A changed one reads the rows again and parses only what differs.
 */
import type { SessionProjection } from "@polyth/contracts";

interface ProjectionRowsSource {
  /** Uncommitted rows may be rolled back, so nothing read here is kept. */
  inTransaction(): boolean;
  revision(): string;
  read(): Array<{ id: string; data: string }>;
}

function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

interface ProjectionRows {
  /** All rows in the order the database lists them. They are shared by every
   *  reader and frozen: a reader that hands a row on copies it first. */
  all(): readonly SessionProjection[];
  /** The same rows if nothing has to be read for them, else undefined. */
  current(): readonly SessionProjection[] | undefined;
}

export function createProjectionRows(source: ProjectionRowsSource): ProjectionRows {
  const parse = (data: string): SessionProjection => freeze(JSON.parse(data) as SessionProjection);
  let kept: {
    revision: string;
    rows: readonly SessionProjection[];
    byId: Map<string, { data: string; row: SessionProjection }>;
  } | undefined;
  return {
    all() {
      if (source.inTransaction()) return source.read().map(({ data }) => parse(data));
      const revision = source.revision();
      if (kept?.revision === revision) return kept.rows;
      const byId = new Map<string, { data: string; row: SessionProjection }>();
      const rows: SessionProjection[] = [];
      for (const { id, data } of source.read()) {
        const known = kept?.byId.get(id);
        const entry = known?.data === data ? known : { data, row: parse(data) };
        byId.set(id, entry);
        rows.push(entry.row);
      }
      kept = { revision, rows, byId };
      return rows;
    },
    current() {
      if (!kept || source.inTransaction()) return undefined;
      return kept.revision === source.revision() ? kept.rows : undefined;
    },
  };
}
