// A prompt the reader sends rises from the composer's own text line to its
// place in the chat, on the spring that moves the transcript (chatMotion.ts,
// timelineLift.ts). Prompts from elsewhere only fade in where they stand. Own
// file: chatMotion installs global watchers.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  location: dom.location,
  history: dom.history,
  addEventListener: dom.addEventListener.bind(dom),
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
});

const boxes = new WeakMap<object, { top: number; height: number }>();
interface Recorded { element: HTMLElement; frames: Keyframe[]; id: string }
const recorded: Recorded[] = [];
const proto = dom.HTMLElement.prototype as unknown as HTMLElement;
Object.defineProperties(proto, {
  getBoundingClientRect: {
    configurable: true,
    value(this: HTMLElement) {
      const { top, height } = boxes.get(this) ?? { top: 0, height: 0 };
      return { top, bottom: top + height, height, left: 0, right: 800, width: 800, x: 0, y: top, toJSON: () => ({}) };
    },
  },
  offsetHeight: { configurable: true, get(this: HTMLElement) { return boxes.get(this)?.height ?? 0; } },
  animate: {
    configurable: true,
    value(this: HTMLElement, frames: Keyframe[], options: KeyframeAnimationOptions) {
      recorded.push({ element: this, frames, id: options.id ?? "" });
      return { finished: new Promise(() => undefined), playState: "running", cancel() {} } as unknown as Animation;
    },
  },
});

await import("../src/chatMotion.ts");
const { TIMELINE_ENTRANCE_ANIMATION_ID } = await import("../src/timelineMotionClaims.ts");
const { markQueuedPromptLaunch } = await import("../src/queueLaunchMotion.ts");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const PLACE = 16;
function node(className: string, top: number, height: number): HTMLElement {
  const element = document.createElement("div");
  element.className = className;
  boxes.set(element, { top, height });
  return element;
}
/** An open chat with a composer whose text stands at `textTop`. */
async function chat(textTop = 540) {
  document.body.replaceChildren();
  const surface = node("focus-conversation", 0, 700);
  const timeline = node("timeline", 0, 600);
  const composer = node("composer-chat", 600, 100);
  const input = node("composer-input", textTop, 20);
  input.setAttribute("contenteditable", "true");
  input.setAttribute("data-composer-input", "");
  const button = document.createElement("button");
  button.className = "send";
  composer.append(input, button);
  surface.append(timeline, composer);
  document.body.append(surface);
  await settle();
  recorded.length = 0;
  return {
    timeline,
    input,
    send: () => button.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event),
    press: (shiftKey = false) => input.dispatchEvent(
      new dom.KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }) as unknown as Event),
    async prompt(pending = true) {
      const row = node("msg user", PLACE, 60);
      if (pending) row.dataset.pendingSend = "echo";
      timeline.append(row);
      await settle();
      return row;
    },
  };
}
const startOf = (motion: Recorded | undefined) =>
  Number(/translate3d\(0, (-?[\d.]+)px/.exec(String(motion?.frames[0]?.transform))?.[1] ?? Number.NaN);
const flightOf = (row: HTMLElement) => recorded.find((motion) => motion.element === row && motion.id === "" && startOf(motion) > 0);

for (const how of ["the button", "Enter"] as const) {
  test(`a prompt sent with ${how} rises from the composer's text to its place, as one solid bubble`, async () => {
    const view = await chat();
    if (how === "Enter") view.press();
    else view.send();
    const row = await view.prompt();
    assert.equal(PLACE + startOf(flightOf(row)), 540, "it leaves from the very line it was written on");
    assert.deepEqual(recorded.filter((motion) => motion.element === row && motion !== flightOf(row)).map(({ frames }) => frames),
      [[{ opacity: 0.72 }, { opacity: 1 }]], "one short fade, and no entrance on top");
  });
}

test("a message from an embedded conversation rises from its lean composer the same way", async () => {
  const view = await chat();
  const composer = node("conversation-view-composer", 600, 60);
  const input = document.createElement("textarea");
  boxes.set(input, { top: 560, height: 20 });
  const button = document.createElement("button");
  button.setAttribute("type", "submit");
  composer.append(input, button);
  document.querySelector(".composer-chat")!.replaceWith(composer);
  button.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true }) as unknown as Event);
  assert.equal(PLACE + startOf(flightOf(await view.prompt())), 560);
  recorded.length = 0;
  input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event);
  assert.equal(PLACE + startOf(flightOf(await view.prompt())), 560);
});

test("a prompt written low in a tall composer leaves from the edge of the chat, never from under the composer", async () => {
  const view = await chat(680);
  view.send();
  const row = await view.prompt();
  assert.equal(PLACE + startOf(flightOf(row)), 588);
});

test("the confirmed prompt takes the echo's place without a motion of its own", async () => {
  const view = await chat();
  view.send();
  const echo = await view.prompt();
  recorded.length = 0;
  const confirmed = node("msg user", PLACE, 60);
  echo.replaceWith(confirmed);
  await settle();
  assert.deepEqual(recorded, []);
});

test("a prompt from the queue rises from its chip", async () => {
  const view = await chat();
  markQueuedPromptLaunch(node("queue-chip", 470, 32));
  const row = await view.prompt(false);
  assert.equal(PLACE + startOf(flightOf(row)), 470);
});

test("a prompt nobody sent from here (another device, a line break in the composer) only fades in at its place", async () => {
  const view = await chat();
  view.press(true);
  const row = await view.prompt(false);
  assert.equal(flightOf(row), undefined);
  assert.deepEqual(recorded.map(({ element, id }) => [element, id]), [[row, TIMELINE_ENTRANCE_ANIMATION_ID]]);
  assert.ok(startOf(recorded[0]) <= 8);
});

test("the first prompt of a new chat rises into the surface that mounts with it", async () => {
  const view = await chat();
  view.send();
  const surface = node("focus-conversation", 0, 700);
  surface.setAttribute("data-first-send", "");
  const timeline = node("timeline", 0, 600);
  const row = node("msg user", PLACE, 60);
  timeline.append(row);
  surface.append(timeline);
  document.body.replaceChildren(surface);
  await settle();
  assert.equal(PLACE + startOf(flightOf(row)), 540);
  assert.ok(recorded.every(({ element }) => element === row), "and nothing else in it moves");
});

test("with motion off a sent prompt simply stands in its place", async () => {
  const view = await chat();
  document.documentElement.dataset.reduceAnimations = "true";
  try {
    view.send();
    await view.prompt();
    assert.deepEqual(recorded, []);
  } finally {
    delete document.documentElement.dataset.reduceAnimations;
  }
});

test("a status dock replaced by another keeps its place without a second entrance", async () => {
  await chat();
  const starting = node("agent-status-dock", 580, 24);
  document.body.append(starting);
  await settle();
  assert.deepEqual(recorded.map(({ element }) => element), [starting]);
  starting.replaceWith(node("agent-status-dock", 580, 24));
  await settle();
  assert.equal(recorded.length, 1);
});
