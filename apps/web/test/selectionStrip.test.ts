// Touch selection strip: a finger selection in any conversation summons a strip
// of signs beside the words (not the desktop toolbar), it steps aside while the
// handles move, its actions quote/copy/start and then clear the selection, and a
// tap that collapses the selection under it does not swallow the action. Mounts
// the real SelectionMenu router in happy-dom.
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
  CustomEvent: (dom as unknown as { CustomEvent: typeof CustomEvent }).CustomEvent,
  Node: (dom as unknown as { Node: typeof Node }).Node,
  isSecureContext: true,
});
const clipboardWrites: string[] = [];
Object.defineProperty(dom.navigator, "clipboard", {
  configurable: true,
  value: { writeText: async (text: string) => { clipboardWrites.push(text); } },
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
// Wide shell: only the pointer type can pick the strip in these tests.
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

const { act, createElement, useRef } = await import("react");
const { createRoot } = await import("react-dom/client");
const store = await import("../src/store.ts");
const { COMPOSER_QUOTE } = await import("../src/composerInsert.ts");
const { default: SelectionMenu } = await import("../src/components/SelectionMenu.tsx");
const { registerSlot } = await import("../src/slots.ts");

const EventCtor = (dom as unknown as { Event: typeof Event }).Event;
const MouseEventCtor = (dom as unknown as { MouseEvent: typeof MouseEvent }).MouseEvent;
const sleep = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
/** Past the 140ms settle; past the 240ms exit plus its frame tail. */
const PAST_SETTLE_MS = 220;
const PAST_EXIT_MS = 400;

function pointer(type: string, target: EventTarget, init: { pointerType: string; clientX?: number; clientY?: number; pointerId?: number }) {
  const event = new MouseEventCtor(type, { bubbles: true, cancelable: true, clientX: init.clientX ?? 0, clientY: init.clientY ?? 0 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  target.dispatchEvent(event);
}

type SelectionCommands = import("../src/selectionCommands.ts").SelectionCommands;

function Harness({ commands }: { commands?: SelectionCommands }) {
  const ref = useRef<HTMLDivElement>(null);
  return createElement("div", null,
    createElement("div", { ref, className: "timeline" },
      createElement("div", { className: "msg assistant", "data-message-seq": 7 },
        createElement("p", { id: "line" }, "Polyth keeps one canonical history for every session."))),
    createElement(SelectionMenu, { container: ref, ...(commands ? { commands } : {}) }));
}

function select(start: number, end: number) {
  const text = document.getElementById("line")!.firstChild!;
  const range = document.createRange();
  range.setStart(text, start);
  range.setEnd(text, end);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  document.dispatchEvent(new EventCtor("selectionchange"));
}

/** A handle drag moves one end of the live range; it never collapses it. */
function extend(end: number) {
  const sel = document.getSelection()!;
  sel.getRangeAt(0).setEnd(document.getElementById("line")!.firstChild!, end);
  document.dispatchEvent(new EventCtor("selectionchange"));
}

function collapse() {
  document.getSelection()!.removeAllRanges();
  document.dispatchEvent(new EventCtor("selectionchange"));
}

const strip = () => document.querySelector<HTMLElement>(".selection-strip");
const labels = () => [...strip()!.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent);
const action = (label: string) => [...strip()!.querySelectorAll<HTMLButtonElement>("button")]
  .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === label);

async function mount(commands?: SelectionCommands) {
  const ticket = store.beginProjectListRequest();
  store.publishProjectList(ticket, [{ id: "alpha", path: "/work/alpha", name: "alpha", createdAt: 1 } satisfies Project]);
  store.activateProject("alpha");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(Harness, commands ? { commands } : {})); });
  return {
    async unmount() {
      await act(async () => { collapse(); });
      await act(async () => { root.unmount(); });
      host.remove();
    },
  };
}

test("a touch selection summons the strip beside the words, never the floating toolbar", async () => {
  const view = await mount();
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    assert.equal(strip(), null, "it waits for the long-press selection to settle");
    await sleep(PAST_SETTLE_MS);
    const shown = strip();
    assert.ok(shown, "strip mounted");
    assert.equal(shown.parentElement?.className, "selection-strip-frame");
    assert.equal(shown.parentElement?.parentElement, document.body, "portaled out of the timeline");
    assert.equal(shown.dataset.phase, "open");
    assert.equal(document.querySelector(".selection-menu"), null, "no floating toolbar on touch");
    assert.deepEqual(labels(), ["Quote", "Copy", "New session"], "Share appears only where the platform has a share sheet");
    assert.deepEqual(
      [...shown.querySelector(".selection-strip-signs")!.children].map((part) => (part as HTMLElement).dataset.action ?? part.className),
      ["quote", "copy", "selection-strip-rule", "session"],
      "what leads elsewhere stands apart",
    );

    // Dragging a handle extends the selection: the strip is out of its way and comes back.
    await act(async () => { extend(23); });
    assert.ok(shown.hasAttribute("data-moving"));
    await sleep(PAST_EXIT_MS);
    assert.equal(shown.hasAttribute("data-moving"), false);
    assert.equal(strip(), shown, "same strip, no remount while the handles move");
  } finally {
    await view.unmount();
  }
});

test("New session starts one in this project with the selection as its unsent draft", async () => {
  const view = await mount();
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    await act(async () => { action("New session")!.click(); });
    const intent = store.getState().newSessionIntent;
    assert.ok(intent, "a new session is on its way");
    assert.match(JSON.stringify(intent), /> Polyth/);
    assert.equal(document.getSelection()!.isCollapsed, true, "selection cleared");
  } finally {
    await view.unmount();
  }
});

test("Quote inserts a markdown quote, clears the selection, and the strip exits before unmounting", async () => {
  const view = await mount();
  const inserts: string[] = [];
  const onInsert = (e: Event) => { inserts.push(String((e as CustomEvent).detail)); };
  window.addEventListener(COMPOSER_QUOTE, onInsert);
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    await act(async () => { action("Quote")!.click(); });
    assert.deepEqual(inserts, ["> Polyth\n\n"]);
    assert.equal(document.getSelection()!.isCollapsed, true, "selection cleared");
    assert.equal(strip()?.dataset.phase, "closing", "presentation-only exit frame");
    await sleep(PAST_EXIT_MS);
    assert.equal(strip(), null);
  } finally {
    window.removeEventListener(COMPOSER_QUOTE, onInsert);
    await view.unmount();
  }
});

test("a tap that collapses the selection under the strip still runs Copy, then the strip leaves", async () => {
  const view = await mount();
  clipboardWrites.length = 0;
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(7, 12); });
    await sleep(PAST_SETTLE_MS);
    const copy = action("Copy")!;
    await act(async () => { pointer("pointerdown", copy, { pointerType: "touch" }); });
    // Some engines collapse the selection on the tap, before its click.
    await act(async () => { collapse(); });
    assert.equal(strip()?.dataset.phase, "open", "a finger on the strip holds it open");
    await act(async () => { pointer("pointerup", copy, { pointerType: "touch" }); });
    await act(async () => { copy.click(); });
    await sleep(20);
    assert.deepEqual(clipboardWrites, ["keeps"]);
    assert.equal(copy.dataset.state, "done");
    assert.equal(copy.getAttribute("aria-label"), "Copied");
    await sleep(500);
    assert.equal(strip()?.dataset.phase, "open", "the outcome stays readable through the hold release");
    await sleep(900);
    assert.equal(strip(), null);
  } finally {
    await view.unmount();
  }
});

test("a package action stands under the signs with its name and runs on the strip's copy of a collapsed selection", async () => {
  const runs: Array<Record<string, unknown>> = [];
  const off = registerSlot("session.selection.actions", "test.keep", () => null, 10, {
    selectionAction: { label: "Keep", title: "Keep this", run: (context: Record<string, unknown>) => { runs.push(context); } },
  });
  const skipped = registerSlot("session.selection.actions", "test.never", () => null, 20, {
    selectionAction: { label: "Never", available: () => false, run: () => { throw new Error("unavailable action ran"); } },
  });
  const view = await mount();
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(7, 12); });
    await sleep(PAST_SETTLE_MS);
    assert.deepEqual(labels(), ["Quote", "Copy", "New session", "Keep"], "an unavailable one is left out");
    assert.equal(action("Keep")!.className, "selection-strip-named");
    const keep = action("Keep")!;
    await act(async () => { pointer("pointerdown", keep, { pointerType: "touch" }); });
    await act(async () => { collapse(); });
    await act(async () => { pointer("pointerup", keep, { pointerType: "touch" }); });
    await act(async () => { keep.click(); });
    assert.equal(runs.length, 1);
    assert.equal(runs[0]!.text, "keeps");
    assert.equal(runs[0]!.eventSeq, 7);
    assert.equal(runs[0]!.messageRole, "assistant");
    assert.equal(runs[0]!.projectId, "alpha");
    await sleep(PAST_EXIT_MS);
    assert.equal(strip() === null, true, "the strip leaves after the action");
  } finally {
    await view.unmount();
    off();
    skipped();
  }
});

test("a mouse selection keeps the desktop floating toolbar", async () => {
  const view = await mount();
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "mouse" }); });
    await act(async () => { select(0, 6); });
    await act(async () => {
      document.dispatchEvent(new MouseEventCtor("mouseup", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await sleep(PAST_SETTLE_MS);
    assert.equal(strip(), null);
    assert.ok(document.querySelector(".selection-menu"));
  } finally {
    await view.unmount();
  }
});

test("a surface with its own commands gets the same strip and toolbar, aimed at its composer", async () => {
  const calls: string[] = [];
  const inserts: string[] = [];
  const onInsert = (e: Event) => { inserts.push(String((e as CustomEvent).detail)); };
  window.addEventListener(COMPOSER_QUOTE, onInsert);
  // A package action is about a chat's transcript, which this surface is not.
  const off = registerSlot("session.selection.actions", "test.remember", () => null, 10, {
    selectionAction: { label: "Remember", run: () => { calls.push("package"); } },
  });
  const view = await mount({
    quote: (text) => { calls.push(`quote:${text}`); },
    startNew: { label: "New conversation", title: "Start a new conversation", run: (text) => { calls.push(`new:${text}`); } },
  });
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    assert.deepEqual(
      labels(),
      ["Quote", "Copy", "New conversation"],
    );
    await act(async () => { action("New conversation")!.click(); });
    assert.equal(document.getSelection()!.isCollapsed, true, "selection cleared");
    await sleep(PAST_EXIT_MS);

    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(7, 12); });
    await sleep(PAST_SETTLE_MS);
    await act(async () => { action("Quote")!.click(); });
    await sleep(PAST_EXIT_MS);
    // The surface gets the selection as it is and quotes it its own way;
    // Chat's composer hears nothing.
    assert.deepEqual(calls, ["new:Polyth", "quote:keeps"]);
    assert.deepEqual(inserts, []);

    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "mouse" }); });
    await act(async () => { select(0, 6); });
    await act(async () => {
      document.dispatchEvent(new MouseEventCtor("mouseup", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    assert.deepEqual(
      [...document.querySelectorAll(".selection-menu button")].map((n) => n.textContent),
      ["Quote in reply", "New conversation", "Copy"],
    );
  } finally {
    window.removeEventListener(COMPOSER_QUOTE, onInsert);
    off();
    await view.unmount();
  }
});

test("a surface with nothing new to start offers Quote and Copy only", async () => {
  const view = await mount({ quote: () => {}, startNew: null });
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    assert.deepEqual(
      labels(),
      ["Quote", "Copy"],
    );
  } finally {
    await view.unmount();
  }
});

test("a conversation with a chat behind its words offers the way to the whole of it", async () => {
  const quoted: string[] = [];
  const opened: Array<{ text: string; connected: boolean }> = [];
  const view = await mount({
    quote: (text) => { quoted.push(text); }, startNew: null,
    whole: {
      label: "Whole session",
      at: (words) => (words.closest(".msg") ? (from, text) => { opened.push({ text, connected: from.isConnected }); } : null),
    },
  });
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    assert.deepEqual(labels(), ["Quote", "Copy", "Whole session"]);
    // While the handles move it steps aside, and it comes back with the words chosen by then.
    await act(async () => { extend(10); });
    assert.ok(strip()!.hasAttribute("data-moving"));
    await sleep(PAST_EXIT_MS);
    assert.equal(strip()!.hasAttribute("data-moving"), false);
    await act(async () => { action("Whole session")!.click(); });
    assert.deepEqual(opened, [{ text: "Polyth kee", connected: true }], "it is asked while its sign still stands");
    assert.equal(document.getSelection()!.isCollapsed, true);
    await sleep(PAST_EXIT_MS);
    assert.equal(strip(), null);

    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    await act(async () => { action("Quote")!.click(); });
    assert.deepEqual(quoted, ["Polyth"]);
  } finally {
    await view.unmount();
  }
});

test("a conversation without a field of its own offers no Quote", async () => {
  const view = await mount({ quote: null, startNew: null });
  try {
    await act(async () => { pointer("pointerdown", document.getElementById("line")!, { pointerType: "touch" }); });
    await act(async () => { select(0, 6); });
    await sleep(PAST_SETTLE_MS);
    assert.deepEqual(labels(), ["Copy"]);
  } finally {
    await view.unmount();
  }
});
