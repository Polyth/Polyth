// What the reader keeps in place while the layout above them changes: the block
// of the answer they are in, not only its row (timelineReaderAnchor.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window();
Object.assign(globalThis, { HTMLElement: dom.HTMLElement });
const { readerAnchorShift, takeReaderAnchor } = await import("../src/timelineReaderAnchor.ts");

// ---- layout model: every element is as tall as its blocks, stacked ----------

const heights = new Map<Element, number>();
const heightOf = (el: Element): number => heights.get(el) ?? [...el.children].reduce((sum, child) => sum + heightOf(child), 0);
const SCROLLED = 130;
let timeline: HTMLElement;
const topOf = (el: Element): number => {
  let top = 0;
  for (let at: Element = el; at !== timeline; at = at.parentElement!) {
    for (let above = at.previousElementSibling; above; above = above.previousElementSibling) top += heightOf(above);
  }
  return top;
};
// As in styles.css, a row is what the offsets inside it are measured from.
const holderOf = (el: Element): Element | null => !el.isConnected ? null : el.parentElement === timeline ? timeline : el.closest(".row");
const proto = dom.HTMLElement.prototype;
Object.defineProperties(proto, {
  offsetHeight: { configurable: true, get(this: HTMLElement) { return heightOf(this); } },
  offsetParent: { configurable: true, get(this: HTMLElement) { return this === timeline ? null : holderOf(this); } },
  offsetTop: { configurable: true, get(this: HTMLElement) {
    const holder = holderOf(this);
    return holder === null ? 0 : topOf(this) - (holder === timeline ? 0 : topOf(holder));
  } },
  getBoundingClientRect: { configurable: true, value(this: HTMLElement) {
    const top = topOf(this) - SCROLLED;
    return { top, bottom: top + heightOf(this), height: heightOf(this) };
  } },
});

/** A short row, then an answer with a picture that has not loaded, then a question. */
function chat() {
  timeline = dom.document.createElement("div") as unknown as HTMLElement;
  timeline.innerHTML = `<div class="row" id="earlier"><p id="old"></p></div>
    <div class="row" id="answer"><div><p id="first"></p><p id="shot"></p><p id="read"></p><ul id="list"><li id="one"></li><li id="two"></li></ul></div></div>
    <div class="row" id="next"><p id="question"></p></div>`;
  dom.document.body.replaceChildren(timeline as never);
  heights.clear();
  const get = (id: string) => timeline.querySelector<HTMLElement>(`#${id}`)!;
  for (const [id, height] of Object.entries({ old: 100, first: 200, shot: 0, read: 300, one: 40, two: 40, question: 60 })) heights.set(get(id), height);
  return { get, grow: (id: string, height: number) => heights.set(get(id), height) };
}

test("a picture that loads further up in the answer being read moves its text, not its row", () => {
  const { get, grow } = chat();
  const anchor = takeReaderAnchor(timeline, get("answer"), 400);
  assert.equal(anchor.block?.id, "read", "the paragraph at the top of the view");
  grow("shot", 264);
  assert.equal(get("answer").offsetTop, 100, "the row begins where it began");
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 264, inside: 264 });
});

test("what grew above the row and inside it is told apart", () => {
  const { get, grow } = chat();
  const anchor = takeReaderAnchor(timeline, get("answer"), 400);
  grow("old", 140);
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 40, inside: 0 });
  grow("shot", 264);
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 304, inside: 264 });
});

test("what grows below the reader moves nothing", () => {
  const { get, grow } = chat();
  const anchor = takeReaderAnchor(timeline, get("answer"), 400);
  grow("read", 500);
  grow("two", 90);
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 0, inside: 0 });
});

test("a list is held by the item being read", () => {
  const { get, grow } = chat();
  const anchor = takeReaderAnchor(timeline, get("answer"), 650);
  assert.equal(anchor.block?.id, "two");
  grow("one", 55);
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 15, inside: 15 });
});

test("a row that begins below the line, or that the reader unfolds, is held whole", () => {
  const { get, grow } = chat();
  assert.equal(takeReaderAnchor(timeline, get("answer"), 90).block, null);
  const unfolding = takeReaderAnchor(timeline, get("answer"), 400, true);
  assert.equal(unfolding.block, null);
  grow("shot", 264);
  assert.deepEqual(readerAnchorShift(timeline, unfolding), { total: 0, inside: 0 });
});

test("a block rendered anew leaves its row to measure by, a row that left leaves nothing", () => {
  const { get, grow } = chat();
  const anchor = takeReaderAnchor(timeline, get("answer"), 400);
  get("read").remove();
  grow("old", 140);
  assert.deepEqual(readerAnchorShift(timeline, anchor), { total: 40, inside: 0 });
  get("answer").remove();
  assert.equal(readerAnchorShift(timeline, anchor), null);
});
