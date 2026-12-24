// The matters of a conversation on its own page, mounted for real: the ring,
// the list from the name, one line per matter and a row that stays in its
// place after it was answered.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { StandingMatterDto } from "@polyth/contracts/standing";

const dom = new Window({ url: "http://127.0.0.1/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, File: dom.File, Event: dom.Event, CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom), IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: FrameRequestCallback) => { callback(0); return 1; }, cancelAnimationFrame: () => undefined,
});
// No layout here: the page counts as shown.
(dom.HTMLElement.prototype as unknown as { getClientRects(): unknown[] }).getClientRects = () => [{}];
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setLocale } = await import("../../../apps/web/src/i18n/index.ts");
const { setSessions, upsertSession } = await import("../../../apps/web/src/store.ts");
const { registerSlot } = await import("../../../apps/web/src/slots.ts");
const { createStandingStream, Standing } = await import("../widgets/index.ts");
const { changedPlaces, matterGroups } = await import("../widgets/matters/groups.ts");
const { turnOf } = await import("../src/turn.ts");
await setLocale("en");

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const NOW = Date.now();
const HOUR = 3_600_000;
const matter = (id: string, over: Partial<StandingMatterDto> = {}): StandingMatterDto =>
  ({ id, sessionId: `ses-${id}`, title: `Matter ${id}`, at: NOW - HOUR, spokeAt: NOW - HOUR, ...over });
const chat = (id: string, over: Record<string, unknown> = {}) =>
  ({ id: `ses-${id}`, projectId: "p1", title: id, status: "idle", purpose: "demo.matter", createdAt: 1, updatedAt: 1, lastTurnAt: 1, ...over }) as never;

async function page(t: { after(work: () => unknown): void }, matters: StandingMatterDto[], chats: never[], fail = false, says: Record<string, unknown> = {}) {
  setSessions("p1", chats);
  const day = new Date(NOW).toISOString().slice(0, 10);
  const acts: string[] = [];
  const opened: string[] = [];
  const entries = () => matters.map(({ id, spokeAt }) => ({ id: `matter:${id}`, kind: "matter", at: spokeAt, data: { matter: id } }));
  const keep = (id: string, what: string, change: (one: StandingMatterDto) => void) => {
    acts.push(`${what} ${id}`);
    if (fail) throw new Error("no");
    const one = { ...matters.find((candidate) => candidate.id === id)! };
    change(one);
    matters = matters.map((candidate) => (candidate.id === id ? one : candidate));
    return one;
  };
  const stream = createStandingStream({
    contents: async () => ({ now: Date.now(), timeZone: "UTC", today: day, days: [], spans: {}, before: null, seenAt: null, open: [{ day, entries: entries() }] }) as never,
    days: async (days) => days.map((one) => ({ day: one, entries: entries() })) as never,
    search: async () => { throw new Error("not here"); },
    seen: async () => undefined,
    matters: {
      list: async () => matters,
      start: async () => { throw new Error("not here"); },
      close: async (id) => keep(id, "close", (one) => { one.closedAt = Date.now(); }),
      reopen: async (id) => keep(id, "reopen", (one) => { delete one.closedAt; }),
      page: async (id) => ({ matter: matters.find((one) => one.id === id)!, results: [] }),
      edit: async () => { throw new Error("not here"); },
      choose: async () => { throw new Error("not here"); },
    },
  });
  const talk = { sessionId: null, live: [], working: false, writing: null, since: null, ended: null, permissions: [], questions: [], secrets: [], warm() {}, stop: async () => undefined, ...says };
  const who = { name: "Helper", you: "You", mark: () => createElement("i") };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  // Also when it fails: a mounted page keeps its clock running.
  t.after(() => act(async () => { root.unmount(); container.remove(); }));
  await act(async () => {
    root.render(createElement(Standing, { stream, who, talk, thinking: "…", placeholder: "Write", send: async () => undefined, matters: { open: (id: string) => { opened.push(id); } } }));
    await delay(30);
  });
  return {
    container, acts, opened,
    press: (element: Element | null | undefined) => act(async () => { (element as HTMLElement).click(); await delay(10); }),
    groups: () => [...container.querySelectorAll(".matters section")].map((one) => [one.querySelector("h3")!.textContent, ...[...one.querySelectorAll(".matter-name")].map((name) => name.textContent)]),
    row: (id: string) => container.querySelector(`.matters [data-matter="${id}"]`)!,
  };
}

const door = (container: Element) => container.querySelector(".standing-door");
const button = (within: Element, words: string) => [...within.querySelectorAll("button")].find((one) => one.textContent === words);

test("a row that was put away keeps its place with its new words, then goes to where it belongs", async (t) => {
  const view = await page(t, [matter("a", { line: "First is ready" }), matter("b", { spokeAt: NOW - HOUR + 1, line: "Second is ready" })], [chat("a"), chat("b")]);
  await view.press(door(view.container));
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter a", "Matter b"]]);
  assert.equal(view.container.querySelectorAll(".matters .matter-need").length, 1, "only the first need is open");
  await view.press(button(view.row("a"), "Accept"));
  assert.deepEqual(view.acts, ["close a"]);
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter a", "Matter b"]], "it stays");
  assert.equal(view.row("a").querySelector(".matter")!.getAttribute("data-turn"), "over");
  assert.equal(button(view.row("b"), "Accept"), undefined, "nothing opens under the finger meanwhile");
  await act(async () => { await delay(1_000); });
  assert.deepEqual(view.groups()[0], ["Waiting for you", "Matter a", "Matter b"]);
  await act(async () => { await delay(700); });
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter b"], ["Finished", "Matter a"]]);
  assert.ok(button(view.row("b"), "Accept"), "the next one opens");
  await act(async () => { await delay(650); }); // just drawn anew: a press now would be meant for what stood there
  await view.press(button(view.row("a"), "Take it back"));
  await act(async () => { await delay(1_700); });
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter a", "Matter b"]]);
});

test("a row under the pointer waits until the pointer leaves", async (t) => {
  const view = await page(t, [matter("a"), matter("b")], [chat("a"), chat("b")]);
  await view.press(door(view.container));
  const pointer = (type: string) => act(async () => {
    const event = new dom.MouseEvent(type, { bubbles: true });
    Object.defineProperty(event, "pointerType", { value: "mouse" });
    view.row("a").dispatchEvent(event as never);
    await delay(10);
  });
  await pointer("pointerover");
  await act(async () => { upsertSession(chat("a", { status: "working", updatedAt: 2 })); await delay(1_700); });
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter a", "Matter b"]]);
  await pointer("pointerout");
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter b"], ["Working", "Matter a"]]);
});

test("the name tells who waits, opens the list and closes it with Escape", async (t) => {
  const view = await page(t, [matter("a"), matter("b")], [chat("a"), chat("b", { status: "working" })]);
  assert.match(view.container.querySelector(".standing-status")!.textContent!, /Waiting for you:\s1, working:\s1/);
  assert.deepEqual([...view.container.querySelectorAll(".matter-ring circle")].map((one) => one.getAttribute("data-turn")), ["you", "it"]);
  await view.press(door(view.container));
  assert.equal(door(view.container)!.getAttribute("aria-expanded"), "true");
  await view.press(view.row("b").querySelector(".matter-open"));
  assert.equal(view.container.querySelector(".matter-page h2")!.textContent, "Matter b");
  assert.deepEqual(view.opened, [], "its page, not its chat");
  await act(async () => { dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never); });
  await act(async () => { await delay(400); });
  assert.ok(!view.container.querySelector(".matter-page"), "Escape closes one thing");
  assert.ok(view.container.querySelector(".matters"));
  await act(async () => { dom.document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never); });
  await act(async () => { await delay(250); });
  assert.ok(!view.container.querySelector(".matters"));
  assert.equal(door(view.container)!.getAttribute("aria-expanded"), "false");
});

test("a matter that asks for a key shows the vault's form, not a wait for a question", async (t) => {
  const asked: unknown[] = [];
  t.after(registerSlot("session.secret.requests", "test.form", ({ sessionId }) => { asked.push(sessionId); return createElement("i", { className: "vault-form" }); }));
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  const log = [{ id: "e1", sessionId: "ses-a", seq: 1, time: 1, v: 1, type: "secret/requested", data: { requestId: "k1", handle: "nightly-token", label: "Nightly token" } }];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const { pathname } = new URL(String(input), "http://127.0.0.1/");
    const body = pathname.endsWith("/events/forward") ? { events: [], highWater: 1, cursor: 1, complete: true } : pathname.endsWith("/events") ? log : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const view = await page(t, [matter("a")], [chat("a", { status: "waiting", attention: { questions: 1, permissions: 0 } })]);
  await view.press(door(view.container));
  await act(async () => { await delay(60); });
  assert.ok(view.row("a").querySelector(".vault-form"), "the form stands in the matter's row");
  assert.equal(asked.at(-1), "ses-a");
  assert.equal(view.row("a").querySelectorAll(".standing-later").length, 0, "nothing is still being waited for");
});

test("a form the conversation itself opened stands above its field", async (t) => {
  const asked: unknown[] = [];
  t.after(registerSlot("session.secret.requests", "test.dock", (context) => { asked.push(context); return createElement("i", { className: "vault-form" }); }));
  const view = await page(t, [], [], false, { sessionId: "ses-own", secrets: ["k1"], working: true });
  assert.ok(view.container.querySelector(".standing-dock .vault-form"));
  assert.deepEqual(asked.at(-1), { sessionId: "ses-own", requestIds: ["k1"] });
});

test("a conversation from which nothing has branched off has neither ring nor door", async (t) => {
  const view = await page(t, [], []);
  assert.ok(!door(view.container));
  assert.ok(!view.container.querySelector(".matter-ring"));
});

test("what could not be kept is undone and said in place", async (t) => {
  const view = await page(t, [matter("a")], [chat("a")], true);
  await view.press(door(view.container));
  await view.press(button(view.row("a"), "Accept"));
  await act(async () => { await delay(1_700); });
  assert.deepEqual(view.groups(), [["Waiting for you", "Matter a"]]);
  assert.ok(button(view.row("a"), "Accept"));
  assert.ok(view.row("a").querySelector('[role="alert"]'), "it says that it did not go through");
});

test("groups: deadline before age, the last five of what is over, kept rows in their old place", () => {
  const item = (id: string, over: Partial<StandingMatterDto>, session: Record<string, unknown> = {}) => {
    const one = matter(id, over);
    return { matter: one, session: chat(id, session), move: turnOf(one, chat(id, session), { now: NOW }) };
  };
  const old = item("old", { spokeAt: 1 });
  const due = item("due", { spokeAt: 50, said: "waiting", until: 40 });
  const done = Array.from({ length: 7 }, (_, index) => item(`d${index}`, { spokeAt: index, said: "done" }));
  const groups = matterGroups([old, ...done, due]);
  assert.deepEqual(groups.map(({ turn, items }) => [turn, ...items.map((one) => one.matter.id)]), [["you", "due", "old"], ["over", "d6", "d5", "d4", "d3", "d2"]]);
  const works = item("due", { spokeAt: 50 }, { status: "working" });
  const kept = changedPlaces(groups, [old, works, ...done]);
  assert.deepEqual([...kept], [["due", { turn: "you", index: 0 }]]);
  const held = matterGroups([old, works], kept);
  assert.deepEqual(held.map(({ items }) => items.map((one) => one.matter.id)), [["due", "old"]]);
  assert.equal(changedPlaces(held, [old, works]).size, 0, "it has changed once, not again");
});
