// Pinned projects in the phone Navigator: the passed projects fold into a
// stack under the toolbar, the ones ahead wait in a stack on the bottom edge,
// at most `max` on each edge, and every card follows the scroll without a
// jump (a card only appears or leaves where the section's own header is, or
// at zero opacity).
import test from "node:test";
import assert from "node:assert/strict";
import {
  layoutPins,
  pinDockLine,
  pinListEnd,
  pinSlot,
  pinTabHeight,
  type PinBox,
  type PinCard,
  type PinMetrics,
} from "../src/components/mobile/navigatorPinLayout.ts";

const HEAD = 52;
const TAB = pinTabHeight(HEAD);
const SLOT = pinSlot(TAB);
const GAP = 12;
const HEIGHT = 600;
const metrics: PinMetrics = { head: HEAD, tab: TAB, slot: SLOT, gap: GAP, height: HEIGHT, floor: HEIGHT - 8 };

/** Section heights in list order (a closed project is its header plus 4px). */
function listOf(heights: readonly number[]): { starts: number[]; end: number } {
  const starts: number[] = [];
  let y = 8;
  for (const h of heights) {
    starts.push(y);
    y += h + GAP;
  }
  return { starts, end: y };
}

function boxesAt(heights: readonly number[], scroll: number): PinBox[] {
  const { starts } = listOf(heights);
  return starts.map((start, i) => ({ top: start - scroll, bottom: start - scroll + heights[i]! }));
}

const CLOSED = HEAD + 4;
// Wellness open (long), five closed, HomeAssistant open (long).
const HEIGHTS = [CLOSED + 420, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED + 380];

function key(card: PinCard): string {
  return `${card.role === "below" ? "b" : "t"}${card.index}`;
}

test("tab and slot sizes follow the header", () => {
  assert.equal(TAB, 32);
  assert.equal(SLOT, 36);
  assert.equal(pinDockLine(0, 3, SLOT), 0);
  assert.equal(pinDockLine(1, 3, SLOT), SLOT);
  assert.equal(pinDockLine(7, 3, SLOT), 2 * SLOT);
});

test("at the top of the list nothing is pinned above, and the projects below the fold wait at the bottom", () => {
  const layout = layoutPins(boxesAt(HEIGHTS, 0), metrics, 3);
  assert.equal(layout.current, -1);
  assert.equal(layout.topCut, 0);
  const below = layout.cards.filter((card) => card.role === "below");
  assert.ok(below.length > 0 && below.length <= 3, `bottom stack holds 1..3 cards, got ${below.length}`);
  assert.ok(layout.bottomCut < HEIGHT);
  // The farthest shown card carries the count of the rest.
  const more = below.reduce((sum, card) => sum + card.more, 0);
  const shownIndexes = below.map((card) => card.index);
  assert.equal(more, HEIGHTS.length - 1 - Math.max(...shownIndexes));
});

test("inside a long open project its header is pinned in full and the content runs under it", () => {
  const layout = layoutPins(boxesAt(HEIGHTS, 200), metrics, 3);
  assert.equal(layout.current, 0);
  const current = layout.cards.find((card) => card.role === "current")!;
  assert.equal(current.top, 0);
  assert.equal(current.height, HEAD);
  assert.equal(current.fold, 0);
  assert.equal(current.open, 1);
  assert.equal(layout.topCut, HEAD);
});

test("never more than max cards on either edge, with the rest counted", () => {
  const { end } = listOf(HEIGHTS);
  for (const max of [1, 2, 3, 4]) {
    for (let scroll = 0; scroll <= end - HEIGHT; scroll += 7) {
      const layout = layoutPins(boxesAt(HEIGHTS, scroll), metrics, max);
      const top = layout.cards.filter((card) => card.role !== "below" && card.opacity > 0.01);
      const bottom = layout.cards.filter((card) => card.role === "below" && card.opacity > 0.01);
      assert.ok(top.length <= max + 1, `max ${max} scroll ${scroll}: ${top.length} top cards`);
      assert.ok(bottom.length <= max + 1, `max ${max} scroll ${scroll}: ${bottom.length} bottom cards`);
      // At rest (no card fading), exactly max or fewer.
      if (top.every((card) => card.opacity === 1)) assert.ok(top.length <= max);
      if (bottom.every((card) => card.opacity === 1)) assert.ok(bottom.length <= max);
    }
  }
});

test("deep in the last project the top stack is full and counts the projects above it", () => {
  const heights = [...HEIGHTS.slice(0, -1), CLOSED + 900];
  const { end } = listOf(heights);
  const layout = layoutPins(boxesAt(heights, end - HEIGHT), metrics, 3);
  assert.equal(layout.current, heights.length - 1);
  const top = layout.cards.filter((card) => card.role !== "below");
  assert.deepEqual(top.map((card) => card.index), [4, 5, 6]);
  assert.deepEqual(top.map((card) => card.top), [0, SLOT, 2 * SLOT]);
  assert.equal(top[0]!.more, 4);
  assert.equal(layout.cards.filter((card) => card.role === "below").length, 0);
});

test("every card follows the scroll without a jump, and appears or leaves only where its section is or at zero opacity", () => {
  for (const heights of [HEIGHTS, [CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED], [CLOSED + 900, CLOSED + 60, CLOSED, CLOSED + 500, CLOSED]]) {
    const { end } = listOf(heights);
    for (const max of [1, 2, 3, 4]) {
      let previous: Map<string, PinCard> | null = null;
      for (let scroll = 0; scroll <= Math.max(0, end - HEIGHT); scroll += 0.5) {
        const boxes = boxesAt(heights, scroll);
        const layout = layoutPins(boxes, metrics, max);
        const now = new Map(layout.cards.map((card) => [key(card), card]));
        if (!previous) {
          previous = now;
          continue;
        }
        const where = `max ${max} scroll ${scroll}`;
        for (const [id, card] of now) {
          const before = previous.get(id);
          if (before) {
            assert.ok(Math.abs(card.top - before.top) <= 2, `${where} ${id} top ${before.top} → ${card.top}`);
            assert.ok(Math.abs(card.height - before.height) <= 2, `${where} ${id} height ${before.height} → ${card.height}`);
          } else if (card.opacity > 0.05) {
            // A card that appears stands where its own section is.
            assert.ok(Math.abs(card.top - boxes[card.index]!.top) <= 1.5 || card.role === "below" && card.top >= boxes[card.index]!.top - 1.5,
              `${where} ${id} appeared at ${card.top}, section at ${boxes[card.index]!.top}`);
          }
        }
        for (const [id, card] of previous) {
          if (now.has(id) || card.opacity <= 0.05 || card.top + card.height <= 0.5) continue;
          // A card that leaves hands over to its section's own header.
          const box = boxes[card.index]!;
          assert.ok(Math.abs(card.top - box.top) <= 2 && Math.abs(card.height - HEAD) <= 2,
            `${where} ${id} left at ${card.top}/${card.height}, section at ${box.top}`);
        }
        previous = now;
      }
    }
  }
});

test("the cut lines follow the stacks: the pinned header's bottom and the bottom stack's top", () => {
  const { end } = listOf(HEIGHTS);
  for (let scroll = 0; scroll <= end - HEIGHT; scroll += 3) {
    const layout = layoutPins(boxesAt(HEIGHTS, scroll), metrics, 3);
    const current = layout.cards.find((card) => card.role === "current");
    assert.equal(layout.topCut, current ? Math.max(0, current.top + current.height) : 0);
    const below = layout.cards.filter((card) => card.role === "below");
    assert.equal(layout.bottomCut, below.length ? Math.min(...below.map((card) => card.top)) : HEIGHT);
    assert.ok(layout.bottomCut >= layout.topCut);
  }
});

test("pinning is off for max 0 and for an empty list", () => {
  assert.deepEqual(layoutPins(boxesAt(HEIGHTS, 300), metrics, 0).cards, []);
  assert.deepEqual(layoutPins([], metrics, 3).cards, []);
});

// An open project in the middle of the list, running on under the bottom stack.
const MIDDLE = [CLOSED, CLOSED + 420, CLOSED, CLOSED, CLOSED, CLOSED];
const ISLAND = 22;

test("on a plain look the list ends at the bottom stack itself", () => {
  const boxes = boxesAt(MIDDLE, 0);
  const layout = layoutPins(boxes, metrics, 3);
  assert.deepEqual(pinListEnd(boxes, layout, GAP, MIDDLE.map(() => 0)), { cut: layout.bottomCut, index: -1, radius: 0 });
});

test("on an island look an island running under the bottom stack ends a gap above it with round corners", () => {
  const boxes = boxesAt(MIDDLE, 0);
  const layout = layoutPins(boxes, metrics, 3);
  assert.ok(boxes[1]!.bottom > layout.bottomCut, "the open project runs on under the stack");
  const end = pinListEnd(boxes, layout, GAP, MIDDLE.map(() => ISLAND));
  assert.deepEqual(end, { cut: layout.bottomCut - GAP, index: 1, radius: ISLAND });
});

test("the island's drawn end meets its real end without a jump, and never climbs into the top stack", () => {
  const { end: listEnd } = listOf(MIDDLE);
  const radii = MIDDLE.map(() => ISLAND);
  let met = 0;
  for (let scroll = 0; scroll <= listEnd - HEIGHT; scroll += 1) {
    const boxes = boxesAt(MIDDLE, scroll);
    const layout = layoutPins(boxes, metrics, 3);
    const end = pinListEnd(boxes, layout, GAP, radii);
    const front = layout.cards.find((card) => card.role === "below" && card.depth === 0);
    if (!front) {
      assert.deepEqual(end, { cut: layout.bottomCut, index: -1, radius: 0 }, `scroll ${scroll}`);
      continue;
    }
    assert.ok(end.cut >= layout.topCut && end.cut <= layout.bottomCut, `scroll ${scroll}: cut between the stacks`);
    if (end.index >= 0) {
      const box = boxes[end.index]!;
      assert.ok(box.top < end.cut && box.bottom > end.cut, `scroll ${scroll}: the closed island spans the cut`);
      assert.ok(end.radius > 0 && end.radius <= end.cut - Math.max(box.top, layout.topCut), `scroll ${scroll}: corners inside the island`);
    } else {
      assert.equal(end.radius, 0);
    }
    // Once the next project comes up to its card, the island's real end is
    // exactly where its drawn end was.
    if (front.top === boxes[front.index]!.top && front.index > 0 && layout.topCut <= boxes[front.index - 1]!.bottom) {
      assert.equal(end.cut, boxes[front.index - 1]!.bottom, `scroll ${scroll}`);
      met++;
    }
  }
  assert.ok(met > 0, "the sweep reaches a project coming up to its card");
});
