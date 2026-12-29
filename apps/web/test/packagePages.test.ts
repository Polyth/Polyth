// Package pages take Chat's place in the main canvas, the way a chat opens
// from the navigator (an agent's own screen). Mounted through a real React
// root: the page renders instead of Chat and gives the canvas back on every
// chat navigation, a project switch drops another project's page, a throwing
// page stays isolated, and the package host reports and cleans up its page.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window();
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
// The package host imports real .tsx primitives.
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { registerWorkspaceSurface } = await import("../src/workspace/surfaceRegistry.ts");
const { registerPage } = await import("../src/pages.ts");
const { default: WorkspaceHost } = await import("../src/components/workspace/WorkspaceHost.ts");
const { webPackageHost } = await import("../src/packages/webHost.ts");
const store = await import("../src/store.ts");

function seedProjects(...ids: string[]): void {
  store.publishProjectList(store.beginProjectListRequest(), ids.map((id) => ({ id, name: id, path: `/tmp/${id}`, createdAt: 1 })));
}

async function mountHost() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(WorkspaceHost)); });
  return {
    container,
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

const offChat = registerWorkspaceSurface({
  id: "session",
  title: "Chat",
  order: 0,
  component: () => createElement("div", { className: "probe-chat" }, "chat surface"),
});
const offPage = registerPage({
  id: "agents",
  title: "Agents",
  component: ({ resource, projectId }) => createElement("div", { className: "probe-page" }, `agent ${resource ?? "home"} in ${projectId ?? "-"}`),
});

test("a registered page takes Chat's place and gives the canvas back", async () => {
  seedProjects("p1");
  store.activateProject("p1");
  const view = await mountHost();
  try {
    assert.match(view.container.textContent ?? "", /chat surface/);
    assert.equal(store.openPage("missing", "x"), false, "an unknown page is refused");
    assert.equal(store.getState().activePage, null);

    await act(async () => { assert.equal(store.openPage("agents", "a1"), true); });
    assert.match(view.container.textContent ?? "", /agent a1 in p1/);
    assert.equal(view.container.querySelector(".probe-chat"), null, "Chat is not on screen behind it");
    assert.equal(view.container.querySelector(".page-canvas")?.getAttribute("aria-label"), "Agents");

    await act(async () => { store.openPage("agents", "a2"); });
    assert.match(view.container.textContent ?? "", /agent a2/, "another agent replaces the page");

    await act(async () => { store.closePage(); });
    assert.match(view.container.textContent ?? "", /chat surface/);
  } finally {
    await view.unmount();
  }
});

test("opening a chat or switching project returns the canvas to Chat; the same project keeps the page", async () => {
  seedProjects("p1", "p2");
  store.activateProject("p1");
  store.openPage("agents", "a1");
  store.showSessionChat();
  assert.equal(store.getState().activePage, null, "a chat opened by the person replaces the page");

  store.openPage("agents", "a1");
  store.activateProject("p1");
  assert.deepEqual(store.getState().activePage, { pageId: "agents", resource: "a1" }, "re-activating the project keeps it");

  store.activateProject("p2");
  assert.equal(store.getState().activePage, null, "another project's page never stays over this one");

  store.openPage("agents", "a1");
  store.closeAllModules();
  assert.equal(store.getState().activePage, null, "dismissing every module returns to Chat");
});

test("a page opened for another project moves the workspace there", () => {
  seedProjects("p1", "p2");
  store.activateProject("p1");
  store.activateSession(null);
  assert.equal(store.openPage("agents", "a9", { projectId: "p2" }), true);
  assert.equal(store.getState().activeProjectId, "p2");
  assert.deepEqual(store.getState().activePage, { pageId: "agents", resource: "a9" });
  store.closePage();
});

test("a page that throws is isolated behind its boundary", async () => {
  seedProjects("p1");
  store.activateProject("p1");
  const off = registerPage({ id: "broken", title: "Broken", component: () => { throw new Error("boom"); } });
  const errors = console.error;
  console.error = () => {};
  const view = await mountHost();
  try {
    await act(async () => { store.openPage("broken", null); });
    assert.ok(view.container.querySelector(".page-canvas"), "the canvas frame survives");
    assert.doesNotMatch(view.container.textContent ?? "", /chat surface/);
  } finally {
    console.error = errors;
    store.closePage();
    off();
    await view.unmount();
  }
});

test("the package host reports the open page and takes it away with its package", () => {
  seedProjects("p1");
  store.activateProject("p1");
  const off = webPackageHost.pages!.register({ id: "notes", title: "Notes", component: () => null });
  assert.equal(webPackageHost.navigation.openPage!("notes", "n1"), true);
  assert.deepEqual(webPackageHost.store.getSnapshot().activePage, { pageId: "notes", resource: "n1" });
  off();
  assert.equal(store.getState().activePage, null, "a disabled package's page closes");
  assert.equal(webPackageHost.store.getSnapshot().activePage, null);
});

test("switching to Canvas from a page leaves the page; without a chat it opens the first listed one", async () => {
  const { switchWorkspaceMode } = await import("../src/workbench/profileNavigation.ts");
  const { setWorkbenchProject, rememberWorkbenchProfileSession } = await import("../src/workbench/store.ts");
  const { getWorkspaceContentMode } = await import("../src/widgets/workspaceMode.ts");
  seedProjects("p-canvas");
  store.activateProject("p-canvas");
  setWorkbenchProject("p-canvas");
  const row = (id: string, at: number, extra: Record<string, unknown> = {}) => ({
    id, projectId: "p-canvas", title: id, status: "idle" as const, createdAt: at, updatedAt: at, lastTurnAt: at, ...extra,
  });
  store.setSessions("p-canvas", [
    row("older", 1),
    row("newest", 3),
    row("child", 4, { parentId: "older" }),
    row("gone", 5, { status: "archived" }),
  ]);

  store.activateSession("older");
  store.openPage("agents", "a1");
  switchWorkspaceMode("widgets");
  assert.equal(store.getState().activePage, null, "the page no longer covers the workspace");
  assert.equal(getWorkspaceContentMode(), "widgets");
  assert.equal(store.getState().activeSessionId, "older", "the chat behind the page stays");

  store.activateSession(null);
  rememberWorkbenchProfileSession("conversation", null);
  store.openPage("agents", "a1");
  switchWorkspaceMode("widgets");
  assert.equal(store.getState().activePage, null);
  assert.equal(store.getState().newSessionIntent, null, "no empty new chat");
  assert.equal(store.getState().openingSessionId, "newest", "the first listed chat opens");
  store.setOpeningSession(null);
});

test.after(() => {
  offPage();
  offChat();
});

// ---- project templates -------------------------------------------------------

const { updateScopedDraftRecord } = await import("../src/draftRecord.ts");
const { registerProjectTemplate, getProjectTemplate, listProjectTemplates, subscribeProjectTemplates, projectTemplatesVersion } =
  await import("../src/projectTemplates.ts");

const template = (over: Record<string, unknown> = {}) => ({
  id: "t.home", label: () => "T", description: () => "d", icon: "target", homePageId: "t.page", ...over,
});
const COMPOSITION = { version: 1 as const, directions: [], packageOverrides: {}, template: "t.home" };
function seedTemplated(id: string): void {
  store.publishProjectList(store.beginProjectListRequest(), [{ id, name: id, path: `/tmp/${id}`, createdAt: 1, composition: COMPOSITION }]);
}

test("the template registry registers, replaces and unregisters only its own", () => {
  let notified = 0;
  const off = subscribeProjectTemplates(() => { notified += 1; });
  const first = template();
  const second = template({ label: () => "T2" });
  const disposeFirst = registerProjectTemplate(first);
  const disposeSecond = registerProjectTemplate(second);
  assert.equal(listProjectTemplates().filter((item) => item.id === "t.home").length, 1);
  assert.equal(getProjectTemplate("t.home")!.label(), "T2");
  disposeFirst();
  assert.equal(getProjectTemplate("t.home")!.label(), "T2", "a superseded registration is a no-op");
  const version = projectTemplatesVersion();
  disposeSecond();
  assert.equal(getProjectTemplate("t.home"), undefined);
  assert.equal(projectTemplatesVersion(), version + 1);
  assert.equal(notified >= 3, true);
  off();
});

test("the package host reports the template of a project and drops it with the package", () => {
  seedTemplated("p1");
  assert.equal(webPackageHost.projectTemplates?.of?.("p1"), undefined, "unregistered: nothing");
  const dispose = webPackageHost.projectTemplates!.register(template());
  assert.equal(webPackageHost.projectTemplates!.of!("p1")?.id, "t.home");
  dispose();
  assert.equal(webPackageHost.projectTemplates!.of!("p1"), undefined);
});

test("a templated project opens on its home page; a page opened on purpose or a missing one changes that", async () => {
  const offPage2 = registerPage({ id: "t.page", title: "T page", component: ({ projectId, projectHome }) => createElement("div", { className: "probe-home" }, `home ${projectId ?? "-"} ${projectHome ? "as-home" : "opened"}`) });
  const offTemplate = registerProjectTemplate(template());
  seedTemplated("p1");
  store.activateProject("p1");
  store.activateSession(null);
  const view = await mountHost();
  const shows = (selector: string): boolean => view.container.querySelector(selector) !== null;
  try {
    assert.equal(shows(".probe-home"), true, "the home page replaces the hero");
    assert.equal(shows(".probe-chat"), false);
    assert.match(view.container.textContent ?? "", /home p1 as-home/);
    // The shell keeps its own chrome over a home page: the page is told, and
    // the canvas carries the mark the phone lane rule keys on.
    assert.equal(view.container.querySelector(".page-canvas")?.getAttribute("data-project-home"), "true");

    await act(async () => { store.openPage("agents", "a1"); });
    assert.equal(shows(".probe-home"), false, "an explicitly opened page still wins");
    assert.equal(shows(".probe-page"), true);
    assert.equal(view.container.querySelector(".page-canvas")?.hasAttribute("data-project-home"), false, "an opened page owns its whole canvas");
    await act(async () => { store.closePage(); });
    assert.equal(shows(".probe-home"), true);

    await act(async () => { offTemplate(); });
    assert.equal(shows(".probe-home"), false, "an unregistered template is an ordinary project");
    assert.equal(shows(".probe-chat"), true);
    const offTemplate2 = registerProjectTemplate(template());
    await act(async () => { offPage2(); });
    assert.equal(shows(".probe-home"), false, "an unregistered page falls back without a crash");
    assert.equal(shows(".probe-chat"), true);
    offTemplate2();
  } finally {
    await view.unmount();
  }
});

test("a new chat the person chose keeps the chat screen over the home page", async () => {
  const offPage2 = registerPage({ id: "t.page", title: "T page", component: () => createElement("div", { className: "probe-home" }, "home") });
  const offTemplate = registerProjectTemplate(template());
  seedTemplated("p1");
  seedProjects("p2");
  store.publishProjectList(store.beginProjectListRequest(), [
    { id: "p1", name: "p1", path: "/tmp/p1", createdAt: 1, composition: COMPOSITION },
    { id: "p2", name: "p2", path: "/tmp/p2", createdAt: 1 },
  ]);
  const view = await mountHost();
  const shows = (selector: string): boolean => view.container.querySelector(selector) !== null;
  const enter = async () => { await act(async () => { store.activateProject("p2"); store.activateProject("p1"); store.activateSession(null); }); };
  try {
    await enter();
    assert.equal(shows(".probe-home"), true, "entered with no intent: the home page");

    // A seed (Start a new session from this answer), a draft, a title, or a bare New chat.
    for (const options of [
      { seedMessage: { role: "assistant", text: "an answer" } as never },
      { draft: "half a thought" },
      { title: "Named" },
    ]) {
      await enter();
      await act(async () => { store.startNewSession("p1", options); });
      assert.equal(store.getState().newSessionIntent?.projectId, "p1");
      assert.equal(shows(".probe-home"), false, `kept the chat for ${Object.keys(options)[0]}`);
      assert.equal(shows(".probe-chat"), true);
    }

    // An open chat is Chat.
    await enter();
    assert.equal(shows(".probe-home"), true);
    await act(async () => { store.activateSession("s-1"); });
    assert.equal(shows(".probe-home"), false, "opening a chat shows Chat");
  } finally {
    offTemplate();
    offPage2();
    await view.unmount();
  }
});

// ---- review round ---------------------------------------------------------------

test("a template id belongs to its package on the web side too", () => {
  const dispose = registerProjectTemplate(template({ id: "alpha.home", ownerPackageId: "alpha" }));
  assert.throws(() => registerProjectTemplate(template({ id: "alpha.home", ownerPackageId: "beta" })), /must start with|already registered/);
  assert.throws(() => registerProjectTemplate(template({ id: "beta.home", ownerPackageId: "alpha" })), /must start with/);
  assert.throws(() => registerProjectTemplate(template({ id: "alphabet.home", ownerPackageId: "alpha" })), /must start with/);
  const replaced = registerProjectTemplate(template({ id: "alpha.home", ownerPackageId: "alpha", label: () => "again" }));
  assert.equal(getProjectTemplate("alpha.home")!.label(), "again", "the same owner replaces");
  replaced();
  dispose();
});

test("a home page must belong to the template's own package", async () => {
  const offPage2 = registerPage({ id: "t.page", ownerPackageId: "t", title: "T page", component: () => createElement("div", { className: "probe-home" }, "home") });
  const offTemplate = registerProjectTemplate(template({ ownerPackageId: "t" }));
  seedTemplated("p1");
  store.activateProject("p1");
  store.activateSession(null);
  const view = await mountHost();
  const shows = (selector: string): boolean => view.container.querySelector(selector) !== null;
  try {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(shows(".probe-home"), true, "the same package's page");
    await act(async () => { offTemplate(); });
    const offOther = registerProjectTemplate(template({ id: "t.home", ownerPackageId: "t", homePageId: "agents" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(shows(".probe-home"), false);
    assert.equal(shows(".probe-chat"), true, "another package's page is the ordinary hero");
    offOther();
  } finally {
    offPage2();
    await view.unmount();
  }
});

test("a draft that arrives late keeps the hero; no draft shows the home page after it is known", async () => {
  const offPage2 = registerPage({ id: "t.page", title: "T page", component: () => createElement("div", { className: "probe-home" }, "home") });
  const offTemplate = registerProjectTemplate(template());
  store.publishProjectList(store.beginProjectListRequest(), [
    { id: "p1", name: "p1", path: "/tmp/p1", createdAt: 1, composition: COMPOSITION },
    { id: "p2", name: "p2", path: "/tmp/p2", createdAt: 1 },
  ]);
  store.activateProject("p1");
  store.activateSession(null);
  const view = await mountHost();
  const shows = (selector: string): boolean => view.container.querySelector(selector) !== null;
  try {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(shows(".probe-home"), true, "no draft: the home page once known");

    // A project with an unsent draft keeps the hero, and never shows the page first.
    updateScopedDraftRecord(null, { text: "unsent words" });
    await act(async () => { store.activateProject("p2"); });
    let everShown = false;
    const observer = new (globalThis as unknown as { window: { MutationObserver: typeof MutationObserver } }).window.MutationObserver(() => {
      if (view.container.querySelector(".probe-home")) everShown = true;
    });
    observer.observe(view.container as unknown as Node, { childList: true, subtree: true });
    await act(async () => { store.activateProject("p1"); store.activateSession(null); });
    assert.equal(shows(".probe-home"), false, "the hero is there at once");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    assert.equal(shows(".probe-home"), false, "and stays once the draft is known");
    assert.equal(shows(".probe-chat"), true);
    observer.disconnect();
    assert.equal(everShown, false, "the home page never flashed before the draft was known");
    updateScopedDraftRecord(null, { text: "", attachments: [] });
  } finally {
    offTemplate();
    offPage2();
    await view.unmount();
  }
});

test("a project written to on its own page never shows an empty new-chat screen", async () => {
  const offPage2 = registerPage({ id: "t.page", title: "T page", component: () => createElement("div", { className: "probe-home" }, "home") });
  const offTemplate = registerProjectTemplate(template({ navigator: "home" }));
  seedTemplated("written");
  store.activateProject("written");
  store.activateSession(null);
  const view = await mountHost();
  const shows = (selector: string): boolean => view.container.querySelector(selector) !== null;
  try {
    // Words on their way into a new chat are never hidden behind the page.
    await act(async () => { store.startNewSession("written", { draft: "half a thought" }); });
    assert.equal(shows(".probe-home"), false);
    assert.equal(shows(".probe-chat"), true);

    // A Space that lands in it or a switch back to Chat asks for its new chat
    // with nothing to carry: its page is where that chat is written.
    await act(async () => { store.startNewSession("written", { draft: "" }); });
    assert.equal(store.getState().newSessionIntent?.projectId, "written");
    assert.equal(shows(".probe-home"), true);
    assert.equal(shows(".probe-chat"), false);

    await act(async () => { store.activateSession("s-1"); });
    assert.equal(shows(".probe-home"), false, "opening one of its chats shows Chat");
  } finally {
    offTemplate();
    offPage2();
    await view.unmount();
  }
});

test("at launch a templated project waits for its package instead of flashing the new-chat screen", async () => {
  const { awaitListingClaims, settleListingClaims } = await import("../src/sessionListing.ts");
  const page = () => registerPage({ id: "t.page", title: "T page", component: () => createElement("div", { className: "probe-home" }, "home") });
  store.publishProjectList(store.beginProjectListRequest(), [
    { id: "late", name: "late", path: "/tmp/late", createdAt: 1, composition: COMPOSITION },
    { id: "other", name: "other", path: "/tmp/other", createdAt: 1 },
  ]);
  awaitListingClaims();
  store.activateProject("other");
  store.activateProject("late");
  const view = await mountHost();
  const screen = (): string => [".probe-home", ".probe-chat", ".page-canvas[aria-busy]"]
    .filter((selector) => view.container.querySelector(selector) !== null).join(" ");
  const known = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  let off: Array<() => void> = [];
  try {
    assert.equal(screen(), ".page-canvas[aria-busy]", "before the drafts are read");
    await known();
    assert.equal(screen(), ".page-canvas[aria-busy]", "and after");
    await act(async () => { off = [page(), registerProjectTemplate(template())]; });
    assert.equal(screen(), ".probe-home", "its page, with nothing in between");
    await act(async () => { for (const dispose of off.splice(0)) dispose(); });

    // Unsent words are shown at once, not held back until the package comes.
    updateScopedDraftRecord(null, { text: "unsent words" });
    await act(async () => { store.activateProject("other"); });
    await act(async () => { store.activateProject("late"); });
    await known();
    assert.equal(screen(), ".probe-chat");
    updateScopedDraftRecord(null, { text: "", attachments: [] });

    await act(async () => { store.activateProject("other"); });
    assert.equal(screen(), ".probe-chat", "an ordinary project waits for nobody");
    await act(async () => { store.activateProject("late"); });
    await known();
    assert.equal(screen(), ".page-canvas[aria-busy]");
    await act(async () => { settleListingClaims(); });
    assert.equal(screen(), ".probe-chat", "a package that never came leaves an ordinary project");
  } finally {
    settleListingClaims();
    for (const dispose of off) dispose();
    await view.unmount();
  }
});
