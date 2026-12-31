// The reader's place, on a page whose layout is told by `data-h`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { createStandingScroll } from "../widgets/scroll.ts";

const VIEW = 600;
const DATE = 40;

interface Line { key: string; h: number }

/** A stream: folded lines, then days with rows; today is at least as tall as the view. */
function page(folds: Line[], days: Array<{ day: string; rows: Line[]; today?: boolean; newAt?: number }>) {
  const window = new Window();
  const { document } = window;
  document.body.innerHTML = "<div id=scroller></div>";
  const scroller = document.getElementById("scroller") as unknown as HTMLElement;
  const draw = (): void => {
    const line = ({ key, h }: Line) => `<div data-row="${key}" data-h="${h}"></div>`;
    scroller.innerHTML = folds.map((fold) => `<div>${line(fold)}</div>`).join("") + days.map((day) =>
      `<section data-part data-day="${day.day}"${day.today ? " data-today" : ""}><h2 data-standing-date data-h="${DATE}"></h2>${
        day.rows.map((row, index) => (day.newAt === index ? "<p data-standing-new data-h=20></p>" : "") + line(row)).join("")
      }${day.today ? "<i data-standing-end data-h=0></i>" : ""}</section>`).join("");
  };
  draw();
  const height = (element: Element): number => {
    const own = (element as HTMLElement).dataset.h;
    if (own !== undefined) return Number(own);
    const sum = [...element.children].reduce((total, child) => total + height(child), 0);
    return (element as HTMLElement).dataset.today !== undefined ? Math.max(sum, VIEW) : sum;
  };
  const offset = (element: Element): number => {
    let y = 0;
    for (let node: Element = element; node !== scroller; node = node.parentElement!) {
      for (let before = node.previousElementSibling; before; before = before.previousElementSibling) y += height(before);
    }
    return y;
  };
  let at = 0;
  const extent = { view: VIEW };
  const clamp = (value: number): number => Math.max(0, Math.min(value, height(scroller) - extent.view));
  Object.defineProperties(scroller, {
    clientHeight: { get: () => extent.view },
    scrollHeight: { get: () => height(scroller) },
    scrollTop: { get: () => (at = clamp(at)), set: (value: number) => { at = clamp(value); } },
    scrollTo: { configurable: true, value: ({ top }: { top: number }) => { at = clamp(top); } },
  });
  window.Element.prototype.getBoundingClientRect = function (this: unknown) {
    const element = this as Element;
    let y = element === scroller ? 0 : offset(element) - clamp(at);
    const h = element === scroller ? extent.view : height(element);
    // A date sticks to the top for as long as its part is on screen.
    if ((element as HTMLElement).dataset.standingDate !== undefined) y = Math.max(y, Math.min(0, y + height(element.parentElement!) - h));
    return { top: y, bottom: y + h, height: h } as unknown as DOMRect;
  } as never;
  const row = (key: string): HTMLElement => scroller.querySelector<HTMLElement>(`[data-row="${key}"]`)!;
  const top = (key: string): number => row(key).getBoundingClientRect().top;
  const scrollBy = (distance: number): void => {
    at = clamp(at + distance);
    scroller.dispatchEvent(new window.Event("scroll") as unknown as Event);
  };
  /** Change a row or add one without replacing what is drawn. */
  const add = (after: string, key: string, h: number): HTMLElement => {
    const next = row(after).cloneNode(false) as HTMLElement;
    next.dataset.row = key;
    next.dataset.h = String(h);
    row(after).after(next);
    return next;
  };
  return { scroller, row, top, scrollBy, add, extent, folds, days, draw };
}

const day = (rows: number, h = 80, prefix = "e"): Line[] => Array.from({ length: rows }, (_, index) => ({ key: `${prefix}${index + 1}`, h }));

test("a visit begins at the start of a today that fits, with the last folded line above it", () => {
  const view = page([{ key: "f1", h: 44 }, { key: "f2", h: 44 }], [{ day: "2026-12-15", rows: day(3), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  assert.equal(view.top("f2"), 0);
  assert.equal(view.top("e1"), 44 + DATE);
  assert.deepEqual(scroll.getState(), { endHidden: false, day: "2026-12-15" });
});

test("the last line of the past is shown whole or not at all", () => {
  // Today fits, but not together with the line above it.
  const full = page([{ key: "f1", h: 44 }], [{ day: "2026-12-15", rows: day(6, 88), today: true }]);
  createStandingScroll(full.scroller).open();
  assert.equal(full.top("e1"), DATE);
  // A line as tall as a paragraph would push today down.
  const tall = page([{ key: "f1", h: 180 }], [{ day: "2026-12-15", rows: day(3), today: true }]);
  createStandingScroll(tall.scroller).open();
  assert.equal(tall.top("e1"), DATE);
});

test("what floats over the top of the stream is not a part of the view", () => {
  const view = page([{ key: "f1", h: 44 }, { key: "f2", h: 44 }, { key: "f3", h: 300 }], [{ day: "2026-12-14", rows: day(12, 80, "a") }, { day: "2026-12-15", rows: day(3), today: true }]);
  view.scroller.style.setProperty("scroll-padding-top", "100px");
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  scroll.land(view.row("a2"));
  const third = (VIEW - 100) / 3;
  assert.ok(Math.abs(view.top("a2") - 100 - third) < 1, `landed a third below the islands, at ${view.top("a2")}px`);
  // Laid out anew without them, the row stays where the reader sees it.
  const spot = scroll.spot();
  assert.equal(spot?.key, "a2");
  assert.ok(Math.abs(spot!.offset - third) < 1, "a place is told from their lower edge");
});

test("a stream that got shorter by itself is not a reader who went up", () => {
  const view = page([{ key: "f1", h: 60 }, { key: "f2", h: 44 }], [{ day: "2026-12-15", rows: day(3), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  assert.equal(view.top("f2"), 0);
  // A font arrives, the lines above get lower, and the browser moves the view to its new end.
  view.row("f1").dataset.h = "20";
  view.scroller.dispatchEvent(new (view.scroller.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event("scroll"));
  scroll.settle();
  assert.equal(view.top("f2"), 0);
});

test("a long today opens at its end, also when most of it is not read yet", () => {
  for (const newAt of [undefined, 0, 2]) {
    const long = page([{ key: "f1", h: 44 }], [{ day: "2026-12-15", rows: day(12), today: true, ...(newAt === undefined ? {} : { newAt }) }]);
    const scroll = createStandingScroll(long.scroller);
    scroll.open();
    // Nothing is left under it to scroll to: the reader is at the end.
    assert.equal(long.top("e12") + 80, VIEW, `the news begins at ${newAt}`);
    assert.equal(scroll.getState().endHidden, false);
    // And stays there with what is still on its way: days that open by themselves, a font, one more message.
    long.row("f1").dataset.h = "900";
    long.add("e12", "e13", 300);
    scroll.settle();
    assert.equal(long.top("e13") + 300, VIEW);
  }
});

test("what is read stays still while things open, grow and arrive above it", () => {
  const view = page([{ key: "f1", h: 44 }], [{ day: "2026-12-14", rows: day(12, 80, "y") }, { day: "2026-12-15", rows: day(12), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  view.scrollBy(-700);
  const before = view.top("e3");
  view.add("y1", "late picture", 300);
  scroll.settle();
  assert.equal(view.top("e3"), before);
  view.row("late picture").remove();
  scroll.settle();
  assert.equal(view.top("e3"), before);
});

test("the line under the finger stays where it was when its days open", () => {
  const view = page([{ key: "f1", h: 44 }, { key: "f2", h: 44 }], [{ day: "2026-12-15", rows: day(3), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  assert.equal(view.top("f2"), 0);
  scroll.hold(view.row("f2"));
  view.add("f2", "opened", 900);
  scroll.settle();
  assert.equal(view.top("f2"), 0);
  // The end was pushed away by the reader's own tap; nothing pulls them back.
  view.add("e3", "arrived", 80);
  scroll.settle();
  assert.equal(view.top("f2"), 0);
});

test("older months above a short today do not push it down", () => {
  const view = page([{ key: "f1", h: 44 }], [{ day: "2026-12-15", rows: day(2), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  const before = view.top("e1");
  view.row("f1").parentElement!.before(view.row("f1").parentElement!.cloneNode(true));
  scroll.settle();
  assert.equal(view.top("e1"), before);
});

test("an answer is followed until its first line meets the date, then read from its start", () => {
  const view = page([{ key: "f1", h: 44 }], [{ day: "2026-12-15", rows: day(8), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  const said = view.add("e8", "said", 60);
  scroll.follow();
  assert.ok(view.top("said") + 60 <= VIEW);
  const answer = view.add("said", "answer", 40);
  scroll.read(answer);
  scroll.settle();
  assert.ok(view.top("answer") + 40 <= VIEW);
  answer.dataset.h = "300";
  scroll.settle();
  assert.ok(view.top("answer") + 300 <= VIEW);
  answer.dataset.h = "2000";
  scroll.settle();
  assert.equal(view.top("answer"), DATE + 16);
  answer.dataset.h = "2600";
  scroll.settle();
  assert.equal(view.top("answer"), DATE + 16);
  // The rest of it is below: there is a way there.
  assert.equal(scroll.getState().endHidden, true);
  assert.ok(said.isConnected);
});

test("going up stops the following, coming down to the end resumes it", () => {
  const view = page([], [{ day: "2026-12-15", rows: day(20), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  view.scrollBy(-300);
  assert.equal(scroll.getState().endHidden, true);
  const before = view.top("e12");
  view.add("e20", "more", 200);
  scroll.settle();
  assert.equal(view.top("e12"), before);
  view.scrollBy(5_000);
  assert.equal(scroll.getState().endHidden, false);
  view.add("more", "and more", 200);
  scroll.settle();
  assert.ok(view.top("and more") + 200 <= VIEW);
});

test("a jump lands at a third of the view and the way back is exact", () => {
  const view = page([], [{ day: "2026-12-14", rows: day(20, 80, "y") }, { day: "2026-12-15", rows: day(20), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  view.scrollBy(-333);
  const spot = scroll.spot()!;
  const before = view.top(spot.key);
  scroll.land(view.row("y9"));
  assert.equal(view.top("y9"), VIEW / 3);
  assert.equal(scroll.getState().day, "2026-12-14");
  // Something arrives above meanwhile: the place is told by the row, not by pixels.
  view.add("y1", "late", 500);
  scroll.settle();
  assert.equal(view.top("y9"), VIEW / 3);
  assert.equal(scroll.restore(spot), true);
  assert.equal(view.top(spot.key), before);
  assert.equal(scroll.restore({ key: "gone", offset: 0 }), false);
});

test("the end has no spot of its own, and stays the end when the view shrinks", () => {
  const view = page([], [{ day: "2026-12-15", rows: day(20), today: true }]);
  const scroll = createStandingScroll(view.scroller);
  scroll.open();
  assert.equal(scroll.spot(), null);
  // The keyboard opens.
  view.extent.view = 300;
  scroll.settle();
  assert.ok(view.top("e20") + 80 <= 300);
});

test("on the way to the end it counts as reached, until the reader stops the way", () => {
  const view = page([], [{ day: "2026-12-15", rows: day(20), today: true }]);
  const changes: boolean[] = [];
  const scroll = createStandingScroll(view.scroller, { still: () => false, onChange: ({ endHidden }) => changes.push(endHidden) });
  scroll.open();
  view.scrollBy(-300);
  assert.equal(scroll.getState().endHidden, true);
  // The smooth way there takes a while: here it has not begun to move.
  Object.defineProperty(view.scroller, "scrollTo", { value: () => undefined });
  scroll.toEnd();
  assert.equal(scroll.getState().endHidden, false, "the button went with the press");
  const { Event: Press } = view.scroller.ownerDocument.defaultView as unknown as { Event: typeof Event };
  view.scroller.dispatchEvent(new Press("touchstart"));
  assert.equal(scroll.getState().endHidden, true, "stopped by a finger, they are where they stopped it");
  const before = view.top("e12");
  view.add("e20", "more", 200);
  scroll.settle();
  assert.equal(view.top("e12"), before, "and nothing pulls them on");
  assert.deepEqual(changes, [false, true, false, true]);
  scroll.destroy();
});
