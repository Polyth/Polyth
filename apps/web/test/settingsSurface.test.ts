// A settings page outside the Settings window (a package's own page, the
// project settings dialog) marks the row a change was made in, like the
// window does: useSettingsSurface notes interactions inside its selector
// only, and does nothing while inactive (docs/dev/ui.md §4.5).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSettingsSurface } = await import("../src/components/settings/autosaveUi.tsx");
const autosave = await import("../src/settings/autosave.ts");
const tracker = await import("../src/settings/saveTracker.ts");

const doc = dom.document as unknown as Document;
const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });

function Surface({ active }: { active: boolean }) {
  useSettingsSurface(".pkg-surface", active);
  return createElement("div", { className: "pkg-surface" },
    createElement("div", { className: "settings-row", "data-row": "inside" }, createElement("button", { type: "button" }, "Toggle")));
}

async function mount(active: boolean) {
  const host = doc.createElement("div");
  doc.body.append(host);
  const outside = doc.createElement("div");
  outside.className = "settings-row";
  outside.append(doc.createElement("button"));
  doc.body.append(outside);
  const root = createRoot(host);
  await act(async () => root.render(createElement(Surface, { active })));
  return {
    inside: host.querySelector<HTMLElement>('[data-row="inside"]')!,
    outside,
    unmount: async () => { await act(async () => root.unmount()); host.remove(); outside.remove(); },
  };
}

let ids = 0;
async function savedDocument() {
  let revision = 1;
  let value = { on: false };
  const document = autosave.settingsDocument<{ on: boolean }>({
    id: `test.surface.${++ids}`,
    load: async () => ({ value, revision }),
    save: async (next) => { value = next; revision += 1; return { value, revision }; },
  });
  await document.open();
  return document;
}

test.beforeEach(() => {
  autosave.resetSettingsAutosaveForTest();
  tracker.resetSaveTrackerForTest();
});

test("a change made inside the surface marks the row it was made in", async () => {
  const view = await mount(true);
  try {
    const document = await savedDocument();
    await act(async () => { view.inside.querySelector("button")!.click(); });
    document.update({ on: true });
    await pause();
    assert.equal(tracker.getRowMark(view.inside)?.state, "saved");
    assert.equal(tracker.getSaveSummary().state, "saved");
  } finally {
    await view.unmount();
  }
});

test("a click outside the surface, or an inactive surface, marks no row", async () => {
  let view = await mount(true);
  try {
    const document = await savedDocument();
    await act(async () => { view.outside.querySelector("button")!.click(); });
    document.update({ on: true });
    await pause();
    assert.equal(tracker.getRowMark(view.outside), undefined, "outside the selector is not this surface's row");
  } finally {
    await view.unmount();
  }
  tracker.resetSaveTrackerForTest();
  view = await mount(false);
  try {
    const document = await savedDocument();
    await act(async () => { view.inside.querySelector("button")!.click(); });
    document.update({ on: true });
    await pause();
    assert.equal(tracker.getRowMark(view.inside), undefined, "inactive: the Settings window does this itself");
  } finally {
    await view.unmount();
  }
});
