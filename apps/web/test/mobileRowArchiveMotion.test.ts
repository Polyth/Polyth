// A full archive swipe on a phone Navigator row is one motion: the row slides
// off while its slot folds shut, and the list drops the row (the optimistic
// archive) only once the slot is closed, so the rows below rise with the fold
// instead of jumping after the slide.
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
Object.defineProperty(globalThis, "Element", {
  value: (dom as unknown as { Element: typeof Element }).Element,
  configurable: true,
});
// A phone with motion on. No stylesheet: durations use the helpers' fallbacks.
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: query.includes("max-width: 480px") || query.includes("max-width: 960px"),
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

// The fold is a Web Animation; record it and let the test say when it ends.
interface FoldCall { target: Element; keyframes: Keyframe[]; options: KeyframeAnimationOptions; finish: () => void }
const folds: FoldCall[] = [];
Object.defineProperty((dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement.prototype, "animate", {
  configurable: true,
  value(this: Element, keyframes: Keyframe[], options: KeyframeAnimationOptions) {
    let finish = () => {};
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    folds.push({ target: this, keyframes, options, finish });
    return { finished, cancel() {}, reverse() {} };
  },
});

const now = Date.now();
const sessions: SessionProjection[] = [
  { id: "a1", projectId: "alpha", title: "Alpha session", status: "idle", createdAt: now, updatedAt: now, lastTurnAt: now },
  { id: "a2", projectId: "alpha", title: "Beta session", status: "idle", createdAt: now - 1, updatedAt: now - 1, lastTurnAt: now - 1 },
  { id: "a3", projectId: "alpha", title: "Gamma session", status: "idle", createdAt: now - 2, updatedAt: now - 2, lastTurnAt: now - 2 },
];
const archiveRequests: string[] = [];
(globalThis as { fetch?: unknown }).fetch = async (url: string, init?: { method?: string }) => {
  const u = new URL(String(url), "http://localhost:3000");
  const archived = init?.method === "POST" ? /^\/api\/sessions\/([^/]+)\/archive$/.exec(u.pathname) : null;
  if (archived) {
    archiveRequests.push(u.pathname);
    const session = sessions.find((candidate) => candidate.id === archived[1]);
    if (session) session.status = "archived";
  }
  const body: unknown = u.pathname === "/api/sessions/summaries"
    ? { sessions: sessions.filter((session) => session.status !== "archived"), revision: 0, complete: true }
    : u.pathname === "/api/sessions" ? sessions : {};
  return { ok: true, status: 200, statusText: "OK", json: async () => body, text: async () => JSON.stringify(body) };
};

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { setUiSettings } = await import("../src/uiPrefs.ts");
const { default: MobileNavigator } = await import("../src/components/mobile/MobileNavigator.tsx");
const { default: AlertDialog } = await import("../src/components/AlertDialog.tsx");

const PointerEventCtor = (dom as unknown as { PointerEvent: typeof PointerEvent }).PointerEvent;
const sleep = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

let stamp = 1000;
function pointer(type: "pointerdown" | "pointermove" | "pointerup", target: Element, x: number) {
  const event = new PointerEventCtor(type, { bubbles: true, cancelable: true, pointerType: "touch", clientX: x, clientY: 200 });
  Object.defineProperty(event, "timeStamp", { value: (stamp += 16) });
  act(() => { target.dispatchEvent(event); });
}

/** A touch drag along a row from `fromX` to `toX` in 40px steps, then the lift. */
function drag(row: Element, fromX: number, toX: number) {
  pointer("pointerdown", row, fromX);
  for (let x = fromX + 40; x <= toX; x += 40) pointer("pointermove", row, x);
  pointer("pointerup", row, toX);
}

const TITLES: Record<string, string> = { a1: "Alpha session", a2: "Beta session", a3: "Gamma session" };
const rowFor = (id: string) => [...document.querySelectorAll<HTMLElement>(".mobile-nav-session-swipe")]
  .find((row) => row.querySelector(".mobile-nav-session-title")?.textContent?.includes(TITLES[id]!)) ?? null;

async function mount() {
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [{ id: "alpha", path: "/work/alpha", name: "alpha", createdAt: 1 } satisfies Project]);
  store.activateProject("alpha");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement("div", null, createElement(MobileNavigator), createElement(AlertDialog))); });
  await act(async () => { store.setSidebarOpen(true); });
  return async () => {
    await act(async () => { store.setSidebarOpen(false); });
    await act(async () => { root.unmount(); });
    container.remove();
  };
}

async function waitForRow(id: string) {
  const deadline = Date.now() + 2000;
  while (!rowFor(id)) {
    assert.ok(Date.now() < deadline, `row ${id} renders`);
    await sleep(25);
  }
  return rowFor(id)!;
}

/** The row is leaving as one motion and nothing is archived until its slot has folded. */
async function assertFoldsThenArchives(id: string, row: HTMLElement) {
  assert.ok(row.isConnected && row.classList.contains("is-leaving"), "the row is leaving");
  assert.equal(row.querySelector<HTMLElement>(".mobile-nav-session-row")!.style.transform, "translateX(320px)",
    "it carries on off its side");
  assert.ok(row.querySelector(".mobile-nav-swipe-action.is-archive.is-taking"), "the Archive tile takes the tray");
  assert.equal(folds.length, 1, "the slot folds as part of the same motion");
  const fold = folds[0]!;
  assert.equal(fold.target, row, "the whole slot folds, tray and row together");
  assert.equal(fold.keyframes.at(-1)?.height, "0px");
  assert.equal(fold.keyframes.at(-1)?.minHeight, "0px");
  assert.equal(fold.options.fill, "forwards", "held closed until the list drops it");
  const delay = Number(fold.options.delay);
  assert.ok(delay > 0 && delay <= 80, `the fold starts during the slide, not after it (delay ${delay}ms)`);
  assert.deepEqual(archiveRequests, [], "nothing is archived while the slot is still open");
  assert.equal(rowFor(id), row, "the list still holds the row while it folds");

  await act(async () => { fold.finish(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  await sleep(10);
  assert.deepEqual(archiveRequests, [`/api/sessions/${id}/archive`], "the archive runs once the slot is closed");
  assert.equal(rowFor(id), null, "the closed row leaves the list");
}

test("a full archive swipe slides the row off and folds its slot before the list drops it", async () => {
  folds.length = 0;
  archiveRequests.length = 0;
  setUiSettings({ confirmSessionArchive: false, rowSwipeLeading: ["archive", "pin"] });
  const unmount = await mount();
  try {
    const row = await waitForRow("a1");
    // A drag well past the commit share of the (fallback 320px) row.
    drag(row, 20, 300);
    await sleep(0);
    await assertFoldsThenArchives("a1", row);
    assert.ok(rowFor("a2"), "the row below stays");
  } finally {
    await unmount();
  }
});

test("Archive tapped in an open tray leaves the same way instead of springing home first", async () => {
  folds.length = 0;
  archiveRequests.length = 0;
  setUiSettings({ confirmSessionArchive: false, rowSwipeLeading: ["pin", "archive"] });
  const unmount = await mount();
  try {
    const row = await waitForRow("a2");
    drag(row, 20, 100);
    await sleep(0);
    const tile = row.querySelector<HTMLButtonElement>(".mobile-nav-swipe-action.is-archive");
    assert.ok(tile && row.classList.contains("is-swiped"), "the tray is open");
    assert.equal(folds.length, 0);
    act(() => { tile!.click(); });
    await sleep(0);
    await assertFoldsThenArchives("a2", row);
  } finally {
    await unmount();
  }
});

test("a confirmed Archive asks in a card over the tapped tile, as Delete does, and only then leaves", async () => {
  folds.length = 0;
  archiveRequests.length = 0;
  setUiSettings({ confirmSessionArchive: true, rowSwipeLeading: ["pin", "archive"] });
  const unmount = await mount();
  try {
    const row = await waitForRow("a3");
    const openTray = async () => {
      drag(row, 20, 100);
      await sleep(0);
      const tile = row.querySelector<HTMLButtonElement>(".mobile-nav-swipe-action.is-archive");
      assert.ok(tile && row.classList.contains("is-swiped"), "the tray is open");
      act(() => { tile!.click(); });
      await sleep(0);
    };
    const card = () => document.querySelector<HTMLElement>(".dialog-panel.alert-dialog");

    await openTray();
    assert.ok(card(), "the archive asks first");
    assert.ok(card()!.classList.contains("is-anchored"), "as a card grown out of the tapped tile, like Delete's");
    assert.equal(row.classList.contains("is-leaving"), false, "nothing moves while it asks");
    assert.equal(folds.length, 0);
    const cancel = [...card()!.querySelectorAll<HTMLButtonElement>("button")].find((button) => !button.classList.contains("alert-confirm") && button.closest(".ui-dialog-foot"));
    assert.ok(cancel, "the card has a Cancel button");
    await act(async () => { cancel!.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await sleep(10);
    assert.deepEqual(archiveRequests, [], "declined: nothing archived");
    assert.ok(row.isConnected && row.classList.contains("is-swiped"), "declined: the tray stays open, as after a declined Delete");

    act(() => { row.querySelector<HTMLButtonElement>(".mobile-nav-swipe-action.is-archive")!.click(); });
    await sleep(0);
    assert.ok(card()?.classList.contains("is-anchored"));
    await act(async () => { card()!.querySelector<HTMLButtonElement>(".alert-confirm")!.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await sleep(0);
    await assertFoldsThenArchives("a3", row);
  } finally {
    await unmount();
  }
});
