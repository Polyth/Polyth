// The one fold of the Settings window (docs/dev/ui.md §4.5 "Folds and advanced
// settings"): closed it renders none of its settings and names them; a press or
// a search hit opens it. A page's professional settings are one such group at
// its end, and "Show advanced" in the settings menu keeps it open everywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost/", width: 1280, height: 900 });
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event, getComputedStyle: dom.getComputedStyle.bind(dom),
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
Object.defineProperty(dom, "matchMedia", { configurable: true, value: globalThis.matchMedia });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { AdvancedSettings, Fold, Row, Section, SettingsTargetContext } = await import("../src/components/settings/parts.tsx");
const { UI_DEFAULTS, getUiSettings, parseUiSettings, setUiSettings } = await import("../src/uiPrefs.ts");
const { tr } = await import("../src/i18n/index.ts");

type Target = { itemId: string } | undefined;

const setting = (id: string) => createElement(Row, { label: id, itemId: id, children: createElement("input", { "aria-label": id }) });

async function mount(content: () => ReturnType<typeof createElement>, target?: Target) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (next: Target) => act(async () => {
    root.render(createElement(SettingsTargetContext.Provider, { value: next }, content()));
  });
  await render(target);
  const toggle = () => host.querySelector<HTMLButtonElement>(".settings-fold-toggle")!;
  return {
    host,
    render,
    toggle,
    open: () => toggle().getAttribute("aria-expanded") === "true",
    has: (id: string) => host.querySelector(`[data-settings-item="${id}"]`) !== null,
    press: () => act(async () => { toggle().click(); }),
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test.after(async () => { await dom.happyDOM.close(); });

test("a closed fold names its settings and renders none of them; a press opens it in place", async () => {
  const view = await mount(() => createElement(Fold, {
    title: "Set each size", labels: ["Menus", "Chat"], items: ["menus", "chat"], children: [setting("menus"), setting("chat")],
  }));
  try {
    assert.equal(view.open(), false);
    assert.equal(view.has("menus"), false);
    assert.equal(view.toggle().hasAttribute("aria-controls"), false, "nothing to point at yet");
    assert.equal(view.host.querySelector(".settings-fold-labels")?.textContent, "Menus · Chat");
    await view.press();
    assert.equal(view.open(), true);
    assert.ok(view.has("menus") && view.has("chat"));
    assert.ok(document.getElementById(view.toggle().getAttribute("aria-controls")!), "the button names the body it opened");
    assert.equal(view.host.querySelector(".settings-fold-labels"), null, "open, the settings say it themselves");
    assert.equal(view.host.querySelector<HTMLElement>(".settings-fold-body")?.dataset.motion, "opening");
    await view.press();
    assert.equal(view.has("menus"), false);
  } finally {
    await view.unmount();
  }
});

test("a fold opens for a target it holds, settled, and again after the person closed it", async () => {
  const view = await mount(() => createElement(Fold, { title: "Group", items: ["inside"], children: setting("inside") }), { itemId: "elsewhere" });
  try {
    assert.equal(view.open(), false, "a target elsewhere leaves it closed");
    await view.render({ itemId: "inside" });
    assert.equal(view.open(), true);
    assert.equal(view.host.querySelector<HTMLElement>(".settings-fold-body")?.dataset.motion, undefined, "the row is found at its final place");
    await view.press();
    assert.equal(view.open(), false);
    const again = { itemId: "inside" };
    await view.render(again);
    assert.equal(view.open(), true, "the same row can be asked for again");
    await view.press();
    await view.render(again);
    assert.equal(view.open(), false, "the same visit does not reopen what the person closed");
  } finally {
    await view.unmount();
  }
});

test("Advanced is closed for everyone until Show advanced keeps it open", async () => {
  setUiSettings({ advancedSettings: false });
  const content = () => createElement(AdvancedSettings, {
    labels: ["Limits"], items: ["limit"], children: createElement(Section, { title: "Limits", children: setting("limit") }),
  });
  const view = await mount(content);
  try {
    assert.equal(view.toggle().closest("h3")?.querySelector(".settings-section-title")?.textContent, tr("settings.advanced.title"));
    assert.equal(view.host.querySelector("section")?.getAttribute("aria-labelledby"), view.host.querySelector(".settings-section-title")?.id);
    assert.equal(view.open(), false);
    await act(async () => { setUiSettings({ advancedSettings: true }); });
    assert.equal(view.open(), true, "the open page follows the switch");
    assert.equal(view.host.querySelector(".settings-fold-body .settings-section-title")?.tagName, "H4", "its sections sit under its own heading");
    // The switch sets how pages open; one page can still be folded by hand.
    await view.press();
    assert.equal(view.open(), false);
    await act(async () => { setUiSettings({ advancedSettings: false }); });
    assert.equal(view.open(), false);
    await view.render({ itemId: "limit" });
    assert.equal(view.open(), true, "search reaches it either way");
  } finally {
    await view.unmount();
    setUiSettings({ ...UI_DEFAULTS });
  }
});

test("the switch is off by default and only a stored true turns it on", () => {
  assert.equal(UI_DEFAULTS.advancedSettings, false);
  assert.equal(parseUiSettings(JSON.stringify({ advancedSettings: true })).advancedSettings, true);
  for (const stored of [{}, { advancedSettings: "yes" }, { advancedSettings: 1 }, { advancedSettings: null }]) {
    assert.equal(parseUiSettings(JSON.stringify(stored)).advancedSettings, false);
  }
  setUiSettings({ advancedSettings: true });
  assert.equal(getUiSettings().advancedSettings, true);
  setUiSettings({ ...UI_DEFAULTS });
});
