// Phone shell swipes, mounted for real (happy-dom): a swipe from Chat pulls
// the Navigator in from the inline-start side or the Workspace in from the
// inline-end side, each as an inert peek that follows the finger; a release
// opens it from where the finger left it, a short one unmounts it unseen, and
// the open Navigator swipes closed the way it came. The release itself is an
// animation started at once; the state change follows a frame later, under it.
// Also pins the gates: the Swipe navigation setting, edge-only mode, and "Chat
// must be the top layer".
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionProjection } from "@polyth/contracts";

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
// Timer-driven frames, so a spring-home really animates.
Object.defineProperty(dom, "requestAnimationFrame", {
  configurable: true,
  value: (callback: FrameRequestCallback) => setTimeout(() => callback(dom.performance.now()), 4) as unknown as number,
});
Object.defineProperty(dom, "cancelAnimationFrame", { configurable: true, value: (id: number) => clearTimeout(id) });
Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: dom.requestAnimationFrame });
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: dom.cancelAnimationFrame });
// A phone shell with motion on. No stylesheet: durations use the helpers' fallbacks.
let coarsePointerHost = false;
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: query.includes("any-pointer: coarse")
      ? coarsePointerHost
      : query.includes("max-width: 480px") || query.includes("max-width: 960px"),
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

const now = Date.now();
const sessions: SessionProjection[] = [
  { id: "a1", projectId: "alpha", title: "Alpha session", status: "idle", createdAt: now, updatedAt: now, lastTurnAt: now },
];
(globalThis as { fetch?: unknown }).fetch = async (url: string) => {
  const u = new URL(String(url), "http://localhost:3000");
  const body: unknown = u.pathname === "/api/sessions/summaries"
    ? { sessions, revision: 0, complete: true }
    : u.pathname === "/api/sessions" ? sessions : [];
  return { ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) };
};

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const nav = await import("../src/mobileWorkspaceNavigation.ts");
const { setUiSettings } = await import("../src/uiPrefs.ts");
const { getSwipePeek } = await import("../src/shellSwipe.ts");
const { default: PhoneShellSwipes } = await import("../src/components/mobile/PhoneShellSwipes.tsx");
const { default: MobileNavigator } = await import("../src/components/mobile/MobileNavigator.tsx");
const { default: MobileWorkspaceLayer } = await import("../src/components/mobile/MobileWorkspaceLayer.tsx");

const WIDTH = 1024; // happy-dom's default viewport
const sleep = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

let stamp = 1000;
function touch(type: "touchstart" | "touchmove" | "touchend", target: Element, point?: { x: number; y: number }, stepMs = 40) {
  const event = new dom.Event(type, { bubbles: true, cancelable: true }) as unknown as TouchEvent;
  const list = point ? [{ identifier: 1, clientX: point.x, clientY: point.y }] : [];
  Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : list });
  Object.defineProperty(event, "changedTouches", { value: [{ identifier: 1, clientX: point?.x ?? 0, clientY: point?.y ?? 0 }] });
  Object.defineProperty(event, "timeStamp", { value: (stamp += stepMs) });
  act(() => { target.dispatchEvent(event as unknown as Event); });
  return event;
}

/** Lift the finger and let the release's state change land (it follows the animation by a frame). */
async function release(target: Element, stepMs = 40) {
  touch("touchend", target, undefined, stepMs);
  await sleep(40);
}

/** Touch down at `fromX`, move to `toX` in even steps; the caller decides how it ends. */
function pull(target: Element, fromX: number, toX: number, { steps = 8, stepMs = 40 } = {}) {
  touch("touchstart", target, { x: fromX, y: 400 });
  for (let i = 1; i <= steps; i++) touch("touchmove", target, { x: fromX + ((toX - fromX) * i) / steps, y: 401 }, stepMs);
}

const chat = () => document.getElementById("chat")!;
const navigatorEl = () => document.getElementById("polyth-session-drawer");
// Once shown (or prewarmed after launch) the Navigator stays mounted, parked
// off-screen when closed; only a peek, an opening or an open drawer shows.
const navigatorShown = () => {
  const el = navigatorEl();
  return el !== null && el.dataset.drawerState !== "parked";
};
const workspaceBackdrop = () => document.querySelector<HTMLElement>(".sheet-backdrop[data-stack]");
const workspacePanel = () => workspaceBackdrop()?.querySelector<HTMLElement>(".workspace-panel-sheet") ?? null;

async function mount() {
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [{ id: "alpha", path: "/work/alpha", name: "alpha", createdAt: 1 } satisfies Project]);
  store.activateProject("alpha");
  const container = document.createElement("div");
  container.className = "app";
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement("div", null,
      createElement("main", { id: "chat" }, createElement("p", null, "Conversation")),
      createElement(PhoneShellSwipes),
      createElement(MobileWorkspaceLayer),
      createElement(MobileNavigator),
    ));
  });
  return async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  };
}

async function waitForRow() {
  const deadline = Date.now() + 2000;
  while (!document.querySelector(".mobile-nav-session-swipe")) {
    assert.ok(Date.now() < deadline, "a session row renders");
    await sleep(25);
  }
}

async function reset() {
  await act(async () => {
    store.setSidebarOpen(false);
    store.setRailPlugin(null);
    nav.hideMobileWorkspaceHome();
    nav.setMobileWorkspaceLastPackage(null);
    setUiSettings({ swipeNavigation: "surface" });
  });
  await sleep(400);
}

test("a swipe from Chat pulls the Navigator in as a peek and a long release opens it from the finger", async () => {
  const unmount = await mount();
  try {
    await reset();
    assert.equal(navigatorShown(), false);
    pull(chat(), 300, 700);
    const drawer = navigatorEl();
    assert.ok(drawer, "the Navigator mounts the moment the swipe claims the touch");
    assert.equal(drawer!.dataset.drawerState, "peek");
    assert.ok(drawer!.classList.contains("is-peeking"));
    assert.ok(drawer!.hasAttribute("inert"), "a peek is not interactive and not the active modal");
    assert.equal(store.getState().sidebarOpen, false, "nothing is open yet");
    assert.equal(drawer!.style.transform, `translate3d(${400 - WIDTH}px, 0, 0)`, "its trailing edge follows the finger");

    touch("touchend", chat());
    assert.equal(store.getState().sidebarOpen, false, "the release moves the drawer first: nothing has re-rendered yet");
    assert.equal(drawer!.classList.contains("is-peeking"), true);
    await sleep(40);
    assert.equal(store.getState().sidebarOpen, true, "…and opens it a frame later, under the settle");
    assert.equal(getSwipePeek(), null);
    assert.equal(drawer, navigatorEl(), "the peek becomes the open drawer, not a remount");
    assert.equal(drawer!.dataset.drawerState, "open");
    assert.equal(drawer!.classList.contains("is-peeking"), false);
    assert.equal(drawer!.style.transform, "", "the inline position is gone: the settle carried it on");
    assert.equal(drawer!.getAttribute("data-swipe-handoff"), "rest", "the entrance must not replay over it");
    assert.equal(drawer!.style.getPropertyValue("--nav-swipe-from"), "", "no inherited custom property restyles the drawer's subtree");
  } finally {
    await reset();
    await unmount();
  }
});

test("a swipe from Chat takes the keyboard down as it claims the touch, before the drawer travels", async () => {
  const unmount = await mount();
  const editor = document.createElement("textarea");
  chat().appendChild(editor);
  try {
    await reset();
    editor.focus();
    assert.equal(document.activeElement === editor, true, "the composer holds the keyboard");
    touch("touchstart", chat(), { x: 300, y: 400 });
    assert.equal(document.activeElement === editor, true, "a touch alone leaves the keyboard up");
    for (let i = 1; i <= 8; i++) touch("touchmove", chat(), { x: 300 + 50 * i, y: 401 });
    assert.equal(navigatorEl() !== null, true, "the swipe claimed the touch");
    assert.equal(document.activeElement === editor, false, "the keyboard goes down at the start, not under the open drawer");
    await release(chat());
    assert.equal(store.getState().sidebarOpen, true);
  } finally {
    editor.remove();
    await reset();
    await unmount();
  }
});

test("a short pull springs back and parks the peek without ever opening", async () => {
  const unmount = await mount();
  try {
    await reset();
    pull(chat(), 300, 420, { steps: 6, stepMs: 120 });
    assert.ok(navigatorEl());
    touch("touchend", chat(), undefined, 300);
    assert.equal(store.getState().sidebarOpen, false);
    await sleep(400);
    assert.equal(navigatorEl()?.dataset.drawerState, "parked", "parked off-screen once it is home, never opened");
    assert.equal(getSwipePeek(), null);
  } finally {
    await reset();
    await unmount();
  }
});

test("the open Navigator swipes closed toward the inline start and hands its position to the exit", async () => {
  const unmount = await mount();
  try {
    await reset();
    await act(async () => { store.setSidebarOpen(true); });
    await sleep(50);
    const drawer = navigatorEl()!;
    const toolbar = drawer.querySelector(".mobile-nav-toolbar")!;
    pull(toolbar, 800, 300);
    assert.equal(drawer.getAttribute("data-swiping"), "true");
    assert.equal(drawer.style.transform, "translate3d(-500px, 0, 0)");
    await release(toolbar);
    assert.equal(store.getState().sidebarOpen, false);
    assert.ok(drawer.classList.contains("is-closing"));
    assert.equal(drawer.getAttribute("data-swipe-handoff"), "close", "parked off-screen instead of playing the exit");
    assert.equal(drawer.hasAttribute("data-swiping"), false);
    assert.equal(drawer.style.transform, "");

    // Reopened before it unmounted: no longer parked, so it can be seen again.
    await act(async () => { store.setSidebarOpen(true); });
    assert.equal(navigatorEl(), drawer);
    assert.equal(drawer.hasAttribute("data-swipe-handoff"), false);
  } finally {
    await reset();
    await unmount();
  }
});

test("a short close drag springs home and keeps the entrance animation from replaying", async () => {
  const unmount = await mount();
  try {
    await reset();
    await act(async () => { store.setSidebarOpen(true); });
    await sleep(50);
    const drawer = navigatorEl()!;
    const toolbar = drawer.querySelector(".mobile-nav-toolbar")!;
    pull(toolbar, 300, 260);
    assert.equal(drawer.getAttribute("data-swiping"), "true");
    touch("touchend", toolbar);
    await sleep(600);
    assert.equal(store.getState().sidebarOpen, true);
    assert.equal(drawer.hasAttribute("data-swiping"), false);
    assert.equal(drawer.style.transform, "");
    assert.equal(drawer.getAttribute("data-swipe-handoff"), "rest");
  } finally {
    await reset();
    await unmount();
  }
});

test("a leftward swipe over a session row closes the Navigator; the row keeps only its leading swipe by default", async () => {
  const unmount = await mount();
  try {
    await reset();
    await act(async () => { store.setSidebarOpen(true); });
    await waitForRow();
    const row = document.querySelector<HTMLElement>(".mobile-nav-session-swipe")!;
    assert.equal(row.dataset.ownsSwipe, "toward-end", "at rest the row owns only the direction that has actions");
    assert.equal(row.querySelector(".mobile-nav-swipe-tray.is-trailing"), null, "no trailing tray by default (Archive swipes from the leading side)");
    const title = row.querySelector(".mobile-nav-session-title") ?? row;
    pull(title, 700, 300);
    await release(title);
    assert.equal(store.getState().sidebarOpen, false, "the swipe closed the Navigator from the middle of a row");
  } finally {
    await reset();
    await unmount();
  }
});

test("a swipe from Chat toward the inline start pulls the Workspace in and opens it from the finger", async () => {
  const unmount = await mount();
  try {
    await reset();
    pull(chat(), 800, 300);
    const backdrop = workspaceBackdrop();
    assert.ok(backdrop, "the Workspace mounts as a peek");
    assert.equal(backdrop!.hasAttribute("data-swipe-peek"), true);
    assert.equal(workspacePanel()!.hasAttribute("inert"), true);
    assert.equal(nav.getMobileWorkspaceNavigationSnapshot().homeOpen, false);
    assert.equal(workspacePanel()!.style.transform, `translate3d(${WIDTH - 500}px, 0, 0)`);

    touch("touchend", chat());
    assert.equal(nav.getMobileWorkspaceNavigationSnapshot().homeOpen, false, "the layer moves first; it opens a frame later");
    await sleep(40);
    assert.equal(nav.getMobileWorkspaceNavigationSnapshot().homeOpen, true);
    assert.equal(backdrop!.hasAttribute("data-swipe-peek"), false);
    assert.equal(backdrop!.dataset.stack, "enter");
    const panel = workspacePanel()!;
    assert.equal(panel.hasAttribute("inert"), false, "now it is the active layer");
    assert.equal(panel.getAttribute("data-swipe-handoff"), "rest", "stack-in must not replay over the settle");
    assert.equal(panel.style.getPropertyValue("--stack-enter-from"), "");
    assert.equal(panel.style.transform, "");
  } finally {
    await reset();
    await unmount();
  }
});

test("a swipe toward the Workspace also takes the keyboard down as it claims the touch", async () => {
  const unmount = await mount();
  const editor = document.createElement("textarea");
  chat().appendChild(editor);
  try {
    await reset();
    editor.focus();
    pull(chat(), 800, 300);
    assert.equal(workspacePanel() !== null, true, "the swipe claimed the touch");
    assert.equal(document.activeElement === editor, false, "the keyboard goes down at the start");
  } finally {
    await release(chat());
    editor.remove();
    await reset();
    await unmount();
  }
});

test("an abandoned Workspace pull unmounts at once and hands focus nowhere", async () => {
  const unmount = await mount();
  try {
    await reset();
    const field = document.createElement("textarea");
    chat().appendChild(field);
    field.focus();
    pull(chat(), 800, 700, { steps: 4, stepMs: 150 });
    assert.equal(workspaceBackdrop() !== null, true);
    touch("touchend", chat(), undefined, 300);
    await sleep(400);
    assert.equal(workspaceBackdrop(), null, "no closing frame for a layer that never opened");
    // The swipe took the keyboard down as it claimed the touch; the peek
    // never took focus, so nothing was handed back to the field or elsewhere.
    assert.equal(document.activeElement === field, false, "the keyboard went down with the swipe");
    assert.equal(document.activeElement === document.body, true, "focus was not moved anywhere");
    field.remove();
  } finally {
    await reset();
    await unmount();
  }
});

test("chat swipes follow the setting and only start while Chat is the top layer", async () => {
  const unmount = await mount();
  try {
    await reset();
    await act(async () => { setUiSettings({ swipeNavigation: "off" }); });
    pull(chat(), 300, 800);
    touch("touchend", chat());
    assert.equal(navigatorShown(), false, "off: no swipe navigation");

    await act(async () => { setUiSettings({ swipeNavigation: "edge" }); });
    pull(chat(), 300, 800);
    touch("touchend", chat());
    assert.equal(navigatorShown(), false, "edges only: not from the middle");
    pull(chat(), 10, 800);
    await release(chat());
    assert.equal(store.getState().sidebarOpen, true, "…but from the inline-start edge");
    await reset();

    await act(async () => { store.setRailPlugin("files"); });
    pull(chat(), 300, 800);
    touch("touchend", chat());
    assert.equal(navigatorShown(), false, "a package window owns its own swipes");
    assert.equal(store.getState().sidebarOpen, false);
  } finally {
    await reset();
    await unmount();
  }
});

test("a coarse-pointer web host mounts nothing: the browser owns the edge gesture", async () => {
  // The host gate is read at mount: in a coarse-pointer web host the shell
  // attaches no listeners at all, so no drag from Chat can open a surface.
  coarsePointerHost = true;
  const unmount = await mount();
  try {
    await reset();
    pull(chat(), 300, 800);
    touch("touchend", chat());
    assert.equal(navigatorShown(), false, "no Navigator from the middle of the screen");
    assert.equal(store.getState().sidebarOpen, false);

    pull(chat(), 10, 800);
    touch("touchend", chat());
    assert.equal(navigatorShown(), false, "not even from the inline-start edge");
    assert.equal(store.getState().sidebarOpen, false, "the browser keeps its own edge gesture");

    pull(chat(), 800, 300);
    touch("touchend", chat());
    assert.equal(workspaceBackdrop(), null, "no Workspace pull either");
  } finally {
    await unmount();
    coarsePointerHost = false;
    await reset();
  }
});
