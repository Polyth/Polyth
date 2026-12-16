// Package sections at the top of a project's list (`sidebar.project.leading`
// with `meta.navigatorSection`, e.g. agents): the list options hide them, and
// while the section's capability row is shown under New chat the section
// unfolds from that row instead of repeating in the project's list.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  getComputedStyle: (elt: Element, pseudo?: string | null) =>
    (dom as unknown as { getComputedStyle(el: Element, pseudo?: string | null): CSSStyleDeclaration })
      .getComputedStyle(elt, pseudo),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});
Object.defineProperty(globalThis, "requestAnimationFrame", {
  value: (callback: FrameRequestCallback) => { callback(0); return 0; },
  configurable: true,
});
Object.defineProperty(globalThis, "cancelAnimationFrame", { value: () => {}, configurable: true });
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { fetch?: unknown }).fetch = async () => ({
  ok: true, status: 200, statusText: "OK", json: async () => [], text: async () => "[]",
});

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { setSidebarViewMode } = await import("../src/sidebarPrefs.ts");
const { setSidebarLayout } = await import("../src/sidebarLayout.ts");
const { registerCapability } = await import("../src/capabilities.ts");
const { registerSlot, listSlots } = await import("../src/slots.ts");
const { default: Sidebar } = await import("../src/components/Sidebar.tsx");
const {
  NAVIGATOR_ACTIONS_KEY, NAVIGATOR_SECTIONS_KEY, parseNavigatorSections, writeNavigatorActions,
} = await import("../src/navigatorState.ts");
const { excludedSections, navigatorSectionsOf, topSections } = await import("../src/components/sidebar/navigatorSections.ts");

const MouseEventCtor = (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
const click = (el: Element) => el.dispatchEvent(new MouseEventCtor("click", { bubbles: true }));
const project = (id: string): Project => ({ id, path: `/work/${id}`, name: id, createdAt: 1 });

const opened: string[] = [];
for (const [id, label] of [["schedule", "Agents"], ["planner", "Planner"]] as const) {
  registerCapability({
    id, label, plainDescription: label, keywords: [], standardTier: "more", standardRank: 50,
    open: () => { opened.push(id); }, available: () => true,
  });
}

let sectionHasContent = true;
function Section({ context }: { context: Record<string, unknown> }) {
  const report = context.reportContent as ((value: boolean) => void) | undefined;
  useEffect(() => { report?.(sectionHasContent); });
  if (!sectionHasContent) return null;
  return createElement("span", {
    className: "fixture-section",
    "data-placement": String(context.placement),
    "data-project": String(context.projectId),
    "data-scope": String(context.scope),
    "data-folded": context.folded === true ? "" : undefined,
  }, context.folded === true ? "3" : "rows");
}
registerSlot("sidebar.project.leading", "fixture.agents", (context) => createElement(Section, { context }), 10, {
  navigatorSection: { label: () => "Agents", capability: "schedule", navigatorTop: true },
});
// A section that never said it can list every project is not offered at the top.
registerSlot("sidebar.project.leading", "fixture.notes", () => createElement("span", { className: "fixture-notes" }), 30, {
  navigatorSection: { label: "Notes" },
});
// A leading contribution without the meta is not a section: never moved or offered.
registerSlot("sidebar.project.leading", "fixture.plain", () => createElement("span", { className: "fixture-plain" }), 20);

async function render(): Promise<{ container: HTMLElement; unmount: () => Promise<void> }> {
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [project("alpha"), project("beta")]);
  store.activateProject("alpha");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(Sidebar)); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}
const placements = (container: HTMLElement) => [...container.querySelectorAll<HTMLElement>(".fixture-section")]
  .map((node) => `${node.dataset.placement}${node.dataset.folded !== undefined ? ":folded" : ""}`);

function reset(): void {
  localStorage.removeItem(NAVIGATOR_ACTIONS_KEY);
  localStorage.removeItem(NAVIGATOR_SECTIONS_KEY);
  sectionHasContent = true;
  setSidebarViewMode("rail");
  setSidebarLayout({ collapsed: false });
}

test("stored section choices parse defensively", () => {
  const none = { hidden: [], folded: [], top: [] };
  assert.deepEqual(parseNavigatorSections(null), none);
  assert.deepEqual(parseNavigatorSections("nope"), none);
  assert.deepEqual(parseNavigatorSections("[1]"), none);
  assert.deepEqual(
    parseNavigatorSections('{"hidden":["a","a",3,""],"folded":"x"}'),
    { hidden: ["a"], folded: [], top: [] },
  );
  // Choices stored before the top existed read as "not at the top".
  assert.deepEqual(parseNavigatorSections('{"hidden":[],"folded":["a"]}'), { hidden: [], folded: ["a"], top: [] });
  assert.deepEqual(parseNavigatorSections('{"top":["a",7]}'), { hidden: [], folded: [], top: ["a"] });
});

test("only contributions with meta.navigatorSection are sections; exclusion covers hidden and attached ones", () => {
  const sections = navigatorSectionsOf(listSlots("sidebar.project.leading"));
  assert.deepEqual(sections.map(({ id, label, capability, navigatorTop }) => ({ id, label, capability, navigatorTop })), [
    { id: "fixture.agents", label: "Agents", capability: "schedule", navigatorTop: true },
    { id: "fixture.notes", label: "Notes", capability: undefined, navigatorTop: false },
  ]);
  const state = (patch: Partial<{ hidden: string[]; folded: string[]; top: string[] }>) =>
    ({ hidden: [], folded: [], top: [], ...patch });
  assert.deepEqual(excludedSections(sections, state({}), []), []);
  assert.deepEqual(excludedSections(sections, state({}), ["schedule"]), ["fixture.agents"]);
  assert.deepEqual(excludedSections(sections, state({ hidden: ["fixture.agents"] }), []), ["fixture.agents"]);
  // At the top, a section leaves every project's list; only one that can is lifted.
  assert.deepEqual(excludedSections(sections, state({ top: ["fixture.agents", "fixture.notes"] }), []), ["fixture.agents"]);
  assert.deepEqual(topSections(sections, state({ top: ["fixture.agents", "fixture.notes"] })).map(({ id }) => id), ["fixture.agents"]);
  // Hidden wins over the top.
  assert.deepEqual(topSections(sections, state({ hidden: ["fixture.agents"], top: ["fixture.agents"] })), []);
});

test("with the Agents row shown, the section unfolds from it and leaves the project's list", async () => {
  reset();
  const { container, unmount } = await render();
  try {
    const item = container.querySelector<HTMLElement>(".sidebar-nav-actions > .sidebar-nav-item")!;
    assert.ok(item, "the Agents row owns the section");
    assert.equal(item.querySelector(".sidebar-nav-action")?.getAttribute("data-capability"), "schedule");
    assert.deepEqual(placements(container), ["action"], "drawn once, under the row, not again in the list");
    assert.equal(item.querySelector(".sidebar-nav-section .fixture-section")?.getAttribute("data-project"), "alpha");
    assert.ok(container.querySelector(".session-org .fixture-plain"), "a plain leading contribution stays in the list");

    // Like Team's row, the whole row folds; the chevron only shows which way.
    const row = item.querySelector<HTMLElement>(".sidebar-nav-action")!;
    assert.equal(item.querySelector(".sidebar-nav-disclosure")?.getAttribute("aria-hidden"), "true");
    assert.equal(row.getAttribute("aria-expanded"), "true", "unfolded by default");
    assert.equal(row.getAttribute("aria-controls"), item.querySelector(".sidebar-nav-section")?.id);
    opened.length = 0;
    await act(async () => { click(row); });
    assert.deepEqual(opened, [], "folding does not open the capability");
    assert.deepEqual(placements(container), ["action:folded"], "folded, only the summary, inside the row");
    assert.ok(item.querySelector(".sidebar-nav-action .sidebar-nav-summary .fixture-section"));
    assert.equal(item.querySelector(".sidebar-nav-section"), null);
    assert.equal(row.getAttribute("aria-expanded"), "false");
    assert.deepEqual(JSON.parse(localStorage.getItem(NAVIGATOR_SECTIONS_KEY)!), { hidden: [], folded: ["fixture.agents"], top: [] });
    await act(async () => { click(item.querySelector(".sidebar-nav-action")!); });
    assert.deepEqual(placements(container), ["action"]);
  } finally {
    await unmount();
  }
});

test("a section with nothing to show drops the row's chevron", async () => {
  reset();
  sectionHasContent = false;
  const { container, unmount } = await render();
  try {
    const item = container.querySelector<HTMLElement>(".sidebar-nav-item")!;
    assert.ok(item.hasAttribute("data-empty"));
    assert.equal(item.querySelector(".sidebar-nav-disclosure"), null);
    // Nothing to fold: the row opens the capability instead.
    const row = item.querySelector<HTMLElement>(".sidebar-nav-action")!;
    assert.equal(row.hasAttribute("aria-expanded"), false);
    opened.length = 0;
    await act(async () => { click(row); });
    assert.deepEqual(opened, ["schedule"]);
  } finally {
    await unmount();
    sectionHasContent = true;
  }
});

test("without the Agents row the section sits in the project's list again", async () => {
  reset();
  writeNavigatorActions(["planner"]);
  const { container, unmount } = await render();
  try {
    assert.equal(container.querySelector(".sidebar-nav-item"), null);
    assert.deepEqual(placements(container), ["project"]);
    assert.ok(container.querySelector(".session-org .fixture-section"));
  } finally {
    await unmount();
    reset();
  }
});

test("the list options hide the section everywhere and bring it back", async () => {
  reset();
  const { container, unmount } = await render();
  try {
    const filter = () => container.querySelector<HTMLElement>(".sidebar-filter button")!;
    const entry = () => [...document.querySelectorAll<HTMLElement>('.nav-list-options:not([data-exit-ghost]) [role="switch"]')]
      .find((node) => node.textContent?.trim() === "Agents");
    await act(async () => { click(filter()); });
    assert.ok(entry(), "the section is offered by its own label");
    assert.equal(entry()!.getAttribute("aria-checked"), "true");
    await act(async () => { click(entry()!); });
    assert.deepEqual(placements(container), [], "hidden from the row and from every list");
    assert.equal(container.querySelector(".sidebar-nav-item"), null, "the Agents row is a plain row again");
    assert.deepEqual(JSON.parse(localStorage.getItem(NAVIGATOR_SECTIONS_KEY)!).hidden, ["fixture.agents"]);
    if (!entry()) await act(async () => { click(filter()); });
    await act(async () => { click(entry()!); });
    assert.deepEqual(placements(container), ["action"]);
  } finally {
    await unmount();
    reset();
  }
});

test("at the top, the section lists every project once: under its row, or above the projects without it", async () => {
  reset();
  localStorage.setItem(NAVIGATOR_SECTIONS_KEY, JSON.stringify({ hidden: [], folded: [], top: ["fixture.agents"] }));
  const { container, unmount } = await render();
  try {
    const item = container.querySelector<HTMLElement>(".sidebar-nav-actions > .sidebar-nav-item")!;
    assert.ok(item, "the Agents row still owns it");
    const drawn = [...container.querySelectorAll<HTMLElement>(".fixture-section")];
    assert.deepEqual(drawn.map((node) => [node.dataset.placement, node.dataset.scope, node.dataset.project]),
      [["action", "all", "undefined"]], "once, for every project, with no project id");
    assert.equal(container.querySelector(".sidebar-top-sections"), null, "not again above the projects");
  } finally {
    await unmount();
  }
  writeNavigatorActions(["planner"]);
  const second = await render();
  try {
    const drawn = [...second.container.querySelectorAll<HTMLElement>(".fixture-section")];
    assert.deepEqual(drawn.map((node) => [node.dataset.placement, node.dataset.scope, node.dataset.project]),
      [["navigator", "all", "undefined"]], "above the projects, never in a project's list");
    assert.ok(drawn[0]!.closest(".side-scroll .sidebar-top-sections"));
    assert.equal(second.container.querySelector(".session-org .fixture-section"), null);
  } finally {
    await second.unmount();
    reset();
  }
});

test("the list options offer the top only for a shown section that can be lifted", async () => {
  reset();
  const { container, unmount } = await render();
  try {
    const filter = () => container.querySelector<HTMLElement>(".sidebar-filter button")!;
    const entry = (label: string) => [...document.querySelectorAll<HTMLElement>('.nav-list-options:not([data-exit-ghost]) [role="switch"]')]
      .find((node) => node.textContent?.trim() === label);
    await act(async () => { click(filter()); });
    assert.ok(entry("Notes"), "a plain section is offered to hide");
    assert.equal(entry("Notes from all projects on top"), undefined, "but not at the top");
    const top = entry("Agents from all projects on top")!;
    assert.ok(top, "the liftable section offers the top");
    assert.equal(top.getAttribute("aria-checked"), "false");
    await act(async () => { click(top); });
    assert.deepEqual(JSON.parse(localStorage.getItem(NAVIGATOR_SECTIONS_KEY)!).top, ["fixture.agents"]);
    if (!entry("Agents")) await act(async () => { click(filter()); });
    await act(async () => { click(entry("Agents")!); });
    assert.equal(entry("Agents from all projects on top"), undefined, "a hidden section has no top to offer");
  } finally {
    await unmount();
    reset();
  }
});
