// Session kinds (`host.sessions.registerKind`): a package's chats list among
// ordinary chats with the kind's icon, and opening one presents the kind's
// surface over it. Pins sessionKinds.ts and its navigation in
// profileNavigation.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});

const store = await import("../src/store.ts");
const { registerSurface } = await import("../src/surfaces.ts");
const { sessionPurposesOfPackage } = await import("../src/workbench/profiles.ts");
const { getActiveProfileId, setWorkbenchProject } = await import("../src/workbench/store.ts");
const { registerSessionKind, sessionKindOf } = await import("../src/sessionKinds.ts");
const { sessionLeadMark } = await import("../src/sessionLead.ts");
const nav = await import("../src/workbench/profileNavigation.ts");
const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

const PURPOSE = "video-kind-test";
const SURFACE = "video-kind-surface";
const PROJECT = "p-session-kind";
const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve();
};
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, projectId: PROJECT, title: id, status: "idle" as const, createdAt: 1, updatedAt: 1, ...extra,
});

test("a session kind's chat opens its surface over the chat and stays in the ordinary lane", async () => {
  const offSurface = registerSurface({
    id: SURFACE,
    capabilityId: SURFACE,
    title: "Studio",
    order: 92,
    component: () => null,
    presentation: { kind: "workspace", defaultRatio: 0.6, minWidth: 320, preferredMaxWidth: 1400, keepAlive: true, escape: "close" },
  });
  const offKind = registerSessionKind({ purpose: PURPOSE, label: "Video", icon: "clapperboard", surface: SURFACE, ownerPackageId: "video-pkg" });
  try {
    assert.equal(sessionKindOf(PURPOSE)?.surface, SURFACE);
    assert.deepEqual(sessionPurposesOfPackage("video-pkg"), [PURPOSE], "the owner is remembered for cleanup");

    store.activateProject(PROJECT);
    setWorkbenchProject(PROJECT);
    store.setSessions(PROJECT, [row("chat-1"), row("video-1", { purpose: PURPOSE }), row("video-2", { purpose: PURPOSE })]);
    store.activateSession("chat-1");
    await flush();
    assert.equal(store.getState().railPlugin, null);

    // Opening a video chat: the studio covers it; the device stays in Chat.
    store.activateSession("video-1");
    await flush();
    assert.equal(getActiveProfileId(), "conversation");
    assert.equal(store.getState().railPlugin, SURFACE);
    assert.equal(store.getState().paneMode, "fullscreen");

    // Another chat of the kind keeps the surface.
    store.activateSession("video-2");
    await flush();
    assert.equal(store.getState().railPlugin, SURFACE);

    // Closing the surface reveals the chat beneath, and it stays revealed.
    store.closeWorkspacePane();
    await flush();
    assert.equal(store.getState().activeSessionId, "video-2");
    assert.equal(store.getState().railPlugin, null);

    // Opening it again (the return control) covers the chat again.
    store.openWorkspacePane(SURFACE);
    await flush();
    assert.equal(store.getState().paneMode, "fullscreen");

    // An ordinary chat closes it like any unpinned window.
    store.activateSession("chat-1");
    await flush();
    assert.equal(store.getState().railPlugin, null);

    // A new chat of the kind (the package's "new video") opens under the
    // surface, and the chat its first send creates keeps it.
    store.startNewSession(PROJECT, { purpose: PURPOSE });
    await flush();
    assert.equal(store.getState().newSessionIntent?.purpose, PURPOSE);
    assert.equal(store.getState().railPlugin, SURFACE);
    store.activateSession("video-3");
    await flush();
    assert.equal(store.getState().railPlugin, SURFACE, "a just-created chat is judged by the intent it was sent from");

    // An ordinary New chat carries no purpose and closes it.
    store.startNewSession(PROJECT);
    await flush();
    assert.equal(store.getState().newSessionIntent?.purpose, undefined);
    assert.equal(store.getState().railPlugin, null);
  } finally {
    offKind();
    offSurface();
    store.closeWorkspacePane();
  }
});

test("a live kind's chats list in the ordinary lane with their children; a disabled package's leave it", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const sessions = [{ id: "chat" }, { id: "v", purpose: PURPOSE }, { id: "child", parentId: "v" }];
  const seen: { ids: string[] } = { ids: [] };
  function Probe() {
    seen.ids = nav.useLaneSessions(sessions).map((session) => session.id);
    return null;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  const off = registerSessionKind({ purpose: PURPOSE, label: "Video", icon: "clapperboard", surface: SURFACE, ownerPackageId: "video-pkg" });
  await act(async () => { root.render(createElement(Probe)); });
  assert.deepEqual(seen.ids, ["chat", "v", "child"]);
  // Its package off: the purpose stays the package's, so its chats leave the
  // ordinary list (Settings offers their cleanup) instead of passing as chats.
  await act(async () => { off(); });
  assert.deepEqual(seen.ids, ["chat"]);
  await act(async () => root.unmount());
});

test("the row's lead slot shows the kind's icon at rest; live state wins", () => {
  const regular = { kind: "regular" } as never;
  assert.equal(sessionLeadMark({ status: regular, opening: false, conversation: false, pinned: false, kind: true }), "kind");
  assert.equal(sessionLeadMark({ status: regular, opening: false, conversation: false, pinned: true, kind: true }), "kind");
  assert.equal(sessionLeadMark({ status: { kind: "working" } as never, opening: false, conversation: false, pinned: false, kind: true }), "working");
  assert.equal(sessionLeadMark({ status: regular, opening: false, conversation: false, pinned: false }), null);
});
