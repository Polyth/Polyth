// Where a conversation opens and how the reader gets to its end, on the page
// itself. There is no layout here, so every row counts as a line of one height.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { StandingProps, StandingStream } from "../widgets/index.ts";

const LINE = 100;
const VIEW = 300;

const dom = new Window({ url: "http://127.0.0.1/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, File: dom.File, Event: dom.Event, CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; }, cancelAnimationFrame: () => undefined,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

/** How far each stream is scrolled; the browser keeps it between the start and the end. */
const at = new WeakMap<Element, number>();
const scrollerOf = (element: Element): Element | null => element.closest(".standing-talk .standing-scroll");
const rowsIn = (element: Element): number => element.querySelectorAll("[data-row]").length;
const most = (scroller: Element): number => Math.max(0, rowsIn(scroller) * LINE - VIEW);
const scrolled = (scroller: Element): number => Math.min(at.get(scroller) ?? 0, most(scroller));
const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
Object.defineProperties(proto, {
  clientHeight: { get(this: Element) { return scrollerOf(this) === this ? VIEW : 0; } },
  scrollHeight: { get(this: Element) { return scrollerOf(this) === this ? Math.max(VIEW, rowsIn(this) * LINE) : 0; } },
  scrollTop: {
    get(this: Element) { return scrollerOf(this) === this ? scrolled(this) : 0; },
    set(this: Element, value: number) { at.set(this, Math.max(0, Math.min(value, most(this)))); },
  },
  getClientRects: { value: () => [{}] },
  getBoundingClientRect: {
    value(this: Element) {
      const scroller = scrollerOf(this);
      const own = this.hasAttribute("data-row") ? 1 : rowsIn(this);
      const before = !scroller || scroller === this ? 0
        : [...scroller.querySelectorAll("[data-row]")].filter((row) => row !== this && !this.contains(row) && (row.compareDocumentPosition(this) & dom.Node.DOCUMENT_POSITION_FOLLOWING)).length;
      const top = !scroller || scroller === this ? 0 : before * LINE - scrolled(scroller);
      const height = scroller === this ? VIEW : own * LINE;
      return { top, bottom: top + height, height, left: 0, right: 0, width: 0 };
    },
  },
});

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setLocale } = await import("../../../apps/web/src/i18n/index.ts");
const { createStandingStream, Standing } = await import("../widgets/index.ts");
await setLocale("en");

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const NOW = Date.now();
const DAY = new Date(NOW).toISOString().slice(0, 10);

/** Twelve messages of today; the first `read` of them were read before. */
function conversation(name: string, { read = 12 } = {}) {
  const start = Date.parse(`${DAY}T00:00:00Z`);
  const entries: StandingEntryDto[] = Array.from({ length: 12 }, (_, index) => ({ id: `${name}${index + 1}`, kind: "report", at: start + index + 1, text: `Report ${index + 1}` }));
  const stream = createStandingStream({
    contents: async () => ({ now: Date.now(), timeZone: "UTC", today: DAY, days: [], spans: {}, before: null, seenAt: start + read, open: [{ day: DAY, entries: [...entries] }] }),
    days: async (days) => days.map((day) => ({ day, entries: [...entries] })),
    search: async () => { throw new Error("not here"); },
    seen: async () => undefined,
  });
  return { stream, more: (id: string) => act(async () => { entries.push({ id, kind: "report", at: start + entries.length + 1, text: id }); await stream.refresh(); }) };
}

const talk = { sessionId: null, live: [], working: false, writing: null, since: null, ended: null, permissions: [], questions: [], secrets: [], warm() {}, stop: async () => undefined };
const Report = ({ entry }: { entry: StandingEntryDto }) => createElement("p", null, entry.text);
let look = (_view: string): void => undefined;
let go = (_target: StandingProps["target"]): void => undefined;

function Page({ stream }: { stream: StandingStream }) {
  const [current, setCurrent] = useState("talk");
  const [target, setTarget] = useState<StandingProps["target"]>(null);
  look = setCurrent;
  go = setTarget;
  return createElement(Standing, {
    stream, talk, who: { name: "Helper", you: "You", mark: () => createElement("i") }, kinds: { report: { view: Report } },
    thinking: "…", placeholder: "Write", send: async () => undefined, target,
    views: { label: "Views", current, onChange: setCurrent, items: [{ id: "talk", label: "Talk" }, { id: "tasks", label: "Tasks" }], render: () => createElement("p", null, "Tasks") },
  });
}

function browser(t: { after(work: () => unknown): void }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  t.after(() => act(async () => { root.unmount(); container.remove(); }));
  const scroller = () => container.querySelector(".standing-talk .standing-scroll")!;
  return {
    container,
    show: (stream: StandingStream) => act(async () => { root.render(createElement(Page, { stream })); await delay(30); }),
    leave: () => act(async () => { root.unmount(); await delay(0); root = createRoot(container); }),
    view: (id: string) => act(async () => { look(id); await delay(20); }),
    jump: (target: StandingProps["target"]) => act(async () => { go(target); await delay(60); }),
    scrollBy: (distance: number) => act(async () => { scroller().scrollTop += distance; scroller().dispatchEvent(new dom.Event("scroll") as unknown as Event); await delay(0); }),
    /** What is left under the view, in messages. */
    left: () => (most(scroller()) - scrolled(scroller())) / LINE,
    button: () => container.querySelector<HTMLElement>(".jump-latest"),
    press: (element: HTMLElement) => act(async () => { element.focus(); element.click(); await delay(20); }),
  };
}

test("it opens at the newest message, however much was not read yet", async (t) => {
  for (const read of [12, 0, 4]) {
    const page = browser(t);
    await page.show(conversation("a", { read }).stream);
    assert.deepEqual([page.left(), page.button() === null], [0, true], `${read} of 12 were read`);
    // A day that is new from its first message needs no line in it.
    assert.equal(page.container.querySelectorAll("[data-standing-new]").length, read === 4 ? 1 : 0, "where the news begins is marked all the same");
    await page.leave();
  }
});

test("while the end is out of view there is a button to it, and it says what came there meanwhile", async (t) => {
  const page = browser(t);
  const { stream, more } = conversation("a", { read: 4 });
  await page.show(stream);
  await page.scrollBy(-5 * LINE);
  assert.deepEqual([page.button()?.textContent, page.button()?.getAttribute("aria-label")], ["", "To the latest"]);
  await more("a13");
  assert.deepEqual([page.left(), page.button()?.textContent], [6, "New: 1"], "the reader stays, the button tells");
  await page.press(page.button()!);
  assert.deepEqual([page.left(), page.button() === null], [0, true]);
  assert.equal((document.activeElement as HTMLElement).dataset.row, "a13", "the keyboard's place is what it led to");
  // At the end it is followed.
  await more("a14");
  assert.deepEqual([page.left(), page.button() === null], [0, true]);
});

test("whoever left the conversation finds its newest again; another view of the page leads back to the place", async (t) => {
  const page = browser(t);
  const a = conversation("a").stream;
  const b = conversation("b").stream;
  await page.show(a);
  await page.scrollBy(-5 * LINE);
  await page.view("tasks");
  await page.view("talk");
  assert.deepEqual([page.left(), page.button() === null], [5, false], "back from another view");

  await page.leave();
  await page.show(a);
  assert.deepEqual([page.left(), page.button() === null], [0, true], "opened again");

  await page.scrollBy(-5 * LINE);
  await page.show(b);
  assert.deepEqual([page.left(), page.button() === null], [0, true], "another conversation in the same page");
  await page.show(a);
  assert.deepEqual([page.left(), page.button() === null], [0, true], "and the first one again");
});

test("after a jump the button leads to the end as well, and the way back goes with it", async (t) => {
  const page = browser(t);
  await page.show(conversation("a").stream);
  const returned: string[] = [];
  await page.jump({ day: DAY, id: "a2", back: { label: "To the search", go: () => returned.push("back") } });
  assert.equal(page.container.querySelectorAll(".standing-return").length, 1);
  assert.ok(page.left() > 0);
  await page.press(page.button()!);
  assert.deepEqual([page.left(), page.button() === null, page.container.querySelectorAll(".standing-return").length], [0, true, 0]);
  assert.deepEqual(returned, [], "the end was asked for, not the search");
});
