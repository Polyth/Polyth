import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import { api } from "@polyth/session/web-api";
import {
  followScrollIntent,
  PROMPT_DOCK_MAX_PX,
  PROMPT_RETURN_SLACK_PX,
  promptHandoff,
  promptDockWidth,
  promptReveal,
  promptRowBoxes,
  scrollIntent,
  SURFACE_AFTER_REST_MS,
  surfaceScrollIntent,
  TUCK_AFTER_PX,
  UNTUCK_AFTER_PX,
} from "../src/promptBookmarkReveal.ts";

const box = (top: number, bottom: number) => ({ top, bottom });

test("no prompt above the reading line keeps the island in", () => {
  assert.deepEqual(promptReveal([], 100), { index: -1, away: false });
  assert.deepEqual(promptReveal([box(100, 160), box(400, 460)], 100), { index: -1, away: false }, "a prompt starting on the line is in place");
});

test("the prompt owning the top is away only once its whole row has passed the line", () => {
  const straddling = [box(20, 60), box(80, 140), box(500, 560)];
  assert.deepEqual(promptReveal(straddling, 100), { index: 1, away: false }, "part of the prompt is still there");
  const gone = [box(-400, -340), box(-90, -30), box(500, 560)];
  assert.deepEqual(promptReveal(gone, 100), { index: 1, away: true }, "the last prompt above the line stands in");
  assert.deepEqual(promptReveal([box(40, 100)], 100), { index: 0, away: true }, "a bottom exactly on the line is gone");
});

test("a returning prompt must be a little way back before the island gives way", () => {
  const slack = PROMPT_RETURN_SLACK_PX;
  const edge = [box(40 + slack - 1, 100 + slack - 1)];
  assert.equal(promptReveal(edge, 100, false).away, false, "coming out needs the whole row gone");
  assert.equal(promptReveal(edge, 100, true).away, true, "going back in needs more than a sliver");
  assert.equal(promptReveal([box(40 + slack + 1, 100 + slack + 1)], 100, true).away, false);
});

test("prompts the timeline has not rendered sit above the rendered ones", () => {
  assert.deepEqual(promptReveal([null, null, box(300, 360)], 100), { index: 1, away: true }, "the newest unrendered prompt owns the top");
  assert.deepEqual(promptReveal([null, null], 100), { index: 1, away: true }, "a window with no prompt rows is inside the newest answer");
  assert.deepEqual(promptReveal([null, box(-200, -150), box(300, 360)], 100), { index: 1, away: true });
});

test("row boxes come from message and pending rows, in prompt order", () => {
  const node = (attr: string, id: string, top: number) => ({
    getAttribute: (name: string) => (name === attr ? id : null),
    getBoundingClientRect: () => box(top, top + 50),
  });
  const timeline = { querySelectorAll: () => [node("data-msg-id", "a", 10), node("data-msg-id", "x", 30), node("data-pending-send", "p", 90)] };
  assert.deepEqual(promptRowBoxes(timeline, ["gone", "a", "p"]), [null, box(10, 60), box(90, 140)]);
});

test("a tall returning prompt takes the place back as soon as a short one does", () => {
  // A share of a tall bubble's height would leave it coming back a long way under the island.
  assert.equal(promptReveal([box(-200, 100 + PROMPT_RETURN_SLACK_PX)], 100, true).away, true, "300px tall: only the slack back");
  assert.equal(promptReveal([box(-199, 101 + PROMPT_RETURN_SLACK_PX)], 100, true).away, false);
});

test("a row with a bubble reports the bubble's layout box, never its entrance transform", () => {
  const row = (id: string, top: number, bubble: Record<string, unknown> | null) => {
    const node: Record<string, unknown> = {
      getAttribute: (name: string) => (name === "data-msg-id" ? id : null),
      getBoundingClientRect: () => ({ top, bottom: top + 120, left: 0, right: 390 }),
      querySelector: () => bubble,
      offsetTop: 500,
    };
    if (bubble && bubble.offsetParent === "row") bubble.offsetParent = node;
    return node;
  };
  // Inside a positioned row the offset is the row's own; otherwise both share the scroller.
  const own = { offsetParent: "row", offsetTop: 22, offsetHeight: 60, offsetWidth: 300, getBoundingClientRect: () => ({ left: 74, right: 374, top: -999, bottom: -900 }) };
  const shared = { offsetParent: {}, offsetTop: 522, offsetHeight: 40, offsetWidth: 120, getBoundingClientRect: () => ({ left: 254, right: 374, top: -999, bottom: -900 }) };
  const timeline = { querySelectorAll: () => [row("a", 10, own), row("b", 300, shared), row("c", 600, null)] };
  assert.deepEqual(promptRowBoxes(timeline as never, ["a", "b", "c"]), [
    { top: 32, bottom: 92, left: 74, right: 374, width: 300 },
    { top: 322, bottom: 362, left: 254, right: 374, width: 120 },
    { top: 600, bottom: 720 },
  ]);
});

test("the island comes out of the line at the scroll's pace, and the next prompt pushes it back in", () => {
  const rise = 40;
  assert.equal(promptHandoff([{ top: -100, bottom: 10 }], 0, 0, rise), 0, "its bubble still reaches below the line");
  assert.equal(promptHandoff([{ top: -100, bottom: -10 }], 0, 0, rise), 0.25, "a quarter of a rise past it, a quarter out");
  assert.equal(promptHandoff([{ top: -100, bottom: -60 }], 0, 0, rise), 1, "whole once the bubble is a rise past the line");
  assert.equal(promptHandoff([{ top: -300, bottom: -200 }, { top: 20, bottom: 80 }], 0, 0, rise), 0.5, "the next prompt pushes it back in");
  assert.equal(promptHandoff([{ top: -300, bottom: -200 }, { top: -10, bottom: 80 }], 0, 0, rise), 0);
  assert.equal(promptHandoff([null, { top: 200, bottom: 260 }], 0, 0, rise), 1, "a prompt not rendered is long gone");
  assert.equal(promptHandoff([{ top: 10, bottom: 70 }], -1, 0, rise), 0, "no prompt above the line");
});

test("a prompt at rest at the top, a row's gap below the line, has pushed the island all the way in", () => {
  const next = (top: number) => promptHandoff([{ top: -300, bottom: -200 }, { top, bottom: top + 60 }], 0, 0, 40, 17);
  assert.equal(next(57), 1, "still whole a rise away from there");
  assert.equal(next(37), 0.5);
  assert.equal(next(17), 0, "nothing of it is left over the prompt");
  assert.equal(next(16), 0);
});

test("scrolling down tucks the island away; the first deliberate move back up brings it out", () => {
  let intent = scrollIntent(1000);
  assert.equal(intent.tucked, false, "at rest it is out");
  intent = followScrollIntent(intent, 1000 + TUCK_AFTER_PX - 1);
  assert.equal(intent.tucked, false, "a nudge is not reading on");
  intent = followScrollIntent(intent, 1000 + TUCK_AFTER_PX);
  assert.equal(intent.tucked, true);
  intent = followScrollIntent(intent, 1400);
  intent = followScrollIntent(intent, 1400 - UNTUCK_AFTER_PX + 1);
  assert.equal(intent.tucked, true, "less than the turn-back distance");
  intent = followScrollIntent(intent, 1400 - UNTUCK_AFTER_PX);
  assert.equal(intent.tucked, false, "travel restarts at the reversal, so the way back up counts at once");
  const resting = followScrollIntent(intent, intent.top);
  assert.equal(resting, intent, "no movement, no change");
  assert.equal(followScrollIntent(intent, intent.top + 3).tucked, false, "jitter the other way does not toggle it");
});

test("coming to rest after a prompt went up brings the island out, and reading on tucks it again", () => {
  let intent = followScrollIntent(scrollIntent(0), 400);
  assert.equal(intent.tucked, true);
  intent = surfaceScrollIntent(intent);
  assert.deepEqual(intent, { top: 400, travel: 0, tucked: false }, "out, with the travel restarted");
  assert.equal(surfaceScrollIntent(intent), intent, "already out: unchanged");
  assert.equal(followScrollIntent(intent, 400 + TUCK_AFTER_PX - 1).tucked, false);
  assert.equal(followScrollIntent(intent, 400 + TUCK_AFTER_PX).tucked, true);
});

test("the island is as wide as the bubble that folds into it, capped", () => {
  assert.equal(promptDockWidth(120, 390), 120);
  assert.equal(promptDockWidth(320, 1200), PROMPT_DOCK_MAX_PX);
  assert.equal(promptDockWidth(300, 300), 300 * 0.64, "a narrow column keeps room beside it");
});

// ---- The component: when the island shows, and what it carries ------------

const dom = new Window({ url: "http://localhost/" });
const realComputedStyle = dom.getComputedStyle.bind(dom);
Object.assign(globalThis, {
  window: dom, document: dom.document, location: dom.location, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node,
  Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent,
  // happy-dom resolves no cascade: the transcript has no scroll padding and no dock gap.
  getComputedStyle: (node: Element) => {
    if (node.classList?.contains("timeline")) return { scrollPaddingTop: "0px", rowGap: "16px", getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    if (node.classList?.contains("prompt-bookmark")) return { direction: "ltr" } as CSSStyleDeclaration;
    return realComputedStyle(node as unknown as Parameters<typeof realComputedStyle>[0]) as unknown as CSSStyleDeclaration;
  },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: clearTimeout,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);

/** Where each prompt row is: the transcript's reading line is at 100. */
const rows = new Map<string, { top: number; bottom: number }>();
/** Whether focus came from the keyboard (`:focus-visible`), which happy-dom does not track. */
let focusVisible = false;
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() { return this; } }) as DOMRect;
const realMatches = dom.HTMLElement.prototype.matches;
Object.assign(dom.HTMLElement.prototype, {
  matches(this: HTMLElement, selector: string) {
    return selector === ":focus-visible" ? focusVisible : realMatches.call(this, selector);
  },
  getBoundingClientRect(this: HTMLElement) {
    if (this.classList.contains("timeline")) return rect(0, 100, 390, 600);
    if (this.classList.contains("prompt-bookmark")) return rect(0, 104, 390, 596);
    // A 300px bubble on the inline-end edge of its row, 16px in.
    const row = this.classList.contains("bubble") ? this.parentElement : this;
    const id = row?.getAttribute("data-msg-id") ?? null;
    const box = id === null ? undefined : rows.get(id);
    if (box && this.classList.contains("bubble")) return rect(74, box.top, 300, 60);
    if (box) return rect(16, box.top, 358, box.bottom - box.top);
    return rect(0, 0, 0, 0);
  },
});

const { act, createElement, createRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const PromptBookmark = (await import("../src/components/PromptBookmark.tsx")).default;
const { noteTimelineShift } = await import("../src/timelineLift.ts");
after(() => dom.happyDOM.abort());

const SECTIONS = [
  { id: "p1", preview: "Monologue: episode 9 is there but not the two before" },
  { id: "p2", preview: "check sonarr" },
];

beforeEach(() => {
  rows.clear();
  focusVisible = false;
  document.body.innerHTML = "";
  api.sessionPrompts = async () => ({ prompts: [], beforeSeq: null });
});

/** The transcript and the bookmark beside it; `bubbles` gives each prompt row
 * its bubble, 300px wide and 60px tall, at the top of the row. */
async function mount(mode: "island" | "movable", { bubbles = false }: { bubbles?: boolean } = {}) {
  const app = document.createElement("div");
  app.className = "app";
  const scroller = document.createElement("div");
  scroller.className = "timeline";
  Object.defineProperty(scroller, "clientWidth", { value: 390, configurable: true });
  Object.defineProperty(scroller, "scrollTop", { value: 0, writable: true, configurable: true });
  // No layout here: a transcript long enough for every offset the tests scroll to.
  Object.defineProperty(scroller, "scrollHeight", { value: 5000, configurable: true });
  Object.defineProperty(scroller, "clientHeight", { value: 800, configurable: true });
  const addRow = (id: string) => {
    const row = document.createElement("div");
    row.className = "msg user";
    row.setAttribute("data-msg-id", id);
    if (bubbles) {
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      Object.defineProperties(bubble, {
        offsetParent: { get: () => row, configurable: true },
        offsetTop: { value: 0, configurable: true },
        offsetHeight: { value: 60, configurable: true },
        offsetWidth: { value: 300, configurable: true },
      });
      row.append(bubble);
    }
    scroller.append(row);
  };
  for (const { id } of SECTIONS) addRow(id);
  const host = document.createElement("div");
  app.append(scroller, host);
  document.body.append(app);
  const scrollerRef = createRef<HTMLElement>();
  (scrollerRef as { current: HTMLElement | null }).current = scroller as unknown as HTMLElement;
  const root = createRoot(host);
  const render = (sections: typeof SECTIONS, sessionId = "s") => act(async () => root.render(createElement(PromptBookmark, {
    sessionId, spaceId: "sp", revision: "v1", prompt: sections.at(-1)!, mode, sections, scrollerRef,
    onJump: async () => {}, onCancelJump: () => {},
  })));
  await render(SECTIONS);
  await settle();
  return {
    scroller,
    /** The reader sends one more prompt. */
    async send() {
      const sent = { id: "p3", preview: "and the subtitles" };
      addRow(sent.id);
      await render([...SECTIONS, sent]);
      await settle();
    },
    /** Another chat takes this one's place in the same surface. */
    async open(sessionId: string) {
      await render(SECTIONS, sessionId);
      await settle();
    },
    cleanup: async () => { await act(async () => root.unmount()); app.remove(); },
  };
}
const settle = async (ms = 5) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
/** Moves the rows to `place` and, given `top`, the transcript's scroll offset. */
const scrollTo = async (scroller: Element, place: Record<string, [number, number]>, top?: number) => {
  for (const [id, [rowTop, bottom]] of Object.entries(place)) rows.set(id, { top: rowTop, bottom });
  if (top !== undefined) (scroller as HTMLElement).scrollTop = top;
  await act(async () => { scroller.dispatchEvent(new dom.Event("scroll") as unknown as Event); });
  await settle();
};
const shown = () => document.querySelector(".prompt-bookmark")!.hasAttribute("data-shown");
const island = () => document.querySelector<HTMLElement>(".prompt-island")!;
const islandButton = () => document.querySelector<HTMLButtonElement>(".prompt-island-button")!;
const click = async (target: Element) => {
  await act(async () => { target.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, detail: 1 }) as unknown as Event); });
};

test("the island comes out once its prompt has folded away, and gives the place back when it returns", async () => {
  rows.set("p1", { top: 120, bottom: 180 });
  rows.set("p2", { top: 900, bottom: 960 });
  const t = await mount("island");
  try {
    assert.equal(document.querySelector(".prompt-bookmark")!.getAttribute("data-mode"), "island");
    assert.equal(document.querySelector(".prompt-bookmark-toggle"), null, "one control: the island");
    assert.equal(shown(), false, "the first prompt is on screen");
    await scrollTo(t.scroller, { p1: [60, 120], p2: [840, 900] });
    assert.equal(shown(), false, "still partly in place");
    await scrollTo(t.scroller, { p1: [-200, -140], p2: [580, 640] });
    assert.equal(shown(), true, "gone up past the dock line");
    assert.equal(island().getAttribute("data-exit"), null);
    await scrollTo(t.scroller, { p1: [-700, -640], p2: [80, 140] });
    assert.equal(shown(), false, "the next prompt is in its place");
    assert.equal(island().getAttribute("data-exit"), "handoff", "the next prompt pushed it back into the line as the scroll went");
    await scrollTo(t.scroller, { p1: [-1200, -1140], p2: [-420, -360] });
    assert.equal(shown(), true);
  } finally { await t.cleanup(); }
});

test("the island tucks away while the chat scrolls down and drops back in on the way up", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 900, bottom: 960 });
  const t = await mount("island");
  try {
    assert.equal(shown(), true, "at rest, with its prompt gone, it is out");
    await scrollTo(t.scroller, { p1: [-330, -270], p2: [870, 930] }, 30);
    assert.equal(shown(), false, "reading on: out of the text");
    assert.equal(island().getAttribute("data-exit"), null, "with its prompt still gone, it dives back behind the line");
    await scrollTo(t.scroller, { p1: [-630, -570], p2: [570, 630] }, 330);
    assert.equal(shown(), false);
    await scrollTo(t.scroller, { p1: [-622, -562], p2: [578, 638] }, 322);
    assert.equal(shown(), true, "the first move back up brings it out");
  } finally { await t.cleanup(); }
});

test("rows mounted or taken away above the reader leave the island as it was", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 900, bottom: 960 });
  const t = await mount("island");
  try {
    assert.equal(shown(), true);
    noteTimelineShift(t.scroller, 400);
    await scrollTo(t.scroller, {}, 400);
    assert.equal(shown(), true, "older rows mounted: the offset moved, the reader did not");
    await scrollTo(t.scroller, { p1: [-330, -270], p2: [870, 930] }, 430);
    assert.equal(shown(), false, "reading on from there tucks it away");
    noteTimelineShift(t.scroller, -200);
    await scrollTo(t.scroller, {}, 230);
    assert.equal(shown(), false, "the oldest rows unmounted: that is no look back either");
  } finally { await t.cleanup(); }
});

test("a prompt the reader sends leaves a tucked island tucked; another chat starts with it out", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: -160, bottom: -100 });
  rows.set("p3", { top: 640, bottom: 700 });
  const t = await mount("island");
  try {
    await scrollTo(t.scroller, {}, 30);
    assert.equal(shown(), false, "reading on tucked it away");
    await t.send();
    assert.equal(shown(), false, "it does not come out over the prompt that is on its way up");
    await t.open("other");
    assert.equal(shown(), true, "a chat opened with its prompt gone shows it");
  } finally { await t.cleanup(); }
});

test("a prompt sent to the top pushes an island that is out back into the line, all of it", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: -160, bottom: -100 });
  rows.set("p3", { top: 640, bottom: 700 });
  const t = await mount("island");
  try {
    assert.equal(shown(), true);
    await t.send();
    assert.equal(shown(), true, "the prompt is still far below");
    // The top of the reading area is at 100: a row's gap below it is 116.
    await scrollTo(t.scroller, { p1: [-824, -764], p2: [-684, -624], p3: [116, 176] }, 524);
    assert.equal(shown(), false);
    assert.equal(island().getAttribute("data-phase"), "in");
    assert.equal(island().getAttribute("data-exit"), "handoff");
    assert.equal(island().style.getPropertyValue("--prompt-island-reveal"), "0", "no strip of it is left over the bubble");
  } finally { await t.cleanup(); }
});

test("a prompt the reader scrolls up past the line hands over to its island as it goes, which stays out a while", async () => {
  rows.set("p1", { top: 300, bottom: 360 });
  rows.set("p2", { top: 1500, bottom: 1560 });
  const t = await mount("island");
  try {
    await scrollTo(t.scroller, { p1: [80, 140], p2: [1280, 1340] }, 220);
    assert.equal(shown(), false, "still partly below the line");
    assert.equal(island().getAttribute("data-phase"), "in");
    await scrollTo(t.scroller, { p1: [36, 96], p2: [1236, 1296] }, 264);
    assert.equal(shown(), true, "it comes out of the line as the bubble goes up behind it, moving down or not");
    assert.equal(island().getAttribute("data-phase"), "partial");
    assert.equal(island().style.getPropertyValue("--prompt-island-reveal"), "0.5", "at the scroll's own pace");
    assert.equal(island().hasAttribute("data-surface"), false, "with no time of its own");
    await scrollTo(t.scroller, { p1: [-200, -140], p2: [1000, 1060] }, 500);
    assert.equal(shown(), true, "reading on, it stays out a while");
    assert.equal(island().getAttribute("data-phase"), "out");
    await scrollTo(t.scroller, { p1: [-700, -640], p2: [500, 560] }, 1000);
    assert.equal(shown(), false, "then tucks away");
    await settle(SURFACE_AFTER_REST_MS + 60);
    assert.equal(shown(), false, "its departure was seen; rest does not bring it back");
    await scrollTo(t.scroller, { p1: [-696, -636], p2: [504, 564] }, 996);
    assert.equal(shown(), true, "looking back brings it out");
    assert.ok(island().hasAttribute("data-surface"), "whole already, it surfaces on its own time");
    await scrollTo(t.scroller, { p1: [36, 96], p2: [1236, 1296] }, 264);
    assert.equal(island().getAttribute("data-phase"), "partial");
    assert.equal(island().hasAttribute("data-surface"), false, "the scroll takes the face over from its own time");
  } finally { await t.cleanup(); }
});

test("a prompt carried up by a followed tail growing at the end does not surface at rest", async () => {
  rows.set("p1", { top: 300, bottom: 360 });
  rows.set("p2", { top: 600, bottom: 660 });
  const t = await mount("island");
  try {
    const grow = async (height: number, place: Record<string, [number, number]>) => {
      Object.defineProperty(t.scroller, "scrollHeight", { value: height, configurable: true });
      await scrollTo(t.scroller, place, height - 800);
    };
    await grow(5100, { p1: [200, 260], p2: [500, 560] });
    await grow(5400, { p1: [-100, -40], p2: [200, 260] });
    await settle(SURFACE_AFTER_REST_MS + 60);
    assert.equal(shown(), false, "the answer streaming in keeps it tucked");
  } finally { await t.cleanup(); }
});

test("an open island stays while its prompt comes back, and goes once folded back", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: -100, bottom: -40 });
  const t = await mount("island");
  try {
    assert.equal(shown(), true);
    await click(islandButton());
    assert.equal(islandButton().getAttribute("aria-expanded"), "true");
    assert.ok(island().hasAttribute("data-open"), "the history stands in for it");
    await scrollTo(t.scroller, { p2: [90, 170] }, 200);
    assert.equal(shown(), true, "the anchor of an open history never vanishes, nor tucks");
    await click(islandButton());
    assert.equal(islandButton().getAttribute("aria-expanded"), "false");
    assert.ok(island().hasAttribute("data-open"), "the history folds back onto it first");
    await settle(340);
    assert.equal(shown(), false, "a tap's focus does not hold it over the returned prompt");
  } finally { await t.cleanup(); }
});

test("keyboard focus holds the island out until it moves on", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: -100, bottom: -40 });
  const t = await mount("island");
  try {
    focusVisible = true;
    await act(async () => { islandButton().dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event); });
    await scrollTo(t.scroller, { p2: [90, 170] }, 300);
    assert.equal(shown(), true, "focus is never dropped from under someone");
    await act(async () => { islandButton().dispatchEvent(new dom.FocusEvent("focusout", { bubbles: true }) as unknown as Event); });
    assert.equal(shown(), false);
  } finally { await t.cleanup(); }
});

test("the island carries the opening words of the prompt it stands in for", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 400, bottom: 460 });
  const t = await mount("island");
  try {
    assert.equal(island().querySelector(".prompt-island-words")?.textContent, SECTIONS[0]!.preview);
    assert.match(islandButton().textContent ?? "", /^Prompt navigation: Monologue/, "its name says what it is, then the visible words");
    await scrollTo(t.scroller, { p1: [-900, -840], p2: [-200, -140] });
    assert.equal(island().querySelector(".prompt-island-words")?.textContent, "Check sonarr", "the words follow the answer being read");
  } finally { await t.cleanup(); }
});

test("the island rests on its bubble's inline-end edge at the bubble's width, capped", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 400, bottom: 460 });
  const t = await mount("island", { bubbles: true });
  try {
    for (const bubble of document.querySelectorAll<HTMLElement>(".msg.user > .bubble")) {
      assert.equal(bubble.style.length, 0, "the bubbles themselves are left alone");
    }
    assert.equal(island().style.getPropertyValue("--prompt-island-w"), `${Math.min(300, PROMPT_DOCK_MAX_PX, 390 * 0.64)}px`);
    assert.equal(island().style.getPropertyValue("--prompt-island-end"), "16px", "the bubble's inline-end edge");
  } finally { await t.cleanup(); }
});

test("the movable bookmark is the legacy one: always out, at its dragged place", async () => {
  rows.set("p1", { top: 120, bottom: 180 });
  const t = await mount("movable");
  try {
    assert.equal(shown(), true, "on screen with the prompt in view");
    assert.equal(document.querySelector(".prompt-island"), null);
    assert.ok(document.querySelector(".prompt-bookmark-toggle")!.hasAttribute("aria-describedby"), "it says how to move it");
    assert.equal(document.querySelector<HTMLElement>(".prompt-bookmark")!.style.getPropertyValue("--prompt-bookmark-x"), "1");
  } finally { await t.cleanup(); }
});

test("the island opens into the prompts' own bubbles, on the prompt that folded into it", async () => {
  api.sessionPrompts = async () => ({ prompts: SECTIONS.map((section, index) => ({ ...section, seq: index + 1 })), beforeSeq: null });
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 400, bottom: 460 });
  const t = await mount("island");
  try {
    await click(islandButton());
    await settle();
    const panel = document.querySelector(".prompt-bookmark-peek");
    assert.ok(panel?.classList.contains("prompt-island-panel"));
    assert.equal(panel?.querySelector(".prompt-island-seed")?.textContent, SECTIONS[0]!.preview, "the island's face rides the unfold");
    assert.equal(panel?.querySelector(".prompt-island-seed")?.getAttribute("aria-hidden"), "true");
    assert.equal(document.querySelector(".prompt-bookmark-heading"), null, "the bubbles need no heading; the surface keeps its name");
    const here = document.querySelector(".prompt-island-row[data-here]");
    assert.match(here?.textContent ?? "", /^Monologue/, "the prompt that folded in is marked");
    assert.ok(here?.hasAttribute("data-focus"), "and opening focuses it");
    assert.equal(document.querySelectorAll(".prompt-island-row[data-focus]").length, 1);
    assert.equal(document.querySelectorAll(".prompt-island-list > .prompt-island-row").length, 2);
  } finally { await t.cleanup(); }
});

test("closing narrows the history back onto the island, its own bubble's first line under the island's words", async () => {
  api.sessionPrompts = async () => ({ prompts: SECTIONS.map((section, index) => ({ ...section, seq: index + 1 })), beforeSeq: null });
  rows.set("p1", { top: -300, bottom: -240 });
  rows.set("p2", { top: 900, bottom: 960 });
  const t = await mount("island");
  try {
    await click(islandButton());
    await settle();
    const panel = document.querySelector<HTMLElement>(".prompt-island-panel")!;
    const own = panel.querySelector<HTMLElement>(".prompt-island-row[data-here]")!;
    const word = (box: Partial<DOMRect>) => () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {}, ...box }) as DOMRect;
    panel.getBoundingClientRect = word({ left: 100, right: 400, top: 140, bottom: 400, width: 300, height: 260 });
    islandButton().getBoundingClientRect = word({ left: 168, right: 400, top: 80, bottom: 114, width: 232, height: 34 });
    islandButton().querySelector<HTMLElement>(".prompt-island-words")!.getBoundingClientRect = word({ left: 181, right: 387, top: 88, bottom: 106, width: 206, height: 18 });
    own.querySelector<HTMLElement>(".prompt-island-row-text")!.getBoundingClientRect = word({ left: 117, right: 383, top: 212, bottom: 278, width: 266, height: 66 });
    await click(islandButton());
    assert.equal(panel.getAttribute("data-fold"), "island", "the history folds back onto the island");
    assert.equal(panel.style.getPropertyValue("--prompt-island-seed-dx"), "64px", "its own bubble's words land on the island's");
    const dy = Number.parseFloat(panel.style.getPropertyValue("--prompt-island-seed-dy"));
    assert.ok(dy < -100 && dy > -130, `lifted so that bubble's first line lies under the island's words (${dy})`);
    assert.match(panel.style.getPropertyValue("--prompt-island-seed-clip"), /^inset\(\S+px 0px \S+px 68px round /, "the window closes down to the island's rect, never swinging past its edge");
    assert.equal(own.style.getPropertyValue("--prompt-island-fold-x"), "", "no bubble is squeezed into the pill");
    assert.ok(island().hasAttribute("data-open"), "the island waits for the fold to land");
    await settle(340);
    assert.ok(!island().hasAttribute("data-open"));
  } finally { await t.cleanup(); }
});

test("the legacy bookmark keeps the plain history rows", async () => {
  rows.set("p1", { top: -300, bottom: -240 });
  const t = await mount("movable");
  try {
    await click(document.querySelector<HTMLButtonElement>(".prompt-bookmark-toggle")!);
    await settle();
    assert.equal(document.querySelector(".prompt-bookmark-peek")?.classList.contains("prompt-island-panel"), false);
    assert.equal(document.querySelector(".prompt-island-list"), null, "its rows sit directly in the surface");
    assert.equal(document.querySelector(".prompt-bookmark-heading")?.textContent, "Prompt navigation");
  } finally { await t.cleanup(); }
});

test("the end of the transcript does not bring a tucked island back", () => {
  const max = 2000;
  let intent = followScrollIntent(scrollIntent(1900), max, max);
  assert.equal(intent.tucked, true, "scrolled down to the end");
  // A rubber band: the offset runs past the end and comes back to it.
  for (const top of [max + 30, max + 62, max + 40, max + 8, max]) intent = followScrollIntent(intent, top, max);
  assert.equal(intent.tucked, true, "the bounce back is not a look back");
  assert.equal(intent.top, max);
  // The content gets shorter under a reader resting on the end.
  intent = followScrollIntent(intent, max - 40, max - 40);
  assert.equal(intent.tucked, true, "the end moved up, the reader did not");
  intent = followScrollIntent(intent, max - 40 - UNTUCK_AFTER_PX, max - 40);
  assert.equal(intent.tucked, false, "a real move up from the end brings it out at once");
});

test("a rubber band at the top does not tuck the island", () => {
  let intent = scrollIntent(0);
  for (const top of [-20, -48, -30, -6, 0]) intent = followScrollIntent(intent, top, 2000);
  assert.equal(intent.tucked, false);
  assert.equal(intent.travel, 0);
});
