import test from "node:test";
import assert from "node:assert/strict";
import { edgeHereIndex, edgeNextIndex } from "../src/components/mobile/navigatorEdge.ts";

// List geometry: a 600px tall list with a 40px bottom line. The line sits at
// scrollTop + 600 - 40 - 6 (6px slop), i.e. 554 + scrollTop.

test("next project is the first header at or below the bottom line, with 6px slop", () => {
  const tops = [0, 200, 420, 900];
  assert.equal(edgeNextIndex(tops, 0, 600, 40), 3, "line at 554: the header at 420 is above it, 900 below");
  assert.equal(edgeNextIndex([0, 200, 900], 0, 600, 40), 2);
  // The line is 6px above the bottom line's top edge, so a header on it
  // counts as below; one a pixel above does not.
  assert.equal(edgeNextIndex([340, 554, 1000], 0, 600, 40), 1, "on the line");
  assert.equal(edgeNextIndex([340, 553, 1000], 0, 600, 40), 2, "past the 6px slop");
});

test("next project follows the scroll offset and falls back to -1", () => {
  const tops = [0, 200, 420, 900];
  assert.equal(edgeNextIndex(tops, 200, 600, 40), 3, "line moved to 754");
  assert.equal(edgeNextIndex(tops, 400, 600, 40), -1, "every header is above the line");
  assert.equal(edgeNextIndex([], 0, 600, 40), -1, "empty list");
  assert.equal(edgeNextIndex([0], 0, 600, 40), -1, "the only header is above the line");
  assert.equal(edgeNextIndex([600], 0, 600, 40), 0, "the only header is below the line");
});

test("here is the last header that reached the top line, else the first", () => {
  const tops = [0, 200, 420];
  assert.equal(edgeHereIndex(tops, 0), 0);
  assert.equal(edgeHereIndex(tops, 198), 0);
  assert.equal(edgeHereIndex(tops, 199), 1, "a header within 1px of the top has arrived");
  assert.equal(edgeHereIndex(tops, 200), 1);
  assert.equal(edgeHereIndex(tops, 418), 1);
  assert.equal(edgeHereIndex(tops, 419), 2, "the next header reaches the top line");
  assert.equal(edgeHereIndex(tops, 420), 2);
  assert.equal(edgeHereIndex(tops, 5000), 2);
});

test("here falls back to the first project before any header reaches the top", () => {
  assert.equal(edgeHereIndex([0, 200], -50), 0, "scrolled above the first header");
  assert.equal(edgeHereIndex([-120, 200], 0), 0, "first header is above scrollTop + 1");
  assert.equal(edgeHereIndex([0.5, 200], 0), 0, "within the 1px tolerance");
  assert.equal(edgeHereIndex([], 0), -1, "empty list");
});
