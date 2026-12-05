// Ctrl/Cmd+click on a rendered terminal link opens it. macOS reports
// Ctrl+click as a secondary click and raises `contextmenu`, so both the
// mousedown and the contextmenu path must open the same URL exactly once.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import { createTerminalEmulator } from "../widgets/terminal/emulator.ts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLInputElement: dom.HTMLInputElement,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "isSecureContext", { value: true, configurable: true });

// Links open through a real anchor click (the native phone shell routes
// those to the system browser); record and stop it like that shell does.
const opened: string[] = [];
const openedVia: string[] = [];
dom.document.addEventListener("click", ((event: Event) => {
  const anchor = (event.target as Element | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
  if (!anchor) return;
  event.preventDefault();
  opened.push(anchor.href);
  openedVia.push(`${anchor.target}|${anchor.rel}`);
}) as unknown as Parameters<typeof dom.document.addEventListener>[1], true);
(dom as unknown as { open: (url: string) => null }).open = (url: string) => {
  opened.push(url);
  openedVia.push("window.open");
  return null;
};

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: TermPane } = await import("../widgets/TermPane.tsx");

const URL_TEXT = "open https://example.com/docs now";

async function mountTerminal(send: (data: string) => void = () => {}, text = URL_TEXT, cols = 60) {
  opened.length = 0;
  openedVia.length = 0;
  const emu = createTerminalEmulator({ cols, rows: 8 });
  emu.write(text);
  const container = document.createElement("div");
  container.className = "term-view";
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(TermPane, {
      emu, label: "shell", running: true, send, onResize: () => {},
    }));
  });
  const link = container.querySelector<HTMLElement>(".tlink");
  assert.ok(link, "the printed URL renders as a link");
  const dispatch = async (target: Element, event: Event) => {
    await act(async () => { target.dispatchEvent(event); });
  };
  const mouse = (type: string, extra: Record<string, unknown> = {}) => new dom.MouseEvent(type, {
    bubbles: true, cancelable: true, button: 0, clientX: 43, clientY: 8, ...extra,
  }) as unknown as Event;
  const menuOpen = () => document.body.querySelector(".ui-menu-item") !== null;
  const cleanup = async () => { await act(async () => { root.unmount(); }); container.remove(); };
  const touch = async () => dispatch(container.querySelector(".term-body")!,
    new dom.PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }) as unknown as Event);
  return { container, emu, link, dispatch, mouse, menuOpen, cleanup, touch };
}

test("Ctrl+click opens a terminal link", async () => {
  const t = await mountTerminal();
  await t.dispatch(t.link, t.mouse("mousedown", { ctrlKey: true }));
  assert.deepEqual(opened, ["https://example.com/docs"]);
  assert.deepEqual(openedVia, ["_blank|noopener noreferrer"], "a new-tab anchor, not window.open");
  assert.equal(document.body.querySelector("a[href]"), null, "the anchor is removed again");
  await t.cleanup();
});

test("a touch tap on a terminal link opens it instead of the keyboard", async () => {
  const t = await mountTerminal();
  await t.touch();
  await t.dispatch(t.link, t.mouse("mousedown"));
  await t.dispatch(t.link, t.mouse("click"));
  assert.deepEqual(opened, ["https://example.com/docs"]);
  assert.notEqual(document.activeElement, t.container.querySelector(".term-mobile-input"), "the tap opened the link, not the keyboard");
  await t.cleanup();
});

test("a touch tap on a link wrapped across rows opens the whole URL from any row", async () => {
  const url = "https://example.com/oauth/authorize?client_id=abc123&state=xyz789";
  const t = await mountTerminal(() => {}, `${url}\r\n$ `, 20);
  const pieces = [...t.container.querySelectorAll<HTMLElement>(".tlink")];
  assert.ok(pieces.length >= 3, "the URL spans several rows");
  assert.deepEqual([...new Set(pieces.map((piece) => piece.dataset.url))], [url], "every row carries the whole URL");
  await t.touch();
  await t.dispatch(pieces.at(-1)!, t.mouse("click"));
  assert.deepEqual(opened, [url]);
  await t.cleanup();
});

test("a URL printed wide stays whole after the pane narrows to a phone width", async () => {
  const url = "https://example.com/oauth/authorize?client_id=abc123&redirect_uri=https%3A%2F%2Fexample.com%2Fcb&state=xyz789";
  const t = await mountTerminal(() => {}, `Open:\r\n${url}\r\n$ `, 120);
  try {
    await act(async () => {
      t.emu.resize(30, 8);
      await new Promise((resolve) => setTimeout(resolve, 20)); // the pane repaints on the next frame
    });
    const pieces = [...t.container.querySelectorAll<HTMLElement>(".tlink")];
    assert.ok(pieces.length >= 4, "the URL re-wraps onto narrow rows");
    assert.deepEqual([...new Set(pieces.map((piece) => piece.dataset.url))], [url]);
    await t.touch();
    await t.dispatch(pieces.at(-1)!, t.mouse("click"));
    assert.deepEqual(opened, [url]);
  } finally {
    await t.cleanup();
  }
});

test("Cmd+click opens a terminal link", async () => {
  const t = await mountTerminal();
  await t.dispatch(t.link, t.mouse("mousedown", { metaKey: true }));
  assert.deepEqual(opened, ["https://example.com/docs"]);
  await t.cleanup();
});

test("a plain click does not open a terminal link", async () => {
  const t = await mountTerminal();
  await t.dispatch(t.link, t.mouse("mousedown"));
  await t.dispatch(t.link, t.mouse("contextmenu", { button: 2 }));
  assert.deepEqual(opened, []);
  assert.equal(t.menuOpen(), true, "an unmodified right click still opens the menu");
  await t.cleanup();
});

test("macOS Ctrl+click through contextmenu opens once and skips the menu", async () => {
  const t = await mountTerminal();
  // The platform may report the secondary button, or a left button with
  // ctrlKey, before raising contextmenu; only the first opens.
  await t.dispatch(t.link, t.mouse("mousedown", { button: 2, ctrlKey: true }));
  await t.dispatch(t.link, t.mouse("contextmenu", { button: 2, ctrlKey: true }));
  assert.deepEqual(opened, ["https://example.com/docs"]);
  assert.equal(t.menuOpen(), false);
  await t.cleanup();
});

test("Ctrl+click on a non-link shows the terminal menu", async () => {
  const t = await mountTerminal();
  const row = t.link.parentElement!;
  await t.dispatch(row, t.mouse("contextmenu", { button: 2, ctrlKey: true }));
  assert.deepEqual(opened, []);
  assert.equal(t.menuOpen(), true);
  await t.cleanup();
});

test("the right-click menu anchors at the pointer, outside the package window", async () => {
  const t = await mountTerminal();
  try {
    // A package window is translated, so a fixed anchor inside it would resolve
    // against the window instead of the viewport and the menu opened elsewhere.
    t.container.style.transform = "translate(400px, 120px)";
    await t.dispatch(t.link.parentElement!, t.mouse("contextmenu", { button: 2, clientX: 200, clientY: 90 }));
    const anchor = document.body.querySelector<HTMLElement>(".term-ctx-anchor");
    assert.ok(anchor);
    assert.equal(anchor.parentElement, document.body, "the anchor is not inside the transformed window");
    assert.equal(t.container.contains(anchor), false);
    assert.equal(anchor.style.position, "fixed");
    assert.equal(anchor.style.left, "200px");
    assert.equal(anchor.style.top, "90px");
  } finally {
    await t.cleanup();
  }
  assert.equal(document.body.querySelector(".term-ctx-anchor"), null, "unmounting removes the anchor");
});

test("the menu's Paste sends the clipboard text to the shell", async () => {
  const sent: string[] = [];
  const clipboard = { readText: async () => "echo pasted" };
  Object.defineProperty(dom.navigator, "clipboard", { value: clipboard, configurable: true });
  const t = await mountTerminal((data) => { sent.push(data); });
  try {
    await t.dispatch(t.link.parentElement!, t.mouse("contextmenu", { button: 2 }));
    const paste = [...document.body.querySelectorAll<HTMLElement>(".ui-menu-item")]
      .find((item) => item.textContent?.includes("Paste"));
    assert.ok(paste, "the menu offers Paste");
    await t.dispatch(paste, t.mouse("click"));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    assert.deepEqual(sent, ["echo pasted"]);
  } finally {
    await t.cleanup();
  }
});
