// Pinned projects in the phone Navigator: the passed projects stack under
// the toolbar, the ones ahead wait in a deck on the bottom edge, at most
// `max` on each edge. Every card is laid out a closed project's size; the top
// stack steps by the list's own pitch, the deck draws the cards behind its
// front one smaller and closer, and every card follows the scroll without a
// jump (a card only appears or leaves where the section's own header is, or
// at zero opacity). A finger sliding over the deck turns it into a wheel.
import test from "node:test";
import assert from "node:assert/strict";
import {
  deckHeight,
  deckOffset,
  deckScale,
  layoutPins,
  layoutWheel,
  pinDockLine,
  pinListEnd,
  wheelFocus,
  wheelReach,
  wheelTurn,
  type PinBox,
  type PinCard,
  type PinMetrics,
} from "../src/components/mobile/navigatorPinLayout.ts";

// An island look: a closed project is its 48px line in 4px of padding, 12px apart.
const CARD = 56;
const GAP = 12;
const SLOT = CARD + GAP;
const HEIGHT = 600;
const metrics: PinMetrics = { card: CARD, slot: SLOT, height: HEIGHT, floor: HEIGHT - 8 };
// A plain look: the bare 48px line, 4px apart.
const PLAIN: PinMetrics = { card: 48, slot: 52, height: HEIGHT, floor: HEIGHT - 8 };

/** Section heights in list order (a closed project is exactly a card). */
function listOf(heights: readonly number[]): { starts: number[]; end: number } {
  const starts: number[] = [];
  let y = 8;
  for (const h of heights) {
    starts.push(y);
    y += h + GAP;
  }
  return { starts, end: y };
}

function listOfGap(heights: readonly number[], gap: number): { starts: number[]; end: number } {
  const starts: number[] = [];
  let y = 8;
  for (const h of heights) {
    starts.push(y);
    y += h + gap;
  }
  return { starts, end: y };
}

function boxesAt(heights: readonly number[], scroll: number, gap = GAP): PinBox[] {
  const { starts } = listOfGap(heights, gap);
  return starts.map((start, i) => ({ top: start - scroll, bottom: start - scroll + heights[i]! }));
}

const CLOSED = CARD;
// Wellness open (long), five closed, HomeAssistant open (long).
const HEIGHTS = [CLOSED + 420, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED, CLOSED + 380];

function key(card: PinCard): string {
  return `${card.role === "below" ? "b" : "t"}${card.index}`;
}

test("dock lines step by the list's own pitch until the stack is full", () => {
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
  assert.equal(current.height, CARD);
  assert.equal(current.depth, 0);
  assert.equal(current.actions, 1);
  assert.equal(current.open, 1);
  assert.equal(layout.topCut, CARD);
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
          assert.ok(Math.abs(card.top - box.top) <= 2 && card.height === CARD,
            `${where} ${id} left at ${card.top}/${card.height}, section at ${box.top}`);
        }
        previous = now;
      }
    }
  }
});

// Both looks, a long open project first and last, closed runs between.
const LOOKS: { name: string; m: PinMetrics; gap: number }[] = [
  { name: "islands", m: metrics, gap: GAP },
  { name: "plain", m: PLAIN, gap: PLAIN.slot - PLAIN.card },
];

function sweep(
  look: (typeof LOOKS)[number],
  each: (layout: ReturnType<typeof layoutPins>, boxes: PinBox[], where: string, max: number) => void,
) {
  const c = look.m.card;
  const lists = [
    [c + 420, c, c, c, c, c, c + 380],
    [c, c, c, c, c, c, c, c, c, c, c, c, c, c],
    [c + 900, c + 60, c, c + 500, c],
  ];
  for (const heights of lists) {
    const { end } = listOfGap(heights, look.gap);
    for (const max of [1, 2, 3, 4]) {
      for (let scroll = 0; scroll <= Math.max(0, end - HEIGHT); scroll += 0.5) {
        const boxes = boxesAt(heights, scroll, look.gap);
        each(layoutPins(boxes, look.m, max), boxes, `${look.name} max ${max} scroll ${scroll}`, max);
      }
    }
  }
}

test("every card is laid out a closed project's size the whole way, and the drawn cards of a stack never overlap", () => {
  for (const look of LOOKS) {
    sweep(look, (layout, _boxes, where) => {
      for (const card of layout.cards) {
        assert.equal(card.height, look.m.card, `${where} ${key(card)}`);
        // Only the deck draws smaller, and never larger than the list does.
        assert.ok(card.scale > 0 && card.scale <= 1, `${where} ${key(card)} scale ${card.scale}`);
        if (card.role !== "below") assert.equal(card.scale, 1, `${where} ${key(card)}`);
      }
      for (const role of ["top", "below"] as const) {
        const stack = layout.cards
          .filter((card) => (role === "below") === (card.role === "below") && card.opacity > 0.01)
          .sort((a, b) => a.top - b.top);
        for (let i = 1; i < stack.length; i++) {
          const ahead = stack[i - 1]!;
          assert.ok(stack[i]!.top - ahead.top >= ahead.height * ahead.scale - 0.01,
            `${where}: ${key(ahead)} at ${ahead.top} overlaps ${key(stack[i]!)} at ${stack[i]!.top}`);
        }
      }
    });
  }
});

test("depth, size and the header's actions change gradually, never in a step", () => {
  for (const look of LOOKS) {
    let previous: Map<string, PinCard> | null = null;
    let lastMax = 0;
    sweep(look, (layout, _boxes, where, max) => {
      const now = new Map(layout.cards.map((card) => [key(card), card]));
      if (previous && max === lastMax) {
        for (const [id, card] of now) {
          const before = previous.get(id);
          if (!before || card.opacity <= 0.05 || before.opacity <= 0.05) continue;
          // Half a pixel of scroll. The deck's last step at the list's end
          // takes a fifth of a card (about 10px), so up to an eighth per px.
          assert.ok(Math.abs(card.depth - before.depth) <= 0.07, `${where} ${id} depth ${before.depth} → ${card.depth}`);
          assert.ok(Math.abs(card.scale - before.scale) <= 0.02, `${where} ${id} scale ${before.scale} → ${card.scale}`);
          assert.ok(Math.abs(card.actions - before.actions) <= 0.07, `${where} ${id} actions ${before.actions} → ${card.actions}`);
        }
      }
      previous = now;
      lastMax = max;
    });
  }
});

test("at rest the deck is the next project in full, each one behind smaller and closer, the last one on the floor", () => {
  for (const look of LOOKS) {
    const c = look.m.card;
    const heights = [c + 900, c, c, c, c, c, c];
    for (const max of [1, 2, 3, 4]) {
      // Deep in the long first project: it is pinned, the rest wait below.
      const layout = layoutPins(boxesAt(heights, 300, look.gap), look.m, max);
      const below = layout.cards.filter((card) => card.role === "below");
      assert.equal(below.length, max, `${look.name} max ${max}`);
      below.forEach((card, i) => {
        assert.ok(Math.abs(card.top - (below[0]!.top + deckOffset(i, look.m.slot))) < 1e-9);
        assert.equal(card.scale, deckScale(i));
        assert.equal(card.depth, i);
        assert.equal(card.actions, 0);
      });
      assert.equal(below[0]!.scale, 1);
      const last = below.at(-1)!;
      assert.ok(Math.abs(last.top + c * last.scale - look.m.floor) < 1e-9, `${look.name} max ${max}: the last card rests on the floor`);
      assert.equal(last.more, heights.length - 1 - max);
      assert.deepEqual(layout.deck, { front: 1, reach: 0, line: below[0]!.top, shown: max });
    }
  }
});

test("the deck is compact: four projects take the room of about three", () => {
  for (const look of LOOKS) {
    const full = 4 * look.m.slot - (look.m.slot - look.m.card);
    const deck = deckHeight(4, look.m.card, look.m.slot);
    assert.ok(deck < 0.8 * full, `${look.name}: ${deck} of ${full}`);
    // Each card behind keeps clear of the one ahead of it, at any depth.
    for (let d = 0; d <= 4; d += 0.05) {
      assert.ok(deckOffset(d + 1, look.m.slot) - deckOffset(d, look.m.slot) >= look.m.card * deckScale(d) - 1e-9, `${look.name} depth ${d}`);
    }
    assert.ok(deckScale(3) > 0.5, "the deepest card stays legible");
  }
});

test("a slide starting on the deck at rest shows it unchanged: the wheel's lower half is the deck", () => {
  for (const look of LOOKS) {
    const c = look.m.card;
    const heights = [c + 900, c, c, c, c, c, c];
    for (const max of [1, 2, 3, 4]) {
      const layout = layoutPins(boxesAt(heights, 300, look.gap), look.m, max);
      const deck = layout.deck!;
      const wheel = layoutWheel(heights.length, deck.front + deck.reach, deck, look.m, 3, layout.topCut);
      for (const card of layout.cards.filter((pin) => pin.role === "below" && pin.opacity > 0)) {
        const same = wheel.find((pin) => pin.index === card.index)!;
        assert.ok(same, `${look.name} max ${max}: ${card.index} on the wheel`);
        assert.ok(Math.abs(same.top - card.top) < 1e-9 && Math.abs(same.scale - card.scale) < 1e-9, `${look.name} max ${max}: ${card.index}`);
      }
    }
  }
});

test("the wheel turns smoothly: the focus stands full size on the deck's line, and nothing climbs into the top stack", () => {
  const deck = { line: 420, shown: 4 };
  const ceiling = 140;
  const count = 12;
  let previous: Map<number, { top: number; scale: number; opacity: number }> | null = null;
  for (let step = 0; step <= (count - 1) * 50; step++) {
    const focus = step / 50;
    const cards = layoutWheel(count, focus, deck, metrics, 3, ceiling);
    const now = new Map(cards.map((card) => [card.index, card]));
    for (const card of cards) {
      assert.ok(card.top >= ceiling - 1e-9, `focus ${focus}: ${card.index} at ${card.top} above the ceiling`);
      assert.ok(card.scale > 0 && card.scale <= 1 && card.opacity > 0 && card.opacity <= 1);
      const before = previous?.get(card.index);
      if (before) {
        assert.ok(Math.abs(card.top - before.top) <= 0.03 * SLOT, `focus ${focus}: ${card.index} top ${before.top} → ${card.top}`);
        assert.ok(Math.abs(card.scale - before.scale) <= 0.02, `focus ${focus}: ${card.index} scale ${before.scale} → ${card.scale}`);
        assert.ok(Math.abs(card.opacity - before.opacity) <= 0.08, `focus ${focus}: ${card.index} opacity ${before.opacity} → ${card.opacity}`);
      }
    }
    // A whole focus stands on the line in full.
    if (step % 50 === 0) {
      const front = now.get(Math.round(focus))!;
      assert.ok(Math.abs(front.top - deck.line) < 1e-6 && front.scale === 1 && front.opacity === 1, `focus ${focus}`);
    }
    previous = now;
  }
  assert.ok(wheelReach(3, SLOT) < 3 * SLOT, "the upper half is a compact run too");
});

test("a slow finger turns the wheel a project per slot, a fast one further, and past the ends it only gives a little", () => {
  assert.equal(wheelTurn(-SLOT, 0.1, SLOT), 1);
  assert.equal(wheelTurn(SLOT, 0.1, SLOT), -1);
  assert.ok(wheelTurn(-SLOT, 0.8, SLOT) > 1.5);
  assert.equal(wheelTurn(-SLOT, 5, SLOT), 3);
  assert.equal(wheelTurn(-SLOT, 5, 0), 0);
  assert.equal(wheelFocus(3.4, 8), 3.4);
  assert.ok(wheelFocus(-5, 8) > -0.45 && wheelFocus(-5, 8) < 0);
  assert.ok(wheelFocus(40, 8) < 7.45 && wheelFocus(40, 8) > 7);
  assert.ok(wheelFocus(-0.01, 8) < 0 && wheelFocus(-0.01, 8) > -0.01, "no jump at the end");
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
