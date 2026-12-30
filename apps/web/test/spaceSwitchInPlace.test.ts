// Opening another Space's project from the navigator, mounted for real
// (happy-dom): the app moves into that Space in place (spaces.ts
// `switchSpace` → init.ts `enterSpaceInPlace`). Nothing reloads, and the
// navigator does not change: the same projects stand in the same order under
// the same headings in the tree, the rail and the phone list; only the open
// project moves. Coming back is the same in reverse.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionProjection, SpacesStateDto, SpaceSummaryDto } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
  history: dom.history,
  CustomEvent: (dom as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent,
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
let shellWidth = 1400;
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    get matches() {
      if (query.includes("960px")) return shellWidth <= 960;
      if (query.includes("480px")) return shellWidth <= 480;
      return false;
    },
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

// A page load is the failure this file guards against.
const loads: string[] = [];
Object.defineProperty(dom.location, "assign", { configurable: true, value: (url: string) => { loads.push(url); } });

const now = Date.now();
const space = (id: string, name: string): SpaceSummaryDto => ({
  id, name, slug: id, createdAt: 1, updatedAt: 1, isDefault: id === "spc_home", role: "owner", memberCount: 1,
});
const SPACES = [space("spc_home", "Home"), space("spc_work", "Work")];
const project = (id: string, spaceId: string): Project => ({ id, name: id, path: `/work/${id}`, spaceId, createdAt: 1 } as Project);
const PROJECTS: Record<string, Project[]> = {
  spc_home: [project("beta", "spc_home"), project("alpha", "spc_home")],
  spc_work: [project("gamma", "spc_work"), project("delta", "spc_work")],
};
const chat = (id: string, projectId: string, ago: number): SessionProjection =>
  ({ id, projectId, title: `${id} chat`, status: "idle", createdAt: now - ago, updatedAt: now - ago, lastTurnAt: now - ago });
// Under the "recent" sort Work lists gamma (a chat a minute ago) before delta
// (two hours ago), though delta comes first by name: opening delta loads only
// its chats, and the list must not reorder because of that.
const CHATS: SessionProjection[] = [chat("a1", "alpha", 0), chat("g1", "gamma", 60_000), chat("d1", "delta", 7_200_000)];
// The Space the server would resolve with no header: the activation's cookie.
let serverSpace = "spc_home";
const answer = (activeSpaceId: string): SpacesStateDto => ({
  user: { id: "usr_owner", name: "Owner", createdAt: 1 },
  spaces: SPACES,
  activeSpaceId,
  deployment: "local-trusted",
  canCreate: true,
});

(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: RequestInit) => {
  const u = new URL(String(url), "http://localhost:3000");
  const method = init?.method ?? "GET";
  const named = new Headers(init?.headers).get("x-polyth-space");
  const activation = u.pathname.match(/^\/api\/spaces\/([^/]+)\/activate$/);
  let body: unknown = [];
  if (activation && method === "POST") {
    serverSpace = decodeURIComponent(activation[1]!);
    body = answer(serverSpace);
  } else if (u.pathname === "/api/spaces") {
    body = answer(serverSpace);
  } else if (u.pathname === "/api/projects") {
    body = PROJECTS[named ?? serverSpace] ?? [];
  } else if (u.pathname === "/api/sessions/summaries") {
    const projectId = u.searchParams.get("projectId");
    const own = new Set((PROJECTS[named ?? serverSpace] ?? []).map((p) => p.id));
    body = { sessions: CHATS.filter((chat) => own.has(chat.projectId) && (!projectId || chat.projectId === projectId)), revision: 0, complete: true };
  } else if (u.pathname === "/api/worktrees") {
    body = [{ path: `/work/${u.searchParams.get("projectId")}`, branch: "master", head: "a", isMain: true }];
  } else if (u.pathname === "/api/prompt-history") {
    body = { entries: [] };
  }
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { setProjectSortMode, setSidebarViewMode } = await import("../src/sidebarPrefs.ts");
const { getSpacesState, installInPlaceSpaceSwitch, __setSpacesStateForTest } = await import("../src/spaces.ts");
const { refreshSpaceZones } = await import("../src/spaceZones.ts");
const { enterSpaceInPlace } = await import("../src/init.ts");
const { default: Sidebar } = await import("../src/components/Sidebar.tsx");
const { default: MobileNavigator } = await import("../src/components/mobile/MobileNavigator.tsx");
const { startEarlyReads } = await import("@polyth/contracts/early-reads");
const { registerPage } = await import("../src/pages.ts");
const { registerProjectTemplate } = await import("../src/projectTemplates.ts");
const { getExpandedProjects, setExpandedProjects } = await import("../src/expandedProjects.ts");

const MouseEventCtor = (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
const settle = (ms = 30) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

installInPlaceSpaceSwitch(enterSpaceInPlace);

async function boot(): Promise<() => Promise<void>> {
  serverSpace = "spc_home";
  // Open projects are one shared, remembered set: each case starts with none.
  localStorage.removeItem("polyth.sidebar.expandedProjects");
  loads.length = 0;
  __setSpacesStateForTest({ status: "ready", spaces: SPACES, joined: [], activeSpaceId: "spc_home", switching: false, canCreate: true });
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, PROJECTS.spc_home!);
  store.activateProject("alpha");
  store.setSessions("alpha", CHATS.filter((row) => row.projectId === "alpha"));
  setProjectSortMode("recent");
  store.setSidebarOpen(true);
  await refreshSpaceZones(true);
  const container = document.createElement("div");
  container.className = "app";
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(shellWidth <= 480 ? MobileNavigator : Sidebar)); });
  await settle();
  return async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  };
}

/** The navigator as a person reads it: headings and project rows in order. */
function treeReading(): string[] {
  return [...document.querySelectorAll(".space-zone-head, .project-tree-node[data-project-id], .mobile-nav-project[data-project-id]")]
    .map((el) => (el.classList.contains("space-zone-head") ? `# ${el.querySelector(".server-zone-name")?.textContent?.trim()}` : (el as HTMLElement).dataset.projectId!));
}

/** The project rail's tiles and Space marks, top to bottom. */
function railReading(): string[] {
  return [...document.querySelectorAll(".sidebar-project-rail-list .space-zone-rail-mark, .sidebar-project-rail-list button.sidebar-project-rail-item")]
    .map((el) => (el.classList.contains("space-zone-rail-mark")
      ? "#"
      : (el as HTMLElement).dataset.projectId ?? (el as HTMLElement).dataset.sessionDropProject ?? "?"));
}

function openRow(projectId: string): Element {
  const row = document.querySelector(`.space-zone-project[data-project-id="${projectId}"] :is(.project-card, .mobile-nav-project-main)`)
    ?? document.querySelector(`.sidebar-project-rail-list button.server-zone-rail-item[data-project-id="${projectId}"]`);
  assert.ok(row, `${projectId} is listed as another Space's project`);
  return row!;
}

async function openAndSettle(projectId: string): Promise<void> {
  await act(async () => { openRow(projectId).dispatchEvent(new MouseEventCtor("click", { bubbles: true, detail: 1 })); });
  for (let i = 0; i < 20 && getSpacesState().switching; i++) await settle(10);
  await settle();
}

test("tree: opening another Space's project moves only the open project; nothing reloads, coming back neither", async () => {
  shellWidth = 1400;
  setSidebarViewMode("tree");
  const unmount = await boot();
  try {
    const before = treeReading();
    assert.deepEqual(before, ["alpha", "beta", "# Work", "gamma", "delta"]);
    assert.equal(document.querySelector(".project-card.active")?.closest<HTMLElement>("[data-project-id]")?.dataset.projectId, "alpha");

    await openAndSettle("gamma");
    assert.deepEqual(loads, [], "no page load");
    assert.equal(getSpacesState().activeSpaceId, "spc_work");
    assert.equal(store.getState().activeProjectId, "gamma");
    assert.deepEqual(treeReading(), before, "the same rows, the same order, the same headings");
    const active = document.querySelector(".project-card.active")?.closest<HTMLElement>("[data-project-id]");
    assert.equal(active?.dataset.projectId, "gamma");
    assert.equal(active?.classList.contains("space-zone-project"), false, "gamma is the navigator's own project now");
    assert.ok(document.querySelector('.space-zone-project[data-project-id="alpha"]'), "Home's projects stay where they were");
    assert.equal(store.getState().sessions.some((chat) => chat.projectId === "alpha"), false, "Home's chats left with it");
    const homeChat = document.querySelector('.space-zone-project[data-project-id="alpha"] .space-zone-chat[data-session-id="a1"]');
    assert.ok(homeChat, "alpha stays open in Home's group, its chat under it");
    assert.ok(homeChat!.closest(".project-tree-sessions")?.querySelector(".session-row .session-title-text"), "drawn as the tree's own chat row");

    await openAndSettle("alpha");
    assert.deepEqual(loads, []);
    assert.equal(getSpacesState().activeSpaceId, "spc_home");
    assert.deepEqual(treeReading(), before, "back home, still the same list");
    assert.equal(store.getState().activeProjectId, "alpha");
    assert.ok(store.getState().sessions.some((chat) => chat.id === "a1"), "Home's chats come back at once");
  } finally {
    await unmount();
  }
});

test("the project list the launch read ahead in one Space never lands in the next", async () => {
  shellWidth = 1400;
  setSidebarViewMode("tree");
  const unmount = await boot();
  try {
    startEarlyReads([{ path: "/api/projects?iconRefs=1" }]);
    await openAndSettle("gamma");
    assert.deepEqual(store.getState().projectRegistry.projects.map((row) => row.id).sort(), ["delta", "gamma"]);
  } finally {
    await unmount();
  }
});

test("rail: every Space's tiles keep their place across the switch", async () => {
  shellWidth = 1400;
  setSidebarViewMode("rail");
  const unmount = await boot();
  try {
    const before = railReading();
    assert.deepEqual(before, ["alpha", "beta", "#", "gamma", "delta"], "home: no mark; Work: its mark, then its tiles");
    await openAndSettle("delta");
    assert.deepEqual(loads, []);
    assert.equal(store.getState().activeProjectId, "delta");
    assert.deepEqual(railReading(), before, "delta's chats loaded and gamma's did not: still gamma first");
    assert.equal(document.querySelector(".sidebar-project-rail-item.active")?.getAttribute("data-session-drop-project"), "delta");

    // Coming back to a project of the Space first open keeps Work's tiles.
    await openAndSettle("alpha");
    assert.deepEqual(loads, []);
    assert.equal(getSpacesState().activeSpaceId, "spc_home");
    assert.equal(store.getState().activeProjectId, "alpha");
    assert.deepEqual(railReading(), before, "back home, Work's tiles still stand after Home's");
  } finally {
    await unmount();
    setSidebarViewMode("tree");
  }
});

test("phone: the list keeps its rows across the switch", async () => {
  shellWidth = 390;
  const unmount = await boot();
  try {
    const before = treeReading();
    assert.deepEqual(before, ["alpha", "beta", "# Work", "gamma", "delta"]);
    // As with the list's own projects, a tap opens another Space's project in
    // place, its chats read from that Space; nothing switches yet.
    const head = document.querySelector('.space-zone-project[data-project-id="delta"] .mobile-nav-project-main')!;
    await act(async () => { head.dispatchEvent(new MouseEventCtor("click", { bubbles: true, detail: 1 })); });
    await settle();
    assert.equal(head.getAttribute("aria-expanded"), "true");
    assert.equal(getSpacesState().activeSpaceId, "spc_home");
    const chat = document.querySelector('.space-zone-project[data-project-id="delta"] .space-zone-chat[data-session-id="d1"] .mobile-nav-session-main');
    assert.ok(chat, "delta's chat is listed under it");
    // The chat opens in its Space.
    await act(async () => { chat!.dispatchEvent(new MouseEventCtor("click", { bubbles: true, detail: 1 })); });
    for (let i = 0; i < 20 && getSpacesState().switching; i++) await settle(10);
    await settle();
    assert.deepEqual(loads, []);
    assert.equal(getSpacesState().activeSpaceId, "spc_work");
    assert.equal(store.getState().activeProjectId, "delta");
    assert.deepEqual(treeReading(), before);
    assert.ok(document.querySelector('.space-zone-project[data-project-id="alpha"] .space-zone-chat[data-session-id="a1"]'), "Home keeps its open project's chat");
  } finally {
    await unmount();
    shellWidth = 1400;
  }
});

/** Work with a project that keeps its own menu (projectNavigator.ts), its fold
 *  and its chats remembered open, as after a visit. */
async function bootWithHome(): Promise<() => Promise<void>> {
  const off = [
    registerPage({ id: "kit.home", title: "Kit", ownerPackageId: "kit", component: () => null }),
    registerProjectTemplate({
      id: "kit.menu", ownerPackageId: "kit", label: () => "Kit", description: () => "", icon: "kit",
      homePageId: "kit.home", navigator: "home",
    }),
  ];
  const work = PROJECTS.spc_work!;
  PROJECTS.spc_work = [...work, {
    ...project("mentor", "spc_work"),
    composition: { version: 1, directions: [], packageOverrides: {}, template: "kit.menu" },
  }];
  CHATS.push(chat("m1", "mentor", 30_000));
  const unmount = await boot();
  return async () => {
    await unmount();
    PROJECTS.spc_work = work;
    CHATS.pop();
    for (const dispose of off) dispose();
  };
}

test("tree: another Space's project with its own menu lists no chats, and opens on its page with the menu", async () => {
  shellWidth = 1400;
  setSidebarViewMode("tree");
  const unmount = await bootWithHome();
  try {
    await act(async () => { setExpandedProjects(new Set(["alpha", "mentor", "mentor#menu"])); });
    await settle();
    assert.equal(openRow("mentor").getAttribute("aria-expanded"), "false", "a menu is not drawn for a closed Space");
    assert.equal(document.querySelector('.space-zone-chat[data-session-id="m1"]'), null, "nor are the chats it never lists");

    await act(async () => { setExpandedProjects(new Set(["alpha"])); store.activateSession("a1"); });
    await openAndSettle("mentor");
    assert.equal(getSpacesState().activeSpaceId, "spc_work");
    assert.equal(store.getState().activeProjectId, "mentor");
    assert.equal(store.getState().activeSessionId, null, "not its latest chat");
    assert.deepEqual(store.getState().activePage, { pageId: "kit.home", resource: null });
    assert.ok(getExpandedProjects().has("mentor#menu"));
  } finally {
    await unmount();
  }
});

test("phone: another Space's project with its own menu opens on a tap, New chat on its composer", async () => {
  shellWidth = 390;
  const unmount = await bootWithHome();
  try {
    await act(async () => { store.setSidebarOpen(true); });
    await openAndSettle("mentor");
    assert.equal(getSpacesState().activeSpaceId, "spc_work");
    assert.deepEqual(store.getState().activePage, { pageId: "kit.home", resource: null });
    assert.ok(getExpandedProjects().has("mentor#menu"));
    assert.equal(store.getState().sidebarOpen, true, "the list stays, with the menu in it");
    await act(async () => { store.setSidebarOpen(false); });
  } finally {
    await unmount();
  }
  const again = await bootWithHome();
  try {
    const plus = document.querySelector('.space-zone-project[data-project-id="mentor"] .mobile-nav-project-action')!;
    await act(async () => { plus.dispatchEvent(new MouseEventCtor("click", { bubbles: true, detail: 1 })); });
    for (let i = 0; i < 20 && getSpacesState().switching; i++) await settle(10);
    await settle();
    assert.deepEqual(store.getState().activePage, { pageId: "kit.home", resource: "compose" });
    assert.equal(getExpandedProjects().has("mentor#menu"), false, "only a press on the row opens the menu");
  } finally {
    await again();
    shellWidth = 1400;
  }
});
