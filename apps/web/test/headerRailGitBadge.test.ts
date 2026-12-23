// The top rail's Source control launcher carries the same change-count badge
// as the right rail's (inbox #34: 44 changed files, no badge on the top rail).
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
  CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let stagedCount = 2;
(globalThis as { fetch?: unknown }).fetch = async (input: string | URL | Request) => {
  const body = String(input).startsWith("/api/git/status")
    ? {
      branch: "main", ahead: 0, behind: 0,
      staged: Array.from({ length: stagedCount }, (_, i) => ({ path: `f${i}.ts`, status: "M" })),
      unstaged: [], untracked: [], conflicted: [], clean: stagedCount === 0, isRepo: true,
    }
    : [];
  return { ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) };
};

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { registerCapability } = await import("../src/capabilities.ts");
const { registerSurface } = await import("../src/surfaces.ts");
const { activateProject, applyProjectUpsert } = await import("../src/store.ts");
const { setUiSettings } = await import("../src/uiPrefs.ts");
const { installBuiltinMiniWidgets } = await import("../src/widgets/builtinMiniWidgets.tsx");
const { CapabilityNav } = await import("../src/components/Header.tsx");

setUiSettings({ shellLayout: "classic" });
applyProjectUpsert({ id: "gb-project", path: "/work/git-badge", name: "Git badge", createdAt: 1 });
activateProject("gb-project");
for (const id of ["git", "hr-files"]) {
  registerCapability({
    id, label: id, plainDescription: "", keywords: [],
    standardTier: "primary", standardRank: id === "git" ? 1 : 2, open: () => {}, available: () => true,
  });
  registerSurface({ id, capabilityId: id, title: id, order: 90, component: () => null });
}
installBuiltinMiniWidgets();

async function mountNav() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(CapabilityNav)); await new Promise((r) => setTimeout(r, 50)); });
  return { container, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

test("the top rail's Source control launcher shows the change count; other launchers never do", async () => {
  stagedCount = 2;
  const nav = await mountNav();
  try {
    const git = nav.container.querySelector<HTMLElement>('[data-pane-launcher="git"]');
    assert.equal(Boolean(git), true, "git launcher is on the top rail");
    assert.equal(git?.querySelectorAll(".strip-badge").length ?? -1, 1);
    assert.equal(git?.querySelector(".strip-badge")?.textContent ?? "", "2");
    assert.match(git?.title ?? "", /\b2\b/);
    const other = nav.container.querySelector<HTMLElement>('[data-pane-launcher="hr-files"]');
    assert.equal(Boolean(other), true, "the other launcher is on the top rail");
    assert.equal(other?.querySelectorAll(".strip-badge").length ?? -1, 0);
  } finally { await nav.unmount(); }
});

test("under 100 the launcher keeps the count pill; 100 and up shows a dot with the exact count on hover", async () => {
  stagedCount = 99;
  const almost = await mountNav();
  try {
    const git = almost.container.querySelector<HTMLElement>('[data-pane-launcher="git"]');
    assert.equal(git?.querySelector(".strip-badge")?.textContent ?? "", "99");
    assert.equal(git?.querySelector(".strip-dot"), null);
    assert.match(git?.title ?? "", /99 changed files/);
  } finally { await almost.unmount(); }

  stagedCount = 100;
  const many = await mountNav();
  try {
    const git = many.container.querySelector<HTMLElement>('[data-pane-launcher="git"]');
    assert.equal(git?.querySelector(".strip-badge"), null, "three digits never enter the clipped count pill");
    assert.equal(git?.querySelectorAll(".strip-dot").length ?? -1, 1);
    assert.equal(git?.querySelector(".strip-dot")?.textContent ?? "", "");
    assert.match(git?.title ?? "", /100 changed files/);
    assert.equal(git?.getAttribute("aria-label"), "git");
  } finally { await many.unmount(); }
});
