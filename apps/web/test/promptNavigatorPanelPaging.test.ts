// The prompt navigator's text panel, mounted for real (happy-dom). Its ↑
// pages to earlier prompts and, past the first cached prompt, loads older
// history; neither may close the panel under the pointer. Chrome fires a
// focus-less blur when the focused ↑ disappears (every prompt now shown), which
// used to close the panel on the click that reached the first page.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  FocusEvent: dom.FocusEvent,
  MouseEvent: dom.MouseEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement, createRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const { PromptNavigator } = await import("../src/components/Timeline.tsx");

type Prompt = { id: string; preview: string; text: string };
const promptsFrom = (from: number, to: number): Prompt[] =>
  Array.from({ length: to - from }, (_, i) => {
    const n = from + i;
    return { id: `p${n}`, preview: `Prompt ${n}`, text: `Prompt ${n}` };
  });

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const containerRef = createRef<HTMLDivElement>();
  let loads = 0;
  const render = async (props: { prompts: Prompt[]; canLoadOlder: boolean; olderBusy: boolean }) => {
    await act(async () => {
      root.render(createElement("div", null,
        createElement("div", { ref: containerRef }),
        createElement(PromptNavigator, {
          ...props,
          side: "left",
          onJump: () => undefined,
          containerRef,
          onLoadOlder: () => { loads += 1; },
        })));
    });
  };
  const nav = () => host.querySelector("nav.prompt-nav") as HTMLElement;
  const panel = () => host.querySelector(".prompt-nav-panel");
  const rows = () => [...host.querySelectorAll(".prompt-nav-panel .prompt-nav-row-text")].map((row) => row.textContent);
  const panelUp = () => host.querySelector(".prompt-nav-panel > .prompt-nav-page:first-child") as HTMLButtonElement | null;
  const hover = async () => {
    await act(async () => { nav().dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })); });
  };
  // Chrome's sequence for a click on a panel arrow: focus moves to it, the
  // click runs, and an arrow that is gone afterwards blurs with no target.
  const clickUp = async () => {
    const button = panelUp();
    assert.ok(button, "the panel shows ↑");
    await act(async () => { button.focus(); button.click(); });
    if (!button.isConnected) {
      await act(async () => {
        nav().dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      });
    }
    await act(async () => { await wait(220); });
  };
  return { root, host, render, nav, panel, rows, panelUp, hover, clickUp, loads: () => loads };
}

test("paging up to the first cached prompt keeps the panel open and drops ↑", async () => {
  const view = await mount();
  await view.render({ prompts: promptsFrom(0, 12), canLoadOlder: false, olderBusy: false });
  await view.hover();
  assert.ok(view.panel(), "hovering the rail opens the panel");
  assert.deepEqual(view.rows(), promptsFrom(4, 12).map((p) => p.preview));

  await view.clickUp();
  assert.ok(view.panel(), "the panel stays open after ↑");
  assert.deepEqual(view.rows(), promptsFrom(0, 8).map((p) => p.preview));
  assert.equal(view.panelUp(), null, "every prompt is shown, so ↑ is gone");
  await act(async () => view.root.unmount());
  view.host.remove();
});

test("↑ at the first cached prompt loads older history and pages to what it brought", async () => {
  const view = await mount();
  await view.render({ prompts: promptsFrom(20, 26), canLoadOlder: true, olderBusy: false });
  await view.hover();
  assert.deepEqual(view.rows(), promptsFrom(20, 26).map((p) => p.preview));

  await view.clickUp();
  assert.equal(view.loads(), 1, "↑ asks for older history");
  await view.render({ prompts: promptsFrom(20, 26), canLoadOlder: true, olderBusy: true });
  assert.ok(view.panel(), "the panel stays open while history loads");
  assert.equal(view.panelUp()?.getAttribute("aria-disabled"), "true");
  assert.equal(view.panelUp()?.disabled, false, "a busy ↑ keeps its focus");

  // The first page holds no prompt: the panel keeps loading by itself.
  await view.render({ prompts: promptsFrom(20, 26), canLoadOlder: true, olderBusy: false });
  assert.equal(view.loads(), 2, "a page without prompts loads the next one");
  await view.render({ prompts: promptsFrom(20, 26), canLoadOlder: true, olderBusy: true });
  await view.render({ prompts: promptsFrom(5, 26), canLoadOlder: true, olderBusy: false });
  assert.equal(view.loads(), 2);
  assert.ok(view.panel());
  assert.deepEqual(view.rows(), promptsFrom(12, 20).map((p) => p.preview),
    "the panel shows the page right above the prompts it had");

  await view.clickUp();
  assert.deepEqual(view.rows(), promptsFrom(5, 13).map((p) => p.preview));
  assert.ok(view.panelUp(), "older history remains, so ↑ stays");
  await act(async () => view.root.unmount());
  view.host.remove();
});
