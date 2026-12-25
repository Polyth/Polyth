// A page too heavy for a phone makes the system end the whole web process, and
// the app comes back to the same place in the chat. These pin what breaks that
// loop: a page that ended the app comes back as its light version, and one that
// ended it even then waits for a tap.
import test, { after, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);
const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  localStorage: dom.localStorage,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
after(async () => { await dom.happyDOM.close(); });

let touch = true;
let visibility = "visible";
Object.defineProperty(dom, "matchMedia", { configurable: true, value: (query: string) => ({ matches: touch && query === "(pointer: coarse)" }) });
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: PageBlock } = await import("../widgets/PageBlock.tsx");
const { PAGE_GUARD_KEY } = await import("../widgets/pageGuard.ts");

beforeEach(() => { touch = true; visibility = "visible"; localStorage.clear(); });

// A mounted page keeps its one-minute timer; the run would wait for it.
const roots = new Set<{ unmount(): void }>();
afterEach(() => act(async () => { for (const root of roots) root.unmount(); roots.clear(); }));

let seq = 0;
async function mount(text: string) {
  const host = { ui: { locale: { get: () => "en" } }, conversation: { send: async () => true, insert: () => {} } } as never;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.add(root);
  await act(async () => {
    root.render(createElement(PageBlock, {
      lang: "page", text, closed: true, source: null,
      context: { blockKey: `pg${++seq}`, projectId: "p1", sessionId: "s1", conversation: true }, host,
    }));
  });
  return { container, unmount: () => act(async () => { roots.delete(root); root.unmount(); }) };
}
const fire = (target: unknown, type: string) =>
  act(async () => { (target as { dispatchEvent(event: unknown): boolean }).dispatchEvent(new dom.Event(type)); });
/** What the next document finds after this one: the same note, another document. */
function nextDocument() {
  const raw = localStorage.getItem(PAGE_GUARD_KEY);
  if (!raw) return;
  localStorage.setItem(PAGE_GUARD_KEY, raw.replace(/"doc":"[^"]*"/g, '"doc":"previous"'));
}
// A boolean, so a failure does not print the whole DOM.
const framed = (container: HTMLElement) => container.querySelector("iframe") !== null;
const button = (container: HTMLElement, label: string) =>
  [...container.querySelectorAll("button")].find((node) => node.textContent === label);
const press = (container: HTMLElement, label: string) => act(async () => { button(container, label)!.click(); });
/** The light version is the document that switches transitions off. */
const light = (container: HTMLElement) =>
  container.querySelector("iframe")?.getAttribute("srcdoc")?.includes("transition:none!important") ?? false;
/** It runs, and as the page its author wrote. */
const full = (container: HTMLElement) => framed(container) && !light(container);
const HEAVY = "Heavy\n<p>heavy</p>";

test("a page that was running when the app died comes back light, and other pages stay full", async () => {
  assert.ok(full((await mount(HEAVY)).container));
  nextDocument();
  const heavy = await mount(HEAVY);
  assert.ok(framed(heavy.container), "it runs without a tap");
  assert.ok(light(heavy.container));
  assert.match(heavy.container.textContent!, /Light version/);
  const other = await mount("Other\n<p>other</p>");
  assert.ok(full(other.container));
  assert.doesNotMatch(other.container.textContent!, /Light version/);
});

test("the light version stays the default until the full one is asked for, and again after that one fails", async () => {
  await mount(HEAVY);
  nextDocument();
  await (await mount(HEAVY)).unmount();
  const { container } = await mount(HEAVY);
  assert.ok(light(container), "leaving the light version is no reason to try the full one");

  await press(container, "Open full version");
  assert.ok(full(container));
  assert.doesNotMatch(container.textContent!, /Light version/);
  nextDocument();
  assert.ok(light((await mount(HEAVY)).container));
});

test("a full version that ran for a minute is the default again", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  await mount(HEAVY);
  nextDocument();
  const first = await mount(HEAVY);
  await press(first.container, "Open full version");
  await act(async () => { context.mock.timers.tick(60_000); });
  await first.unmount();
  assert.ok(full((await mount(HEAVY)).container));
});

test("a page that ended the app even in its light version waits for a tap", async () => {
  await mount(HEAVY);
  nextDocument();
  await mount(HEAVY);
  nextDocument();
  const waiting = await mount(HEAVY);
  assert.equal(framed(waiting.container), false);
  assert.match(waiting.container.textContent!, /This page is paused/);
  nextDocument();
  const { container } = await mount(HEAVY);
  assert.equal(framed(container), false, "it stays stopped without a tap");

  await press(container, "Run page");
  assert.ok(light(container), "a tap starts the light version");
  nextDocument();
  assert.equal(framed((await mount(HEAVY)).container), false);
});

test("leaving, unmounting or going to the background is not a crash", async () => {
  const left = await mount("A\n<p>left</p>");
  await left.unmount();
  nextDocument();
  assert.ok(full((await mount("A\n<p>left</p>")).container));

  await fire(dom, "pagehide");
  nextDocument();
  assert.ok(full((await mount("A\n<p>left</p>")).container));

  visibility = "hidden";
  await fire(dom.document, "visibilitychange");
  nextDocument();
  visibility = "visible";
  assert.ok(full((await mount("A\n<p>left</p>")).container));
});

test("a mouse device neither guards nor lightens a page", async () => {
  touch = false;
  await mount("D\n<p>desk</p>");
  assert.equal(localStorage.getItem(PAGE_GUARD_KEY), null);
  const { container } = await mount("D\n<p>desk</p>");
  assert.equal(container.querySelector("iframe")!.getAttribute("srcdoc")!.includes("will-change"), false);
  assert.ok(full(container));
});

test("on a touch device the page document ignores will-change, before the page's own styles", async () => {
  const { container } = await mount("M\n<style>.a{will-change:transform}</style>");
  const doc = container.querySelector("iframe")!.getAttribute("srcdoc")!;
  const rule = doc.indexOf("will-change:auto!important");
  assert.ok(rule > doc.indexOf("Content-Security-Policy") && rule < doc.indexOf(".a{will-change"));
});

test("unreadable storage never blocks a page", async () => {
  localStorage.setItem(PAGE_GUARD_KEY, "{broken");
  assert.ok(framed((await mount("S\n<p>s</p>")).container));
});
