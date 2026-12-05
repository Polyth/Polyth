// Reported from an iPhone: tapping the menu with the keyboard up slid the
// Navigator in over a keyboard that was still leaving, laid out in the
// keyboard-short frame, with Chat re-laying itself out under its glass. The
// buttons of the phone's full-height layers (the Navigator, also from an
// agent's page, and the Workspace) now take the keyboard down first and open
// once it has gone (openPhoneLayer.ts, mobileViewport.ts `afterKeyboardClosed`).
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

const store = await import("../src/store.ts");
const workspace = await import("../src/mobileWorkspaceNavigation.ts");
const viewport = await import("../src/mobileViewport.ts");
const { openPhoneLayer, openPhoneNavigator } = await import("../src/components/mobile/openPhoneLayer.ts");

viewport.startMobileViewport();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const open = () => store.getState().sidebarOpen;
const KEYBOARD_SLIDE_MS = 250; // --motion-keyboard's fallback; no stylesheet here

async function reset(editor: HTMLElement) {
  viewport.setNativeKeyboardInset(0);
  editor.blur();
  store.setSidebarOpen(false);
  workspace.hideMobileWorkspaceHome();
  await wait(KEYBOARD_SLIDE_MS + 50);
}

test("with no keyboard the menu opens the Navigator at once", async () => {
  const editor = document.createElement("textarea");
  document.body.appendChild(editor);
  try {
    await reset(editor);
    openPhoneNavigator();
    assert.equal(open(), true, "no wait, same task");
  } finally {
    await reset(editor);
    editor.remove();
  }
});

test("with the keyboard up the menu takes it down and opens once it has gone", async () => {
  const editor = document.createElement("textarea");
  document.body.appendChild(editor);
  try {
    await reset(editor);
    editor.focus();
    viewport.setNativeKeyboardInset(300);
    assert.equal(viewport.getViewportMetrics().covering, true, "the fixture has an open keyboard");

    openPhoneNavigator();
    assert.equal(document.activeElement === editor, false, "the composer gives up the keyboard");
    assert.equal(open(), false, "nothing slides in over the keyboard");
    await wait(60);
    assert.equal(open(), false, "still waiting while the keyboard reads open");

    // A native shell reports the closing keyboard as it sets off: the slide
    // still has to run out before the drawer starts.
    viewport.setNativeKeyboardInset(0);
    await wait(60);
    assert.equal(open(), false, "the keyboard is still sliding away");
    await wait(KEYBOARD_SLIDE_MS);
    assert.equal(open(), true, "the Navigator arrives after the keyboard has gone");
  } finally {
    await reset(editor);
    editor.remove();
  }
});

test("a keyboard that never reports closing does not hold the Navigator forever", async () => {
  const editor = document.createElement("textarea");
  document.body.appendChild(editor);
  try {
    await reset(editor);
    editor.focus();
    viewport.setNativeKeyboardInset(300);
    openPhoneNavigator();
    openPhoneNavigator(); // a second tap replaces the first, it does not queue
    await wait(viewport.KEYBOARD_CLOSE_MAX_MS - 100);
    assert.equal(open(), false);
    await wait(200);
    assert.equal(open(), true, "opened at the cap");
  } finally {
    await reset(editor);
    editor.remove();
  }
});

test("the Workspace waits the same way, and a later layer request replaces a pending one", async () => {
  const editor = document.createElement("textarea");
  document.body.appendChild(editor);
  const workspaceOpen = () => workspace.getMobileWorkspaceNavigationSnapshot().homeOpen;
  try {
    await reset(editor);
    editor.focus();
    viewport.setNativeKeyboardInset(300);
    openPhoneNavigator();
    openPhoneLayer(() => workspace.showMobileWorkspaceHome());
    assert.equal(document.activeElement === editor, false);
    assert.equal(workspaceOpen(), false, "the Workspace does not slide in over the keyboard");
    viewport.setNativeKeyboardInset(0);
    await wait(KEYBOARD_SLIDE_MS + 60);
    assert.equal(workspaceOpen(), true, "the Workspace arrives after the keyboard has gone");
    assert.equal(open(), false, "the replaced Navigator request never opens");
  } finally {
    await reset(editor);
    editor.remove();
  }
});
