// A project whose template asks for `navigator: "home"` is an entry into its
// package's page: the navigator keeps only that package's rows under it, and
// New chat opens the page with the compose resource instead of the new-chat
// screen. Everything else stays an ordinary project, including a template
// whose page is missing or belongs to another package.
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
const {
  PROJECT_HOME_COMPOSE, foreignLeadingSections, openProjectHome, projectHomeNavigator, startProjectChat,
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
