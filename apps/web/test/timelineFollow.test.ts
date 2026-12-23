// Where the transcript rests (timelineFollow.ts), as pure geometry: the numbers
// below are content pixels a reader could measure on the screen. How rows get
// there is timelineLift.test.ts; the two mounted for real, timelineMotion.test.ts.
import test from "node:test";
import assert from "node:assert/strict";
import {
  TIMELINE_REJOIN_PX,
  promptAnchorScroll,
  promptGap,
  promptLead,
  timelineFollows,
  timelineReaderPosition,
  timelineReveal,
  timelineTail,
} from "../src/timelineFollow.ts";

/** Desktop: nothing floats over a 560px reading area. */
const VIEW = { port: 560, reading: 560, trailing: 0, anchor: null, surface: 700, hold: null };

test("a prompt goes to the top on every screen, one row's gap below the chrome", () => {
  const prompt = { top: 1_016, gap: 16, lead: 0 };
  assert.equal(promptAnchorScroll({ ...prompt, inset: 0 }), 1_000, "desktop: 16px below the edge");
  assert.equal(promptAnchorScroll({ ...prompt, inset: 88 }), 912, "phone: 16px below the floating header");
  assert.equal(promptAnchorScroll({ top: 24, inset: 0, gap: 24, lead: 0 }), 0, "the first prompt of a chat already stands there");
  assert.equal(promptAnchorScroll({ top: 104, inset: 88, gap: 16, lead: 0 }), 0);
  assert.equal(promptAnchorScroll({ top: Number.NaN, inset: 0, gap: 16, lead: 0 }), 0);
});

test("a wide gap between rows leaves no strip of the previous turn above a prompt", () => {
  assert.deepEqual([0, 16, 24, 40, Number.NaN, -8].map(promptGap), [0, 16, 24, 24, 0, 0]);
  assert.equal(promptAnchorScroll({ top: 1_040, inset: 0, gap: 40, lead: 0 }), 1_016);
});

test("a tall prompt ends half-way down the reading area, so its answer starts in view", () => {
  assert.equal(promptLead({ height: 60, gap: 16, reading: 560 }), 0, "an ordinary one is shown whole");
  assert.equal(promptLead({ height: 264, gap: 16, reading: 560 }), 0, "up to half of the area");
  const lead = promptLead({ height: 900, gap: 16, reading: 560 });
  const scroll = promptAnchorScroll({ top: 1_016, inset: 0, gap: 16, lead });
  assert.equal(1_016 + 900 - scroll, 280);
  assert.equal(24 + 900 - promptAnchorScroll({ top: 24, inset: 0, gap: 24, lead: promptLead({ height: 900, gap: 24, reading: 560 }) }), 280,
    "also as the very first message");
});

for (const [device, inset, port] of [["desktop", 0, 560], ["phone", 88, 660], ["phone with the keyboard open", 88, 330]] as const) {
  test(`${device}: a sent prompt stays at the top while its answer fills the view, then the view follows it line by line`, () => {
    const top = 1_016;
    const anchor = promptAnchorScroll({ top, inset, gap: 16, lead: 0 });
    const tail = (content: number) => timelineTail({ ...VIEW, port, reading: port - inset, anchor, content });
    const sent = tail(top + 60);
    assert.equal(top - sent.scroll, inset + 16, "the prompt is at the top the moment it is sent");
    assert.equal(sent.scroll + port, top + 60 + sent.runway, "with exactly the blank that takes under it");
    assert.equal(sent.floor, 0);

    let previous = sent.scroll;
    for (let content = top + 60; content <= top + 2_000; content += 23) {
      const { scroll, runway, floor } = tail(content);
      const line = content - scroll;
      if (content <= anchor + port) {
        assert.equal(scroll, anchor, "nothing moves while the answer fits");
        assert.equal(line + runway, port, "and the blank is what is left of the view");
      } else {
        assert.equal(line, port, "the newest line stays on the composer edge");
        assert.ok(scroll - previous <= 23, "and the view never moves by more than what arrived");
        assert.equal(runway, 0);
      }
      assert.equal(floor, 0);
      assert.ok(scroll >= previous, "never back down");
      previous = scroll;
    }
  });
}

test("a chat without a prompt of the reader's rests on its newest line, with no blank", () => {
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_600 }), { scroll: 1_040, runway: 0, floor: 0, hold: null });
  assert.deepEqual(timelineTail({ ...VIEW, content: 300 }), { scroll: 0, runway: 0, floor: 0, hold: null },
    "a short one starts at the top");
});

test("a row that folds under the tail lowers nothing: the blank is held, up to half a reading area", () => {
  const hold = { scroll: 1_200, surface: 700 };
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_600, hold }), { scroll: 1_200, runway: 0, floor: 160, hold },
    "160px folded away: 160px of blank");
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_000, hold }),
    { scroll: 720, runway: 0, floor: 280, hold: { scroll: 720, surface: 700 } },
    "a fold taller than that comes down until the tail is half-way up again");
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_760, hold }), { scroll: 1_200, runway: 0, floor: 0, hold: null },
    "text that grew back over the blank ends the hold on the same pixel");
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_784, hold }), { scroll: 1_224, runway: 0, floor: 0, hold: null },
    "and the next line is followed");
});

test("a fold never takes the prompt off the top, and never lowers it", () => {
  // The answer had grown 240px past the view (scroll 1240) before a step list
  // of its folded.
  const hold = { scroll: 1_240, surface: 700 };
  const pinned = { ...VIEW, anchor: 1_000, hold };
  assert.deepEqual(timelineTail({ ...pinned, content: 1_700 }), { scroll: 1_240, runway: 0, floor: 100, hold });
  assert.deepEqual(timelineTail({ ...pinned, content: 1_300 }),
    { scroll: 1_020, runway: 260, floor: 20, hold: { scroll: 1_020, surface: 700 } });
  assert.deepEqual(timelineTail({ ...pinned, content: 1_100 }), { scroll: 1_000, runway: 460, floor: 0, hold: null },
    "all the way down, the prompt is back at the top and no lower");
});

test("a card below the last row pushes the rows up while it is there and gives the place back", () => {
  const hold = { scroll: 1_200, surface: 700 };
  assert.deepEqual(timelineTail({ ...VIEW, content: 1_720, trailing: 120, hold }),
    { scroll: 1_200, runway: 0, floor: 40, hold }, "a card the held blank has room for moves nothing");
  const asked = timelineTail({ ...VIEW, content: 2_000, trailing: 400, hold });
  assert.deepEqual(asked, { scroll: 1_440, runway: 0, floor: 0, hold }, "a taller one is shown whole");
  assert.equal(timelineTail({ ...VIEW, content: 1_600, hold: asked.hold }).scroll, 1_200,
    "answered, the rows are where they were");
});

test("a keyboard that leaves takes held rows down with the composer, never the prompt off the top", () => {
  const open = { ...VIEW, port: 260, reading: 260, surface: 400, content: 1_300, anchor: 1_000 };
  assert.equal(timelineTail(open).scroll, 1_040, "over the keyboard the newest line is followed");
  const hold = { scroll: 1_040, surface: 400 };
  assert.deepEqual(timelineTail({ ...open, port: 560, reading: 560, surface: 700, hold }),
    { scroll: 1_000, runway: 260, floor: 0, hold: null }, "gone, the prompt is at the top again");
  assert.deepEqual(timelineTail({ ...open, port: 560, reading: 560, surface: 700, hold, anchor: null }).scroll, 740,
    "without one the rows come down with the composer");
});

test("a reader who came back above their prompt's place is carried on from there, never pulled to it", () => {
  const pinned = { ...VIEW, anchor: 1_000 };
  const hold = { scroll: 900, surface: 700 };
  const back = timelineTail({ ...pinned, content: 1_300, hold });
  assert.deepEqual(back, { scroll: 900, runway: 260, floor: 0, hold });
  const line = timelineTail({ ...pinned, content: 1_480, hold: back.hold });
  assert.deepEqual([line.scroll, line.hold], [920, { scroll: 920, surface: 700 }], "one line down for one line of text");
  const past = timelineTail({ ...pinned, content: 1_570, hold: line.hold });
  assert.deepEqual([past.scroll, past.runway, past.floor, past.hold], [1_010, 0, 0, null], "past it, the tail is simply followed");
});

test("a reader who left the tail keeps their position through everything below it", () => {
  const reading = { ...VIEW, scroll: 900 };
  assert.deepEqual(timelineReaderPosition({ ...reading, content: 1_600 }), { scroll: 900, runway: 0, floor: 0 });
  assert.deepEqual(timelineReaderPosition({ ...reading, content: 5_000 }), { scroll: 900, runway: 0, floor: 0 },
    "however much arrives");
  assert.deepEqual(timelineReaderPosition({ ...reading, content: 1_300 }), { scroll: 900, runway: 0, floor: 160 },
    "a fold below them is held over, so the browser cannot clamp the view");
  assert.deepEqual(timelineReaderPosition({ ...reading, content: 900 }), { scroll: 620, runway: 0, floor: 280 },
    "but never more than half a reading area of it");
  assert.deepEqual(timelineReaderPosition({ ...reading, content: 1_300, anchor: 1_000 }), { scroll: 900, runway: 260, floor: 0 },
    "their prompt's own place stays within reach");
});

test("a keyboard that leaves takes a reader down only over what would be blank", () => {
  const closed = { ...VIEW, content: 1_300, grown: 300 };
  assert.equal(timelineReaderPosition({ ...closed, scroll: 1_040 }).scroll, 740, "at the end the view goes with the composer");
  assert.equal(timelineReaderPosition({ ...closed, scroll: 600 }).scroll, 600, "further up nothing moves");
  assert.equal(timelineReaderPosition({ ...closed, scroll: 1_040, grown: 100 }).scroll, 940, "and never further than it did");
});

const FOLLOWING = { scrollTop: 1_000, previousScrollTop: 1_000, hiddenBelow: 0, following: true };

test("what a reader opens moves the view only where it would end under the composer", () => {
  // The composer edge is at 1,060; the reading area is 560px high.
  const view = { scroll: 500, port: 560, reading: 560 };
  assert.equal(timelineReveal({ ...view, from: 700, end: 1_000 }), 0, "it fits: the control stays under the pointer");
  assert.equal(timelineReveal({ ...view, from: 1_060, end: 1_200 }), 140, "at the edge the rows make room for all of it");
  assert.equal(timelineReveal({ ...view, from: 900, end: 1_100 }), 40, "or for the part that would be hidden");
  assert.equal(timelineReveal({ ...view, from: 1_060, end: 3_000 }), 280, "half a reading area at most: the control stays in view");
  assert.equal(timelineReveal({ ...view, from: 700, end: 3_000 }), 0, "that much is already in view");
  assert.equal(timelineReveal({ ...view, from: 1_060, end: 900 }), 0, "closing moves nothing");
});

test("any move back up hands the view to the reader, however small and wherever the tail is", () => {
  for (const [scrollTop, hiddenBelow] of [[998.5, 1.5], [940, 60], [940, -240], [300, 700]] as const) {
    assert.equal(timelineFollows({ ...FOLLOWING, scrollTop, hiddenBelow, readerIntent: "toward-history" }), false);
  }
});

test("layout can neither take the view from the tail nor give it back", () => {
  assert.equal(timelineFollows({ ...FOLLOWING, scrollTop: 920, hiddenBelow: 80 }), true,
    "a browser clamp under a followed tail is no reader");
  assert.equal(timelineFollows({ ...FOLLOWING, following: false, previousScrollTop: 950 }), false,
    "neither is one that lands a reader on it");
});

test("a reader takes the tail again by moving down to within two lines of it", () => {
  const down = { ...FOLLOWING, following: false, previousScrollTop: 940, readerIntent: "toward-tail" } as const;
  assert.equal(timelineFollows({ ...down, hiddenBelow: 0 }), true);
  assert.equal(timelineFollows({ ...down, hiddenBelow: -240 }), true, "the whole tail in view above its blank counts as well");
  assert.equal(timelineFollows({ ...down, hiddenBelow: TIMELINE_REJOIN_PX }), true);
  assert.equal(timelineFollows({ ...down, hiddenBelow: TIMELINE_REJOIN_PX + 1 }), false);
  assert.equal(timelineFollows({ ...down, previousScrollTop: 1_000, hiddenBelow: 0 }), false,
    "a push against the end that moves nothing is no return");
});
