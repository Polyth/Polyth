// Which matter stands where in the list. Pure: a row that has just changed is
// kept in its old place by the caller (`kept`) until the reader has seen it.
import type { SessionProjection } from "@polyth/contracts";
import type { StandingMatterDto } from "@polyth/contracts/standing";
import type { MatterMove, MatterTurn } from "../../src/turn.ts";

export interface MatterItem {
  matter: StandingMatterDto;
  /** Its chat as the page knows it now; absent until it has been read. */
  session: SessionProjection | undefined;
  move: MatterMove;
}

export interface MatterGroup { turn: MatterTurn; items: readonly MatterItem[] }
/** Where a changed row stood. */
export interface MatterPlace { turn: MatterTurn; index: number }

const ORDER: readonly MatterTurn[] = ["you", "it", "theirs", "time", "over"];
/** Of those that are over only the last ones; the others are in History. */
export const OVER_SHOWN = 5;

const overAt = ({ matter }: MatterItem): number => matter.closedAt ?? matter.spokeAt;
/** A deadline first, then the one that has waited longest; what is over, newest first. */
const before = (a: MatterItem, b: MatterItem): number => (a.move.turn === "over"
  ? overAt(b) - overAt(a)
  : (a.move.at ?? Infinity) - (b.move.at ?? Infinity) || a.matter.spokeAt - b.matter.spokeAt || (a.matter.id < b.matter.id ? -1 : 1));

export function matterGroups(items: readonly MatterItem[], kept: ReadonlyMap<string, MatterPlace> = new Map()): MatterGroup[] {
  return ORDER.flatMap((turn) => {
    const own = items.filter(({ matter, move }) => move.turn === turn && !kept.has(matter.id)).sort(before);
    const shown = turn === "over" ? own.slice(0, OVER_SHOWN) : own;
    const here = items.filter(({ matter }) => kept.get(matter.id)?.turn === turn)
      .sort((a, b) => kept.get(a.matter.id)!.index - kept.get(b.matter.id)!.index);
    for (const item of here) shown.splice(kept.get(item.matter.id)!.index, 0, item);
    return shown.length ? [{ turn, items: shown }] : [];
  });
}

/** Rows whose move has gone to somebody else since they were last drawn, with the place they had. */
export function changedPlaces(shown: readonly MatterGroup[], items: readonly MatterItem[]): Map<string, MatterPlace> {
  const now = new Map(items.map(({ matter, move }) => [matter.id, move.turn]));
  const changed = new Map<string, MatterPlace>();
  for (const { turn, items: rows } of shown) {
    rows.forEach(({ matter, move }, index) => {
      const next = now.get(matter.id);
      // Against what was drawn, not against the group: a row that is let go has changed once, not again.
      if (next && next !== move.turn) changed.set(matter.id, { turn, index });
    });
  }
  return changed;
}
