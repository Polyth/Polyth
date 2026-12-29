// The project row above a fresh composer: the project the chat will go to,
// the other projects one tap away, and the full list behind ⋯.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/", width: 1280, height: 900 });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  HTMLElement: dom.HTMLElement,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: SessionContextBar } = await import("../src/components/mobile/SessionContextBar.tsx");
const { registerSlot } = await import("../src/slots.ts");

const projects = [
  { id: "home", label: "HomeAssistant", detail: "/ha", icon: "🏠", color: "#65b955" },
  { id: "polyth", label: "Polyth", detail: "/polyth", icon: "◆", color: "#3f7de8" },
  { id: "cheat", label: "git-cheat", detail: "/cheat" },
];

async function mount(extra: Record<string, unknown> = {}) {
  const picked: string[] = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(SessionContextBar, {
    projectName: "Polyth",
    projectId: "polyth",
    projects,
    onPickProject: (id: string) => { picked.push(id); },
    branchName: "main",
    branches: [],
    onPickBranch: () => {},
    ...extra,
  })));
  return {
    container,
    picked,
    others: () => [...container.querySelectorAll<HTMLButtonElement>(".context-project")],
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("the other projects stand beside the current one, and a tap picks where the chat goes", async () => {
  const view = await mount();
  assert.match(view.container.querySelector(".context-here .context-selector-project")?.textContent ?? "", /Polyth/);
  assert.deepEqual(view.others().map((button) => button.getAttribute("aria-label")), ["Write in HomeAssistant", "Write in git-cheat"],
    "in the order they came, without the current one");
  assert.equal(view.others()[1]!.textContent, "G", "a project without an icon is told apart by its letter, not one more folder");
  await act(async () => view.others()[0]!.click());
  assert.deepEqual(view.picked, ["home"]);
  await view.unmount();
});

test("⋯ opens the full list with the packages' own sections above the projects, one search for both", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const off = registerSlot("sidebar.project.leading", "sample.agents", (context) => {
    seen.push(context);
    return createElement("button", { className: "sample-agent", onClick: () => (context.onNavigate as () => void)() }, "Agent");
  }, 0, { navigatorSection: { label: "Agents", navigatorTop: true } });
  const offOther = registerSlot("sidebar.project.leading", "sample.pinned", () => createElement("i", { className: "sample-pinned" }));
  const view = await mount();
  try {
    await act(async () => view.container.querySelector<HTMLButtonElement>(".context-selector-all .picker-chip")!.click());
    assert.deepEqual([...document.querySelectorAll('[role="option"] .palette-label')].map((node) => node.textContent), ["HomeAssistant", "Polyth", "git-cheat"]);
    assert.ok(document.querySelector(".picker-pop .sample-agent"));
    assert.equal(document.querySelector(".sample-pinned"), null, "only sections that can speak for every project");
    const { placement, scope, query } = seen.at(-1)!;
    assert.deepEqual({ placement, scope, query }, { placement: "picker", scope: "all", query: "" });

    const search = document.querySelector<HTMLInputElement>(".picker-search input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(search), "value")!.set!.call(search, "git");
      search.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
    });
    assert.equal(seen.at(-1)!.query, "git");
    await act(async () => document.querySelector<HTMLButtonElement>(".sample-agent")!.click());
    assert.equal(document.querySelector(".picker-pop"), null, "opening something closes the list");
  } finally {
    await view.unmount();
    off();
    offOther();
  }
});

test("switched off, or with nowhere else to go, the row is only the project and its branch", async () => {
  for (const extra of [{ showProjects: false }, { projects: [projects[1]] }]) {
    const view = await mount(extra);
    assert.equal(view.others().length, 0);
    assert.equal(view.container.querySelector(".context-selector-all"), null);
    assert.ok(view.container.querySelector(".session-context-bar > .context-selector-project"));
    await view.unmount();
  }
});
