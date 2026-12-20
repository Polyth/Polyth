// The note a document leaves for the next one says how it ended and how long
// before that the person had come back to it.
import test from "node:test";
import assert from "node:assert/strict";
import { describePreviousPage } from "../src/pageLife.ts";

const NOW = 1_797_700_000_000;

test("a live page replaced a few seconds after the person returned is told apart from one that died in the background", () => {
  // Came back after 45 minutes away, and was navigated away 4.2 s later.
  assert.deepEqual(
    describePreviousPage({
      v: 1,
      hiddenAt: NOW - 2_704_200,
      visibleAt: NOW - 4_200,
      hiddenFor: 2_700_000,
      ended: true,
      leave: { cause: "proxy-down", at: NOW - 600 },
    }, NOW),
    { prevEnded: "unload", cause: "proxy-down", prevVisibleAgo: 4_200, prevHiddenFor: 2_700_000 },
  );
  // Went to the background and never ran again: no pagehide, no cause.
  assert.deepEqual(
    describePreviousPage({ v: 1, visibleAt: NOW - 3_000_000, hiddenAt: NOW - 2_700_000 }, NOW),
    { prevEnded: "none", prevHiddenAgo: 2_700_000 },
  );
});

test("a native load that replaced the page leaves an unload without a cause", () => {
  assert.deepEqual(
    describePreviousPage({ v: 1, visibleAt: NOW - 3_500, ended: true }, NOW),
    { prevEnded: "unload", prevVisibleAgo: 3_500 },
  );
});

test("a stale, future or malformed leave is not this document's cause", () => {
  const base = { v: 1, visibleAt: NOW - 500_000, ended: true };
  assert.equal(describePreviousPage({ ...base, leave: { cause: "reload", at: NOW - 121_000 } }, NOW).cause, undefined);
  assert.equal(describePreviousPage({ ...base, leave: { cause: "reload", at: NOW + 5_000 } }, NOW).cause, undefined);
  assert.equal(describePreviousPage({ ...base, leave: { cause: "/?session=abc", at: NOW - 10 } }, NOW).cause, undefined);
  assert.equal(describePreviousPage({ ...base, leave: { cause: "reload", at: NOW - 10 } }, NOW).cause, "reload");
});

test("a note of another shape says nothing", () => {
  assert.deepEqual(describePreviousPage(null, NOW), {});
  assert.deepEqual(describePreviousPage([], NOW), {});
  assert.deepEqual(describePreviousPage({ v: 2, visibleAt: NOW }, NOW), {});
  assert.deepEqual(describePreviousPage({ v: 1, visibleAt: "soon" }, NOW), { prevEnded: "none" });
});
