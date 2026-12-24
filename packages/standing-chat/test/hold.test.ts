// The ten seconds, mounted for real against a small server: what is shown is
// what that server's log says, and nothing leaves that was stopped in time.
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
(dom.HTMLElement.prototype as unknown as { getClientRects(): unknown[] }).getClientRects = () => [{}];
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { setLocale } = await import("../../../apps/web/src/i18n/index.ts");
const { setSessions, upsertSession } = await import("../../../apps/web/src/store.ts");
const { createStandingStream, Standing } = await import("../widgets/index.ts");
await setLocale("en");

/** The server is an hour ahead of this device. */
const SKEW = 3_600_000;
const now = (): number => Date.now() + SKEW;
const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const LETTER = { to: { name: "Pottery", address: "pottery@example.com" }, subject: "Forty cups", text: "Good day!" };
const TOOL = "google_gmail_send";

interface Server { log(type: string, data: object, at?: number): void; asks: string[]; hold: "takes" | "released"; input: "whole" | "fails"; inputs: number; about?: object | undefined; wait?: Promise<unknown> | undefined; urls: string[]; status(status: string): void }

const LETTER_CALL = { action: "send", to: LETTER.to.address, subject: LETTER.subject, body: LETTER.text };
async function open(t: { after(work: () => unknown): void }, id: string, begin: (server: Server) => void = () => undefined, enter = true, call: { tool: string; input: object } = { tool: TOOL, input: LETTER_CALL }) {
  window.history.replaceState(null, "");
  const sessionId = `ses-${id}`;
  const events: Array<{ seq: number; type: string; data: { requestId?: string } }> = [];
  const chat = (status: string) => ({ id: sessionId, projectId: "p1", title: id, status, purpose: "demo.matter", createdAt: 1, updatedAt: 1, lastTurnAt: 1, revision: events.length + 1, attention: { questions: 0, permissions: status === "waiting" ? 1 : 0 } }) as never;
  const server: Server = {
    asks: [], hold: "takes", input: "whole", inputs: 0, urls: [],
    log(type, data, at = now()) { events.push({ id: `${id}-${events.length + 1}`, sessionId, seq: events.length + 1, time: at, v: 1, type, data } as never); },
    status: (status) => upsertSession(chat(status)),
  };
  server.log("tool/started", { callId: "c1", tool: call.tool, input: call.input as never });
  server.log("permission/requested", { requestId: "p1", callId: "c1", permission: call.tool, tool: call.tool, patterns: [call.tool], outgoing: { undo: "none" } });
  begin(server);
  setSessions("p1", [chat("waiting")]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    const what = url.pathname.slice(`/api/sessions/${sessionId}/`.length);
    const body = JSON.parse(String(init?.body ?? "{}")) as { reply?: string; action?: string; text?: string };
    if (what === "events/forward") return json({ events: events.filter(({ seq }) => seq > Number(url.searchParams.get("afterSeq"))), highWater: events.length, cursor: events.length, complete: true });
    if (what === "events") return json(events);
    if (what === "permissions/p1/input") { server.inputs += 1; server.urls.push(url.search); await server.wait; }
    if (what === "permissions/p1/input") return server.input === "fails" ? json({ error: "x" }, 500) : json({ requestId: "p1", tool: call.tool, input: call.input, ...(server.about ? { about: server.about } : {}) });
    if (init?.method !== "POST") return json({}, 404);
    if (what === "read") return json({ ok: true });
    server.asks.push(what === "permission/p1" ? `reply ${body.reply}` : what.endsWith("/hold") ? `hold ${body.action}` : `say ${body.text}`);
    if (what === "permission/p1") { const until = now() + 10_000; server.log("permission/held", { requestId: "p1", until }); return json({ state: "held", until }); }
    if (what.endsWith("/hold")) {
      if (server.hold === "released") { server.log("permission/resolved", { requestId: "p1", reply: "once" }); return json({ error: "already-released", code: "already-released" }, 409); }
      if (body.action === "stop") server.log("permission/held", { requestId: "p1", until: null }); else server.log("permission/hold-cancelled", { requestId: "p1" });
      return json({ state: body.action === "stop" ? "stopped" : "cancelled" });
    }
    return json({ ok: true });
  }) as typeof fetch;
  const matters: StandingMatterDto[] = [{ id, sessionId, title: `Matter ${id}`, at: now() - 3_600_000, spokeAt: now() - 3_600_000 }];
  const day = new Date(now()).toISOString().slice(0, 10);
  const entries = matters.map(({ spokeAt }) => ({ id: `matter:${id}`, kind: "matter", at: spokeAt, data: { matter: id } }));
  const stream = createStandingStream({
    contents: async () => ({ now: now(), timeZone: "UTC", today: day, days: [], spans: {}, before: null, seenAt: null, open: [{ day, entries }] }) as never,
    days: async (days) => days.map((one) => ({ day: one, entries })) as never,
    search: async () => { throw new Error("not here"); },
    seen: async () => undefined,
    matters: {
      list: async () => matters, start: async () => matters[0]!, close: async () => matters[0]!, reopen: async () => matters[0]!,
      page: async () => ({ matter: matters[0]!, results: [{ id: `r-${id}`, at: now() - 60_000, kind: "letter", value: LETTER, sentence: "ready", by: "it" }] as never }),
      edit: async () => { throw new Error("not here"); }, choose: async () => { throw new Error("not here"); },
    },
  });
  const talk = { sessionId: null, live: [], working: false, writing: null, since: null, ended: null, permissions: [], questions: [], secrets: [], warm() {}, stop: async () => undefined };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(() => act(async () => { root.unmount(); container.remove(); }));
  await act(async () => {
    root.render(createElement(Standing, { stream, who: { name: "Helper", you: "You", mark: () => createElement("i") }, talk, thinking: "…", placeholder: "Write", send: async () => undefined, matters: { open: () => undefined } }));
    await delay(60);
  });
  const settle = (ms = 60) => act(async () => { await delay(ms); });
  const page = () => container.querySelector(".matter-page");
  const button = (name: string) => [...(page() ?? container).querySelectorAll<HTMLButtonElement>("button")].find((one) => one.textContent!.trim() === name);
  const press = async (name: string) => { const one = button(name); assert.ok(one, `there is ${name}`); await act(async () => { one.focus(); one.click(); }); await settle(); };
  const goIn = async (): Promise<void> => {
    for (let turn = 0; turn < 2 && !page(); turn += 1) await act(async () => { container.querySelector<HTMLElement>(".matter-open")!.click(); await delay(60); });
    assert.ok(page(), "the page is open");
    await settle(700);
  };
  if (enter) await goIn();
  const voices: string[] = [];
  const seen = new Map<Element, string>();
  const watch = new dom.MutationObserver(() => { for (const one of container.querySelectorAll(".standing > .sr-only[role=status], .standing [role=status].sr-only")) { const text = one.textContent!.trim(); if (seen.get(one) !== text) { seen.set(one, text); if (text) voices.push(text); } } });
  watch.observe(container as never, { subtree: true, childList: true, characterData: true });
  t.after(() => watch.disconnect());
  return { container, server, settle, page, button, press, voices, enter: goIn, head: () => page()!.querySelector(".matter-head p")!.textContent! };
}

test("one press holds it by the server's clock, one press takes it back", async (t) => {
  const view = await open(t, "back");
  assert.match(view.page()!.textContent!, /cannot be taken back/, "what cannot be taken back is said before the press");
  await view.press("Send");
  assert.deepEqual(view.server.asks, ["reply once"]);
  assert.match(view.head(), /\b(10|9)\b/, "an hour of difference between the clocks changes nothing");
  assert.ok(!view.button("Send"));
  await view.settle(1_100);
  assert.match(view.head(), /\b(9|8)\b/);
  await view.press("Cancel");
  assert.deepEqual(view.server.asks, ["reply once", "hold cancel"]);
  assert.ok(view.button("Send"), "the button is as before");
  assert.equal(document.activeElement, view.page()!.querySelector("h2"), "the keyboard is at the heading");
  assert.equal(view.voices.filter((one) => /ten seconds/i.test(one)).length, 1, "one word at the start");
  assert.equal(view.voices.length, 2, `one at the end and none between: ${view.voices.join(" | ")}`);
});

test("opened in the middle it shows what is left, and says sent only once the end was seen", async (t) => {
  const view = await open(t, "middle", (server) => server.log("permission/held", { requestId: "p1", until: now() + 3_000 }));
  assert.match(view.head(), /\b[123]\b/);
  assert.doesNotMatch(view.head(), /\b10\b/);
  await view.settle(2_700);
  assert.match(view.head(), /^Being sent$/);
  assert.doesNotMatch(view.page()!.textContent!, /\bSent\b/);
  view.server.log("permission/resolved", { requestId: "p1", reply: "once" });
  view.server.log("tool/result", { callId: "c1", output: "ok" }, now() + 5);
  await act(async () => { view.server.status("idle"); });
  await view.settle(2_600);
  assert.match(view.head(), /^Sent/);
  assert.ok(view.button("Close this matter"), "a letter that has gone is neither accepted nor corrected");
});

test("too late is said in its place, with no error", async (t) => {
  const view = await open(t, "late", (server) => { server.log("permission/held", { requestId: "p1", until: now() + 9_000 }); server.hold = "released"; });
  await view.press("Cancel");
  assert.match(view.page()!.querySelector(".matter-dock")!.textContent!, /already sent/i);
  assert.ok(!view.page()!.querySelector("[role=alert]"));
  assert.ok(!view.button("Send"));
});

test("a stop word freezes it before the chat hears the word", async (t) => {
  const view = await open(t, "stop", (server) => server.log("permission/held", { requestId: "p1", until: now() + 9_000 }));
  const field = view.page()!.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, "value")!.set!.call(field, "wait, not yet");
    field.dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
  });
  await act(async () => { view.page()!.querySelector<HTMLElement>(".lean-composer-send")!.click(); await delay(150); });
  assert.deepEqual(view.server.asks.map((one) => one.split(" ")[0] + (one.startsWith("hold") ? ` ${one.split(" ")[1]}` : "")), ["hold stop", "say"]);
  assert.ok(view.button("Send"), "it can still go");
});

test("reopened by the server it says why and stands ready", async (t) => {
  const view = await open(t, "again", (server) => { server.log("permission/held", { requestId: "p1", until: now() }); server.log("permission/hold-cancelled", { requestId: "p1", reason: "server-restarted" }); });
  assert.match(view.head(), /server started anew/);
  assert.ok(view.button("Send"));
});

test("changed meanwhile: it says so and is read anew before it can go", async (t) => {
  const view = await open(t, "changed", (server) => server.log("permission/held", { requestId: "p1", until: now() + 9_000 }));
  const before = view.server.inputs;
  view.server.log("permission/hold-cancelled", { requestId: "p1", reason: "changed" });
  await act(async () => { view.server.status("waiting"); });
  for (let i = 0; i < 40 && !view.button("Send"); i += 1) await view.settle(100);
  await view.settle();
  assert.match(view.head(), /letter changed while it waited/);
  assert.equal(view.server.inputs, before + 1);
  assert.equal(view.button("Send")!.disabled, false);
});

test("what could not be read cannot be sent from here", async (t) => {
  const view = await open(t, "blind", (server) => { server.input = "fails"; });
  assert.equal(view.button("Send"), undefined);
});

test("on its line it says the same and is taken back with one press", async (t) => {
  const view = await open(t, "line", (server) => server.log("permission/held", { requestId: "p1", until: now() + 9_000 }), false);
  await view.settle(100);
  assert.match(view.container.querySelector(".matter-say")!.textContent!, /\b[89]\b/);
  await view.press("Cancel");
  assert.deepEqual(view.server.asks, ["hold cancel"]);
});

test("a call that is not a letter says what it asks for, on the line and on the page", async (t) => {
  for (const [tool, action, words, button] of [
    ["google_drive_delete", "delete", "Asks to delete", "Delete"], ["google_drive_share", "share", "Asks to give access", "Give access"],
    ["google_drive_share", "unshare", "Asks to take access away", "Take access away"], ["google_drive_share", "move", "Asks to move a file", "Move"],
  ] as const) {
    const id = `asks-${tool}-${action}`;
    const view = await open(t, id, () => undefined, false, { tool, input: { action, fileId: "f" } });
    assert.equal(view.container.querySelector(".matter-say")!.textContent, words);
    assert.equal(view.server.inputs, 1, "read for its name, or for what it does");
    await view.enter();
    assert.equal(view.head(), words);
    assert.ok(view.button(button));
  }
});

test("a delete by its number: its place is kept while its name comes, and the question names it", async (t) => {
  let come = (): void => undefined;
  const trash = { tool: "google_drive_delete", input: { action: "delete", fileId: "1xNumber" } };
  const view = await open(t, "names", (server) => { server.wait = new Promise<void>((done) => { come = done; }); server.about = { file: { name: "Old prices", kind: "spreadsheet" }, access: { count: 1, names: ["Me"] } }; }, true, trash);
  const card = () => view.page()!.querySelector(".matter-outgoing")!;
  assert.match(card().textContent!, /File\s*Finding out what this is/);
  assert.equal(view.button("Delete")!.disabled, true);
  const place = card().querySelector("dl > div");
  await act(async () => { come(); });
  await view.settle();
  assert.equal(card().querySelector("dl > div"), place, "the name comes into the very same place");
  assert.match(card().textContent!, /Old prices.*Have access\s*1: Me/);
  assert.doesNotMatch(view.container.textContent!, /1xNumber/);
  assert.equal(view.head(), "Asks to delete “Old prices”");
  assert.equal(view.button("Delete")!.disabled, false);
});

test("what cannot be named cannot be pressed: one sentence, once more, or not at all", async (t) => {
  const view = await open(t, "unnamed", (server) => { server.about = { failed: true }; }, true, { tool: "google_drive_delete", input: { action: "delete", fileId: "1xNumber" } });
  assert.equal(view.button("Delete"), undefined);
  assert.ok(view.button("Not needed"));
  assert.doesNotMatch(view.container.textContent!, /1xNumber/);
  view.server.about = { file: { name: "Old prices" } };
  await view.press("Try again");
  assert.equal(view.server.urls.at(-1), "?again=1");
  assert.ok(view.button("Delete"));
});

test("changed twice: each time the new one is read before it can go", async (t) => {
  const view = await open(t, "twice", (server) => { server.about = { file: { name: "One" } }; }, true, { tool: "google_drive_delete", input: { action: "delete", fileId: "f" } });
  for (const name of ["Two", "Three"]) {
    view.server.about = { file: { name } };
    view.server.log("permission/held", { requestId: "p1", until: now() + 9_000 });
    await act(async () => { view.server.status("waiting"); });
    for (let i = 0; i < 50 && !/Begins in/.test(view.head()); i += 1) await view.settle(100);
    view.server.log("permission/hold-cancelled", { requestId: "p1", reason: "changed" });
    await act(async () => { view.server.status("waiting"); });
    for (let i = 0; i < 50 && (!view.button("Delete") || view.button("Delete")!.disabled); i += 1) await view.settle(100);
    await view.settle();
    assert.match(view.head(), /The file changed while it waited/);
    assert.equal(view.page()!.querySelector(".matter-outgoing [data-new]")?.textContent, `File${name}changed`);
    assert.equal(view.button("Delete")!.disabled, false);
  }
});
