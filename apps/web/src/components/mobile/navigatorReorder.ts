/* Chats that change places glide there.
 *
 * A chat that starts working rises to the top of its project, and pinning
 * one moves it to the Pinned group. The list used to redraw in the new order
 * in one frame, so the eye lost the row it was on. After each render this
 * compares where every row sat in its project with where it sits now; when
 * the same chats are merely in another order, each one that moved plays the
 * way from its old place to its new one (transform only, so nothing is laid
 * out again). Rows appearing, leaving or folding are not a reorder and are
 * left to their own motion. */

import { motionDurationMs } from "../../motionPresence.ts";

const ROW = ".mobile-nav-session-row[data-draft-landing]";
const REORDER_EASE = "cubic-bezier(0.32, 0.72, 0, 1)";
/** How long the row that travelled keeps its plate after it lands. */
const LIFT_TAIL_MS = 120;

interface SectionOrder {
  /** The chats' ids, in the order drawn. */
  order: string;
  /** The same ids sorted: equal sets are a reorder, not a change of rows. */
  set: string;
  tops: Map<string, number>;
}

/** The moves of a pure reorder: each id whose place changed, with how far
 *  (old top minus new top). Empty when rows were added or removed, or
 *  nothing moved. */
export function reorderMoves(before: SectionOrder | undefined, after: SectionOrder): Map<string, number> {
  const moves = new Map<string, number>();
  if (!before || before.order === after.order || before.set !== after.set) return moves;
  for (const [id, top] of after.tops) {
    const delta = (before.tops.get(id) ?? top) - top;
    if (Math.abs(delta) >= 1) moves.set(id, delta);
  }
  return moves;
}

export function sectionOrder(ids: readonly string[], tops: readonly number[]): SectionOrder {
  return {
    order: ids.join("\n"),
    set: [...ids].sort().join("\n"),
    tops: new Map(ids.map((id, index) => [id, tops[index] ?? 0])),
  };
}

export interface RowReorder {
  /** Call after every render of the list. `animate` false only records. */
  settle(scroller: HTMLElement, animate: boolean): void;
}

export function createRowReorder(): RowReorder {
  let known = new Map<string, SectionOrder>();
  return {
    settle(scroller, animate) {
      const next = new Map<string, SectionOrder>();
      const duration = animate && scroller.dataset.folding === undefined ? motionDurationMs("--motion-stack") : 0;
      for (const section of scroller.querySelectorAll<HTMLElement>(":scope > [data-project-id]")) {
        const projectId = section.dataset.projectId ?? "";
        const rows = [...section.querySelectorAll<HTMLElement>(ROW)];
        if (rows.length === 0) continue;
        const base = section.getBoundingClientRect().top;
        const ids = rows.map((row) => row.dataset.draftLanding ?? "");
        const order = sectionOrder(ids, rows.map((row) => row.getBoundingClientRect().top - base));
        next.set(projectId, order);
        if (duration <= 0) continue;
        const moves = reorderMoves(known.get(projectId), order);
        if (moves.size === 0) continue;
        let lifted: HTMLElement | null = null;
        let farthest = 0;
        rows.forEach((row, index) => {
          const delta = moves.get(ids[index]!);
          const slot = row.parentElement;
          if (delta === undefined || !slot || typeof slot.animate !== "function") return;
          slot.animate(
            [{ transform: `translate3d(0, ${delta}px, 0)` }, { transform: "none" }],
            { duration, easing: REORDER_EASE },
          );
          if (Math.abs(delta) > farthest) {
            farthest = Math.abs(delta);
            lifted = slot;
          }
        });
        // The row that travelled passes over the ones that stepped aside.
        const plate = lifted as HTMLElement | null;
        if (plate) {
          plate.dataset.reorderLift = "";
          window.setTimeout(() => { delete plate.dataset.reorderLift; }, duration + LIFT_TAIL_MS);
        }
      }
      known = next;
    },
  };
}
