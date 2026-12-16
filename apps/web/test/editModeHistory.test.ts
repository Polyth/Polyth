import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  CustomEvent: dom.CustomEvent,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(window, "matchMedia", {
  configurable: true,
  value: (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }),
});
Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  value: async () => ({ ok: true, status: 200, statusText: "OK", headers: new Headers(), json: async () => ({}), text: async () => "{}" }),
});
register("./tsxHooks.mjs", import.meta.url);

const mode = await import("../src/widgets/workspaceMode.ts");
const offers = await import("../src/workbench/profileOffers.ts");
const sync = await import("../src/projectPresentationSync.ts");
const history = await import("../src/editModeHistory.ts");

const PROJECT = "edit-history-project";

function pressUndoKey(target: EventTarget = window): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
}

test.beforeEach(() => {
  mode.setWorkspaceEditing(false);
  mode.setWorkspaceModeProject(null);
  localStorage.clear();
  mode.setWorkspaceModeProject(PROJECT);
});

test("Undo walks back each change made while Edit mode is on, through the owning stores", () => {
  mode.setWorkspaceEditing(true);
  assert.equal(history.canUndoEditModeChange(), false);

  mode.setWorkspaceCanvasEnabled(true);
  offers.setWorkbenchProfileOffered("tasks-1", PROJECT, true);
  assert.equal(history.canUndoEditModeChange(), true);

  assert.equal(history.undoEditModeChange(), true);
  // The store re-read the restored record: the offer is withdrawn again.
  assert.equal(offers.isWorkbenchProfileOffered("tasks-1", PROJECT), false);
  assert.equal(mode.getWorkspaceCanvasEnabled(), true);
  assert.equal(history.canUndoEditModeChange(), true, "Undo does not record itself");

  assert.equal(history.undoEditModeChange(), true);
  assert.equal(mode.getWorkspaceCanvasEnabled(), false);
  assert.equal(mode.getWorkspaceMode(), "edit", "stepping back keeps the mode on");
  assert.equal(history.canUndoEditModeChange(), false);
  assert.equal(history.undoEditModeChange(), false);
});

test("the history covers one editing session of one project", () => {
  mode.setWorkspaceCanvasEnabled(true);
  mode.setWorkspaceEditing(true);
  assert.equal(history.canUndoEditModeChange(), false, "changes from before the mode are not steps");

  offers.setWorkbenchProfileOffered("tasks-2", PROJECT, true);
  assert.equal(history.canUndoEditModeChange(), true);
  mode.setWorkspaceEditing(false);
  assert.equal(history.canUndoEditModeChange(), false, "Done ends the session");

  mode.setWorkspaceEditing(true);
  assert.equal(history.canUndoEditModeChange(), false);
  offers.setWorkbenchProfileOffered("tasks-2", PROJECT, false);
  offers.setWorkbenchProfileOffered("tasks-2", "another-project", true);
  assert.equal(history.canUndoEditModeChange(), true);
  history.undoEditModeChange();
  assert.equal(offers.isWorkbenchProfileOffered("tasks-2", PROJECT), true);
  assert.equal(offers.isWorkbenchProfileOffered("tasks-2", "another-project"), true, "another project's write is not a step");
});

test("a change arriving from elsewhere starts the history over", () => {
  mode.setWorkspaceEditing(true);
  offers.setWorkbenchProfileOffered("tasks-3", PROJECT, true);
  assert.equal(history.canUndoEditModeChange(), true);
  window.dispatchEvent(new CustomEvent(sync.PROJECT_PRESENTATION_HYDRATED_EVENT, {
    detail: { projectId: PROJECT, keys: ["capabilityLayout"] },
  }));
  assert.equal(history.canUndoEditModeChange(), false);
});

test("Ctrl+Z undoes in Edit mode, but never inside a text field or outside the mode", () => {
  mode.setWorkspaceEditing(true);
  offers.setWorkbenchProfileOffered("tasks-4", PROJECT, true);

  const input = document.createElement("input");
  document.body.append(input);
  assert.equal(pressUndoKey(input).defaultPrevented, false);
  assert.equal(offers.isWorkbenchProfileOffered("tasks-4", PROJECT), true);
  input.remove();

  assert.equal(pressUndoKey().defaultPrevented, true);
  assert.equal(offers.isWorkbenchProfileOffered("tasks-4", PROJECT), false);

  offers.setWorkbenchProfileOffered("tasks-4", PROJECT, true);
  mode.setWorkspaceEditing(false);
  assert.equal(pressUndoKey().defaultPrevented, false);
  assert.equal(offers.isWorkbenchProfileOffered("tasks-4", PROJECT), true);
});

test("the bar's Undo sits beside Done, and the bar carries the hold gesture", () => {
  const header = readFileSync(new URL("../src/components/Header.tsx", import.meta.url), "utf8");
  assert.match(header, /className="header-edit-undo" icon=\{UndoIcon\}[^>]*disabled=\{!canUndo\}/);
  assert.match(header, /const editLongPress = useEditModeLongPress\(\);/);
  assert.match(header, /\{\.\.\.editLongPress\}/);
});

test("a finger held on the bar turns Edit mode on and swallows the tap; a mouse or a drag does not", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const { act, createElement } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { useEditModeLongPress, EDIT_LONG_PRESS_MS } = await import("../src/components/editModeLongPress.ts");
  let clicks = 0;
  function Bar() {
    return createElement("header", useEditModeLongPress(),
      createElement("button", { type: "button", onClick: () => { clicks += 1; } }, "Tasks"));
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Bar)); });
  const button = host.querySelector("button")!;
  const pointer = (type: string, pointerType: string, clientX = 10) =>
    button.dispatchEvent(new dom.PointerEvent(type, { bubbles: true, pointerType, clientX, clientY: 10 }) as unknown as Event);
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    pointer("pointerdown", "mouse");
    await act(async () => { await wait(EDIT_LONG_PRESS_MS + 50); });
    const mouseMode = mode.getWorkspaceMode();

    pointer("pointerdown", "touch");
    pointer("pointermove", "touch", 30);
    await act(async () => { await wait(EDIT_LONG_PRESS_MS + 50); });
    const draggedMode = mode.getWorkspaceMode();

    pointer("pointerdown", "touch");
    await act(async () => { await wait(EDIT_LONG_PRESS_MS + 50); });
    const heldMode = mode.getWorkspaceMode();
    pointer("pointerup", "touch");
    await act(async () => { button.click(); });
    const clicksAfterHold = clicks;
    await act(async () => { button.click(); });

    assert.equal(mouseMode, "chat");
    assert.equal(draggedMode, "chat");
    assert.equal(heldMode, "edit");
    assert.equal(clicksAfterHold, 0, "the tap that ends the hold does not press the tab");
    assert.equal(clicks, 1);
  } finally {
    await act(async () => { root.unmount(); });
    host.remove();
  }
});
