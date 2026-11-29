/* Pinned projects in the phone Navigator ("both edges").
 *
 * While the list scrolls, the projects already passed fold into a stack of
 * slim cards under the toolbar, and the projects still ahead wait in a stack
 * on the bottom edge, so a bounded number of projects stays in sight however
 * long an open project is. Every value here follows the scroll position; no
 * timer runs, so a slow drag shows each step and a fling skips them.
 *
 * Pure geometry (no DOM): `navigatorPins.ts` measures the sections and draws
 * the result. All positions are px from the top of the list's viewport. */

/** A project section's box, from the top of the list's viewport. */
export interface PinBox {
  top: number;
  bottom: number;
}

export interface PinMetrics {
  /** Section top to the bottom of its header row: a pinned header's height. */
  head: number;
  /** A folded card's height. */
  tab: number;
  /** One step of a stack: a folded card plus the air below it. */
  slot: number;
  /** Space between consecutive sections in the list. */
  gap: number;
  /** The list viewport's height. */
  height: number;
  /** Where the bottom stack rests (above the home indicator). */
  floor: number;
}

export type PinRole = "current" | "tab" | "below";

export interface PinCard {
  /** Index into the boxes. */
  index: number;
  role: PinRole;
  top: number;
  height: number;
  /** 0 = a full header, 1 = a folded card. */
  fold: number;
  /** 0 = front of its stack; deeper cards are narrower and quieter. */
  depth: number;
  opacity: number;
  /** 0..1, how far the section's own content continues under this card
   *  (its bottom corners square off and it casts a shadow onto it). */
  open: number;
  /** Projects hidden beyond this card ("+k"), 0 = none. */
  more: number;
}

export interface PinLayout {
  cards: PinCard[];
  /** Content above this line is under the top stack. */
  topCut: number;
  /** Content below this line is under the bottom stack. */
  bottomCut: number;
  /** Index of the project whose header is pinned in full, -1 = none. */
  current: number;
}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/** Folded card height for a header of `head` px: a little under two thirds. */
export function pinTabHeight(head: number): number {
  return Math.max(26, Math.round(head * .62));
}

/** The air between stacked cards. */
export function pinSlot(tab: number): number {
  return tab + Math.max(3, Math.round(tab / 8));
}

/** Where the section at `index` pins its header while it is the current
 *  project: under the folded cards of the projects before it. */
export function pinDockLine(index: number, max: number, slot: number): number {
  return Math.min(index, Math.max(0, max - 1)) * slot;
}

/** Places both stacks for the given section boxes (in list order) when at
 *  most `max` projects may be pinned on each edge. */
export function layoutPins(boxes: readonly PinBox[], m: PinMetrics, max: number): PinLayout {
  const empty: PinLayout = { cards: [], topCut: 0, bottomCut: m.height, current: -1 };
  const n = boxes.length;
  if (max < 1 || n === 0 || m.head <= m.tab) return empty;
  const cards: PinCard[] = [];
  const air = m.slot - m.tab;

  // ---- top: the projects already passed -------------------------------
  // A section pins when its top reaches its dock line. The dock line steps
  // down one slot per pinned project until the stack is full; then it stays.
  let line = 0;
  let current = -1;
  const lines: number[] = [];
  for (let i = 0; i < n; i++) {
    if (boxes[i]!.top >= line) break;
    lines[i] = line;
    current = i;
    if (i + 1 < max) line += m.slot;
  }

  let topCut = 0;
  if (current >= 0) {
    const docked = current + 1;
    const dock = lines[current]!;
    const next = current + 1 < n ? current + 1 : -1;
    // The next section closes the gap to the pinned header while the header
    // folds, so the two meet exactly when the next one pins below it.
    const k = Math.max(0, (m.gap - air) / (m.head - m.tab));
    const foldAt = (u: number) => clamp((u - air + k * m.tab) / (1 + k), m.tab, m.head);
    let height = m.head;
    let shift = 0;
    if (next >= 0) {
      const u = boxes[next]!.top - dock;
      if (docked >= max) {
        // Full stack: everything rises one slot while the header folds, and
        // the oldest card leaves under the toolbar, so the dock line holds.
        const span = m.head + m.gap;
        shift = m.slot * clamp((span - u) / span);
        height = foldAt(u + shift);
      } else {
        height = foldAt(u);
      }
    }
    const first = Math.max(0, current - (max - 1));
    const leaving = docked >= max && shift > 0;
    let hidden = first;
    let badgeAt = first;
    if (leaving && shift > m.slot / 2) {
      hidden = first + 1;
      badgeAt = Math.min(first + 1, current);
    }
    for (let p = first; p < current; p++) {
      cards.push({
        index: p,
        role: "tab",
        top: (p - first) * m.slot - shift,
        height: m.tab,
        fold: 1,
        depth: current - p,
        opacity: p === first && leaving ? clamp(1 - shift / m.slot) : 1,
        open: 0,
        more: p === badgeAt ? hidden : 0,
      });
    }
    const top = dock - shift;
    const below = boxes[current]!.bottom - (top + height);
    cards.push({
      index: current,
      role: "current",
      top,
      height,
      fold: clamp((m.head - height) / (m.head - m.tab)),
      depth: 0,
      opacity: max === 1 ? clamp(1 - shift / m.slot) : 1,
      open: clamp(below / 20),
      more: current === badgeAt ? hidden : 0,
    });
    topCut = Math.max(0, top + height);
  }

  // ---- bottom: the projects still ahead -------------------------------
  // The stack holds the nearest `max` of them; the nearest is in front.
  let bottomCut = m.height;
  let nearest = -1;
  for (let i = current + 1; i < n; i++) {
    const count = n - i;
    const shown = Math.min(max, count);
    const line = m.floor - shown * m.slot;
    const top = boxes[i]!.top;
    if (count > max ? top > line - m.head : top > line + m.slot - m.head) {
      nearest = i;
      break;
    }
  }
  if (nearest >= 0) {
    const count = n - nearest;
    const shown = Math.min(max, count);
    const full = count > max;
    const line = m.floor - shown * m.slot;
    // Room check: the stack never climbs into the pinned header above.
    if (line - m.head >= topCut) {
      const t = boxes[nearest]!.top;
      // The nearest card opens into its header as the section comes up; with
      // more projects behind, the rest rise one slot and the next one fades
      // in at the bottom.
      let reach: number;
      let shift = 0;
      let bottom: number;
      if (full) {
        reach = clamp((line + air - t) / (m.head + air));
        shift = m.slot * reach;
        bottom = line + m.slot - shift;
      } else {
        reach = clamp((line + air - t) / (m.head - m.tab));
        bottom = line + m.slot;
      }
      const top = Math.min(t, line + air);
      const height = bottom - top;
      const hidden = full ? count - shown - (reach > .5 ? 1 : 0) : 0;
      const badgeAt = full && reach > .5 ? shown : shown - 1;
      cards.push({
        index: nearest,
        role: "below",
        top,
        height,
        fold: clamp((m.head - height) / (m.head - m.tab)),
        depth: 0,
        opacity: 1,
        open: reach,
        more: badgeAt === 0 ? hidden : 0,
      });
      for (let a = 1; nearest + a < n; a++) {
        if (a > shown || (a === shown && !full)) break;
        // The next one in line only exists while it fades in.
        if (a === shown && reach <= 0) break;
        cards.push({
          index: nearest + a,
          role: "below",
          top: line + a * m.slot + air - shift,
          height: m.tab,
          fold: 1,
          depth: a,
          opacity: a === shown ? reach * reach : 1,
          open: 0,
          more: a === badgeAt ? hidden : 0,
        });
      }
      bottomCut = top;
    }
  }

  return { cards, topCut, bottomCut, current };
}

/** Where the list visibly ends above the bottom stack. */
export interface PinListEnd {
  /** Nothing of the list shows below this line. */
  cut: number;
  /** The section whose island the cut closes (its bottom corners round off
   *  there), -1 = none. */
  index: number;
  /** Those corners' radius, 0 = a straight cut. */
  radius: number;
}

/** The stack's front card is the next project, never part of the one running
 *  on under it. On a plain look the list simply ends at the stack. On an
 *  island look (sections with round corners, `radii` per section) the list
 *  ends one section gap above the stack, and an island running on under the
 *  stack ends there with its own round corners, as if that were its end; once
 *  its real end comes up to that line, the two are the same. */
export function pinListEnd(
  boxes: readonly PinBox[],
  layout: PinLayout,
  gap: number,
  radii: readonly number[],
): PinListEnd {
  const bottomCut = layout.bottomCut;
  const plain: PinListEnd = { cut: bottomCut, index: -1, radius: 0 };
  if (!layout.cards.some((pin) => pin.role === "below")) return plain;
  // The section running on toward the stack: the last one that starts above it.
  let index = -1;
  for (let i = 0; i < boxes.length && boxes[i]!.top < bottomCut; i++) index = i;
  if (index < 0 || !((radii[index] ?? 0) > 0)) return plain;
  const cut = Math.max(layout.topCut, bottomCut - Math.max(0, gap));
  const box = boxes[index]!;
  if (box.bottom <= cut) return { cut, index: -1, radius: 0 };
  // The corners never climb above what shows of the island.
  const radius = Math.min(radii[index]!, Math.max(0, cut - Math.max(box.top, layout.topCut)));
  return { cut, index: radius > 0 ? index : -1, radius };
}
