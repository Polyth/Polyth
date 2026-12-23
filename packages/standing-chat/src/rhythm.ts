// How a day reads: where an hour is written, where the unread begins, and how
// far each entry stands from the one above it. Every distance of the stream is
// decided here for any two neighbours, so a variant adds kinds, never margins.
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { entryKey } from "./live.ts";

/** How entries of one kind stand among the others. */
export interface StandingStance {
  /** `part` goes on with what stands above it (the default), `turn` begins
   *  something new, `apart` begins something new with air around it. */
  stands?: "part" | "turn" | "apart";
  /** It says its own hour: none is written above it. */
  ownTime?: boolean;
  /** Neighbours of this kind are drawn as one. */
  gathers?: boolean;
  /** It is never news. */
  quiet?: boolean;
}

/** What came while the reader was away. */
export interface StandingUnread {
  /** How far they had read. */
  after: number;
  /** When they came: what comes later comes before their eyes and is not marked. */
  until: number;
}

/** Space above a row: `first` under the date, `close` to the line it belongs
 *  to, `next` words of the same person, `part` of the same turn, a new `turn`. */
export type StandingGap = "first" | "close" | "next" | "part" | "turn";

export type StandingRow =
  | { type: "time"; key: string; gap: StandingGap; at: number }
  | { type: "new"; key: string; gap: StandingGap }
  | {
    type: "entry"; key: string; gap: StandingGap;
    /** One, or the neighbours that are drawn as one. */
    entries: readonly StandingEntryDto[];
    /** A part of the day begins with it: it is the first after a pause. */
    opens: boolean;
  };

/** Entries further apart than this are told apart by an hour, and a talk that goes on gets one every hour. */
const PAUSE_MS = 20 * 60_000;
const HOUR_MS = 60 * 60_000;

/** The words end with a question: what the person says next is its answer. */
export const asks = (text: string | undefined): boolean => /[?？؟]["»”’)\]*_\s]*$/u.test(text ?? "");

/** The first entry that is news to the reader. */
export const firstUnread = (entries: readonly StandingEntryDto[], stance: (kind: string) => StandingStance, unread: StandingUnread | null): StandingEntryDto | undefined =>
  (unread ? entries.find((entry) => entry.at > unread.after && entry.at <= unread.until && entry.kind !== "you" && !stance(entry.kind).quiet) : undefined);

/** One day's entries as rows; `unread` only for the day the news begins in. */
export function dayRows(
  entries: readonly StandingEntryDto[],
  stance: (kind: string) => StandingStance,
  unread: StandingUnread | null = null,
  /** Hours are written between the entries; without them every message tells its own. */
  hours = true,
): StandingRow[] {
  const rows: StandingRow[] = [];
  let above: StandingEntryDto | null = null;
  let shown = -Infinity;
  const news = firstUnread(entries, stance, unread);
  for (const entry of entries) {
    const how = stance(entry.kind);
    const key = entryKey(entry);
    const pause = !above || entry.at - above.at >= PAUSE_MS || entry.at - shown >= HOUR_MS;
    const fresh = entry === news;
    const last = rows.at(-1);
    if (how.gathers && !fresh && last?.type === "entry" && last.entries.at(-1)!.kind === entry.kind) {
      rows[rows.length - 1] = { ...last, entries: [...last.entries, entry] };
      above = entry;
      continue;
    }
    // Under the date itself an hour already says that everything here is new.
    if (fresh && (rows.length || how.ownTime)) rows.push({ type: "new", key: "new", gap: rows.length ? "turn" : "first" });
    if (hours && !how.ownTime && pause) {
      const over = rows.at(-1);
      rows.push({ type: "time", key: `time:${key}`, gap: !over ? "first" : over.type === "new" ? "close" : "turn", at: entry.at });
    }
    const over = rows.at(-1);
    let gap: StandingGap = "part";
    if (!over) gap = "first";
    else if (over.type === "time") gap = "close";
    else if (over.type === "new") gap = "part";
    else if (above && stance(above.kind).stands === "apart") gap = "turn";
    else if (entry.kind === "you") gap = above?.kind === "you" ? "next" : asks(above?.text) ? "part" : "turn";
    else if (how.stands === "turn" || how.stands === "apart") gap = "turn";
    rows.push({ type: "entry", key, gap, entries: [entry], opens: pause });
    above = entry;
    // An entry with its own hour is the hour the next one is measured from.
    shown = !how.ownTime && pause ? entry.at : how.ownTime ? entry.at : shown;
  }
  return rows;
}
