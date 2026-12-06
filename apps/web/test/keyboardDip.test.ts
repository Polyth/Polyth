// Opening the Navigator or the Workspace with the keyboard up: Chat no longer
// rides the keyboard down in front of the person before the layer slides in.
// What the keyboard would move fades out, is landed where the slide would
// have taken it, and fades back in at rest (keyboardDip.ts), so the keyboard
// and the layer are the only things that travel.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://127.0.0.1:4400/", width: 390, height: 844 });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage as unknown as Storage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
const phoneMedia = (media: string) => ({
  matches: media.includes("max-width: 480px"),
  media,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof phoneMedia }).matchMedia = phoneMedia;
(globalThis as unknown as { matchMedia: typeof phoneMedia }).matchMedia = phoneMedia;
globalThis.fetch = async () => new Response("{}", { status: 404 });

/** A scripted animation the test can read: what it animates, and whether it
 *  still holds its element. It finishes on its own after its duration. */
interface FakeAnimation {
  el: HTMLElement;
  id: string;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  playState: "running" | "finished" | "idle";
  finish(): void;
  cancel(): void;
  addEventListener(type: string, listener: () => void): void;
}
const animations: FakeAnimation[] = [];
(dom.HTMLElement.prototype as unknown as { animate: unknown }).animate = function animate(
  this: HTMLElement,
  frames: Keyframe[],
  options: KeyframeAnimationOptions,
): FakeAnimation {
  const listeners = new Map<string, Array<() => void>>();
  const emit = (type: string) => { for (const listener of listeners.get(type) ?? []) listener(); };
  const animation: FakeAnimation = {
    el: this,
    id: options.id ?? "",
    frames,
    options,
    playState: "running",
    finish() {
      if (animation.playState !== "running") return;
      animation.playState = "finished";
      clearTimeout(timer);
      queueMicrotask(() => emit("finish"));
    },
    cancel() {
      if (animation.playState === "idle") return;
      animation.playState = "idle";
      clearTimeout(timer);
      emit("cancel");
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
  };
  const timer = setTimeout(() => animation.finish(), Number(options.duration) || 0);
  animations.push(animation);
  return animation;
};
/** What the page reports as running: the composer morph's animations. */
let pageAnimations: FakeAnimation[] = [];
(dom.document as unknown as { getAnimations: () => FakeAnimation[] }).getAnimations = () => pageAnimations;

const store = await import("../src/store.ts");
const workspace = await import("../src/mobileWorkspaceNavigation.ts");
const viewport = await import("../src/mobileViewport.ts");
const motion = await import("../src/keyboardMotion.ts");
const dip = await import("../src/keyboardDip.ts");
const { openPhoneNavigator, releaseKeyboardForLayer } = await import("../src/components/mobile/openPhoneLayer.ts");

viewport.startMobileViewport();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const KEYBOARD_SLIDE_MS = 250; // --motion-keyboard's fallback; no stylesheet here
const KEYBOARD = 300;

interface Chat {
  editor: HTMLTextAreaElement;
  dock: HTMLElement;
  column: HTMLElement;
  remove(): void;
}

/** A conversation as keyboardRide.ts finds it. happy-dom lays nothing out, so
 *  the boxes and the transcript's scroll geometry are stated. */
function mountChat(scrollTop: number): Chat {
  const root = document.createElement("div");
  root.className = "focus-conversation";
  root.innerHTML = `
    <div class="timeline-wrap"><div class="timeline"></div></div>
    <div class="conversation-composer-dock"><div class="composer-card"><textarea></textarea></div></div>`;
  document.body.appendChild(root);
  const column = root.querySelector<HTMLElement>(".timeline-wrap")!;
  const dock = root.querySelector<HTMLElement>(".conversation-composer-dock")!;
  const scroller = root.querySelector<HTMLElement>(".timeline")!;
  for (const el of [column, dock]) {
    (el as unknown as { getClientRects: () => unknown[] }).getClientRects = () => [{}];
  }
  // Two screens of transcript in a keyboard-short frame: the tail is at 1600.
  Object.defineProperties(scroller, {
    scrollHeight: { value: 2000 },
    clientHeight: { value: 400 },
    scrollTop: { value: scrollTop, writable: true },
  });
  return { editor: root.querySelector("textarea")!, dock, column, remove: () => root.remove() };
}

const dips = () => animations.filter((animation) => animation.id === dip.KEYBOARD_DIP_ANIMATION_ID);
const fadesOut = (animation: FakeAnimation) => animation.frames[0]!.opacity === 1 && animation.frames[1]!.opacity === 0;
const fadesIn = (animation: FakeAnimation) => animation.frames[0]!.opacity === 0 && animation.frames[1]!.opacity === 1;

async function reset(chat?: Chat) {
  dip.cancelKeyboardDip();
  motion.releaseLandedKeyboardRiders();
  viewport.setNativeKeyboardInset(0);
  chat?.editor.blur();
  store.setSidebarOpen(false);
  workspace.hideMobileWorkspaceHome();
  await wait(KEYBOARD_SLIDE_MS + 50);
  animations.length = 0;
  pageAnimations = [];
  delete document.documentElement.dataset.reduceAnimations;
}

test("the composer and a transcript at its tail dip, land, and come back once the frame lets go of the keyboard", async () => {
  const chat = mountChat(1600);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    const morph = chat.dock.animate([{ height: "120px" }, { height: "56px" }], { duration: KEYBOARD_SLIDE_MS, id: motion.KEYBOARD_RIDE_ANIMATION_ID }) as unknown as FakeAnimation;
    pageAnimations = [morph];
    animations.length = 0;

    openPhoneNavigator();
    assert.deepEqual(dips().map((animation) => animation.el), [chat.dock, chat.column], "the dock and the transcript that follows it");
    assert.ok(dips().every(fadesOut), "they fade out");
    assert.ok(dips().every((animation) => animation.options.fill === "forwards"), "and stay out until brought back");
    assert.equal(motion.keyboardRidersLanded(), false, "still riding with the keyboard while they can be seen");
    assert.equal(morph.playState, "running");

    await wait(dip.KEYBOARD_DIP_OUT_MS + 40);
    assert.equal(motion.keyboardRidersLanded(), true, "out of sight: riders go straight to where the slide ends");
    assert.equal(morph.playState, "finished", "the composer morph is landed with them");
    assert.equal(dips().some(fadesIn), false, "the frame still holds the keyboard: not back yet");

    // A native shell reports the closing keyboard as it sets off.
    viewport.setNativeKeyboardInset(0);
    await wait(40);
    const back = dips().filter(fadesIn);
    assert.deepEqual(back.map((animation) => animation.el), [chat.dock, chat.column], "back at rest while the keyboard is still leaving");
    assert.ok(dips().filter(fadesOut).every((animation) => animation.playState === "idle"), "the hold is dropped under the way back");
    assert.equal(store.getState().sidebarOpen, false, "the layer has not started: the page is whole before it does");

    await wait(dip.KEYBOARD_DIP_IN_MS + 80);
    assert.equal(dip.keyboardDipActive(), false);
    assert.ok(dips().every((animation) => animation.playState === "idle"), "nothing of the dip outlives it");
    assert.equal(store.getState().sidebarOpen, true, "and the Navigator arrives over a page at rest");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("the page stays away until a landed composer morph has presented its resting row", async () => {
  const chat = mountChat(1600);
  const composer = chat.dock.querySelector<HTMLElement>(".composer-card")!;
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    chat.editor.blur();
    viewport.setNativeKeyboardInset(0);
    // The morph is in flight; landing finishes it, and its `finish` handler
    // (a frame or two later) swaps the engaged card for the row.
    composer.setAttribute("data-composer-morph", "rest");
    openPhoneNavigator();
    await wait(dip.KEYBOARD_DIP_OUT_MS + 50);
    assert.equal(motion.keyboardRidersLanded(), true);
    assert.equal(dips().some(fadesIn), false, "not over a card the morph no longer holds");
    composer.removeAttribute("data-composer-morph");
    await wait(30);
    assert.equal(dips().filter(fadesIn).length, 1, "back once the row is there");
  } finally {
    composer.removeAttribute("data-composer-morph");
    await reset(chat);
    chat.remove();
  }
});

test("a transcript the reader scrolled away from its tail keeps its place and stays on show", async () => {
  // More than a keyboard's height from the tail: growing back clamps nothing.
  const chat = mountChat(1600 - KEYBOARD - 100);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    openPhoneNavigator();
    assert.deepEqual(dips().map((animation) => animation.el), [chat.dock], "only the composer moves, so only it dips");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("a swipe takes the keyboard down with the same dip", async () => {
  const chat = mountChat(1600);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    releaseKeyboardForLayer();
    assert.equal(document.activeElement === chat.editor, false, "the composer gives up the keyboard");
    assert.equal(dips().length, 2);
    releaseKeyboardForLayer();
    assert.equal(dips().length, 2, "a second claim does not stack another dip");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("a keyboard that comes back up brings the page back and rides as usual", async () => {
  const chat = mountChat(1600);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    openPhoneNavigator();
    await wait(dip.KEYBOARD_DIP_OUT_MS + 40);
    assert.equal(motion.keyboardRidersLanded(), true);

    chat.editor.focus();
    chat.editor.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event);
    assert.equal(motion.keyboardRidersLanded(), false, "an opening keyboard is ridden, not jumped to");
    const back = dips().filter(fadesIn);
    assert.equal(back.length, 2, "the page is brought back at once");
    assert.equal(back[0]!.options.duration, dip.KEYBOARD_DIP_OUT_MS, "quickly: the person is typing again");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("a frame that never lets go of the keyboard does not keep the page away", async () => {
  const chat = mountChat(1600);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    openPhoneNavigator();
    await wait(KEYBOARD_SLIDE_MS + 400 + 60);
    assert.equal(dips().filter(fadesIn).length, 2, "back at the cap");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("a tap that already took focus from the editor still dips (every engine but iOS WebKit)", async () => {
  const chat = mountChat(1600);
  try {
    await reset(chat);
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    animations.length = 0;
    // mousedown on the button blurs the editor, and the shell reports the
    // closing keyboard, before the click runs.
    chat.editor.blur();
    viewport.setNativeKeyboardInset(0);
    openPhoneNavigator();
    assert.deepEqual(dips().map((animation) => animation.el), [chat.dock], "the keyboard is still sliding away: the dock dips");
    assert.equal(store.getState().sidebarOpen, false);
    await wait(dip.KEYBOARD_DIP_OUT_MS + 80);
    assert.equal(dips().filter(fadesIn).length, 1, "and comes back at rest: the frame has already let go");
  } finally {
    await reset(chat);
    chat.remove();
  }
});

test("nothing dips without a keyboard, without a composer dock, or with motion reduced", async () => {
  const chat = mountChat(1600);
  const search = document.createElement("input");
  document.body.appendChild(search);
  try {
    await reset(chat);
    chat.editor.focus();
    openPhoneNavigator();
    assert.equal(dips().length, 0, "no keyboard: the Navigator simply opens");
    assert.equal(store.getState().sidebarOpen, true);

    await reset(chat);
    chat.dock.remove();
    search.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    openPhoneNavigator();
    assert.equal(dips().length, 0, "a page with no docked composer has nothing the keyboard moves");
    chat.column.after(chat.dock);

    await reset(chat);
    document.documentElement.dataset.reduceAnimations = "true";
    chat.editor.focus();
    viewport.setNativeKeyboardInset(KEYBOARD);
    openPhoneNavigator();
    assert.equal(dips().length, 0, "reduced motion: no fade, the layout jumps as before");
    assert.equal(document.activeElement === chat.editor, false, "the keyboard is still taken down");
  } finally {
    await reset(chat);
    chat.remove();
    search.remove();
  }
});

test("landed riders stay at their end when the keyboard's real slide is reported late", async () => {
  await reset();
  const rider = document.createElement("div");
  document.body.appendChild(rider);
  try {
    const morph = rider.animate([{ height: "120px" }, { height: "56px" }], { duration: 1000, id: motion.KEYBOARD_RIDE_ANIMATION_ID }) as unknown as FakeAnimation;
    (morph as unknown as { effect: unknown }).effect = { updateTiming() { morph.playState = "running"; } };
    pageAnimations = [morph];
    motion.landKeyboardRiders(80);
    assert.equal(morph.playState, "finished");
    // The report retimes riders to a longer slide: a landed one must not set off again.
    motion.recordNativeKeyboardMotion({ durationMs: 400, bezier: [0.38, 0.7, 0.125, 1], sentAt: Date.now() });
    motion.syncKeyboardRiders();
    assert.equal(morph.playState, "finished");
    await wait(100);
    assert.equal(motion.keyboardRidersLanded(), false, "the landing is bounded");
  } finally {
    rider.remove();
    motion.resetNativeKeyboardMotion();
  }
});
