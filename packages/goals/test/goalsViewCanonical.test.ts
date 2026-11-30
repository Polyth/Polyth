// The Goals workspace pane reads the canonical goal from the server, so a
// missing goal/attached event in the client cache never hides a live goal.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = async () => new Response("{}", { status: 404 });

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const store = await import("../../../apps/web/src/store.ts");
const { default: GoalsView } = await import("../widgets/GoalsView.tsx");

type Goal = Awaited<ReturnType<typeof api.goalGet>>;

async function mount() {
  store.seedSessionCache({ id: "goal-view-s", projectId: "goal-view-p", title: "", status: "idle", createdAt: 1, updatedAt: 1 });
  store.activateSession("goal-view-s");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const settle = async () => {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  return { container, root, settle };
}

test("pane shows the server goal when the client cache has no goal event", async () => {
  const goal = {
    objective: "Ship the release",
    status: "active",
    continuations: 0,
    maxContinuations: 12,
    tokensUsed: 0,
    budgetTokens: 0,
  } as unknown as Goal;
  const originals = { goalGet: api.goalGet };
  api.goalGet = (async () => goal) as typeof api.goalGet;
  const { container, root, settle } = await mount();
  try {
    await act(async () => { root.render(createElement(GoalsView)); });
    await settle();
    assert.match(container.querySelector(".goal-card-objective")?.textContent ?? "", /Ship the release/);
    assert.doesNotMatch(container.textContent ?? "", /No goal yet/);
    assert.ok(container.querySelector(".goal-pill"), "the goal pill is rendered");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Object.assign(api, originals);
    store.activateSession(null);
  }
});

test("pane keeps the empty state when the server has no goal and no events exist", async () => {
  const originals = { goalGet: api.goalGet };
  api.goalGet = (async () => null) as typeof api.goalGet;
  const { container, root, settle } = await mount();
  try {
    await act(async () => { root.render(createElement(GoalsView)); });
    await settle();
    assert.equal(container.querySelector(".goal-card-objective"), null);
    assert.match(container.textContent ?? "", /No goal yet/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    Object.assign(api, originals);
    store.activateSession(null);
  }
});

test("a successful attach shows a visible confirmation in the dialog without any goal event", async () => {
  const goal = {
    objective: "Ship the release",
    status: "active",
    continuations: 0,
    maxContinuations: 12,
    tokensUsed: 0,
    budgetTokens: 0,
  } as unknown as Goal;
  const originals = { goalGet: api.goalGet, goalAttach: api.goalAttach };
  // No goal on the server yet and no goal/* events: only the POST response
  // can show the confirmation and the objective.
  api.goalGet = (async () => null) as typeof api.goalGet;
  api.goalAttach = (async () => goal) as typeof api.goalAttach;
  const { container, root, settle } = await mount();
  const ghosts = () => { for (const g of document.querySelectorAll(".dialog-backdrop")) g.remove(); };
  const type = async (input: HTMLTextAreaElement, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
      setter.call(input, value);
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
  };
  const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); await settle(); };
  try {
    await act(async () => { root.render(createElement(GoalsView)); });
    await settle();
    assert.match(container.textContent ?? "", /No goal yet/);
    const open = [...container.querySelectorAll("button")].find((b) => b.textContent === "Attach goal")!;
    await click(open);
    const objective = document.querySelector<HTMLTextAreaElement>(".goal-dialog textarea")!;
    await type(objective, "Ship the release");
    await click(document.querySelector(".goal-attach-submit")!);
    // The dialog itself confirms the attach and names the objective.
    const status = document.querySelector(".goal-dialog [role=\"status\"]");
    assert.match(status?.textContent ?? "", /Goal attached/);
    assert.match(status?.textContent ?? "", /Ship the release/);
    // The pane already shows the goal from the POST response, no event needed.
    assert.match(container.querySelector(".goal-card-objective")?.textContent ?? "", /Ship the release/);
    assert.doesNotMatch(container.textContent ?? "", /No goal yet/);
    assert.equal(store.getState().events["goal-view-s"]?.some((e) => e.type.startsWith("goal/")) ?? false, false,
      "no goal event was needed");
    // Closing the dialog removes it; the goal stays visible in the pane.
    const close = [...document.querySelectorAll(".goal-dialog button")].find((b) => b.textContent === "Close")!;
    await click(close);
    assert.equal(document.querySelector(".goal-dialog"), null, "the dialog is closed");
    assert.match(container.querySelector(".goal-card-objective")?.textContent ?? "", /Ship the release/);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    ghosts();
    Object.assign(api, originals);
    store.activateSession(null);
  }
});
