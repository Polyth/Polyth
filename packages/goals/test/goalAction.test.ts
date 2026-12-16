// The goal button works in a new chat (sets the goal the create carries), an
// attached goal shows beside the session title, and pressing the button again
// opens the goal instead of attaching another.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { SlotRegistration, WebPackageHost, WidgetDefinition, WidgetRenderContext } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.fetch = async () => new Response("null", { status: 200 });

register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");

type Goal = NonNullable<Awaited<ReturnType<typeof api.goalGet>>>;
const goals = new Map<string, Goal>();
api.goalGet = (async (sessionId: string) => goals.get(sessionId) ?? null) as typeof api.goalGet;
const goal = (objective: string, status: Goal["status"]) =>
  ({ objective, status, continuations: 0, maxContinuations: 12, tokensUsed: 0, budgetTokens: 0, stuckStreak: 0, updatedAt: 1 }) as Goal;

const widgets: WidgetDefinition[] = [];
const slots: SlotRegistration[] = [];
const opened: string[] = [];
const host = {
  surfaces: { register: () => () => {} },
  capabilities: { register: () => () => {} },
  slots: { register: (slot: SlotRegistration) => { slots.push(slot); return () => {}; } },
  widgets: { registerPlugin: (plugin: { widgets: WidgetDefinition[] }) => { widgets.push(...plugin.widgets); return () => {}; } },
  navigation: { openWorkspacePane: (id: string) => { opened.push(id); return true; } },
  ui: { icons: {}, locale: { get: () => "en", translate: (key: string) => key }, components: {} },
} as unknown as WebPackageHost;
const entry = (await import("../widgets/index.tsx")).default;
entry(host)();

const composerWidget = widgets.find((widget) => widget.id === "session.goal-composer-action")!;
const headerMark = slots.find((slot) => slot.slot === "session.header.status" && slot.id === "goals.header")!;

async function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return {
    container,
    async rerender(next: ReactNode) { await act(async () => { root.render(next); }); },
    async unmount() { await act(async () => root.unmount()); container.remove(); },
  };
}

const renderWidget = (context: Partial<WidgetRenderContext>) =>
  composerWidget.render({ editing: false, instanceId: composerWidget.id, config: {}, updateConfig: () => {}, projectId: "p1", sessionId: null, ...context } as WidgetRenderContext);
const button = (root: ParentNode) => root.querySelector<HTMLButtonElement>(".composer-goals")!;
const dialogButton = (label: string) =>
  [...document.querySelectorAll<HTMLButtonElement>(".goal-dialog button")].find((item) => item.textContent === label);

test("in a new chat the goal button opens the dialog and hands the goal to the composer", async () => {
  const saved: Array<string | null> = [];
  const save = (objective: string | null) => { saved.push(objective); };
  const view = await mount(renderWidget({ sessionId: null, draftGoal: null, setDraftGoal: save, workflowDraftText: "Ship the release" }));
  try {
    assert.equal(button(view.container).disabled, false);
    assert.equal(button(view.container).classList.contains("on"), false);
    await act(async () => { button(view.container).click(); });
    const textarea = document.querySelector<HTMLTextAreaElement>(".goal-dialog textarea");
    assert.ok(textarea, "the dialog opens");
    assert.equal(textarea.value, "Ship the release", "the typed draft seeds the objective");
    assert.equal(document.querySelector(".goal-dialog input[type=number]"), null, "a new chat carries only the objective");
    await act(async () => { dialogButton("Set goal")!.click(); });
    assert.deepEqual(saved, ["Ship the release"]);
    assert.equal(document.querySelector(".goal-dialog"), null, "the dialog closes");

    await view.rerender(renderWidget({ sessionId: null, draftGoal: "Ship the release", setDraftGoal: save }));
    assert.equal(button(view.container).classList.contains("on"), true, "a set goal lights the button");
    await act(async () => { button(view.container).click(); });
    await act(async () => { dialogButton("Remove goal")!.click(); });
    assert.deepEqual(saved, ["Ship the release", null]);
  } finally {
    await view.unmount();
  }
});

test("an attached goal lights the button, shows beside the title, and both open it", async () => {
  goals.set("s-goal", goal("Ship the release", "active"));
  const view = await mount(renderWidget({ sessionId: "s-goal" }));
  const mark = await mount(headerMark.render({ sessionId: "s-goal" }) as ReactNode);
  try {
    assert.equal(button(view.container).classList.contains("on"), true);
    assert.match(button(view.container).getAttribute("aria-label") ?? "", /Open session goal: Ship the release/);
    await act(async () => { button(view.container).click(); });
    assert.deepEqual(opened, ["goals"]);
    assert.equal(document.querySelector(".goal-dialog"), null, "no second attach form");

    const glyph = mark.container.querySelector<HTMLButtonElement>(".goal-header-mark");
    assert.ok(glyph, "the header shows the attached goal");
    assert.match(glyph.getAttribute("aria-label") ?? "", /Ship the release/);
    await act(async () => { glyph.click(); });
    assert.deepEqual(opened, ["goals", "goals"]);
  } finally {
    await view.unmount();
    await mark.unmount();
    opened.length = 0;
  }
});

test("without a goal the session button opens the attach form and the header shows nothing", async () => {
  goals.set("s-stopped", goal("Old objective", "stopped"));
  const view = await mount(renderWidget({ sessionId: "s-stopped" }));
  const mark = await mount(headerMark.render({ sessionId: "s-stopped" }) as ReactNode);
  try {
    assert.equal(button(view.container).classList.contains("on"), false);
    assert.equal(mark.container.querySelector(".goal-header-mark"), null);
    await act(async () => { button(view.container).click(); });
    assert.ok(document.querySelector(".goal-dialog textarea"), "the attach form opens");
    assert.ok(document.querySelector(".goal-dialog input[type=number]"), "a session goal keeps its limits");
    assert.deepEqual(opened, []);
  } finally {
    await view.unmount();
    await mark.unmount();
  }
});
