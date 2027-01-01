// The sign in the chat's corner, the limit's question and the page, mounted for
// real over answers of the server.
import assert from "node:assert/strict";
import { register } from "node:module";
import { afterEach, test } from "node:test";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { SessionProjection } from "@polyth/contracts";
import type { PageDefinition, WebPackageHost } from "@polyth/web-sdk";
import type { WorkDto } from "../src/work.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; }, cancelAnimationFrame: () => {},
  IS_REACT_ACT_ENVIRONMENT: true,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { activateProjectSession, applyProjectUpsert, getState, openPage, setSessions, upsertSession, useCurrentSessionId } = await import("../../../apps/web/src/store.ts");
const { registerPage } = await import("../../../apps/web/src/pages.ts");
const { default: activate } = await import("../widgets/index.tsx");
const { setWorkLimit } = await import("../widgets/workStore.ts");

const AT = Date.now() - 60 * 60_000;
const chat = (id: string, over: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "p", title: `Chat ${id}`, status: "idle", createdAt: AT, updatedAt: AT, lastTurnAt: AT, ...over,
} as SessionProjection);
const work = (over: Partial<WorkDto> = {}): WorkDto => ({
  sessionId: "main", title: "Chat main", total: 2, working: 1, waits: false, cost: 51, editable: true, startedAt: AT, busy: false, done: 1, asks: [],
  entries: [
    { kind: "helper", id: "h1", title: "Reads the logs", state: "working", at: AT, line: "Looks for the first failure" },
    { kind: "helper", id: "h2", title: "Fixes the bug", state: "merged", at: AT, line: "Fixed in two places" },
    { kind: "words", seq: 7, at: AT, said: [{ text: "Find out why it fails" }] },
  ],
  earlier: 0, tokens: 10, unpriced: 0, shares: [{ id: "main", title: "Chat main", cost: 51, tokens: 10 }], ...over,
});

let answer: (path: string, init?: RequestInit) => unknown;
const asked: string[] = [];
globalThis.fetch = (async (path: string, init?: RequestInit) => {
  asked.push(`${init?.method ?? "GET"} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
  const body = await answer(path, init);
  return body instanceof Response ? body : new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

const went: unknown[][] = [];
const pages = new Map<string, PageDefinition>();
const slots = new Map<string, (props: Record<string, unknown>) => unknown>();
activate({
  navigation: { openPage: (...to: unknown[]) => { went.push(["page", ...to]); } },
  conversation: {
    openSession: async (...to: unknown[]) => { went.push(["chat", ...to]); },
    revealEvent: async (...to: unknown[]) => { went.push(["event", ...to]); return true; },
  },
  pages: { register: (page: PageDefinition) => { pages.set(page.id, page); return () => {}; } },
  slots: { register: ({ slot, render }: { slot: string; render: (props: Record<string, unknown>) => unknown }) => { slots.set(slot, render); return () => {}; } },
} as unknown as WebPackageHost)();

applyProjectUpsert({ id: "p", name: "Project", path: "/p" } as never);
setSessions("p", [chat("main"), chat("h1", { parentId: "main" }), chat("h2", { parentId: "main" }), chat("alone")]);

const rest = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
let close: (() => Promise<void>) | undefined;
async function show(component: unknown): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  close = async () => { await act(async () => root.unmount()); container.remove(); };
  await act(async () => { root.render(component as ReactNode); await rest(); });
  return container;
}
const press = async (root: ParentNode, name: string | RegExp, ms?: number): Promise<void> => {
  const button = [...root.querySelectorAll<HTMLButtonElement>("button")].find((one) => {
    const label = one.getAttribute("aria-label") ?? one.textContent ?? "";
    return typeof name === "string" ? label === name : name.test(label);
  });
  assert.ok(button, `a button ${String(name)}`);
  await act(async () => { button.click(); await rest(ms); });
};
const page = (resource: string) => createElement(pages.get("work-progress")!.component as never, { resource } as never);
const inSlot = (slot: string, sessionId: string) => slots.get(slot)!({ sessionId });

afterEach(async () => { await close?.(); close = undefined; asked.length = went.length = 0; });

test("only the chat that handed something out has the sign, and it leads to its page", async () => {
  answer = (path) => work(path.includes("/alone/") ? { sessionId: "alone", total: 0 } : {});
  let root = await show(inSlot("session.header.corner", "alone"));
  assert.equal(root.innerHTML, "");
  await close!();
  asked.length = 0;
  root = await show(inSlot("session.header.corner", "h1"));
  assert.equal(root.innerHTML, "");
  assert.deepEqual(asked, [], "a helper's chat is not asked about");
  await close!();
  root = await show(inSlot("session.header.corner", "main"));
  await press(root, "Work progress");
  assert.deepEqual(went, [["page", "work-progress", "main"]]);
  await act(async () => { upsertSession(chat("main", { attention: { questions: 1, permissions: 0 } } as never)); });
  assert.ok(root.querySelector("[data-waits]"), "it says that something there waits");
  await act(async () => { upsertSession(chat("main")); });
});

test("the limit asks above the composer, and one answer goes to the server", async () => {
  const spent = work({ cost: 102, working: 0, limit: { cost: 100, ask: { spent: 102, at: AT } } });
  let refuses = true;
  answer = (_path, init) => {
    if (init?.method !== "PUT") return spent;
    return refuses ? new Response(JSON.stringify({ error: "unavailable", message: "The chat cannot be told" }), { status: 503 }) : { ...spent, limit: { cost: 150 } };
  };
  const root = await show(inSlot("session.composer.before", "main"));
  assert.match(root.textContent!, /\$102 of \$100/);
  await press(root, "Add $50");
  assert.match(root.textContent!, /\$102 of \$100/, "nothing was changed, so the question stays");
  refuses = false;
  await press(root, "Add $50");
  assert.equal(root.innerHTML, "");
  const sent = asked.filter((line) => line.startsWith("PUT"));
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /\/api\/sessions\/main\/work\/limit \{"cost":150,"say":".*\$150.*\$102.*"\}$/);
});

test("who may only read the chat sees the question without its answers", async () => {
  answer = () => work({ cost: 102, editable: false, limit: { cost: 100, ask: { spent: 102, at: AT } } });
  const root = await show(inSlot("session.composer.before", "main"));
  assert.match(root.textContent!, /\$102 of \$100/);
  assert.equal(root.querySelectorAll("button").length, 0);
});

test("the page tells how the work goes and leads to each chat", async () => {
  answer = () => work();
  const root = await show(page("main"));
  assert.match(root.querySelector("h2")!.textContent!, /^1 of 2 working/);
  assert.deepEqual([...root.querySelectorAll(".work-row strong")].map((one) => one.textContent), ["Reads the logs", "Fixes the bug"]);
  await press(root, /Spending and limit/);
  assert.deepEqual(went.splice(0), [["page", "work-progress", "main/spend"]]);
  await press(root, /Fixes the bug/, 500);
  assert.deepEqual(went.splice(0), [["chat", "h2", { back: true }]], "Back from a helper's chat leads here");
  await press(root, /Find out why it fails/, 500);
  assert.deepEqual(went, [["chat", "main"], ["event", "main", 7]]);
});

test("a page that could not be read says so and is read again", async () => {
  let broken = true;
  answer = () => broken ? new Response("{}", { status: 500 }) : work({ sessionId: "alone", total: 0, working: 0, entries: [] });
  const root = await show(page("alone"));
  assert.match(root.textContent!, /could not be read/i);
  broken = false;
  await press(root, "Retry");
  assert.match(root.textContent!, /No subagents yet/);
});

/** A work of 64 entries, of which the page reads 60 at first. */
const long = (path: string): WorkDto => {
  const wanted = Number(new URL(path, "http://x").searchParams.get("limit"));
  const entries = Array.from({ length: Math.min(64, wanted) }, (_, i) => ({ kind: "words" as const, seq: i + 1, at: AT - i, said: [{ text: `Words ${i + 1}` }] }));
  return work({ entries, earlier: 64 - entries.length });
};

test("earlier entries that could not be read are read by the next press", async () => {
  let broken = false;
  answer = (path) => broken ? new Response("{}", { status: 500 }) : long(path);
  const root = await show(page("main"));
  broken = true;
  await press(root, "Show 4 earlier");
  assert.match(String(getState().uiError), /could not be read/);
  assert.equal(root.querySelectorAll(".work-said").length, 60, "what was read stays");
  broken = false;
  await press(root, "Show 4 earlier");
  assert.equal(root.querySelectorAll(".work-said").length, 64);
});

test("a shorter answer that comes after the page asked for all of it is not shown", async () => {
  answer = long;
  const root = await show(page("main"));
  // A helper moves, so the page is to be read again in a moment.
  await act(async () => { upsertSession(chat("h2", { parentId: "main", lastTurnAt: AT + 5 })); });
  await press(root, "Show 4 earlier", 900);
  assert.equal(asked.filter((line) => line.endsWith("limit=60")).length, 2, "the shorter one was asked for again");
  assert.equal(root.querySelectorAll(".work-said").length, 64);
});

test("an answer asked for before a change is not shown after it", async () => {
  let late: ((value: unknown) => void) | undefined;
  answer = () => work({ limit: { cost: 75 } });
  const root = await show(page("main"));
  answer = (_path, init) => init?.method === "PUT" ? work({ limit: { cost: 90 } })
    : late ? work({ limit: { cost: 90 } }) : new Promise((resolve) => { late = resolve; });
  // A helper moves, the page asks; the person changes the limit before it is told.
  await act(async () => { upsertSession(chat("h1", { parentId: "main", status: "working" })); await rest(800); });
  assert.ok(late);
  await act(async () => { await setWorkLimit("main", 90, ""); late!(work({ limit: { cost: 75 } })); await rest(); });
  assert.match(root.querySelector(".work-sum")!.textContent!, /\$90/);
});

test("the chat whose page is open stays the current one in the lists", async () => {
  const off = [registerPage(pages.get("work-progress")!), registerPage({ id: "other", title: "Other", component: () => null })];
  const Current = () => createElement("i", null, useCurrentSessionId() ?? "none");
  const root = await show(createElement(Current));
  await act(async () => activateProjectSession("p", "main"));
  assert.equal(root.textContent, "main");
  await act(async () => { openPage("work-progress", "main/spend", { projectId: "p" }); });
  assert.equal(getState().activePage?.pageId, "work-progress");
  assert.equal(root.textContent, "main");
  await act(async () => { openPage("other", null, { projectId: "p" }); });
  assert.equal(root.textContent, "none", "any other page leaves every row at rest");
  for (const dispose of off) dispose();
});
