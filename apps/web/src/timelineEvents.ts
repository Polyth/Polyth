import type { SessionEvent } from "@polyth/contracts";

export type TimelineEntry<Row> =
  | { kind: "timeline-row"; id: string; seq: number; row: Row }
  | { kind: "timeline-event"; id: string; seq: number; event: SessionEvent };

/** A rendered row plus the seq range it spans. A single message spans one seq;
 *  a projected activity group spans its members' seq range. */
export interface SpanningRow<Row> {
  id: string;
  seq: number;
  /** Inclusive upper bound of the row's seq range (defaults to `seq`). */
  endSeq?: number;
  row: Row;
}

/** Split rows whose seq range contains a visible timeline fact, so the fact
 *  interleaves chronologically instead of collecting below the whole row. A
 *  projected activity group is one row spanning many seqs; without this a
 *  compaction or harness-switch marker inside it sorts after the group.
 *
 *  `itemsOf` yields the row's ordered member items; `itemSeq` reads one item's
 *  seq; `split` rebuilds the row from a contiguous item slice (index 0 keeps
 *  the original id so React keys stay stable for the leading half). Rows with
 *  no interior boundary are passed through untouched. */
export function splitRowsAtEvents<Row, Item>(
  rows: ReadonlyArray<SpanningRow<Row>>,
  eventSeqs: readonly number[],
  itemsOf: (row: Row) => readonly Item[],
  itemSeq: (item: Item) => number,
  split: (row: Row, items: Item[], index: number) => Row,
): Array<SpanningRow<Row>> {
  const boundaries = [...new Set(eventSeqs)].toSorted((a, b) => a - b);
  const out: Array<SpanningRow<Row>> = [];
  for (const entry of rows) {
    const start = entry.seq;
    const end = entry.endSeq ?? entry.seq;
    const cuts = end > start ? boundaries.filter((seq) => seq > start && seq < end) : [];
    const items = cuts.length > 0 ? itemsOf(entry.row) : [];
    if (cuts.length === 0 || items.length < 2) {
      out.push(entry);
      continue;
    }
    let bucket: Item[] = [];
    let index = 0;
    let cutIndex = 0;
    const emit = () => {
      if (bucket.length === 0) return;
      out.push({ id: entry.id, seq: itemSeq(bucket[0]!), endSeq: itemSeq(bucket.at(-1)!), row: split(entry.row, bucket, index) });
      bucket = [];
      index += 1;
    };
    for (const item of items) {
      // Consume each boundary once: a cut splits the group exactly where it
      // falls, not before every following item.
      while (cutIndex < cuts.length && cuts[cutIndex]! < itemSeq(item)) {
        emit();
        cutIndex += 1;
      }
      bucket.push(item);
    }
    emit();
  }
  return out;
}

/** Merge package-declared timeline facts with rendered rows without teaching
 * the shell which event domains exist. Event sequence is the sole ordering
 * authority, so repeated harness switches survive pagination and refresh.
 * Facts inside `hiddenRanges` (`[from, to)`, e.g. a rewound tail) stay out of
 * the visible flow together with the rows they belong to. */
export function mergeTimelineEntries<Row>(
  rows: Array<{ id: string; seq: number; row: Row }>,
  events: readonly SessionEvent[],
  eventTypes: ReadonlySet<string>,
  minimumSeq = 0,
  hiddenRanges: ReadonlyArray<readonly [number, number]> = [],
): Array<TimelineEntry<Row>> {
  const hidden = (seq: number) => hiddenRanges.some(([from, to]) => seq >= from && seq < to);
  return [
    ...rows.map((row) => ({ kind: "timeline-row" as const, ...row })),
    ...events
      .filter((event) => event.seq >= minimumSeq && eventTypes.has(event.type) && !hidden(event.seq))
      .map((event) => ({ kind: "timeline-event" as const, id: `event-${event.id}`, seq: event.seq, event })),
  ].toSorted((left, right) => left.seq - right.seq || (left.kind === "timeline-event" ? -1 : 1));
}

/** What a `session.timeline.event` contribution may register as
 *  `meta.covers`: the seqs of host rows its block for `event` already says
 *  (the message that announced it, the link to a chat it started). */
export type TimelineEventCovers = (event: SessionEvent, events: readonly SessionEvent[]) => readonly number[] | undefined;

const NOTHING_COVERED: ReadonlySet<number> = new Set();

/** Seqs the package blocks of this history stand for. Only a contribution
 *  that names its `meta.eventTypes` is asked, and only about those events; one
 *  that throws covers nothing. Without the package nothing is covered, so the
 *  rows it folded away are simply drawn again. */
export function coveredTimelineSeqs(
  contributions: ReadonlyArray<{ meta?: Readonly<Record<string, unknown>> }>,
  events: readonly SessionEvent[],
): ReadonlySet<number> {
  const covering = contributions.flatMap((item) => {
    const covers = item.meta?.covers;
    const types = item.meta?.eventTypes;
    return typeof covers === "function" && Array.isArray(types)
      ? [{ covers: covers as TimelineEventCovers, types: new Set<unknown>(types) }]
      : [];
  });
  if (covering.length === 0) return NOTHING_COVERED;
  const covered = new Set<number>();
  for (const event of events) {
    for (const item of covering) {
      if (!item.types.has(event.type)) continue;
      try {
        for (const seq of item.covers(event, events) ?? []) {
          if (Number.isSafeInteger(seq) && seq > 0) covered.add(seq);
        }
      } catch {
        // A failing contribution hides nothing.
      }
    }
  }
  return covered.size === 0 ? NOTHING_COVERED : covered;
}

/** The only rows a block may stand for: what a person wrote and the host's
 *  link to a started chat. Agent output, approvals and questions always show. */
const COVERABLE_ROW_KINDS: ReadonlySet<string> = new Set(["person-message", "conversation-started"]);

interface CoverableRow {
  kind: string;
  eventSeq?: number;
  continuation?: boolean;
  continued?: boolean;
  timeBreak?: boolean;
}

/** Rows without the covered ones. A person's run of messages keeps its shape
 *  around the gap: the message after a dropped opener leads the run (name and
 *  time divider included), and the one before a dropped closer ends it. Rows
 *  are returned as they came when nothing is covered. */
export function withoutCoveredRows<Row extends { kind: string }>(rows: readonly Row[], covered: ReadonlySet<number>): readonly Row[] {
  if (covered.size === 0) return rows;
  const out: Row[] = [];
  let gap: { opener: boolean; timeBreak: boolean } | undefined;
  let dropped = false;
  for (const row of rows) {
    const view = row as CoverableRow;
    if (COVERABLE_ROW_KINDS.has(view.kind) && view.eventSeq !== undefined && covered.has(view.eventSeq)) {
      dropped = true;
      const previous = out.at(-1) as CoverableRow | undefined;
      if (view.continuation && !view.continued && previous?.kind === "person-message" && previous.continued) {
        out[out.length - 1] = { ...(previous as unknown as Row), continued: false };
      }
      gap = {
        // The run's opener is gone when it was dropped itself or when every
        // message since a dropped opener went with it.
        opener: view.kind === "person-message" && (!view.continuation || (gap?.opener ?? false)),
        timeBreak: (gap?.timeBreak ?? false) || view.timeBreak === true,
      };
      continue;
    }
    if (gap && view.kind === "person-message") {
      const leads = gap.opener && view.continuation === true;
      const breaks = gap.timeBreak && view.timeBreak !== true;
      out.push(leads || breaks
        ? { ...row, ...(leads ? { continuation: false } : {}), ...(breaks ? { timeBreak: true } : {}) }
        : row);
    } else {
      out.push(row);
    }
    gap = undefined;
  }
  return dropped ? out : rows;
}
