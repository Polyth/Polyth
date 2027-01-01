import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window();
let mobileViewport = false;
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (media: string) => ({
    matches: mobileViewport,
    media,
    addEventListener() {},
    removeEventListener() {},
  }),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const {
  activateProject,
  applyProjectAdded,
  applyProjectRemoved,
  openSettingsPage,
  setModels,
  setOverlay,
} = await import("../src/store.ts");
const { registerSlot } = await import("../src/slots.ts");
const { registerSettingsItems } = await import("../src/settings/registry.ts");
const { default: SettingsView } = await import("../src/components/SettingsView.tsx");
const { ProjectsPage } = await import("../src/components/settings/pages.tsx");
const { useSettingsSubpage } = await import("../src/components/settings/subpage.tsx");

function HarnessPage({ settingsTarget }: { settingsTarget?: { itemId?: string; sectionId?: string } }) {
  return createElement("div", { "data-settings-target": true }, `${settingsTarget?.itemId ?? ""}/${settingsTarget?.sectionId ?? ""}`);
}

test("settings aliases redirect to the canonical page and mounted navigation updates targets", async () => {
  const offHarness = registerSlot(
    "settings.pages",
    "test.harnesses",
    (props) => createElement(HarnessPage, { settingsTarget: props.settingsTarget as { itemId?: string; sectionId?: string } | undefined }),
    10,
    { pageId: "harnesses", label: "Harnesses", group: "Engineering" },
  );
  const offAlias = registerSlot(
    "settings.pages",
    "test.opencode",
    () => null,
    11,
    {
      pageId: "opencode",
      label: "OpenCode",
      group: "Engineering",
      nav: false,
      redirect: { pageId: "harnesses", target: { itemId: "opencode", sectionId: "providers-models" } },
    },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    openSettingsPage("opencode");
    await act(async () => { root.render(createElement(SettingsView)); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(container.querySelector(".settings-page-harnesses") !== null, true);
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "opencode/providers-models");

    await act(async () => {
      openSettingsPage("harnesses", { itemId: "opencode", sectionId: "runtime" });
    });
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "opencode/runtime");
    await act(async () => {
      openSettingsPage("harnesses", { itemId: "opencode", sectionId: "roles" });
    });
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "opencode/roles");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offAlias();
    offHarness();
    setOverlay(null);
  }
});

test("a legacy settings route redirects to its target and stays out of navigation", async () => {
  const offGit = registerSlot(
    "settings.pages",
    "test.source-control",
    () => createElement("div", { "data-source-control-settings": true }, "Source Control"),
    10,
    { pageId: "git", label: "Source Control", group: "Engineering" },
  );
  const offLegacy = registerSlot(
    "settings.pages",
    "test.legacy-route",
    () => createElement("div", { "data-legacy-route-settings": true }, "Legacy Route"),
    11,
    {
      pageId: "legacy-route",
      label: "Legacy Route",
      group: "Workspace",
      nav: false,
      redirect: { pageId: "git" },
    },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    openSettingsPage("legacy-route");
    await act(async () => { root.render(createElement(SettingsView)); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(container.querySelector(".settings-page-git") !== null, true);
    assert.ok(container.querySelector("[data-source-control-settings]"));
    assert.equal(container.querySelector("[data-legacy-route-settings]"), null);
    assert.equal(
      [...container.querySelectorAll(".settings-nav-item")].some((button) => (button.textContent ?? "").includes("Legacy Route")),
      false,
    );
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offLegacy();
    offGit();
    setOverlay(null);
  }
});

test("a search hit whose row sits behind the page's own tab is handed to the page as its target", async () => {
  // The page renders only the row of its current tab: "visible" now, "hidden"
  // once its target names it, like a tabbed package page.
  function TabbedPage({ settingsTarget }: { settingsTarget?: { itemId?: string } }) {
    const item = settingsTarget?.itemId === "tabbed.hidden" ? "tabbed.hidden" : "tabbed.visible";
    return createElement("div", { "data-settings-item": item, "data-settings-target": true }, settingsTarget?.itemId ?? "");
  }
  const offPage = registerSlot(
    "settings.pages",
    "test.tabbed",
    (props) => createElement(TabbedPage, { settingsTarget: props.settingsTarget as { itemId?: string } | undefined }),
    10,
    { pageId: "tabbed", label: "Tabbed", group: "Engineering" },
  );
  const offItems = registerSettingsItems([
    { id: "tabbed.visible", pageId: "tabbed", label: "Visible row", focusTarget: "tabbed.visible" },
    { id: "tabbed.hidden", pageId: "tabbed", label: "Hidden row", focusTarget: "tabbed.hidden" },
  ]);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const search = async (query: string) => {
    const input = container.querySelector<HTMLInputElement>(".settings-nav-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")?.set?.call(input, query);
      input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    });
    const hit = [...container.querySelectorAll<HTMLButtonElement>(".settings-result-item")]
      .find((button) => button.textContent?.includes(query));
    assert.ok(hit, `"${query}" is a search hit`);
    await act(async () => { hit.click(); });
    for (let index = 0; index < 4; index++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
  };
  try {
    openSettingsPage("tabbed");
    await act(async () => { root.render(createElement(SettingsView)); });
    await act(async () => { await Promise.resolve(); });
    await search("Visible row");
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "", "a rendered row needs no target");
    await search("Hidden row");
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "tabbed.hidden", "the page learns which row to reveal");
    assert.ok(container.querySelector('[data-settings-item="tabbed.hidden"]'));
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offItems();
    offPage();
    setOverlay(null);
  }
});

test("nested settings deep links open the page stage on mobile", async () => {
  mobileViewport = true;
  const offHarness = registerSlot(
    "settings.pages",
    "test.mobile-harnesses",
    (props) => createElement(HarnessPage, { settingsTarget: props.settingsTarget as { itemId?: string; sectionId?: string } | undefined }),
    10,
    { pageId: "harnesses", label: "Harnesses", group: "Engineering" },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    openSettingsPage("harnesses/opencode/roles");
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.equal(container.querySelector(".settings-mobile-page") !== null, true);
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "opencode/roles");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offHarness();
    setOverlay(null);
    mobileViewport = false;
  }
});

test("navigation requests before mount preserve the latest target", async () => {
  const offHarness = registerSlot(
    "settings.pages",
    "test.pre-mount-harnesses",
    (props) => createElement(HarnessPage, { settingsTarget: props.settingsTarget as { itemId?: string; sectionId?: string } | undefined }),
    10,
    { pageId: "harnesses", label: "Harnesses", group: "Engineering" },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    openSettingsPage("harnesses", { itemId: "opencode", sectionId: "providers-models" });
    openSettingsPage("harnesses", { itemId: "opencode", sectionId: "runtime" });
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "opencode/runtime");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offHarness();
    setOverlay(null);
  }
});

test("a plain open resumes the last settings page and phone stage, deep links still win", async () => {
  const offHarness = registerSlot(
    "settings.pages",
    "test.resume-harnesses",
    (props) => createElement(HarnessPage, { settingsTarget: props.settingsTarget as { itemId?: string; sectionId?: string } | undefined }),
    10,
    { pageId: "harnesses", label: "Harnesses", group: "Engineering" },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  const reopen = async (route?: string) => {
    await act(async () => { root.unmount(); });
    if (route) openSettingsPage(route);
    root = createRoot(container);
    await act(async () => { root.render(createElement(SettingsView)); });
  };
  try {
    localStorage.clear();
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.ok(container.querySelector(".settings-page-general"), "first open lands on General");

    const harnessButton = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav-item")]
      .find((button) => (button.textContent ?? "").includes("Harnesses"));
    assert.ok(harnessButton);
    await act(async () => { harnessButton.click(); });
    await reopen();
    assert.ok(container.querySelector(".settings-page-harnesses"), "reopen resumes the last page");
    assert.equal(container.querySelector("[data-settings-target]")?.textContent, "/", "no stale item target");

    await reopen("about");
    assert.ok(container.querySelector(".settings-page-about"), "an explicit route wins over the remembered page");

    mobileViewport = true;
    await reopen("harnesses");
    assert.ok(container.querySelector(".settings-mobile-page"));
    await reopen();
    assert.ok(container.querySelector(".settings-page-harnesses.settings-mobile-page"), "phone reopens the page closed from its page stage");
    await act(async () => { container.querySelector<HTMLButtonElement>(".settings-mobile-back")?.click(); });
    await reopen();
    assert.ok(container.querySelector(".settings-page-harnesses.settings-mobile-nav"), "phone reopens the nav list it was closed from");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offHarness();
    setOverlay(null);
    mobileViewport = false;
    localStorage.clear();
  }
});

test("Projects settings keeps one focused project with compact selection and inline appearance", async () => {
  const alpha = { id: "project-alpha", name: "Alpha", path: "/work/alpha", createdAt: 1, defaults: undefined };
  const beta = { id: "project-beta", name: "Beta", path: "/work/beta", createdAt: 2, defaults: undefined };
  const originalHarnessSnapshots = api.harnessSnapshots;
  const originalPatchProject = api.patchProject;
  const patches: Array<{ id: string; patch: Parameters<typeof api.patchProject>[1] }> = [];
  api.harnessSnapshots = async () => [];
  api.patchProject = async (id, patch) => {
    patches.push({ id, patch });
    const project = id === alpha.id ? alpha : beta;
    return { ...project, defaults: { ...(project.defaults ?? {}), ...(patch.defaults ?? {}) } };
  };
  setModels([{ providerID: "test", modelID: "model", name: "Test Model", connected: true }]);
  applyProjectAdded(alpha);
  applyProjectAdded(beta);
  activateProject(alpha.id);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(ProjectsPage)); });
    await act(async () => { await Promise.resolve(); });

    // The redesign dropped the per-project card; one path line = one focused project.
    assert.equal(container.querySelectorAll(".projects-settings-path").length, 1);
    const projectTrigger = container.querySelector<HTMLButtonElement>(".project-selector .picker-chip");
    assert.ok(projectTrigger, "the projects page uses the shared project picker");
    assert.match(projectTrigger.textContent ?? "", /Alpha/);
    const modelRow = container.querySelector('[data-settings-item="projects.defaultModel"]');
    const harnessRow = container.querySelector('[data-settings-item="projects.executionHarness"]');
    assert.ok(modelRow);
    assert.ok(harnessRow);

    const harnessTrigger = harnessRow.querySelector<HTMLButtonElement>("button");
    assert.ok(harnessTrigger);
    await act(async () => { harnessTrigger.click(); });
    const autoOption = Array.from(document.querySelectorAll<HTMLElement>(".picker-item"))
      .find((item) => item.textContent?.includes("Auto"));
    assert.ok(autoOption);
    await act(async () => {
      autoOption.click();
      await Promise.resolve();
    });
    assert.deepEqual(patches[0], {
      id: alpha.id,
      patch: { defaults: { harness: { mode: "auto" } } },
    });

    const modelTrigger = modelRow.querySelector<HTMLButtonElement>(".project-default-model-picker");
    assert.ok(modelTrigger);
    await act(async () => { modelTrigger.click(); });
    const modelOption = Array.from(document.querySelectorAll<HTMLElement>(".model-picker-row"))
      .find((item) => item.textContent?.includes("Test Model"));
    assert.ok(modelOption);
    await act(async () => {
      modelOption.click();
      await Promise.resolve();
    });
    assert.deepEqual(patches[1], {
      id: alpha.id,
      patch: { defaults: { rememberModelSelection: true, model: { providerID: "test", modelID: "model" } } },
    });

    await act(async () => { projectTrigger.click(); });
    const betaOption = Array.from(document.querySelectorAll<HTMLElement>(".picker-item"))
      .find((item) => item.textContent?.includes("Beta"));
    assert.ok(betaOption, "the picker lists every project");
    await act(async () => {
      betaOption.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    assert.match(container.querySelector(".projects-settings-path")?.textContent ?? "", /\/work\/beta/);
    assert.equal(document.activeElement, projectTrigger, "closing the picker restores trigger focus");
    assert.equal(container.querySelector(".project-selector-kicker"), null);

    const inlineAppearance = container.querySelector<HTMLElement>(".project-appearance-inline");
    assert.ok(inlineAppearance);
    assert.ok(inlineAppearance.querySelector(".project-icon-options"));
    // Settings saves appearance as it changes: no Save/Discard bar.
    assert.equal(inlineAppearance.querySelector(".settings-save-bar"), null);
    // A row's save mark is drawn from an attribute, never an extra child: a
    // lone switch stays :only-child, which keeps it beside its label on a phone.
    assert.ok(container.querySelector(".set-row-control > .switch:only-child"), "a switch row keeps its switch as the only child");
    assert.equal(container.querySelector(".project-appearance-dialog"), null);
    assert.equal(
      inlineAppearance.querySelector<HTMLInputElement>('[aria-label="Project title"]')?.value,
      "Beta",
      "switching projects resets the inline appearance draft",
    );
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    applyProjectRemoved(beta.id);
    applyProjectRemoved(alpha.id);
    activateProject(null);
    setModels([]);
    api.harnessSnapshots = originalHarnessSnapshots;
    api.patchProject = originalPatchProject;
  }
});

test("phone Settings knows the edge it came from and moves its stages as a stack", async () => {
  const { presentSettingsFrom, stepSettingsBack } = await import("../src/settingsPresentation.ts");
  // Phone width, motion on (so the stage exit is observable before it ends).
  const previousMatchMedia = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ matches: media.includes("max-width: 700px"), media, addEventListener() {}, removeEventListener() {} }),
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root = createRoot(container);
  const shell = () => container.querySelector<HTMLElement>(".settings-shell")!;
  try {
    localStorage.clear();
    presentSettingsFrom("start");
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.equal(shell().getAttribute("data-origin"), "start", "opened from the Navigator: it takes the Navigator's side");
    assert.equal(shell().getAttribute("data-stage-motion"), "rest");
    assert.ok(container.querySelector(".settings-mobile-nav"));

    const general = [...container.querySelectorAll<HTMLButtonElement>(".settings-nav-item")]
      .find((button) => (button.textContent ?? "").includes("Appearance"));
    assert.ok(general);
    await act(async () => { general.click(); });
    assert.ok(container.querySelector(".settings-mobile-page"));
    assert.equal(shell().getAttribute("data-stage-motion"), "push", "a page is pushed over the list");
    assert.ok(container.querySelector(".settings-shell > .settings-nav"), "the list stays mounted beneath it");

    // Android Back steps the page back to the list first.
    await act(async () => { assert.equal(stepSettingsBack(), true); });
    assert.ok(container.querySelector(".settings-mobile-nav"));
    assert.equal(shell().getAttribute("data-stage-motion"), "pop", "the page leaves over the list");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    assert.equal(shell().getAttribute("data-stage-motion"), "rest", "…and is gone once its exit has run");
    assert.equal(stepSettingsBack(), false, "on the list, Back closes Settings");

    await act(async () => { root.unmount(); });
    root = createRoot(container);
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.equal(shell().getAttribute("data-origin"), "end", "the origin is read once: other openings are pushed from the end");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    Object.defineProperty(window, "matchMedia", { configurable: true, value: previousMatchMedia });
    setOverlay(null);
    localStorage.clear();
  }
});

test("a swipe on a page's own sub-view goes back to that page first, then to the list", async () => {
  const previousMatchMedia = window.matchMedia;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ matches: media.includes("max-width: 700px"), media, addEventListener() {}, removeEventListener() {} }),
  });
  function ServersPage() {
    const [open, setOpen] = useState(true);
    useSettingsSubpage(open ? { title: "One server", backLabel: "Servers", onBack: () => setOpen(false) } : null);
    return createElement("p", { "data-servers": open ? "one" : "all" });
  }
  const offPage = registerSlot("settings.pages", "test.servers", () => createElement(ServersPage), 10, { pageId: "servers", label: "Servers", group: "Engineering" });
  let stamp = 1000;
  const touch = (type: string, x?: number) => {
    const event = new dom.Event(type, { bubbles: true, cancelable: true });
    const at = { identifier: 1, clientX: x ?? 0, clientY: 300 };
    Object.defineProperty(event, "touches", { value: x === undefined ? [] : [at] });
    Object.defineProperty(event, "changedTouches", { value: [at] });
    Object.defineProperty(event, "timeStamp", { value: (stamp += 16) });
    container.querySelector("[data-servers]")!.dispatchEvent(event as unknown as Event);
  };
  const swipe = (to: number) => act(async () => {
    touch("touchstart", 200);
    for (let x = 200; x <= to; x += 50) touch("touchmove", x);
    touch("touchend");
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const body = () => container.querySelector<HTMLElement>(".settings-pane-body")!;
  // happy-dom leaves a cancelled animation's promise unhandled, which a browser does not.
  const springs = new Set<object>();
  const animate = (_frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    const spring = Object.assign(new dom.EventTarget(), {
      id: timing.id, effect: { target: body() }, ready: Promise.resolve(), startTime: 0, currentTime: 0,
      cancel() { springs.delete(spring); },
    });
    if (timing.id) springs.add(spring);
    return spring;
  };
  try {
    openSettingsPage("servers", { itemId: "one" });
    await act(async () => { root.render(createElement(SettingsView)); });
    assert.equal(container.querySelector(".settings-mobile-title")?.textContent, "One server");
    for (const layer of [body(), container.querySelector(".settings-pane")!]) {
      Object.defineProperty(layer, "animate", { configurable: true, value: animate });
      Object.defineProperty(layer, "getAnimations", { configurable: true, value: () => [...springs] });
    }

    await swipe(900);
    assert.equal(container.querySelector(".settings-mobile-title")?.textContent, "Servers");
    assert.ok(container.querySelector('.settings-mobile-page [data-servers="all"]'), "the page itself, not the Settings list");
    assert.equal(body().style.transform, "", "the page that took its place is at rest");
    assert.equal(body().hasAttribute("data-swipe-handoff"), false);
    assert.equal(springs.size, 0, "no spring holds it where the swipe sent the sub-view");

    await swipe(900);
    assert.ok(container.querySelector(".settings-mobile-nav"), "the next swipe leaves the page");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offPage();
    Object.defineProperty(window, "matchMedia", { configurable: true, value: previousMatchMedia });
    setOverlay(null);
    localStorage.clear();
  }
});

test("the Appearance page mirror layout toggle writes mirrorLayout", async () => {
  const { AppearancePage } = await import("../src/components/settings/pages.tsx");
  const { getUiSettings, setUiSettings } = await import("../src/uiPrefs.ts");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  setUiSettings({ mirrorLayout: false });
  try {
    await act(async () => { root.render(createElement(AppearancePage)); });
    for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const row = container.querySelector('[data-settings-item="appearance.mirrorLayout"]') as HTMLElement | null;
    assert.ok(row !== null, "the mirrorLayout row is rendered in Appearance");
    const toggle = row?.querySelector('button[role="switch"]') as HTMLButtonElement | null;
    assert.ok(toggle !== null, "the toggle button exists");
    assert.equal(toggle?.getAttribute("aria-checked"), "false");
    assert.equal(getUiSettings().mirrorLayout, false);

    await act(async () => { toggle?.click(); });
    assert.equal(getUiSettings().mirrorLayout, true, "clicking the toggle writes mirrorLayout = true");
    assert.equal(toggle?.getAttribute("aria-checked"), "true");

    await act(async () => { toggle?.click(); });
    assert.equal(getUiSettings().mirrorLayout, false, "clicking again writes mirrorLayout = false");
    assert.equal(toggle?.getAttribute("aria-checked"), "false");
  } finally {
    setUiSettings({ mirrorLayout: false });
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("package pages list under the Packages tab, and a pin brings one into Main", async () => {
  // A managed package's page: it can never claim Main (settings/navTabs.ts).
  const offPage = registerSlot(
    "settings.pages",
    "test.plugin-page",
    () => createElement("div", { "data-plugin-page": true }, "Plugin page"),
    10,
    { pageId: "plugin-page", label: "Plugin Page", group: "Code", pluginId: "third.party" },
  );
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  const tabs = () => [...container.querySelectorAll<HTMLElement>(".settings-nav-tabs [role=tab]")];
  const selectedTab = () => tabs().findIndex((tab) => tab.getAttribute("aria-selected") === "true");
  const rows = () => [...container.querySelectorAll<HTMLElement>(".settings-nav-item")];
  const row = (label: string) => rows().find((item) => item.querySelector(".settings-nav-label")?.textContent === label);
  const click = async (element: HTMLElement | undefined | null) => {
    assert.ok(element, "the control exists");
    await act(async () => { element.click(); });
    await flush();
  };
  try {
    openSettingsPage("general");
    await act(async () => { root.render(createElement(SettingsView)); });
    await flush();
    await flush();

    // Main is in front and does not list the package's page.
    assert.equal(tabs().length, 2);
    assert.equal(selectedTab(), 0);
    assert.equal(row("Plugin Page"), undefined);
    const mainRows = rows().length;
    assert.ok(mainRows > 0);

    // Packages opens on the package library and lists the page.
    await click(tabs()[1]);
    assert.equal(selectedTab(), 1);
    assert.ok(container.querySelector(".settings-page-packages"));
    assert.ok(row("Plugin Page"));
    assert.equal(container.querySelector(".settings-head-pin"), null, "the library itself cannot be pinned");

    // The package page carries the pin; pinning lists it in Main as well.
    await click(row("Plugin Page"));
    assert.ok(container.querySelector(".settings-page-plugin-page"));
    assert.equal(selectedTab(), 1);
    await click(container.querySelector<HTMLElement>(".settings-head-pin"));
    assert.equal(container.querySelector(".settings-head-pin")?.getAttribute("aria-pressed"), "true");
    assert.equal(selectedTab(), 1, "pinning does not move the list the page was opened from");

    await click(tabs()[0]);
    assert.equal(selectedTab(), 0);
    assert.ok(container.querySelector(".settings-page-general"), "Main reopens the page last seen there");
    assert.ok(row("Plugin Page"));
    assert.equal(rows().length, mainRows + 1);

    // Opened from Main it stays in Main; unpinning sends the nav to where it lives.
    await click(row("Plugin Page"));
    assert.ok(container.querySelector(".settings-page-plugin-page"));
    assert.equal(selectedTab(), 0);
    await click(container.querySelector<HTMLElement>(".settings-head-pin"));
    assert.equal(selectedTab(), 1);

    // A deep link brings its page's own tab forward.
    await act(async () => { openSettingsPage("general"); });
    await flush();
    assert.equal(selectedTab(), 0);
    assert.equal(row("Plugin Page"), undefined);
    await act(async () => { openSettingsPage("plugin-page"); });
    await flush();
    assert.equal(selectedTab(), 1);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offPage();
    setOverlay(null);
    for (let index = localStorage.length - 1; index >= 0; index--) {
      const key = localStorage.key(index);
      if (key?.includes("polyth.settings.pinnedPages")) localStorage.removeItem(key);
    }
  }
});

test("pages of a combined host row list as its sub-rows, never as a second tab strip", async () => {
  const offMcp = registerSlot("settings.pages", "test.mcp", () => createElement("div", { "data-member": "mcp" }), 30,
    { pageId: "mcp", label: "MCP", group: "Agents", order: 30, partOf: "tools" });
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const flush = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
  const labels = (selector = ".settings-nav-item") =>
    [...container.querySelectorAll(`${selector} .settings-nav-label`)].map((node) => node.textContent);
  const parent = () => container.querySelector<HTMLElement>(".settings-nav-parent");
  const row = (label: string) => [...container.querySelectorAll<HTMLElement>(".settings-nav-item")]
    .find((item) => item.querySelector(".settings-nav-label")?.textContent === label);
  const click = async (element: HTMLElement | undefined | null) => {
    assert.ok(element, "the control exists");
    await act(async () => { element.click(); });
    await flush();
  };
  let offSkills = () => {};
  try {
    openSettingsPage("mcp");
    await act(async () => { root.render(createElement(SettingsView)); });
    await flush();
    await flush();

    // Alone, the page is an ordinary one: its own row, no parent row.
    assert.ok(container.querySelector(".settings-page-mcp"));
    assert.equal(labels().includes("MCP"), true);
    assert.equal(parent(), null);
    const rowsAlone = labels().length;

    // A second page makes the combined row; it is open because its page is on screen.
    await act(async () => {
      offSkills = registerSlot("settings.pages", "test.skills", () => createElement("div", { "data-member": "skills" }), 40,
        { pageId: "skills", label: "Skills", group: "Agents", order: 40, partOf: "tools" });
    });
    await flush();
    assert.equal(parent()?.getAttribute("aria-expanded"), "true");
    assert.deepEqual(labels(".settings-nav-child"), ["MCP", "Skills"]);
    assert.equal(labels().length, rowsAlone + 2);
    assert.deepEqual(labels(".settings-nav-item.active"), ["MCP"]);
    // The page keeps its own title, and nothing adds a tab strip to the pane.
    assert.equal(container.querySelector(".settings-pane-title")?.textContent?.trim(), "MCP");
    assert.equal(container.querySelector(".settings-pane [role=tablist]"), null);

    await click(row("Skills"));
    assert.ok(container.querySelector(".settings-page-skills"));
    assert.ok(container.querySelector("[data-member=skills]"));

    // Leaving closes the row; the row itself reopens the page last seen under it.
    await act(async () => { openSettingsPage("general"); });
    await flush();
    assert.equal(parent()?.getAttribute("aria-expanded"), "false");
    assert.deepEqual(labels(".settings-nav-child"), []);
    assert.equal(labels().length, rowsAlone);
    await click(parent());
    assert.ok(container.querySelector(".settings-page-skills"));
    assert.deepEqual(labels(".settings-nav-item.active"), ["Skills"]);
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    offSkills();
    offMcp();
    setOverlay(null);
  }
});

test("Show advanced sits at the foot of the menu and opens every page's Advanced group", async () => {
  const { getUiSettings, setUiSettings, UI_DEFAULTS } = await import("../src/uiPrefs.ts");
  const { tr } = await import("../src/i18n/index.ts");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const advanced = () => [...container.querySelectorAll(".settings-fold.is-section")]
    .find((node) => node.querySelector(".settings-section-title")?.textContent === tr("settings.advanced.title"))
    ?.querySelector<HTMLButtonElement>(".settings-fold-toggle")?.getAttribute("aria-expanded");
  try {
    openSettingsPage("behavior");
    await act(async () => { root.render(createElement(SettingsView)); });
    await settle();
    assert.equal(advanced(), "false");
    const toggle = container.querySelector<HTMLButtonElement>(`.settings-nav [role="switch"][aria-label="${tr("settings.advanced.show")}"]`);
    assert.equal(toggle?.getAttribute("aria-checked"), "false");
    await act(async () => { toggle!.click(); });
    assert.equal(getUiSettings().advancedSettings, true);
    assert.equal(advanced(), "true", "the open page follows at once");
    await act(async () => { openSettingsPage("sessions"); });
    await settle();
    assert.equal(advanced(), "true", "and so does the next one");
    await act(async () => { setUiSettings({ advancedSettings: false }); openSettingsPage("behavior"); });
    await settle();
    assert.equal(advanced(), "false");
    // A search hit or deep link opens the group of its own page without the switch.
    await act(async () => { openSettingsPage("behavior", { itemId: "behavior.favoriteSubagents" }); });
    await settle();
    assert.equal(advanced(), "true");
    assert.ok(container.querySelector('[data-settings-item="behavior.favoriteSubagents"]'));
    assert.equal(getUiSettings().advancedSettings, false, "opening one group is not a preference");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    setUiSettings({ ...UI_DEFAULTS });
    setOverlay(null);
  }
});

test("the desktop menu brings the row of the open page into view, a phone keeps its list where it was", async () => {
  const proto = window.HTMLElement.prototype;
  const original = proto.scrollIntoView;
  const shown: string[] = [];
  proto.scrollIntoView = function (this: HTMLElement, options?: boolean | ScrollIntoViewOptions) {
    if (!this.matches(".settings-nav-item")) return;
    assert.deepEqual(options, { block: "nearest" }, "a row that is in view does not move the list");
    shown.push(this.querySelector(".settings-nav-label")?.textContent ?? "");
  };
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const open = async (visit: () => Promise<void>) => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      openSettingsPage("general");
      await act(async () => { root.render(createElement(SettingsView)); });
      await settle();
      shown.length = 0;
      await visit();
      await settle();
      return container.querySelector(".settings-nav-item[aria-current] .settings-nav-label")?.textContent;
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      setOverlay(null);
    }
  };
  try {
    // A link from elsewhere in the app, not a click on the row.
    const current = await open(() => act(async () => { openSettingsPage("about"); }));
    assert.ok(current);
    assert.deepEqual(shown, [current]);
    mobileViewport = true;
    await open(() => act(async () => { openSettingsPage("about"); }));
    assert.deepEqual(shown, []);
  } finally {
    mobileViewport = false;
    proto.scrollIntoView = original;
  }
});
