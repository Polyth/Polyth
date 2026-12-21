import test from "node:test";
import assert from "node:assert/strict";
import { reorderMoves, sectionOrder } from "../src/components/mobile/navigatorReorder.ts";

test("sectionOrder records the drawn order, the set and each row's top", () => {
  const order = sectionOrder(["a", "b", "c"], [0, 44, 88]);
  assert.equal(order.order, "a\nb\nc");
  assert.equal(order.set, "a\nb\nc");
  assert.deepEqual([...order.tops], [["a", 0], ["b", 44], ["c", 88]]);
  // The set ignores order, and a missing top falls back to 0.
  const reordered = sectionOrder(["c", "a", "b"], [0, 44]);
  assert.equal(reordered.set, order.set);
  assert.deepEqual([...reordered.tops], [["c", 0], ["a", 44], ["b", 0]]);
});

test("a pure reorder reports each moved id by old top minus new top", () => {
  const before = sectionOrder(["a", "b", "c"], [0, 44, 88]);
  const after = sectionOrder(["b", "a", "c"], [0, 44, 88]);
  const moves = reorderMoves(before, after);
  assert.deepEqual([...moves], [["b", 44], ["a", -44]]);
  assert.equal(moves.has("c"), false, "a row that stayed put is not a move");
});

test("unchanged order, added or removed rows give no moves", () => {
  const before = sectionOrder(["a", "b", "c"], [0, 44, 88]);
  assert.equal(reorderMoves(before, sectionOrder(["a", "b", "c"], [0, 44, 88])).size, 0, "unchanged");
  assert.equal(reorderMoves(undefined, before).size, 0, "no previous render");
  assert.equal(reorderMoves(before, sectionOrder(["a", "b", "c", "d"], [0, 44, 88, 132])).size, 0, "a row joined");
  assert.equal(reorderMoves(before, sectionOrder(["a", "c"], [0, 44])).size, 0, "a row left");
  assert.equal(reorderMoves(before, sectionOrder(["a", "x", "c"], [0, 44, 88])).size, 0, "a row replaced");
});

test("sub-pixel deltas are ignored", () => {
  const before = sectionOrder(["a", "b"], [0.25, 44]);
  const after = sectionOrder(["b", "a"], [44.5, 0.75]);
  assert.equal(reorderMoves(before, after).size, 0, "under a pixel");
  const onePixel = sectionOrder(["b", "a"], [44.25, 1.25]);
  assert.deepEqual([...reorderMoves(before, onePixel)], [["a", -1]], "a full pixel counts");
});
