// Timeline windowing: the rendered window is always a suffix, growing it
// is monotonic and capped at "everything", and a jump to a hidden row grows
// the limit exactly far enough. Pure math — the render model never changes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  LOW_RESOURCE_TIMELINE_WINDOW,
  PHONE_OPENING_ROWS,
  TIMELINE_CHUNK,
  TIMELINE_WINDOW,
  grownLimit,
  heldWindowStart,
  hiddenCount,
  initialTimelineWindow,
  limitToInclude,
  openingWindow,
  locateWindowHead,
  windowStart,
} from "../src/timelineWindow.ts";

// The integration assertion below exercises timelineAnchor.ts against window
// growth; its usable-edge helpers read computed styles.
(globalThis as { getComputedStyle?: unknown }).getComputedStyle =
  (el: { __position?: string }) => ({ position: el.__position ?? "static" });
const { captureTimelineAnchor, restoreScrollDelta } = await import("../src/timelineAnchor.ts");

test("timeline message actions use labelled icons for revert and fork", async () => {
  const actions = await readFile(new URL("../src/components/MessageQuickActions.tsx", import.meta.url), "utf8");
  assert.match(actions, /icon: MESSAGE_ACTION_ICONS\.revert,\s*label: revertActionName\(message\.time\)/);
  assert.match(actions, /icon: MESSAGE_ACTION_ICONS\.fork,\s*label: forkActionName\(message\.time\)/);
  const catalog = await readFile(new URL("../src/components/messageActionCatalog.ts", import.meta.url), "utf8");
  assert.match(catalog, /revert: UndoIcon,\s*fork: ForkIcon,/);
  // A disabled action keeps its reason in the accessible name.
  const bar = await readFile(new URL("../src/components/MessageActionBar.tsx", import.meta.url), "utf8");
  assert.match(bar, /label=\{action\.disabledReason \? `\$\{action\.label\}\. \$\{action\.disabledReason\}` : action\.label\}/);
  const button = await readFile(new URL("../src/components/ChatActionButton.tsx", import.meta.url), "utf8");
  assert.match(button, /<IconButton[\s\S]*?label=\{label\}/);
  const iconButton = await readFile(new URL("../src/components/ui/IconButton.tsx", import.meta.url), "utf8");
  assert.match(iconButton, /aria-label=\{label\}/);
  assert.doesNotMatch(actions, />Revert and edit<\/button>/);
});

test("windowStart/hiddenCount: suffix window, nothing hidden for short sessions", () => {
  assert.equal(windowStart(10, TIMELINE_WINDOW), 0);
  assert.equal(hiddenCount(10, TIMELINE_WINDOW), 0);
  assert.equal(windowStart(500, 150), 350);
  assert.equal(hiddenCount(500, 150), 350);
  // degenerate limits stay safe
  assert.equal(windowStart(500, 0), 500);
  assert.equal(windowStart(500, -5), 500);
  assert.equal(windowStart(0, 150), 0);
});

test("low-resource mode halves the initial mounted chat window without changing reveal math", () => {
  assert.equal(initialTimelineWindow(false), TIMELINE_WINDOW);
  assert.equal(initialTimelineWindow(true), LOW_RESOURCE_TIMELINE_WINDOW);
  assert.equal(LOW_RESOURCE_TIMELINE_WINDOW, 75);
  assert.equal(windowStart(1_000, initialTimelineWindow(true)), 925);
  assert.equal(grownLimit(1_000, initialTimelineWindow(true)), 225);
});

test("a phone opens a chat on fewer rows than its window holds, never on more", () => {
  assert.equal(openingWindow(TIMELINE_WINDOW, false), TIMELINE_WINDOW);
  assert.equal(openingWindow(TIMELINE_WINDOW, true), PHONE_OPENING_ROWS);
  assert.ok(PHONE_OPENING_ROWS < LOW_RESOURCE_TIMELINE_WINDOW);
  assert.equal(openingWindow(20, true), 20);
});

test("grownLimit grows by a chunk and caps at everything", () => {
  assert.equal(grownLimit(500, 150), 150 + TIMELINE_CHUNK);
  assert.equal(grownLimit(160, 150), 160);
  assert.equal(grownLimit(150, 150), 150);
  assert.equal(grownLimit(500, 150, 25), 175);
});

test("limitToInclude: visible rows keep the limit, hidden rows grow it exactly", () => {
  // 500 rows, limit 150 → rows 350..499 visible
  assert.equal(limitToInclude(500, 150, 400), 150);
  assert.equal(limitToInclude(500, 150, 350), 150);
  // row 349 is the first hidden one: limit must become 151
  assert.equal(limitToInclude(500, 150, 349), 151);
  // the very first row needs everything
  assert.equal(limitToInclude(500, 150, 0), 500);
  // out-of-range indexes change nothing (unknown prompt id)
  assert.equal(limitToInclude(500, 150, -1), 150);
  assert.equal(limitToInclude(500, 150, 500), 150);
});

test("locateWindowHead finds the first shown row, or the row before a later one when history re-keyed it", () => {
  const rows = ["h1", "h2", "activity-a0", "m5", "m6", "m7"];
  assert.equal(locateWindowHead(rows, ["m5", "m6", "m7"]), 3);
  // The first row was a partial activity block; its earlier steps arrived
  // with the history and gave it a new id, so the next row locates it.
  assert.equal(locateWindowHead(rows, ["activity-a3", "m5", "m6"]), 2);
  assert.equal(locateWindowHead(rows, ["gone-1", "gone-2"]), null);
  assert.equal(locateWindowHead(rows, []), null);
  assert.equal(locateWindowHead(["x"], ["y", "x"]), 0, "never before the first row");
});

test("heldWindowStart holds the first row when history lands above it, and a full window slides as before", () => {
  // 12 rows shown from 0; 7 rows of history land above: the head moves to 7.
  assert.equal(heldWindowStart({ naturalStart: 0, headIndex: 7, committedStart: 0, held: false }), 7);
  // Later commits keep holding (a live row appended at the tail).
  assert.equal(heldWindowStart({ naturalStart: 0, headIndex: 7, committedStart: 7, held: true }), 7);
  // Nothing landed above, nothing held: the ordinary suffix window.
  assert.equal(heldWindowStart({ naturalStart: 0, headIndex: 0, committedStart: 0, held: false }), 0);
  assert.equal(heldWindowStart({ naturalStart: 0, headIndex: 5, committedStart: 5, held: false }), 0,
    "a head that did not move holds nothing");
  // A full window: appends slide it past the held head, which drops the hold.
  assert.equal(heldWindowStart({ naturalStart: 351, headIndex: 350, committedStart: 350, held: true }), 351);
  // The head is gone (a rewind cut it): the ordinary window again.
  assert.equal(heldWindowStart({ naturalStart: 0, headIndex: null, committedStart: 4, held: true }), 0);
});

// ---- Timeline layout integration: growth keeps the reader's anchor ---------
//
// Simulates exactly what Timeline.tsx does on `Show earlier`: the suffix
// window grows, rows are PREPENDED above the reader, and the scroll root is
// compensated by the scrollHeight delta. The anchored row must keep its
// usable-edge offset (captured anchor unchanged, restore delta 0) and the new
// window must contain every previously visible row exactly once.
test("window growth preserves the anchored row's usable-edge offset and duplicates nothing", () => {
  const ROWS = 500;
  const ROW_H = 100;
  const ids = Array.from({ length: ROWS }, (_, i) => `m${i}`);

  // A fake scroll root rendering the suffix ids[start..] at ROW_H each, with
  // the viewport scrolled `scrollTop` px into that content.
  const renderWindow = (limit: number, scrollTop: number) => {
    const start = windowStart(ROWS, limit);
    const shown = ids.slice(start);
    const rows = shown.map((id, i) => {
      const top = i * ROW_H - scrollTop;
      return {
        dataset: { msgId: id },
        getBoundingClientRect: () => ({ top, bottom: top + ROW_H, left: 0, right: 700, width: 700, height: ROW_H }),
      };
    });
    const el = {
      getBoundingClientRect: () => ({ top: 0, bottom: 600, left: 0, right: 700, width: 700, height: 600 }),
      children: [],
      querySelectorAll: (sel: string) => (sel === "[data-msg-id]" ? rows : []),
    } as unknown as HTMLElement;
    return { el, shown, rows, start };
  };

  // Reader is 40px into the row ids[360] with limit 150 (window starts at 350).
  const limit = TIMELINE_WINDOW;
  assert.equal(limit, 150);
  const scrollTop = 10 * ROW_H + 40;
  const before = renderWindow(limit, scrollTop);
  const anchor = captureTimelineAnchor(before.el, false);
  assert.deepEqual(anchor, { id: "m360", offset: -40, atBottom: false });

  // Grow one chunk. Timeline.tsx compensates scrollTop by the height that the
  // revealed rows prepended above the reader.
  const grown = grownLimit(ROWS, limit);
  const prepended = (windowStart(ROWS, limit) - windowStart(ROWS, grown)) * ROW_H;
  const after = renderWindow(grown, scrollTop + prepended);

  // Monotonic suffix growth: no duplicate row, previous window intact in order.
  assert.equal(new Set(after.shown).size, after.shown.length, "duplicate row after growth");
  assert.deepEqual(after.shown.slice(-before.shown.length), before.shown, "growth disturbed the visible suffix");

  // The reader's anchor is bit-identical and needs no corrective scroll.
  assert.deepEqual(captureTimelineAnchor(after.el, false), anchor);
  const anchoredRow = after.rows.find((r) => r.dataset.msgId === "m360")! as unknown as Element;
  assert.equal(restoreScrollDelta(after.el, anchoredRow, anchor), 0);

  // Growing to everything preserves the same invariant.
  const all = renderWindow(ROWS, scrollTop + (windowStart(ROWS, limit) - 0) * ROW_H);
  assert.equal(all.start, 0);
  assert.deepEqual(captureTimelineAnchor(all.el, false), anchor);
});
