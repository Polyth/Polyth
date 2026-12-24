// Back to where a link was pressed, over the real boot, address bar and
// browser history: a chat opened from a link leads back to the chat or package
// page it was read on, also after a reload and with the browser's own Back; a
// chat chosen from a list or opened by its address leads nowhere.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost:3000/p/p1/s/reading" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  history: dom.history,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: dom.sessionStorage, configurable: true });

const chat = (id: string, projectId = "p1") => ({ id, projectId, title: `${id} title`, status: "idle" as const, createdAt: 1, updatedAt: 1 });
const CHATS = [chat("reading"), chat("linked"), chat("deeper"), chat("elsewhere", "p2"), chat("restored")];
globalThis.fetch = (async (url: string) => {
  const { pathname } = new URL(String(url), "http://localhost:3000");
  const one = /^\/api\/sessions\/([^/]+)$/.exec(pathname)?.[1];
  const body = pathname === "/api/projects"
    ? [{ id: "p1", name: "Shop", path: "/work/shop", createdAt: 1 }, { id: "p2", name: "Site", path: "/work/site", createdAt: 1 }]
    : pathname === "/api/sessions/summaries" ? { sessions: [], revision: 0, complete: true }
    : pathname.endsWith("/events/forward") ? { events: [], cursor: 0, highWater: 0, complete: true }
    : one !== undefined ? CHATS.find(({ id }) => id === one) ?? chat(one)
    : [];
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;

// What this tab knew before it was reloaded: the chat in the address had been
// opened by a link in another one. The rest is not from this build.
const KEY = "polyth.sessionOrigins.v1";
sessionStorage.setItem(KEY, JSON.stringify({
  restored: { kind: "session", sessionId: "reading" },
  linked: { kind: "somewhere" },
}));

register("./tsxHooks.mjs", import.meta.url);
const store = await import("../src/store.ts");
const { openSession, refreshProjects, returnFromSession } = await import("../src/init.ts");
const { registerPage } = await import("../src/pages.ts");
const { webPackageHost } = await import("../src/packages/webHost.ts");
const { parseSessionOrigins } = await import("../src/sessionOrigins.ts");

const settle = (ms = 25): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const origin = (id: string) => store.getState().sessionOrigins[id];
const kept = (): Record<string, unknown> => JSON.parse(sessionStorage.getItem(KEY) ?? "{}");
const shown = () => ({ chat: store.getState().activeSessionId, page: store.getState().activePage, address: location.pathname });
const from = (sessionId: string) => ({ kind: "session" as const, sessionId });
const browserBack = async (): Promise<void> => { history.back(); await settle(); };

registerPage({ id: "agents", title: "Agents", component: () => null });
await refreshProjects("boot" as never);
await settle();

test("the chat in the address opens; what this tab remembers of links survived the load", () => {
  assert.deepEqual(shown(), { chat: "reading", page: null, address: "/p/p1/s/reading" });
  assert.equal(origin("reading"), undefined, "opened by its address: it was not left for");
  assert.deepEqual(origin("restored"), from("reading"));
  assert.equal(origin("linked"), undefined, "a record this build cannot read is none");
});

test("a link leads Back through every chat it was read in, and Back is spent on the way", async () => {
  await openSession("linked", { back: true });
  await openSession("deeper", { back: true });
  assert.deepEqual([origin("linked"), origin("deeper")], [from("reading"), from("linked")]);
  assert.deepEqual(kept().deeper, from("linked"), "and a reload would still know it");

  returnFromSession("deeper");
  await settle();
  assert.deepEqual(shown(), { chat: "linked", page: null, address: "/p/p1/s/linked" });
  assert.equal(origin("deeper"), undefined);
  returnFromSession("linked");
  await settle();
  assert.equal(shown().chat, "reading");
  assert.equal(origin("reading"), undefined, "the first chat was opened by nothing");
  assert.equal(kept().linked, undefined);
});

test("two chats that name each other do not lead Back in circles", async () => {
  await openSession("linked", { back: true });
  await openSession("reading", { back: true });
  assert.deepEqual([origin("linked"), origin("reading")], [from("reading"), from("linked")]);
  returnFromSession("reading");
  await settle();
  returnFromSession("linked");
  await settle();
  assert.equal(shown().chat, "reading");
  assert.deepEqual([origin("linked"), origin("reading")], [undefined, undefined]);
});

test("a chat chosen from a list was not left for another, and one already open stays as it is", async () => {
  await openSession("linked", { back: true });
  await openSession("linked");
  assert.deepEqual(origin("linked"), from("reading"), "asked for again, it is still the chat the link opened");
  await openSession("deeper");
  await openSession("linked");
  assert.equal(origin("linked"), undefined);
  await openSession("reading");
});

test("the browser's own Back keeps the way back a chat had", async () => {
  await openSession("linked", { back: true });
  await openSession("deeper", { back: true });
  await browserBack();
  assert.deepEqual(shown(), { chat: "linked", page: null, address: "/p/p1/s/linked" });
  assert.deepEqual(origin("linked"), from("reading"));
  await openSession("reading");
});

test("a chat of another project leads Back to the project it was read in", async () => {
  await openSession("elsewhere", { back: true });
  assert.equal(store.getState().activeProjectId, "p2");
  returnFromSession("elsewhere");
  await settle();
  assert.equal(store.getState().activeProjectId, "p1");
  assert.equal(shown().chat, "reading");
});

test("a chat opened on a page leads Back to that page as it was, without adding to the history", async () => {
  store.openPage("agents", "bug-triage");
  const length = history.length;
  const depth = (history.state as { depth: number }).depth;
  await webPackageHost.conversation.openSession("linked", { back: true });
  assert.deepEqual(shown(), { chat: "linked", page: null, address: "/p/p1/s/linked" });
  assert.deepEqual(origin("linked"), { kind: "page", pageId: "agents", resource: "bug-triage", projectId: "p1", depth });
  assert.deepEqual(kept().linked, origin("linked"));

  returnFromSession("linked");
  await settle();
  assert.deepEqual(shown(), { chat: "reading", page: { pageId: "agents", resource: "bug-triage" }, address: "/p/p1/s/reading" });
  assert.equal(history.length, length + 1, "it went back, it did not go on");
  await settle(450);
  assert.deepEqual(store.getState().activePage, { pageId: "agents", resource: "bug-triage" }, "and nothing moves it afterwards");
});

test("the browser's Back from such a chat shows the page too", async () => {
  await openSession("linked", { back: true });
  assert.equal(store.getState().activePage, null);
  await browserBack();
  assert.deepEqual(shown(), { chat: "reading", page: { pageId: "agents", resource: "bug-triage" }, address: "/p/p1/s/reading" });
});

test("a page whose place in the history is gone is opened anew", async () => {
  await openSession("linked", { back: true });
  await openSession("deeper", { back: true });
  returnFromSession("deeper");
  await settle();
  assert.equal(shown().chat, "linked");
  returnFromSession("linked");
  await settle();
  assert.deepEqual(store.getState().activePage, { pageId: "agents", resource: "bug-triage" });
  store.closePage();
});

test("a package opens a chat with Back only when it asks", async () => {
  store.openPage("agents", "bug-triage");
  await webPackageHost.conversation.openSession("deeper");
  assert.equal(origin("deeper"), undefined);
});

test("another Space knows none of it", async () => {
  await openSession("linked", { back: true });
  assert.ok(origin("linked"));
  store.enterSpace("spc_other", [], null);
  assert.deepEqual(store.getState().sessionOrigins, {});
  assert.deepEqual(kept(), {});
});

test("only a whole record is a way back", () => {
  const page = { kind: "page", pageId: "agents", resource: null, projectId: "p1", depth: 2 };
  assert.deepEqual(parseSessionOrigins(JSON.stringify({ a: page, b: from("x") })), { a: page, b: from("x") });
  for (const broken of [
    { ...page, pageId: "" }, { ...page, pageId: 3 }, { ...page, resource: 4 }, { ...page, projectId: undefined }, { ...page, depth: "2" },
    { kind: "session", sessionId: "" }, { kind: "session" }, null, "x", [],
  ]) assert.deepEqual(parseSessionOrigins(JSON.stringify({ a: broken })), {}, JSON.stringify(broken));
  for (const raw of [null, "", "null", "{", "[]"]) assert.deepEqual(parseSessionOrigins(raw), {}, String(raw));
});
