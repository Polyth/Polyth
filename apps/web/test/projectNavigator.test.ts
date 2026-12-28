// A project whose template asks for `navigator: "home"` is an entry into its
// package's page: the navigator keeps only that package's rows under it, folded
// until the person opens them, and New chat opens the page with the compose
// resource instead of the new-chat screen. Everything else stays an ordinary
// project, including a template whose page is missing or belongs to another
// package.
import test from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";

const dom = new Window();
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });

const { registerPage } = await import("../src/pages.ts");
const { registerProjectTemplate } = await import("../src/projectTemplates.ts");
const { registerSlot } = await import("../src/slots.ts");
const store = await import("../src/store.ts");
const { getExpandedProjects, setExpandedProjects } = await import("../src/expandedProjects.ts");
const { awaitListingClaims, settleListingClaims } = await import("../src/sessionListing.ts");
const {
  PROJECT_HOME_COMPOSE, foreignLeadingSections, newChatProjects, openProjectHome, pressProjectHome, projectFoldId,
  projectHomeNavigator, projectHomePending, projectShowsOpen, startNewChat, startProjectChat,
} = await import("../src/projectNavigator.ts");

const project = (id: string, template?: string) => ({
  id, name: id, path: `/tmp/${id}`, createdAt: 1,
  ...(template ? { composition: { version: 1 as const, directions: [], packageOverrides: {}, template } } : {}),
});

function template(id: string, owner: string, extra: { homePageId?: string; navigator?: "home" }) {
  return registerProjectTemplate({
    id, ownerPackageId: owner, label: () => id, description: () => "", icon: "coach", ...extra,
  });
}

const off = [
  registerPage({ id: "pkg.home", title: "Home", ownerPackageId: "pkg", component: () => null }),
  registerPage({ id: "other.home", title: "Other", ownerPackageId: "other", component: () => null }),
  template("pkg.menu", "pkg", { homePageId: "pkg.home", navigator: "home" }),
  template("pkg.plain", "pkg", { homePageId: "pkg.home" }),
  template("pkg.no-page", "pkg", { navigator: "home" }),
  template("pkg.gone-page", "pkg", { homePageId: "pkg.missing", navigator: "home" }),
  template("pkg.foreign-page", "pkg", { homePageId: "other.home", navigator: "home" }),
  registerSlot("sidebar.project.leading", "pkg.menu-rows", () => null, 5, undefined, "pkg"),
  registerSlot("sidebar.project.leading", "other.section", () => null, 10, undefined, "other"),
  registerSlot("sidebar.project.leading", "host.rows", () => null, 20),
];
test.after(() => { for (const dispose of off) dispose(); });

test("only a template that asks for it, with its own registered page, gets the home navigator", () => {
  assert.deepEqual(projectHomeNavigator(project("a", "pkg.menu")), { pageId: "pkg.home", ownerPackageId: "pkg" });
  assert.equal(projectHomeNavigator(project("a")), undefined, "an ordinary project");
  assert.equal(projectHomeNavigator(project("a", "pkg.plain")), undefined, "a home page alone keeps the chat list");
  assert.equal(projectHomeNavigator(project("a", "pkg.no-page")), undefined);
  assert.equal(projectHomeNavigator(project("a", "pkg.gone-page")), undefined, "a missing page never hides the chats");
  assert.equal(projectHomeNavigator(project("a", "pkg.foreign-page")), undefined, "another package's page is not its home");
  assert.equal(projectHomeNavigator(project("a", "unknown.template")), undefined);
  assert.equal(projectHomeNavigator(null), undefined);
});

test("the project keeps only its own package's leading rows", () => {
  const home = projectHomeNavigator(project("a", "pkg.menu"));
  assert.ok(home);
  const excluded = foreignLeadingSections(home);
  assert.ok(excluded.includes("other.section"), "another package's section is left out");
  assert.ok(excluded.includes("host.rows"), "an unowned contribution is left out");
  assert.ok(!excluded.includes("pkg.menu-rows"), "the owner's rows stay");
});

test("New chat opens the home page's composer; an ordinary project gets the new-chat screen", () => {
  const menu = project("menu", "pkg.menu");
  const plain = project("plain");
  store.publishProjectList(store.beginProjectListRequest(), [menu, plain]);
  store.activateProject("plain");

  startProjectChat(menu);
  assert.deepEqual(store.getState().activePage, { pageId: "pkg.home", resource: PROJECT_HOME_COMPOSE });
  assert.equal(store.getState().activeProjectId, "menu", "the page opens in its project");
  assert.notEqual(store.getState().newSessionIntent?.projectId, "menu", "no new-chat screen was chosen for it");

  assert.equal(openProjectHome(menu), true);
  assert.deepEqual(store.getState().activePage, { pageId: "pkg.home", resource: null }, "the row opens the page itself");

  assert.equal(openProjectHome(plain), false);
  startProjectChat(plain);
  assert.equal(store.getState().activePage, null, "an ordinary project leaves the page");
  assert.equal(store.getState().activeProjectId, "plain");
  assert.equal(store.getState().newSessionIntent?.projectId, "plain");
});

test("the new-chat screen offers no project that is written to on its own page", () => {
  const ids = (projects: Parameters<typeof newChatProjects>[0]) => newChatProjects(projects as ReturnType<typeof project>[]).map((p) => p.id);
  const plain = project("np-plain");
  assert.deepEqual(
    ids([project("np-menu", "pkg.menu"), plain, project("np-page", "pkg.plain"), project("np-gone", "pkg.gone-page")]),
    ["np-plain", "np-page", "np-gone"],
    "a home page beside a chat list, or a missing one, leaves an ordinary project",
  );
  awaitListingClaims();
  try {
    assert.deepEqual(ids([project("np-late", "late.menu"), plain]), ["np-plain"], "nor one whose package is still to say");
  } finally {
    settleListingClaims();
  }
  assert.deepEqual(ids([project("np-late", "late.menu"), plain]), ["np-late", "np-plain"], "a package that never came leaves an ordinary project");
});

test("New chat with no project named never lands on such a project: it opens the ordinary one used last", () => {
  const menu = project("nc-menu", "pkg.menu");
  const quiet = project("nc-quiet");
  const busy = project("nc-busy");
  store.publishProjectList(store.beginProjectListRequest(), [menu, quiet, busy]);
  const at = Date.now();
  store.upsertSessions([
    { id: "nc-1", projectId: "nc-busy", title: "one", status: "idle", createdAt: at, updatedAt: at, lastTurnAt: at },
    { id: "nc-2", projectId: "nc-menu", title: "two", status: "idle", createdAt: at, updatedAt: at, lastTurnAt: at },
  ] as never);

  assert.equal(openProjectHome(menu), true);
  startNewChat();
  assert.equal(store.getState().activePage, null, "the page gives way");
  assert.equal(store.getState().activeProjectId, "nc-busy");
  assert.equal(store.getState().newSessionIntent?.projectId, "nc-busy");

  store.activateProject("nc-quiet");
  startNewChat();
  assert.equal(store.getState().activeProjectId, "nc-quiet", "an ordinary project keeps its own new chat");
  assert.equal(store.getState().newSessionIntent?.projectId, "nc-quiet");

  const late = project("nc-late", "late.menu");
  awaitListingClaims();
  try {
    store.publishProjectList(store.beginProjectListRequest(), [late, busy]);
    store.activateProject("nc-late");
    startNewChat();
    assert.equal(store.getState().activeProjectId, "nc-busy", "nor on one whose package is still to say");
  } finally {
    settleListingClaims();
  }

  store.publishProjectList(store.beginProjectListRequest(), [menu]);
  store.activateProject("nc-menu");
  startNewChat();
  assert.deepEqual(store.getState().activePage, { pageId: "pkg.home", resource: PROJECT_HOME_COMPOSE }, "with no ordinary project, its own composer");
});

test("the menu starts folded; a press opens it with the page, the next one only folds it", () => {
  const menu = project("fold", "pkg.menu");
  const plain = project("fold-plain");
  store.publishProjectList(store.beginProjectListRequest(), [menu, plain]);
  store.activateProject("fold-plain");
  // The navigators open the list of every project the person enters.
  setExpandedProjects(new Set(["fold", "fold-plain"]));
  const open = (p: Parameters<typeof projectFoldId>[0]) => getExpandedProjects().has(projectFoldId(p));
  assert.equal(open(plain), true, "an ordinary project's list is open");
  assert.equal(open(menu), false, "entering a home project does not unfold its menu");

  assert.equal(pressProjectHome(menu), true);
  assert.equal(open(menu), true);
  assert.deepEqual(store.getState().activePage, { pageId: "pkg.home", resource: null });

  store.activateProject("fold-plain");
  assert.equal(pressProjectHome(menu), false, "folding opens nothing");
  assert.equal(open(menu), false);
  assert.equal(store.getState().activeProjectId, "fold-plain", "the person stays where they were");
  assert.equal(open(plain), true, "other projects keep their folds");
});

test("at launch a template's project stays folded until its package is heard", () => {
  const late = project("late", "late.menu");
  setExpandedProjects(new Set(["late"]));
  awaitListingClaims();
  try {
    assert.equal(projectHomePending(late), true);
    assert.equal(getExpandedProjects().has(projectFoldId(late)), false, "no list flashes before the menu's own fold");
    store.publishProjectList(store.beginProjectListRequest(), [late, project("late-plain")]);
    store.activateProject("late-plain");
    assert.equal(pressProjectHome(late), true, "a press this early still enters the project");
    assert.equal(store.getState().activeProjectId, "late", "whose page comes on screen with its package");
    assert.equal(getExpandedProjects().has(projectFoldId(late)), true);
    assert.equal(projectShowsOpen(late, getExpandedProjects()), false, "nothing to show yet");
    assert.equal(pressProjectHome(late), true, "nor to fold: its row looks folded, so a press goes in again");
    assert.equal(getExpandedProjects().has(projectFoldId(late)), true);
    assert.equal(projectHomePending(project("a", "pkg.menu")), false, "its template is here already");
    assert.equal(projectHomePending(project("a")), false, "an ordinary project waits for nobody");
  } finally {
    settleListingClaims();
  }
  assert.equal(projectHomePending(late), false);
  assert.equal(projectFoldId(late), "late", "a package that never came leaves an ordinary list");
});
