// The Memory tab of an agent's page: the notebook, what the agent knows, its
// open threads, its earlier conversations and what memory costs, against a fake
// server that answers the memory routes.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { AgentMemoryItemDto, AgentSegmentDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { WebPackageHost } from "@polyth/web-sdk";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  getComputedStyle: (elt: Element) =>
    (dom as unknown as { getComputedStyle(el: Element): CSSStyleDeclaration }).getComputedStyle(elt),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "requestAnimationFrame", { configurable: true, value: (callback: FrameRequestCallback) => { callback(0); return 1; } });
Object.defineProperty(globalThis, "cancelAnimationFrame", { configurable: true, value: () => {} });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

register("./tsxHooks.mjs", import.meta.url);

const { act, createElement, Fragment, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: AgentMemoryTab } = await import("../widgets/AgentMemoryTab.tsx");
const { default: AlertDialog } = await import("../../../apps/web/src/components/AlertDialog.tsx");
const { agentsSnapshot } = await import("../widgets/agentsStore.ts");

const delay = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
const settle = async (ms = 40) => { await act(async () => { await delay(ms); }); };
const DAY = 86_400_000;
const now = Date.now();

const item = (id: string, over: Partial<AgentMemoryItemDto> = {}): AgentMemoryItemDto => ({
  id, revision: 1, kind: "fact", title: `Fact ${id}`, body: `Fact ${id}`, at: now - DAY, pinned: false, lifecycle: "active", ...over,
});
const segment = (sessionId: string, ago: number, over: Partial<AgentSegmentDto> = {}): AgentSegmentDto => ({
  sessionId, openedAt: now - ago * DAY, closedAt: now - ago * DAY + 3_600_000, state: "summarised", summary: `Summary of ${sessionId}.`, threads: [], runs: 1, ...over,
});

const agent = (over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id: "a1", projectId: "p", title: "Stock keeper", prompt: "Check stock.", kind: "every", everyMinutes: 60, enabled: true,
  createdAt: 1, updatedAt: 1, nextRunAt: now + DAY, runs: 2, target: { mode: "dedicated-session" }, history: [], ...over,
});

interface World {
  items: AgentMemoryItemDto[];
  segments: AgentSegmentDto[];
  available: boolean;
  reason?: "no-owner" | "memory-off";
  prompt: number[];
  recall: number[];
  notebook: string;
}
interface Call { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> }

/** The memory routes over a small world; `answer` can take any request over. */
function server(seed: Partial<World> = {}, answer: (call: Call, world: World) => Response | undefined | Promise<Response | undefined> = () => undefined) {
  const world: World = { items: [], segments: [], available: true, prompt: [], recall: [], notebook: "", ...seed };
  const calls: Call[] = [];
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://x");
    const call: Call = { method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, body: init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {} };
    calls.push(call);
    const taken = await answer(call, world);
    if (taken) return taken;
    const path = url.pathname.replace(/^\/api\/schedule\/[^/]+/, "");
    const live = world.items.filter((entry) => entry.lifecycle === "active");
    if (call.method === "GET" && path === "/memory") return json({
      available: world.available, ...(world.reason ? { reason: world.reason } : {}),
      core: { chars: world.notebook.length, tokens: Math.ceil(world.notebook.length / 4) },
      counts: {
        facts: live.filter((entry) => entry.kind === "fact").length,
        review: world.items.filter((entry) => entry.lifecycle === "candidate").length,
        threads: live.filter((entry) => entry.kind === "thread" && entry.open).length,
        segments: world.segments.length,
      },
      costs: { promptBytes: world.prompt, recallBytes: world.recall, summaryCallsToday: 3, summaryCallsLimit: 20 },
    });
    if (call.method === "GET" && path === "/memory/items") {
      const kind = url.searchParams.get("kind");
      const lifecycle = url.searchParams.get("review") === "true" ? "candidate" : "active";
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const found = world.items.filter((entry) => entry.lifecycle === lifecycle && (!kind || entry.kind === kind) && entry.body.toLowerCase().includes(q));
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return json({ items: found.slice(offset, offset + Number(url.searchParams.get("limit") ?? 20)), total: found.length });
    }
    if (call.method === "GET" && path === "/memory/segments") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      return json({ items: world.segments.slice(offset, offset + Number(url.searchParams.get("limit") ?? 20)), total: world.segments.length });
    }
    if (call.method === "POST" && path === "/memory/items") {
      const body = String(call.body.body);
      const made = item(`new-${world.items.length}`, { title: body, body });
      world.items.push(made);
      return json({ ok: true, item: made });
    }
    const one = /^\/memory\/items\/([^/]+)$/.exec(path);
    if (call.method === "POST" && one) {
      const found = world.items.find((entry) => entry.id === one[1]);
      if (!found) return json({ error: "not-found" }, 404);
      if (call.body.expectedRevision !== found.revision) return json({ error: "conflict" }, 409);
      found.revision += 1;
      const action = call.body.action;
      if (action === "pin" || action === "unpin") found.pinned = action === "pin";
      if (action === "edit") found.body = found.title = String(call.body.body);
      if (action === "accept") found.lifecycle = "active";
      if (action === "close-thread") found.open = false;
      if (action === "forget" || action === "reject") {
        world.items.splice(world.items.indexOf(found), 1);
        return json({ ok: true });
      }
      return json({ ok: true, item: found });
    }
    const forget = /^\/cells\/([^/]+)\/forget$/.exec(path);
    if (call.method === "POST" && forget) {
      world.segments = world.segments.filter((entry) => entry.sessionId !== forget[1]);
      world.items = world.items.filter((entry) => entry.sessionId !== forget[1]);
      return json({ ok: true, records: 2 });
    }
    if (call.method === "PATCH") {
      world.notebook = String(call.body.notebook);
      return json(agent({ notebook: world.notebook }));
    }
    if (url.pathname === "/api/schedule") return json({ tasks: [agent({ notebook: world.notebook })], loopErrors: [] });
    if (path === "/context") return json({
      mode: "rolling", rotateAt: 0.6, whenFull: "new-session", session: null, layers: { charter: 1, journal: 1, wake: 1 },
      cache: { telemetry: "unknown", runs: [], ttlMs: null, lastActivityAt: null }, warm: { reason: "not-rolling", pings24h: 0 },
    });
    return json({});
  }) as typeof fetch;
  const posts = () => calls.filter((call) => call.method === "POST");
  return { world, calls, posts, json };
}

async function mount(task: ScheduleTaskDto) {
  const sessions: string[] = [];
  const host = { ui: { Slot: () => null }, conversation: { openSession: async (id: string) => { sessions.push(id); } } } as unknown as WebPackageHost;
  let change: (next: ScheduleTaskDto) => void = () => {};
  function Harness() {
    const [current, setCurrent] = useState(task);
    change = setCurrent;
    return createElement(Fragment, null,
      createElement(AgentMemoryTab, { key: current.id, agent: current, host }),
      createElement(AlertDialog));
  }
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(Harness) as ReactNode); });
  await settle(60);
  return {
    container, sessions,
    show: async (next: ScheduleTaskDto) => { await act(async () => { change(next); }); await settle(); },
    unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); document.body.innerHTML = ""; },
  };
}

const headings = (root: ParentNode): string[] => [...root.querySelectorAll("h2")].map((heading) => heading.textContent ?? "");
const section = (root: ParentNode, title: string): HTMLElement => {
  const found = [...root.querySelectorAll<HTMLElement>("section")].find((one) => one.querySelector("h2")?.textContent === title);
  assert.ok(found, `a section called ${title}`);
  return found!;
};
const nameOf = (element: Element): string => element.getAttribute("aria-label") ?? element.textContent ?? "";
const button = (root: ParentNode, name: string | RegExp): HTMLButtonElement | undefined =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((one) => typeof name === "string" ? nameOf(one) === name : name.test(nameOf(one)));
const press = async (element: HTMLElement | undefined) => {
  assert.ok(element, "the control is there");
  await act(async () => { element!.click(); await delay(20); });
  await settle();
};
const type = async (field: Element, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  await act(async () => {
    setter.call(field, value);
    field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  });
};
const dialog = (): HTMLElement => {
  const open = document.body.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]');
  assert.ok(open, "a dialog is open");
  return open!;
};
const rows = (root: ParentNode, title: string): string[] => [...section(root, title).querySelectorAll("li.agent-mem-row")].map((row) => row.textContent ?? "");
const notice = (root: ParentNode): string => [...root.querySelectorAll('[role="alert"], [role="status"]')].map((one) => one.textContent).join(" ");

const FULL = (): Partial<World> => ({
  items: [
    item("f1", { body: "Ships on Fridays", sessionId: "s1", revision: 4 }),
    item("f2", { body: "Likes short reports" }),
    item("c1", { body: "Prefers tea", lifecycle: "candidate" }),
    item("t1", { kind: "thread", body: "Waiting for the supplier", open: true }),
    item("t2", { kind: "thread", body: "Already closed one", open: false }),
  ],
  segments: [segment("s2", 1, { threads: ["Order ten bags"] }), segment("s1", 5)],
  prompt: [4000, 8000, 6000],
  recall: [400, 800],
});

test("the sections stand in order, each a labelled region, and every control is named", async () => {
  server(FULL());
  const view = await mount(agent());
  assert.deepEqual(headings(view.container).slice(0, 5), ["Notebook", "What it knows", "Open threads", "Conversations", "Costs"]);
  for (const region of view.container.querySelectorAll("section.agents-section")) {
    const id = region.getAttribute("aria-labelledby");
    assert.ok(id && view.container.querySelector(`[id="${id}"]`), "a labelled region");
  }
  for (const control of view.container.querySelectorAll("button")) assert.ok(nameOf(control).trim(), control.outerHTML);
  for (const field of view.container.querySelectorAll("textarea, input")) {
    assert.ok(field.getAttribute("aria-label") || field.closest("label"), field.outerHTML);
  }
  assert.deepEqual(rows(view.container, "Open threads").length, 1, "only what is still open");
  assert.doesNotMatch(view.container.textContent!, /cell|capsule|episode|librarian|segment/i);
  await view.unmount();
});

test("search asks the server, and needs review offers Accept and Reject whose count drops", async () => {
  const fake = server(FULL());
  const view = await mount(agent());
  await type(view.container.querySelector('input[aria-label="Search what it knows"]')!, "friday");
  await settle(350);
  assert.ok(fake.calls.some((call) => call.query.get("q") === "friday"));
  assert.deepEqual(rows(view.container, "What it knows").length, 1);
  await type(view.container.querySelector('input[aria-label="Search what it knows"]')!, "");
  await settle(350);

  await press(button(view.container, "Needs review: 1"));
  const facts = section(view.container, "What it knows");
  assert.ok(button(facts, "Accept") && button(facts, "Reject"));
  assert.equal(button(facts, "Pin"), undefined);
  await press(button(facts, "Accept"));
  assert.deepEqual(fake.posts().at(-1)!.body, { action: "accept", expectedRevision: 1 });
  assert.ok(button(view.container, "Needs review: 0"));
  assert.match(facts.textContent!, /Nothing is waiting/);
  await view.unmount();
});

test("pin sends the row's revision once however often it is pressed, and the row shows pinned", async () => {
  const fake = server(FULL());
  const view = await mount(agent());
  const pin = button(section(view.container, "What it knows"), "Pin")!;
  await act(async () => { pin.click(); pin.click(); await delay(30); });
  await settle();
  assert.deepEqual(fake.posts().map((call) => call.body), [{ action: "pin", expectedRevision: 4 }]);
  assert.match(rows(view.container, "What it knows")[0]!, /Pinned/);
  assert.ok(button(view.container, "Unpin"));
  await view.unmount();
});

test("editing saves the new words, within 300 characters", async () => {
  const fake = server(FULL());
  const view = await mount(agent());
  await press(button(section(view.container, "What it knows"), "Edit"));
  const field = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Fact text"]')!;
  assert.equal(field.getAttribute("maxlength"), "300");
  await type(field, "x".repeat(280));
  assert.match(view.container.textContent!, /280 \/ 300/);
  await type(field, "Ships on Mondays");
  await press(button(section(view.container, "What it knows"), "Save"));
  assert.deepEqual(fake.posts().at(-1)!.body, { action: "edit", expectedRevision: 4, body: "Ships on Mondays" });
  assert.match(rows(view.container, "What it knows")[0]!, /Ships on Mondays/);
  assert.equal(view.container.querySelector('textarea[aria-label="Fact text"]'), null);
  await view.unmount();
});

test("forget asks once, naming the fact, and only then takes the row away", async () => {
  const fake = server(FULL());
  const view = await mount(agent());
  await press(button(section(view.container, "What it knows"), "Forget"));
  assert.match(dialog().textContent!, /Ships on Fridays/);
  assert.equal(fake.posts().length, 0);
  await press(button(dialog(), "Cancel"));
  assert.equal(rows(view.container, "What it knows").length, 2);
  await press(button(section(view.container, "What it knows"), "Forget"));
  await press(button(dialog(), "Forget"));
  assert.deepEqual(fake.posts().map((call) => call.body), [{ action: "forget", expectedRevision: 4 }]);
  assert.doesNotMatch(section(view.container, "What it knows").textContent!, /Ships on Fridays/);
  await view.unmount();
});

test("a stale row says it changed and is read again; a refused or failed action does not look done", async () => {
  let refuse: [string, number] | null = null;
  const fake = server(FULL(), (call, world) => {
    if (call.method !== "POST" || !refuse) return undefined;
    const [error, status] = refuse;
    if (error === "conflict") world.items[0]!.body = "Ships on Saturdays";
    return new Response(JSON.stringify({ error }), { status });
  });
  const view = await mount(agent());
  refuse = ["conflict", 409];
  await press(button(section(view.container, "What it knows"), "Pin"));
  assert.match(notice(view.container), /changed/);
  assert.match(rows(view.container, "What it knows")[0]!, /Ships on Saturdays/);
  refuse = ["unavailable", 503];
  await press(button(section(view.container, "What it knows"), "Pin"));
  assert.match(notice(view.container), /didn’t work/);
  assert.doesNotMatch(rows(view.container, "What it knows")[0]!, /Pinned/);
  refuse = ["forgotten", 409];
  await press(button(section(view.container, "What it knows"), "Edit"));
  await press(button(section(view.container, "What it knows"), "Save"));
  assert.match(notice(view.container), /made the agent forget/);
  assert.ok(view.container.querySelector('textarea[aria-label="Fact text"]'), "the words are still there to change");
  assert.equal(fake.posts().length, 3);
  await view.unmount();
});

test("closing a thread asks, then takes it off the open list", async () => {
  const fake = server(FULL());
  const view = await mount(agent());
  await press(button(section(view.container, "Open threads"), "Close"));
  assert.match(dialog().textContent!, /Waiting for the supplier/);
  await press(button(dialog(), "Close thread"));
  assert.deepEqual(fake.posts().at(-1)!.body, { action: "close-thread", expectedRevision: 1 });
  assert.equal(rows(view.container, "Open threads").length, 0);
  assert.match(section(view.container, "Open threads").textContent!, /unfinished/);
  await view.unmount();
});

test("a fact's source opens that conversation, an archived one too, and a deleted one says so", async () => {
  server({
    items: [
      item("f1", { sessionId: "old" }),
      item("f2", { sessionId: "gone", sourceDeleted: true }),
    ],
    segments: [segment("old", 40, { state: "archived" }), segment("gone", 50)],
  });
  const view = await mount(agent());
  const facts = section(view.container, "What it knows");
  const sources = [...facts.querySelectorAll<HTMLButtonElement>("button.agent-mem-source")];
  assert.equal(sources.length, 1);
  assert.match(sources[0]!.textContent!, /from a conversation on /);
  assert.ok(sources[0]!.textContent!.includes(new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(now - 40 * DAY)));
  await press(sources[0]);
  assert.deepEqual(view.sessions, ["old"]);
  assert.match(rows(view.container, "What it knows")[1]!, /its text was deleted/);
  await view.unmount();
});

test("conversations come newest first, page, open their summary and offer Open unless deleted", async () => {
  const segments = Array.from({ length: 13 }, (_, index) => segment(`s${index}`, index + 1));
  segments[1]!.sourceDeleted = true;
  server({ segments });
  const view = await mount(agent());
  const list = () => [...section(view.container, "Conversations").querySelectorAll<HTMLElement>("li.agent-mem-row")];
  assert.equal(list().length, 10);
  assert.match(list()[0]!.textContent!, /Summary of s0\./);
  await press(button(section(view.container, "Conversations"), "Show more"));
  assert.equal(list().length, 13);
  const toggle = list()[0]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await press(toggle);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  await press(button(list()[0]!, "Open conversation"));
  assert.deepEqual(view.sessions, ["s0"]);
  assert.equal(button(list()[1]!, "Open conversation"), undefined);
  assert.match(list()[1]!.textContent!, /text was deleted/);
  await view.unmount();
});

test("forgetting a conversation names what goes, keeps the conversation unless the box is ticked, and counts again", async () => {
  for (const [tick, expected] of [[false, false], [true, true]] as const) {
    const fake = server(FULL());
    const view = await mount(agent());
    const read = () => fake.calls.filter((call) => call.method === "GET" && call.path.endsWith("/memory")).length;
    const before = read();
    await press(button(section(view.container, "Conversations"), "Forget"));
    assert.match(dialog().textContent!, /summary.*facts learned/);
    assert.match(dialog().textContent!, /notebook is not touched/);
    const box = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    assert.equal(box.checked, false);
    assert.match(box.closest("label")!.textContent!, /Also delete the conversation itself/);
    if (tick) await press(box);
    const confirm = button(dialog(), "Forget")!;
    await act(async () => { confirm.click(); confirm.click(); await delay(30); });
    await settle();
    assert.deepEqual(fake.posts().map((call) => [call.path, call.body]), [["/api/schedule/a1/cells/s2/forget", { deleteConversation: expected }]]);
    assert.equal(rows(view.container, "Conversations").length, 1);
    assert.ok(read() > before, "the counts are read again");
    await view.unmount();
  }
});

test("a running conversation is told plainly, and an unfinished forget says to try again", async () => {
  let status = 503;
  server(FULL(), (call, world) => {
    if (!call.path.endsWith("/forget")) return undefined;
    if (status === 503) return new Response(JSON.stringify({ error: "unavailable" }), { status });
    world.segments.shift();
    return new Response(JSON.stringify({ error: "conversation-running", records: 1 }), { status });
  });
  const view = await mount(agent());
  await press(button(section(view.container, "Conversations"), "Forget"));
  await press(button(dialog(), "Forget"));
  assert.match(dialog().textContent!, /Try again/);
  assert.equal(rows(view.container, "Conversations").length, 2);
  status = 409;
  await press(button(dialog(), "Forget"));
  assert.equal(document.body.querySelector('[role="dialog"]'), null);
  assert.match(notice(view.container), /forgotten, but the conversation was not deleted because it is still running/);
  assert.equal(rows(view.container, "Conversations").length, 1);
  await view.unmount();
});

test("costs say both medians and the summaries of today, or that there is nothing yet", async () => {
  server(FULL());
  const view = await mount(agent());
  const costs = section(view.container, "Costs").textContent!;
  assert.match(costs, /starts at ≈1,500 tokens/);
  assert.match(costs, /adds ≈150\./);
  assert.match(costs, /Summaries today: 3 of 20/);
  await view.unmount();
  server({});
  const empty = await mount(agent());
  assert.match(section(empty.container, "Costs").textContent!, /No recent run started a new conversation/);
  assert.match(section(empty.container, "What it knows").textContent!, /will appear here/);
  assert.match(section(empty.container, "Conversations").textContent!, /will appear here/);
  await empty.unmount();
});

test("without memory the tab is the notebook and usage, with one sentence why", async () => {
  for (const [reason, said] of [["no-owner", /no single owner/], ["memory-off", /Memory is off/]] as const) {
    const fake = server({ available: false, reason, notebook: "- one" });
    const view = await mount(agent({ notebook: "- one" }));
    assert.match(view.container.textContent!, said);
    assert.ok(view.container.querySelector("textarea.agent-memory-text"));
    assert.deepEqual(headings(view.container).filter((title) => /knows|threads|Conversations|Costs/.test(title)), []);
    assert.ok(headings(view.container).includes("Context and cost"));
    assert.equal(fake.calls.filter((call) => call.path.includes("/memory/")).length, 0);
    await view.unmount();
  }
});

test("a failed load says so and retries", async () => {
  let broken = true;
  server(FULL(), (call) => broken && call.path.endsWith("/memory") ? new Response("{}", { status: 500 }) : undefined);
  const view = await mount(agent({ notebook: "kept" }));
  assert.match(view.container.textContent!, /couldn’t be loaded/);
  assert.ok(view.container.querySelector("textarea.agent-memory-text"), "the notebook does not wait for it");
  broken = false;
  await press(button(view.container, "Retry"));
  assert.ok(section(view.container, "What it knows"));
  await view.unmount();
});

test("one agent's memory never shows under another, however late it answers", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  server({}, async (call) => {
    if (!call.path.endsWith("/memory/items") || call.query.get("kind") !== "fact") return undefined;
    const first = call.path.includes("/a1/");
    if (first) await held;
    return new Response(JSON.stringify({ items: [item("x", { body: first ? "Secret of one" : "Fact of two" })], total: 1 }));
  });
  const view = await mount(agent());
  await view.show(agent({ id: "a2" }));
  await act(async () => { release(); await delay(20); });
  await settle();
  assert.match(view.container.textContent!, /Fact of two/);
  assert.doesNotMatch(view.container.textContent!, /Secret of one/);
  await view.unmount();
});

const NOTES = Array.from({ length: 12 }, (_, index) => `- note ${index}`).join("\n");

test("the notebook is sorted only when long, nothing is chosen at first, and only chosen lines move", async () => {
  const short = server({ notebook: "- one\n- two" });
  const brief = await mount(agent({ notebook: "- one\n- two" }));
  assert.equal(button(brief.container, "Sort the notebook"), undefined);
  assert.equal(short.posts().length, 0);
  await brief.unmount();

  const fake = server({ notebook: NOTES });
  const view = await mount(agent({ notebook: NOTES }));
  await press(button(view.container, "Sort the notebook"));
  const boxes = () => [...dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(boxes().length, 12);
  assert.ok(boxes().every((box) => !box.checked));
  assert.equal(button(dialog(), "Move selected")!.disabled, true);
  await press(boxes()[1]);
  await press(boxes()[4]);
  // Someone else added a line while the person was choosing.
  fake.world.notebook = `${NOTES}\n- added meanwhile`;
  await press(button(dialog(), "Move selected"));
  assert.deepEqual(fake.posts().map((call) => call.body), [{ body: "note 1" }, { body: "note 4" }]);
  const saves = fake.calls.filter((call) => call.method === "PATCH");
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.body.notebook, `${NOTES}\n- added meanwhile`.split("\n").filter((line) => line !== "- note 1" && line !== "- note 4").join("\n"));
  assert.equal(document.body.querySelector('[role="dialog"]'), null);
  assert.equal(agentsSnapshot().agents!.find((entry) => entry.id === "a1")!.notebook, fake.world.notebook);
  await view.unmount();
});

test("a line too long for a fact cannot be chosen, and a refused one stays in the notebook", async () => {
  const long = `- ${"y".repeat(301)}`;
  const notebook = `${NOTES}\n${long}`;
  const fake = server({ notebook }, (call) => call.method === "POST" && call.body.body === "note 2"
    ? new Response(JSON.stringify({ error: "forgotten" }), { status: 409 }) : undefined);
  const view = await mount(agent({ notebook }));
  await press(button(view.container, "Sort the notebook"));
  const boxes = [...dialog().querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  assert.equal(boxes[12]!.disabled, true);
  assert.match(dialog().textContent!, /Longer than 300 characters/);
  await press(boxes[2]);
  await press(button(dialog(), "Move selected"));
  assert.equal(fake.calls.filter((call) => call.method === "PATCH").length, 0);
  assert.match(dialog().textContent!, /made the agent forget/);
  await view.unmount();
});

// ---- the final review's findings -------------------------------------------

const NOTE = Array.from({ length: 12 }, (_, index) => `- note ${index}`).join("\n");
const area = (root: ParentNode) => root.querySelector<HTMLTextAreaElement>("textarea.agent-memory-text")!;
const esc = async () => {
  await act(async () => {
    dialog().dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
    await delay(20);
  });
};

test("an untouched notebook editor follows what moved out of it, so Save cannot put it back", async () => {
  const fake = server({ notebook: NOTE });
  const view = await mount(agent({ notebook: NOTE }));
  await press(button(view.container, "Sort the notebook"));
  await press(dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  await press(button(dialog(), "Move selected"));
  await view.show(agent({ notebook: fake.world.notebook }));
  assert.equal(area(view.container).value, fake.world.notebook);
  assert.ok(!area(view.container).value.includes("- note 0\n"));
  assert.equal(button(view.container, "Save"), undefined);
  await view.unmount();
});

test("a changed text is kept when the stored one moves on, and the editor says so before Save", async () => {
  server({ notebook: "one" });
  const view = await mount(agent({ notebook: "one" }));
  await type(area(view.container), "mine");
  assert.ok(!/changed while you were editing/.test(notice(view.container)));
  await view.show(agent({ notebook: "one\nRemember: two" }));
  assert.equal(area(view.container).value, "mine");
  assert.match(notice(view.container), /changed while you were editing/);
  assert.equal(button(view.container, "Sort the notebook"), undefined);
  await press(button(view.container, "Load the current text"));
  assert.equal(area(view.container).value, "one\nRemember: two");
  assert.equal(button(view.container, "Save"), undefined);
  assert.ok(!/changed while you were editing/.test(notice(view.container)));
  await view.unmount();
});

test("while lines are moving the dialog cannot be closed, and the lists are read again however it ends", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((done) => { release = done; });
  const fake = server({ notebook: NOTE }, async (call) => {
    if (call.method !== "POST" || !call.body.body) return undefined;
    await held;
    return new Response("{}", { status: 503 });
  });
  const view = await mount(agent({ notebook: NOTE }));
  const reads = () => fake.calls.filter((call) => call.method === "GET" && call.path.endsWith("/memory")).length;
  await press(button(view.container, "Sort the notebook"));
  await press(dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  const before = reads();
  await press(button(dialog(), "Move selected"));
  assert.equal(button(dialog(), "Cancel")!.disabled, true);
  await esc();
  await act(async () => { document.querySelector<HTMLElement>(".overlay, .dialog-overlay, [data-overlay]")?.click(); });
  assert.ok(document.querySelector('[role="dialog"]'), "still open");
  release(); await settle(100);
  assert.equal(button(dialog(), "Cancel")!.disabled, false);
  assert.ok(reads() > before, "read again though nothing moved");
  await view.unmount();
});

test("while a conversation is being forgotten its dialog cannot be closed, and a failure reads again", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((done) => { release = done; });
  const fake = server(FULL(), async (call) => {
    if (!call.path.endsWith("/forget")) return undefined;
    await held;
    return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
  });
  const view = await mount(agent());
  const reads = () => fake.calls.filter((call) => call.method === "GET" && call.path.endsWith("/memory")).length;
  await press(button(section(view.container, "Conversations"), "Forget"));
  const before = reads();
  await press(button(dialog(), "Forget"));
  assert.equal(button(dialog(), "Cancel")!.disabled, true);
  await esc();
  assert.ok(document.querySelector('[role="dialog"]'), "still open");
  release(); await settle(100);
  assert.ok(reads() > before, "read again after the failure");
  assert.equal(button(dialog(), "Cancel")!.disabled, false);
  await view.unmount();
});

test("a failed search is an error with retry, not the old list, and a slow one says it is loading", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((done) => { release = done; });
  server({ items: [item("f1", { body: "Ships on Fridays" })] }, async (call) => {
    if (call.query.get("q") === "zzz") return new Response("{}", { status: 503 });
    if (call.query.get("q") === "slow") await held;
    return undefined;
  });
  const view = await mount(agent());
  const facts = () => section(view.container, "What it knows");
  const search = view.container.querySelector('input[type="search"]')!;
  await type(search, "slow");
  await settle(400);
  assert.equal(facts().querySelector("ul")!.getAttribute("aria-busy"), "true");
  assert.match(notice(facts()), /Loading/);
  release(); await settle(100);
  assert.equal(facts().querySelector("[aria-busy]"), null);
  await type(search, "zzz");
  await settle(400);
  assert.equal(rows(view.container, "What it knows").length, 0);
  assert.match(notice(facts()), /couldn’t be loaded/);
  assert.ok(button(facts(), /retry|again/i));
  await view.unmount();
});

test("focus moves to the next row, else the previous one, else the heading", async () => {
  server({ items: [item("f1"), item("f2"), item("f3")] });
  const view = await mount(agent());
  const facts = () => section(view.container, "What it knows");
  const rowOf = (text: string) => [...facts().querySelectorAll<HTMLElement>("li.agent-mem-row")].find((row) => row.textContent!.includes(text))!;
  const forget = async (text: string) => {
    const control = button(rowOf(text), "Forget")!;
    await act(async () => { control.focus(); });
    await press(control);
    await press(button(dialog(), "Forget"));
    await settle(100);
  };
  await forget("Fact f2");
  assert.ok(document.activeElement === rowOf("Fact f3").querySelector("button"), "focus");
  await forget("Fact f3");
  assert.ok(document.activeElement === rowOf("Fact f1").querySelector("button"), "focus");
  await forget("Fact f1");
  assert.ok(document.activeElement === facts().querySelector("h2"), "focus");
  await view.unmount();
});

test("each conversation's buttons say which row they belong to", async () => {
  server(FULL());
  const view = await mount(agent());
  const list = [...section(view.container, "Conversations").querySelectorAll<HTMLElement>("li.agent-mem-row")];
  for (const row of list) {
    for (const name of ["Open conversation", "Forget"]) {
      const id = button(row, name)!.getAttribute("aria-describedby");
      assert.ok(id, name);
      assert.ok(row.contains(document.getElementById(id!)), "its own row");
    }
  }
  await view.unmount();
});

test("costs without a new conversation in the recent runs say so and still tell what memory adds", async () => {
  server({ recall: [400] });
  const view = await mount(agent());
  const costs = section(view.container, "Costs").textContent!;
  assert.match(costs, /No recent run started a new conversation/);
  assert.match(costs, /adds ≈100\./);
  await view.unmount();
});
