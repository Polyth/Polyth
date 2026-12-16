/* Pinned projects in the phone Navigator ("both edges").
 *
 * While the list scrolls, the projects already passed stack under the
 * toolbar, and the projects still ahead wait in a stack on the bottom edge,
 * so a bounded number of projects stays in sight however long an open
 * project is. Every card is a picture of a closed project as the list draws
 * it (same height, same type, same mark). The top stack steps by the list's
 * own section pitch, so it is a run of closed projects. The bottom stack is a
 * deck: its front card, the next project, is full size, and each card behind
 * it is drawn smaller and closer (`deckScale`, `deckOffset`), so four
 * projects ahead take the room of about three. A card moving forward grows
 * as it comes, and the front one is the list's own size when the list takes
 * it over. Every value here follows the scroll position; no timer runs, so a
 * slow drag shows each step and a fling skips them.
 *
 * A finger sliding over the bottom stack turns it into a wheel
 * (`layoutWheel`): the project in focus stands on the deck's front line at
 * full size, the ones after it below as the deck draws them, the ones before
 * it above, as small going up.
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

type PinRole = "current" | "tab" | "below";

export interface PinCard {
  /** Index into the boxes. */
  index: number;
  role: PinRole;
  top: number;
  /** Always the metrics' card height (the box it is laid out in). */
  height: number;
  /** How large the card is drawn, from its top-start corner: 1 = the list's
   *  own size. It covers `height * scale` from its top. */
  scale: number;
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
  /** The bottom stack, for a slide through the projects; null = none. */
  deck: PinDeck | null;
}

export interface PinDeck {
  /** Index of its front card's project. */
  front: number;
  /** How far the front card has come up out of its rest (0..1): a slide
   *  starting now starts this far past the front project. */
  reach: number;
  /** Where its front card rests. */
  line: number;
  /** Cards it holds at rest. */
  shown: number;
}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));

/** How much smaller each card behind the deck's front one is drawn. */
const DECK_SHRINK = 0.25;

/** The size a card `depth` cards behind the deck's front one is drawn at
 *  (continuous): 1, .8, .67, .57… */
export function deckScale(depth: number): number {
  return 1 / (1 + DECK_SHRINK * Math.max(0, depth));
}

/** How far below the front card's top a card `depth` behind it starts: the
 *  slots in between, each as small as the card that opens it. Linear between
 *  whole steps, so a card moving one step forward keeps clear of the one
 *  ahead of it the whole way (the scale is convex). */
export function deckOffset(depth: number, slot: number): number {
  const d = Math.max(0, depth);
  const whole = Math.floor(d);
  let y = 0;
  for (let j = 0; j < whole; j++) y += slot * deckScale(j);
  return y + (d - whole) * slot * deckScale(whole);
}

/** How far above the front card's top a card `rise` cards before it starts
 *  (the wheel's upper half, `layoutWheel`): each slot as small as its card. */
function deckRise(rise: number, slot: number): number {
  const e = Math.max(0, rise);
  const whole = Math.floor(e);
  let y = 0;
  for (let j = 1; j <= whole; j++) y += slot * deckScale(j);
  return y + (e - whole) * slot * deckScale(whole + 1);
}

/** A deck of `count` cards, from its front card's top to its last card's
 *  bottom. */
export function deckHeight(count: number, card: number, slot: number): number {
  if (count <= 0) return 0;
  return deckOffset(count - 1, slot) + card * deckScale(count - 1);
}

/** Where the section at `index` pins its header while it is the current
 *  project: under the cards of the projects before it. */
export function pinDockLine(index: number, max: number, slot: number): number {
  return Math.min(index, Math.max(0, max - 1)) * slot;
}

/** Places both stacks for the given section boxes (in list order) when at
 *  most `max` projects may be pinned on each edge. */
export function layoutPins(boxes: readonly PinBox[], m: PinMetrics, max: number): PinLayout {
  const empty: PinLayout = { cards: [], topCut: 0, bottomCut: m.height, current: -1, deck: null };
  const n = boxes.length;
  if (max < 1 || n === 0 || !(m.card > 0) || m.slot < m.card) return empty;
  const cards: PinCard[] = [];
  const card = m.card;
  const slot = m.slot;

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
        scale: 1,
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
      scale: 1,
      depth: depthOf(current),
      opacity: max === 1 ? clamp(1 - shift / slot) : 1,
      actions: clamp(1 - depthOf(current)),
      open: clamp(below / 20),
      more: current === badgeAt ? hidden : 0,
    });
    topCut = Math.max(0, top + card);
  }

  // ---- bottom: the projects still ahead -------------------------------
  // A deck of the nearest `max` of them, the nearest in front at full size,
  // the last one resting on the floor, each card behind smaller and closer.
  // With `count` projects ahead the front card rests on `rest(count)`, and
  // the list takes it over on `release(count)`: one slot above its rest
  // while more wait behind it, otherwise a slot above where the deck that is
  // left rests, so whatever comes next starts exactly on its own rest line.
  const rest = (count: number) => m.floor - deckHeight(Math.min(max, count), card, slot);
  const release = (count: number) => (count <= 1 ? rest(1) : rest(count - 1) - slot);
  let bottomCut = m.height;
  let nearest = -1;
  for (let i = current + 1; i < n; i++) {
    if (boxes[i]!.top > release(n - i)) {
      nearest = i;
      break;
    }
  }
  let deck: PinDeck | null = null;
  if (nearest >= 0) {
    const count = n - nearest;
    const shown = Math.min(max, count);
    const full = count > max;
    const line = rest(count);
    // Room check: the stack never climbs into the pinned header above.
    if (line - slot >= topCut) {
      const box = boxes[nearest]!;
      const t = box.top;
      // As the nearest section comes up past its rest, its card leads the
      // deck up with it; every card behind steps one place forward, growing
      // as it comes, and with more behind, the next one in line slides in
      // at the bottom.
      const top = Math.min(t, line);
      const lead = line - release(count);
      const reach = lead > 0 ? clamp((line - top) / lead) : 0;
      const next = count > 1 ? rest(count - 1) : line;
      const base = line + (next - line) * reach;
      const hidden = full ? count - shown - (reach > .5 ? 1 : 0) : 0;
      const badgeAt = full && reach > .5 ? shown : shown - 1;
      // How far each project is into the last slot before the list takes it
      // over: its header's actions come with it. Closed projects at the
      // list's end arrive together, so this counts them together too.
      const progress = (j: number) => clamp((release(n - j) + slot - boxes[j]!.top) / slot);
      const longer = box.bottom - box.top > card + 1;
      cards.push({
        index: nearest,
        role: "below",
        top,
        height: card,
        scale: 1,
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
        const depth = a - reach;
        cards.push({
          index: nearest + a,
          role: "below",
          top: base + deckOffset(depth, slot),
          height: card,
          scale: deckScale(depth),
          depth,
          opacity: a === shown ? reach * reach : 1,
          // Only a card about to be in front brings its actions.
          actions: progress(nearest + a) * clamp(1 - depth),
          open: 0,
          more: a === badgeAt ? hidden : 0,
        });
      }
      bottomCut = top;
      deck = { front: nearest, reach, line, shown };
    }
  }

  return { cards, topCut, bottomCut, current, deck };
}

/** One project's card on the wheel (`layoutWheel`). */
export interface WheelCard {
  /** Index into the projects. */
  index: number;
  top: number;
  scale: number;
  /** Cards between it and the focus, either way (continuous). */
  depth: number;
  opacity: number;
}

/** The bottom stack while a finger slides through the projects: `focus`
 *  (continuous, an index into the `count` projects) stands on the deck's
 *  front line at full size; the projects after it run down as the deck draws
 *  them, the deck's own `shown` cards in full and the next one fading in;
 *  up to `above` before it run up from the line, each smaller and fainter
 *  going up, and none above `ceiling` (the pinned header's bottom). Moving
 *  the focus by one moves every card one place, so the projects stream
 *  through the line under the finger. */
export function layoutWheel(
  count: number,
  focus: number,
  deck: Pick<PinDeck, "line" | "shown">,
  m: Pick<PinMetrics, "card" | "slot">,
  above: number,
  ceiling: number,
): WheelCard[] {
  const cards: WheelCard[] = [];
  if (count <= 0 || !(m.card > 0) || m.slot < m.card) return cards;
  const first = Math.max(0, Math.ceil(focus - above - 1));
  for (let index = first; index < count; index++) {
    const d = index - focus;
    if (d > deck.shown) break;
    if (d >= 0) {
      const opacity = clamp(deck.shown - d);
      if (opacity <= 0) continue;
      cards.push({ index, top: deck.line + deckOffset(d, m.slot), scale: deckScale(d), depth: d, opacity: opacity * opacity });
      continue;
    }
    const rise = -d;
    const scale = deckScale(rise);
    const top = deck.line - deckRise(rise, m.slot);
    // Fades over its last step up, and as it reaches the ceiling.
    const room = clamp((top - ceiling) / (m.card * scale));
    const opacity = clamp(above + 1 - rise) * room;
    if (opacity <= 0) continue;
    cards.push({ index, top, scale, depth: rise, opacity });
  }
  return cards;
}

/** How far a wheel reaches above its front line with `above` cards showing. */
export function wheelReach(above: number, slot: number): number {
  return deckRise(above, slot);
}

/** How far the wheel may run past either end, in projects. */
const WHEEL_OVERRUN = 0.45;
/** A slow finger turns the wheel one project per slot it moves; a fast one up
 *  to this many times as far, so a flick crosses a long list. */
const WHEEL_GAIN = 3;
/** Finger speeds (px/ms) where the gain starts to grow and where it is full. */
const WHEEL_SLOW = 0.3;
const WHEEL_FAST = 1.2;

/** The wheel's focus for the focus the finger set (`raw`) on `count`
 *  projects: past either end it gives a little, never more than
 *  `WHEEL_OVERRUN`. */
export function wheelFocus(raw: number, count: number): number {
  const last = Math.max(0, count - 1);
  if (raw < 0) return -WHEEL_OVERRUN * (-raw / (1 - raw));
  if (raw > last) return last + WHEEL_OVERRUN * ((raw - last) / (1 + raw - last));
  return raw;
}

/** How many projects a finger move of `dy` px turns the wheel by at `speed`
 *  px/ms (finger up, negative `dy`, brings later projects up). */
export function wheelTurn(dy: number, speed: number, slot: number): number {
  if (!(slot > 0)) return 0;
  const gain = 1 + (WHEEL_GAIN - 1) * clamp((speed - WHEEL_SLOW) / (WHEEL_FAST - WHEEL_SLOW));
  return (-dy / slot) * gain;
}

/** Where the list visibly ends above the bottom stack. */
interface PinListEnd {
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
