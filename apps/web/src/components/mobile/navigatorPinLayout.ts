/* Pinned projects in the phone Navigator ("both edges").
 *
 * While the list scrolls, the projects already passed stack under the
 * toolbar, and the projects still ahead wait in a stack on the bottom edge,
 * so a bounded number of projects stays in sight however long an open
 * project is. One rhythm: every card is exactly a closed project as the list
 * draws it (same height, same type, same mark), and a stack steps by the
 * list's own section pitch, so a stack is a run of closed projects. Cards
 * only move; nothing folds or scales. Depth shows only as a quieter card.
 * Every value here follows the scroll position; no timer runs, so a slow
 * drag shows each step and a fling skips them.
 *
 * Pure geometry (no DOM): `navigatorPins.ts` measures the sections and draws
 * the result. All positions are px from the top of the list's viewport. */

/** A project section's box, from the top of the list's viewport. */
export interface PinBox {
  top: number;
  bottom: number;
}

export interface PinMetrics {
  /** A card's height: a closed project's section (header row and padding). */
  card: number;
  /** One step of a stack: a card plus the space between two sections. */
  slot: number;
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
  /** Always the metrics' card height. */
  height: number;
  /** 0 = front of its stack; 1 = one card behind it. Continuous: a card
   *  sliding one step back goes from 0 to 1 on the way. Deeper is quieter. */
  depth: number;
  opacity: number;
  /** 0..1, how much the header's own actions (New chat, ⋯) show. Only a card
   *  over a live header shows them in full. */
  actions: number;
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

/** Where the section at `index` pins its header while it is the current
 *  project: under the cards of the projects before it. */
export function pinDockLine(index: number, max: number, slot: number): number {
  return Math.min(index, Math.max(0, max - 1)) * slot;
}

/** Places both stacks for the given section boxes (in list order) when at
 *  most `max` projects may be pinned on each edge. */
export function layoutPins(boxes: readonly PinBox[], m: PinMetrics, max: number): PinLayout {
  const empty: PinLayout = { cards: [], topCut: 0, bottomCut: m.height, current: -1 };
  const n = boxes.length;
  if (max < 1 || n === 0 || !(m.card > 0) || m.slot < m.card) return empty;
  const cards: PinCard[] = [];
  const card = m.card;
  const slot = m.slot;
  const gap = slot - card;

  // ---- top: the projects already passed -------------------------------
  // A section pins when its top reaches its dock line (resting on it counts:
  // a jump to a project rests it there, pinned in full). The dock line steps
  // down one slot per pinned project until the stack is full; then it stays.
  let line = 0;
  let current = -1;
  const lines: number[] = [];
  for (let i = 0; i < n; i++) {
    if (boxes[i]!.top > line) break;
    lines[i] = line;
    current = i;
    if (i + 1 < max) line += slot;
  }

  let topCut = 0;
  if (current >= 0) {
    const dock = lines[current]!;
    const full = current + 1 >= max;
    // How far the next section's top is below the dock line.
    const u = current + 1 < n ? boxes[current + 1]!.top - dock : Infinity;
    // A full stack: over the last slot of its way the next project pushes
    // the stack up one to one, the oldest card leaves under the toolbar and
    // the dock line holds. Otherwise the next one docks a slot lower.
    const shift = full ? slot * clamp((slot - u) / slot) : 0;
    // A card steps back as each project after it comes into the stack: by
    // how far that one is into the last slot before its dock line. Several
    // closed projects dock in the same frame, so it never counts them in a
    // step. The live header's actions give way as it steps back.
    const behind: number[] = [];
    let sum = 0;
    for (let q = n - 1; q > current; q--) {
      sum += clamp((pinDockLine(q, max, slot) + slot - boxes[q]!.top) / slot);
      behind[q] = sum;
    }
    const depthOf = (p: number) => current - p + (behind[current + 1] ?? 0);
    const first = Math.max(0, current - (max - 1));
    const leaving = full && shift > 0;
    let hidden = first;
    let badgeAt = first;
    if (leaving && shift > slot / 2) {
      hidden = first + 1;
      badgeAt = Math.min(first + 1, current);
    }
    for (let p = first; p < current; p++) {
      cards.push({
        index: p,
        role: "tab",
        top: (p - first) * slot - shift,
        height: card,
        depth: depthOf(p),
        opacity: p === first && leaving ? clamp(1 - shift / slot) : 1,
        actions: 0,
        open: 0,
        more: p === badgeAt ? hidden : 0,
      });
    }
    const top = dock - shift;
    const below = boxes[current]!.bottom - (top + card);
    cards.push({
      index: current,
      role: "current",
      top,
      height: card,
      depth: depthOf(current),
      opacity: max === 1 ? clamp(1 - shift / slot) : 1,
      actions: clamp(1 - depthOf(current)),
      open: clamp(below / 20),
      more: current === badgeAt ? hidden : 0,
    });
    topCut = Math.max(0, top + card);
  }

  // ---- bottom: the projects still ahead -------------------------------
  // The stack holds the nearest `max` of them, the nearest in front, the
  // last one resting on the floor, a slot apart like closed projects.
  const baseFor = (shown: number) => m.floor - shown * slot + gap;
  let bottomCut = m.height;
  let nearest = -1;
  for (let i = current + 1; i < n; i++) {
    const count = n - i;
    const base = baseFor(Math.min(max, count));
    // With more projects behind, the nearest one leads the stack up one
    // slot before it is the list's own; otherwise it is the list's own as
    // soon as it reaches its card.
    if (boxes[i]!.top > (count > max ? base - slot : base)) {
      nearest = i;
      break;
    }
  }
  if (nearest >= 0) {
    const count = n - nearest;
    const shown = Math.min(max, count);
    const full = count > max;
    const base = baseFor(shown);
    // Room check: the stack never climbs into the pinned header above.
    if (base - slot >= topCut) {
      const box = boxes[nearest]!;
      const t = box.top;
      // As the nearest section comes up, its card leads the stack up with
      // it, one slot, and the next one in line slides in at the bottom.
      const shift = full ? clamp(base - t, 0, slot) : 0;
      const reach = shift / slot;
      const hidden = full ? count - shown - (reach > .5 ? 1 : 0) : 0;
      const badgeAt = full && reach > .5 ? shown : shown - 1;
      const top = Math.min(t, base);
      // How far each project is into the last slot before it is the list's
      // own (with more behind it, a slot above its card): its header's
      // actions come with it, and the cards behind it step forward. Closed
      // projects at the list's end arrive together, so this counts them
      // together too.
      const progress = (j: number) => {
        const own = m.floor + gap - Math.min(n - j, max + 1) * slot;
        return clamp(1 - (boxes[j]!.top - own) / slot);
      };
      const depthOf = (j: number) => {
        let ahead = 0;
        for (let k = nearest; k < j; k++) ahead += 1 - progress(k);
        return ahead;
      };
      const longer = box.bottom - box.top > card + 1;
      cards.push({
        index: nearest,
        role: "below",
        top,
        height: card,
        depth: 0,
        opacity: 1,
        actions: progress(nearest),
        open: longer ? reach : 0,
        more: badgeAt === 0 ? hidden : 0,
      });
      for (let a = 1; nearest + a < n; a++) {
        if (a > shown || (a === shown && !full)) break;
        // The next one in line only exists while it slides in.
        if (a === shown && reach <= 0) break;
        cards.push({
          index: nearest + a,
          role: "below",
          top: base + a * slot - shift,
          height: card,
          depth: depthOf(nearest + a),
          opacity: a === shown ? reach * reach : 1,
          actions: progress(nearest + a),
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
