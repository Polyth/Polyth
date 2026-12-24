// Mounted check: a chat a link opened leads with Back to the chat or package
// page the link was on; any other delegated child leads with Back to its parent
// chat; a chat with no parent offers the `session.header.back` slot, where a
// package (Agents) draws its own Back with the same host control. Where these
// lead over the real history is sessionOrigins.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { PageDefinition } from "@polyth/web-sdk";
import type { SessionProjection } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  history: dom.history,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MutationObserver: dom.MutationObserver,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// Opening a chat reads it and its history; an empty one is enough here. A chat
// that is not listed is nobody's, and nothing else is served.
const CHATS = [
  { id: "parent", projectId: "p1", title: "Release checklist", titleSource: "manual", status: "idle", createdAt: 1, updatedAt: 1 },
  { id: "child", projectId: "p1", parentId: "parent", title: "Run the smoke tests", titleSource: "manual", status: "idle", createdAt: 2, updatedAt: 2 },
  { id: "agent-run", projectId: "p1", purpose: "agent", title: "Watcher", titleSource: "manual", status: "idle", createdAt: 3, updatedAt: 3 },
] satisfies SessionProjection[];
globalThis.fetch = (async (url: string) => {
  const { pathname } = new URL(String(url), "http://localhost/");
  const [, id, rest = ""] = /^\/api\/sessions\/([^/]+)(\/.*)?$/.exec(pathname) ?? [];
  const body = rest === "/events/forward" ? { events: [], cursor: 0, highWater: 0, complete: true }
    : rest === "/events" ? [] : rest ? {} : CHATS.find((chat) => chat.id === id);
  return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404, headers: { "content-type": "application/json" } });
}) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: SessionBack } = await import("../src/components/SessionBack.tsx");
const { default: SessionBackButton } = await import("../src/components/ui/SessionBackButton.tsx");
const { registerSlot } = await import("../src/slots.ts");
const { registerPage } = await import("../src/pages.ts");
const { activateProject, activateSession, getState, setSessionOrigin, setSessions } = await import("../src/store.ts");

async function mount(element: ReturnType<typeof createElement>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  return {
    host,
    async unmount() {
      await act(async () => { root.unmount(); });
      host.remove();
    },
  };
}

test("a subagent's header goes Back to its parent chat; others offer the package slot", async () => {
  await act(async () => {
    activateProject("p1");
    setSessions("p1", CHATS);
    activateSession("child");
  });

  const child = await mount(createElement(SessionBack, { sessionId: "child", presentation: "bar" }));
  const back = child.host.querySelector<HTMLButtonElement>(".session-back--bar");
  assert.ok(back !== null, "the child leads with Back");
  assert.equal(back!.getAttribute("aria-label"), "Back to Release checklist");
  assert.equal(back!.querySelector(".session-back-label")?.textContent, "Release checklist");
  await act(async () => { back!.click(); await Promise.resolve(); });
  assert.equal(getState().activeSessionId, "parent", "Back opens the parent chat");
  await child.unmount();

  const phone = await mount(createElement(SessionBack, { sessionId: "child", presentation: "island" }));
  assert.equal(phone.host.querySelector(".session-back--island")?.getAttribute("aria-label"), "Back to Release checklist");
  await phone.unmount();

  // No parent: the host draws nothing of its own and mounts the slot.
  const ordinary = await mount(createElement(SessionBack, { sessionId: "parent", presentation: "bar" }));
  assert.equal(ordinary.host.innerHTML, "");
  await ordinary.unmount();

  const seen: unknown[] = [];
  const dispose = registerSlot("session.header.back", "test.agent-back", (context) => {
    seen.push(context);
    return createElement(SessionBackButton, { label: "Watcher", presentation: context.presentation as "bar", onBack: () => {} });
  });
  const agent = await mount(createElement(SessionBack, { sessionId: "agent-run", presentation: "bar" }));
  assert.equal(agent.host.querySelector(".session-back--bar")?.getAttribute("aria-label"), "Back to Watcher");
  assert.deepEqual(seen.at(-1), { sessionId: "agent-run", presentation: "bar" });
  await agent.unmount();
  dispose();
});

const label = (host: HTMLElement): string | null | undefined => host.querySelector(".session-back")?.getAttribute("aria-label");

test("a chat a link opened leads Back to the chat it was read in, before its own parent", async () => {
  const child = await mount(createElement(SessionBack, { sessionId: "child", presentation: "bar" }));
  assert.equal(label(child.host), "Back to Release checklist");
  await act(async () => { setSessionOrigin("child", { kind: "session", sessionId: "agent-run" }); });
  assert.equal(label(child.host), "Back to Watcher");
  await act(async () => {
    child.host.querySelector<HTMLButtonElement>(".session-back")!.click();
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  assert.equal(getState().activeSessionId, "agent-run");
  assert.equal(label(child.host), "Back to Release checklist", "spent, it is a subagent's again");

  // A chat this person can no longer open is no way back: the server says
  // nothing of it, so nothing of it is shown.
  await act(async () => {
    setSessionOrigin("child", { kind: "session", sessionId: "gone" });
    await new Promise((resolve) => setTimeout(resolve, 15));
  });
  assert.equal(label(child.host), "Back to Release checklist");
  await act(async () => { setSessionOrigin("child", null); });
  await child.unmount();
});

test("a chat opened on a package page leads Back to it, in the page's own words when it has them", async () => {
  const opened = { kind: "page", pageId: "notes", resource: "n1", projectId: "p1", depth: 5 } as const;
  const chat = await mount(createElement(SessionBack, { sessionId: "parent", presentation: "bar" }));
  await act(async () => { setSessionOrigin("parent", opened); });
  assert.equal(chat.host.innerHTML, "", "the page's package is not here (yet)");

  const page = async (back?: PageDefinition["back"]): Promise<() => Promise<void>> => {
    let dispose = (): void => {};
    await act(async () => { dispose = registerPage({ id: "notes", title: "Notes", component: () => null, ...(back ? { back } : {}) }); });
    return () => act(async () => { dispose(); });
  };
  const plain = await page();
  assert.equal(label(chat.host), "Back to Notes");
  await act(async () => { chat.host.querySelector<HTMLButtonElement>(".session-back")!.click(); });
  assert.deepEqual(getState().activePage, { pageId: "notes", resource: "n1" });
  await plain();
  assert.equal(chat.host.innerHTML, "");

  const seen: unknown[] = [];
  const named = await page(({ onBack, ...props }) => {
    seen.push(props);
    return createElement(SessionBackButton, { label: `Note ${props.resource}`, presentation: props.presentation, onBack });
  });
  assert.equal(label(chat.host), "Back to Note n1");
  assert.deepEqual(seen.at(-1), { resource: "n1", presentation: "bar" });
  await act(async () => { chat.host.querySelector<HTMLButtonElement>(".session-back")!.click(); });
  assert.deepEqual(getState().activePage, { pageId: "notes", resource: "n1" });
  await named();

  // A page whose Back breaks still has one.
  const errors = console.error;
  console.error = () => {};
  try {
    const broken = await page(() => { throw new Error("boom"); });
    assert.equal(label(chat.host), "Back to Notes");
    await broken();
  } finally {
    console.error = errors;
    await act(async () => { setSessionOrigin("parent", null); });
    await chat.unmount();
  }
});

test("a window that hides the chat title still shows the way back, on a line of its own", async () => {
  const { default: Header } = await import("../src/components/Header.tsx");
  const { UI_DEFAULTS, setUiSettings } = await import("../src/uiPrefs.ts");
  assert.deepEqual([UI_DEFAULTS.shellLayout, UI_DEFAULTS.shellTitle], ["bare", "hidden"], "what a fresh install starts with");
  await act(async () => {
    setUiSettings({ shellLayout: "bare", shellTitle: "hidden" });
    activateSession("agent-run");
    setSessionOrigin("agent-run", { kind: "session", sessionId: "parent" });
  });
  const view = await mount(createElement(Header));
  const line = () => view.host.querySelector<HTMLElement>("header.header[data-shell-bar]");
  try {
    assert.equal(line()?.dataset.shellBar, "back");
    assert.equal(label(line()!), "Back to Release checklist");
    assert.equal(line()!.textContent, "Release checklist", "Back alone: the title stays hidden");
    // An ordinary chat has none, and the styles draw no line for it.
    await act(async () => { setSessionOrigin("agent-run", null); });
    assert.equal(line()?.querySelector(".session-back") ?? null, null);
    // With the title shown, Back stands before it, as it always did.
    await act(async () => { setUiSettings({ shellTitle: "chat" }); setSessionOrigin("agent-run", { kind: "session", sessionId: "parent" }); });
    assert.equal(line()?.dataset.shellBar, "title");
    assert.equal(view.host.querySelectorAll(".session-back").length, 1);
  } finally {
    await act(async () => { setSessionOrigin("agent-run", null); setUiSettings({ shellLayout: "classic", shellTitle: "chat" }); });
    await view.unmount();
  }
});

test("in split view the focused chat's own header leads Back, and moving between the panes does not spend it", async () => {
  const { default: SessionSplitHost } = await import("../src/components/workspace/SessionSplitView.tsx");
  const { closeSessionSplit, openSessionInSplit } = await import("../src/sessionSplit.ts");
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
  // Two panes need room, which this page has only if it is told so.
  const box = dom.HTMLElement.prototype.getBoundingClientRect;
  dom.HTMLElement.prototype.getBoundingClientRect = () => new dom.DOMRect(0, 0, 1200, 800);
  await act(async () => { activateSession("agent-run"); });
  setSessionOrigin("agent-run", { kind: "session", sessionId: "parent" });
  openSessionInSplit("parent");
  const view = await mount(createElement(SessionSplitHost, { focused: null }));
  try {
    await settle();
    const pane = (role: "focused" | "companion") => view.host.querySelector<HTMLElement>(`.session-split-pane[data-role="${role}"]`)!;
    const backs = () => [pane("focused"), pane("companion")].map((side) => label(side) ?? null);
    assert.deepEqual(backs(), ["Back to Release checklist", null], "only the chat being read has a way back");
    await act(async () => { pane("companion").click(); });
    await settle();
    assert.equal(getState().activeSessionId, "parent");
    assert.deepEqual(backs(), [null, null]);
    await act(async () => { pane("companion").click(); });
    await settle();
    assert.equal(getState().activeSessionId, "agent-run");
    assert.deepEqual(backs(), ["Back to Release checklist", null]);
  } finally {
    dom.HTMLElement.prototype.getBoundingClientRect = box;
    await act(async () => { closeSessionSplit(); setSessionOrigin("agent-run", null); });
    await view.unmount();
  }
});

test("bare shell layout keeps the back control interactive", async () => {
  const { readFile } = await import("node:fs/promises");
  const css = await readFile(new URL("../src/shellLayout.css", import.meta.url), "utf8");
  assert.match(
    css,
    /body\[data-shell-layout="bare"\]\s+\.app\s*>\s*\.header\s+:is\([^)]*\.session-back[^)]*\)\s*\{\s*pointer-events:\s*auto;/s,
    "bare header enables pointer-events for the session-back control",
  );
});
