// The page of a matter, mounted for real: what the person wrote and corrected
// survives Back, a tap is one tap, the keyboard stays inside, their words go
// whole to the matter's own chat.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { StandingMatterDto, StandingResultDto } from "@polyth/contracts/standing";
import type { StandingProps } from "../widgets/types.ts";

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
const { setSessions } = await import("../../../apps/web/src/store.ts");
const { createStandingStream, factWords, Standing } = await import("../widgets/index.ts");
const { isMeant, REPLACED_MS } = await import("../widgets/matters/press.tsx");
const { midSentence, permissionWords, quickQuestion, wholeAnswer } = await import("../widgets/matters/ask.ts");
const { matterSteps, matterTalk } = await import("../widgets/matters/chat.ts");
await setLocale("en");

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));
const NOW = Date.now();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Log = Array<Record<string, unknown>>;
const matter = (id: string, over: Partial<StandingMatterDto> = {}): StandingMatterDto =>
  ({ id, sessionId: `ses-${id}`, title: `Matter ${id}`, at: NOW - 3_600_000, spokeAt: NOW - 3_600_000, ...over });
const chat = (id: string, over: Record<string, unknown> = {}) =>
  ({ id: `ses-${id}`, projectId: "p1", title: id, status: "idle", purpose: "demo.matter", createdAt: 1, updatedAt: 1, lastTurnAt: 1, ...over }) as never;
const version = (id: string, kind: string, value: StandingResultDto["value"], over: Partial<StandingResultDto> = {}): StandingResultDto =>
  ({ id, at: NOW, kind, value, sentence: "ready", by: "it", ...over });
const LETTER = { to: { name: "Pottery", address: "pottery@example.com" }, subject: "Forty cups", text: "Good day!" };
const event = (id: string, seq: number, type: string, data: object) => ({ id: `${id}-${seq}`, sessionId: `ses-${id}`, seq, time: NOW, v: 1, type, data });

async function open(t: { after(work: () => unknown): void }, matters: StandingMatterDto[], chats: never[], more: {
  results?: Record<string, StandingResultDto[]>; events?: Record<string, Log>; field?: StandingProps["field"]; conflict?: boolean; saidByServer?: boolean; show?: { id: string } | "list";
} = {}) {
  window.history.replaceState(null, "");
  setSessions("p1", chats);
  const results = more.results ?? {};
  const asks: Array<{ url: string; body: Record<string, unknown> }> = [];
  const reads: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://127.0.0.1");
    const [, id, what] = /^\/api\/sessions\/ses-([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
    const events = more.events?.[id ?? ""] ?? [];
    if (what === "events/forward") return json({ events: events.filter((one) => Number(one.seq) > Number(url.searchParams.get("afterSeq"))), highWater: events.length, cursor: events.length, complete: true });
    if (what === "events") return json(events);
    if (what === "read") { reads.push(`${id} ${JSON.parse(String(init!.body)).seq}`); return json({ ok: true }); }
    if (init?.method === "POST") { asks.push({ url: url.pathname, body: JSON.parse(String(init.body ?? "{}")) }); return json({ ok: true }); }
    return json({}, 404);
  }) as typeof fetch;
  const acts: string[] = [];
  const started: string[] = [];
  const sent: string[] = [];
  const day = new Date(NOW).toISOString().slice(0, 10);
  const entries = () => matters.map(({ id, spokeAt }) => ({ id: `matter:${id}`, kind: "matter", at: spokeAt, data: { matter: id } }));
  const stream = createStandingStream({
    contents: async () => ({ now: Date.now(), timeZone: "UTC", today: day, days: [], spans: {}, before: null, seenAt: null, open: [{ day, entries: entries() }] }) as never,
    days: async (days) => days.map((one) => ({ day: one, entries: entries() })) as never,
    search: async () => { throw new Error("not here"); },
    seen: async () => undefined,
    matters: {
      list: async () => matters,
      start: async (text) => { started.push(text); return matters[0]!; },
      close: async (id) => { acts.push(`close ${id}`); const one = { ...matters.find((each) => each.id === id)!, closedAt: Date.now() }; matters = matters.map((each) => (each.id === id ? one : each)); return one; },
      reopen: async () => { throw new Error("not here"); },
      mute: async (id, muted) => {
        acts.push(`${muted ? "mute" : "unmute"} ${id}`);
        const { muted: _, ...one } = matters.find((each) => each.id === id)!;
        const next = muted ? { ...one, muted } : one;
        matters = matters.map((each) => (each.id === id ? next : each));
        return next;
      },
      page: async (id) => ({ matter: matters.find((one) => one.id === id)!, results: results[id] ?? [] }),
      edit: async (id, { from, kind, value }) => {
        const own = results[id]!;
        if (own.at(-1)!.id !== from) throw Object.assign(new Error("newer"), { status: 409 });
        const one = version(`r${own.length + 1}`, kind ?? own.at(-1)!.kind, value, { by: "person", from });
        results[id] = [...own, one];
        acts.push(`edit ${id}`);
        return one;
      },
      choose: async (id, _result, option, words) => {
        acts.push(`choose ${option}: ${words}`);
        const own = results[id]!;
        const one = { ...own.at(-1)!, value: { ...own.at(-1)!.value, chosen: option } };
        results[id] = [...own.slice(0, -1), one];
        return { result: one, said: more.saidByServer ?? true };
      },
    },
  });
  const talk = { sessionId: null, live: [], working: false, writing: null, since: null, ended: null, permissions: [], questions: [], secrets: [], warm() {}, stop: async () => undefined };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(() => act(async () => { root.unmount(); container.remove(); }));
  const render = (show?: { id: string } | "list") => act(async () => {
    root.render(createElement(Standing, {
      stream, who: { name: "Helper", you: "You", mark: () => createElement("i") }, talk, thinking: "…", placeholder: "Write", send: async (text: string) => { sent.push(text); },
      matters: { open: () => undefined, ...(show ? { show } : {}) }, ...(more.field ? { field: more.field } : {}),
    }));
    await delay(30);
  });
  await render(more.show);
  const settle = (ms = 30) => act(async () => { await delay(ms); });
  const page = () => container.querySelector(".matter-page");
  return {
    container, page, render, change: (next: StandingMatterDto[]) => { matters = next; }, acts, asks, reads, stream, results, started, sent, settle,
    press: async (element: Element | null | undefined) => { assert.ok(element, "there is something to press"); await act(async () => { (element as HTMLElement).focus(); (element as HTMLElement).click(); await delay(30); }); },
    write: (element: Element | null | undefined, text: string) => act(async () => {
      assert.ok(element, "there is a field");
      const proto = element!.tagName === "TEXTAREA" ? dom.HTMLTextAreaElement.prototype : dom.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, text);
      element!.dispatchEvent(new dom.Event("input", { bubbles: true }) as never);
      await delay(20);
    }),
    enter: async (id: string) => {
      // A line whose need is folded opens that first.
      for (let press = 0; press < 2 && !page(); press += 1) {
        await act(async () => { [...container.querySelectorAll<HTMLElement>(".matter-open")].find((one) => one.textContent!.includes(`Matter ${id}`))!.click(); await delay(40); });
      }
      assert.ok(page(), "the page is open");
    },
  };
}
const button = (within: Element | null | undefined, words: string) => [...within?.querySelectorAll("button") ?? []].find((one) => (one.getAttribute("aria-label") ?? one.textContent) === words);
const field = (page: Element | null) => page!.querySelector(".matter-dock textarea") as HTMLTextAreaElement;

test("words begun on the page and a letter under the pen survive Back; the kept one is a new version", async (t) => {
  const view = await open(t, [matter("a", { line: "Ready", said: "result" })], [chat("a")], { results: { a: [version("r1", "letter", LETTER)] } });
  await view.enter("a");
  assert.equal(document.activeElement?.textContent, "Matter a", "the keyboard comes along");
  await view.write(field(view.page()), "make it shorter");
  await view.press(button(view.page(), "Change address"));
  const pen = [...view.page()!.querySelectorAll<HTMLTextAreaElement>(".matter-result textarea, .matter-result input")].at(-1);
  await view.write(pen, "Good evening!");
  assert.ok(button(view.page(), "Done"), "it is under the pen");
  await view.press(view.page()!.querySelector(".matter-back"));
  await view.settle(450);
  assert.ok(!view.page(), "Back leads to the conversation");
  await view.enter("a");
  assert.match(view.page()!.querySelector(".matter-result")!.innerHTML + [...view.page()!.querySelectorAll<HTMLTextAreaElement>(".matter-result textarea, .matter-result input")].map((one) => one.value).join(), /Good evening!/);
  await view.settle(REPLACED_MS + 50);
  await view.press(button(view.page(), "Done"));
  assert.deepEqual(view.acts, ["edit a"]);
  assert.equal(view.results.a!.length, 2);
  assert.equal(view.results.a!.at(-1)!.by, "person");
  assert.equal(field(view.page()).value, "make it shorter", "the words are still there");
  assert.ok(view.page()!.contains(document.activeElement), "the keyboard stays inside");
});

test("a version made meanwhile is not written over without the person", async (t) => {
  const view = await open(t, [matter("a", { line: "Ready", said: "result" })], [chat("a")], { results: { a: [version("r1", "document", { text: "One" })] } });
  await view.enter("a");
  await view.press(view.page()!.querySelector(".matter-fix"));
  await view.write([...view.page()!.querySelectorAll(".matter-result textarea")].at(-1), "Mine");
  view.results.a!.push(version("r2", "document", { text: "Two" }));
  await view.press(button(view.page(), "Done"));
  assert.deepEqual(view.acts, [], "nothing is kept yet");
  assert.ok(view.page()!.querySelector("[role=alert]"));
  await view.settle(REPLACED_MS + 50);
  await view.press(button(view.page(), "Keep mine"));
  assert.deepEqual(view.results.a!.map(({ value }) => value.text), ["One", "Two", "Mine"]);
});

test("an option is chosen once and can be taken back; Accept comes with it", async (t) => {
  const items = [{ id: "x", title: "Mill" }, { id: "y", title: "Barn" }];
  const view = await open(t, [matter("a", { line: "Which one?", said: "result" })], [chat("a")], { results: { a: [version("r1", "options", { items })] } });
  await view.enter("a");
  assert.ok(!button(view.page(), "Accept"), "nothing to accept yet");
  await view.settle(REPLACED_MS + 50);
  const [first] = view.page()!.querySelectorAll(".matter-options button");
  // The page is drawn anew between two taps, as in a browser; the second falls on whatever stands there.
  await act(async () => { (first as HTMLElement).click(); });
  await act(async () => { [...view.page()!.querySelectorAll<HTMLElement>(".matter-options button, .matter-decide button")].forEach((one) => one.click()); await delay(40); });
  assert.deepEqual(view.acts, ["choose x: Mill"], "two quick taps are one");
  assert.equal(view.page()!.querySelectorAll(".matter-options li[data-chosen]").length, 1);
  assert.ok(view.page()!.contains(document.activeElement));
  assert.deepEqual(view.asks, [], "the server told its chat");
  await view.settle(REPLACED_MS + 50);
  assert.ok(button(view.page(), "Accept"));
  await view.press(button(view.page(), "Change the choice"));
  assert.ok(view.page()!.querySelectorAll(".matter-options button").length, "it can be chosen anew");
  await view.settle(REPLACED_MS + 50);
  await view.press(view.page()!.querySelectorAll(".matter-options button")[1]);
  assert.match(view.acts.at(-1)!, /^choose y: .*Barn/);
  assert.notEqual(view.acts.at(-1), "choose y: Barn", "the second choice says that it is another one");
});

const VISIT = { title: "Cabinet", at: "2099-12-24T11:00", minutes: 45, address: "Quiet Street 8 & floor=2", phone: "+380 00 000 01 01", bring: [{ id: "b1", name: "Picture" }, { id: "b2", name: "Shorts" }] };

test("a visit that is not booked is booked by words to its matter, never accepted in silence", async (t) => {
  const view = await open(t, [matter("a", { line: "One hour is free", said: "result" })], [chat("a")], { results: { a: [version("r1", "visit", VISIT)] } });
  await view.settle();
  assert.ok(!button(view.container.querySelector(".matter-need"), "Accept"), "nor on its line");
  await view.enter("a");
  await view.settle(REPLACED_MS + 50);
  assert.match(view.page()!.textContent!, /not booked/);
  assert.ok(!button(view.page(), "Accept"));
  await view.press(button(view.page(), "Book it"));
  assert.match(String(view.asks.at(-1)!.body.text), /^Book this for me: Cabinet, .*24.*11:00/);
  assert.deepEqual(view.acts, []);
});

test("the way there and the number are links and nothing more; the ticks stay on this device until the end", async (t) => {
  const view = await open(t, [matter("a", { line: "Booked", said: "result" })], [chat("a")], { results: { a: [version("r1", "visit", { ...VISIT, booked: true })] } });
  await view.enter("a");
  const [route] = view.page()!.querySelectorAll<HTMLAnchorElement>(".matter-visit-ways a");
  assert.equal(new URL(route!.href).searchParams.get("query"), VISIT.address);
  assert.equal(route!.getAttribute("referrerpolicy"), "no-referrer");
  const ticks = () => [...view.page()!.querySelectorAll<HTMLInputElement>(".matter-bring input")];
  await view.press(ticks()[1]);
  assert.deepEqual(ticks().map(({ checked }) => checked), [false, true]);
  assert.deepEqual([JSON.parse(localStorage.getItem("polyth.standing.ticks.v1")!), view.asks.length, view.acts.length], [{ a: ["Shorts"] }, 0, 0]);
  await view.settle(REPLACED_MS + 50);
  await view.press(button(view.page(), "Accept"));
  await view.settle();
  assert.deepEqual(JSON.parse(localStorage.getItem("polyth.standing.ticks.v1")!), {});
});

test("running late: the words are shown first, then said to the matter", async (t) => {
  const soon = Math.min(NOW + 60_000, Date.parse(`${new Date(NOW).toISOString().slice(0, 10)}T23:59:59.900Z`));
  const view = await open(t, [matter("a", { line: "Booked", said: "planned", until: soon })], [chat("a")]);
  await view.enter("a");
  await view.settle(REPLACED_MS + 50);
  await view.press(button(view.page(), "I am running late"));
  const step = () => view.page()!.querySelector(".matter-late");
  assert.match(step()!.textContent!, /I will be 10.minutes late/);
  assert.equal(view.asks.length, 0);
  await view.press(step()!.querySelectorAll("input")[2]);
  await view.settle(REPLACED_MS + 50);
  await view.press(button(step(), "Ask for it"));
  assert.equal(view.asks.at(-1)!.body.text, "Tell them I will be 15 minutes late");
  assert.equal(step(), null);
});

test("a day before it nobody is late; afterwards an answer goes as words", async (t) => {
  const ahead = await open(t, [matter("a", { line: "Booked", said: "planned", until: NOW + 3 * 86_400_000 })], [chat("a")]);
  await ahead.enter("a");
  assert.ok(!button(ahead.page(), "I am running late"));
  assert.match(ahead.page()!.querySelector(".matter-head p")!.textContent!, /^On \w+day at /);
  const past = await open(t, [matter("b", { line: "Booked", said: "planned", until: NOW - 61 * 60_000 })], [chat("b")]);
  await past.enter("b");
  await past.settle(REPLACED_MS + 50);
  assert.match(past.page()!.querySelector(".matter-head p")!.textContent!, /How did it go/);
  await past.press(button(past.page(), "There will be more"));
  assert.equal(past.asks.at(-1)!.body.text, "There will be more");
});

test("others have to answer: the person says when they did", async (t) => {
  const view = await open(t, [matter("a", { said: "waiting" })], [chat("a")]);
  assert.match(view.container.querySelector(".matter-say")!.textContent!, /Tell me when they answer/i);
  await view.enter("a");
  await view.settle(REPLACED_MS + 50);
  await view.press(button(view.page(), "They answered me"));
  assert.equal(document.activeElement, field(view.page()));
  assert.equal(field(view.page()).placeholder, "What did they say?");
  assert.deepEqual(view.asks, []);
});

test("own words answer an open question whole; the choice of an option does too", async (t) => {
  const asked = { a: [event("a", 1, "question/asked", { requestId: "q1", questions: [{ id: "g", header: "", question: "Matte or glossy?", options: [{ label: "Matte" }, { label: "Glossy" }] }] })] };
  const view = await open(t, [matter("a")], [chat("a", { status: "waiting", attention: { questions: 1, permissions: 0 } })], { events: asked });
  await view.enter("a");
  await view.settle(80);
  assert.ok(button(view.page(), "Matte"), "short answers are buttons");
  await view.write(field(view.page()), "Matte, but only half a kilo");
  await view.press(view.page()!.querySelector(".lean-composer-send"));
  await view.settle(60);
  assert.equal(view.asks.length, 1);
  assert.match(view.asks[0]!.url, /ses-a\/question\/q1/);
  assert.match(JSON.stringify(view.asks[0]!.body), /Matte, but only half a kilo/);
  assert.equal(field(view.page()).value, "");
});

test("words under an open permission decide nothing, and the page says so", async (t) => {
  const events = { pay: [event("pay", 1, "permission/requested", { requestId: "p1", permission: "pay", tool: "pay", patterns: ["pay"], preview: { title: "Pay the bill", lines: ["To: Clay yard", "Sum: 20"] } })] };
  const view = await open(t, [matter("pay")], [chat("pay", { status: "waiting", attention: { questions: 0, permissions: 1 } })], { events });
  await view.enter("pay");
  await view.settle(80);
  const need = view.page()!.querySelector(".matter-page-need")!;
  assert.match(need.textContent!, /Clay yard/);
  assert.doesNotMatch(need.textContent!, /always|scope/i);
  await view.write(field(view.page()), "yes, go on");
  await view.press(view.page()!.querySelector(".lean-composer-send"));
  await view.settle(60);
  assert.ok(!view.asks.some(({ url }) => url.includes("permission")), "no permission was given by words");
  assert.match(view.page()!.textContent!, /Nothing has been done yet\. Only the button “Yes, pay the bill” does it\./);
});

test("the arrows walk the matters, and the browser's Back leaves from any of them at once", async (t) => {
  const view = await open(t, [matter("a", { line: "One", said: "result" }), matter("b", { line: "Two", said: "result", spokeAt: NOW - 1_000 })], [chat("a"), chat("b")]);
  const depth = window.history.length;
  await view.enter("a");
  const down = view.page()!.querySelectorAll<HTMLElement>(".matter-bar nav button");
  await view.press([...down].find((one) => !(one as HTMLButtonElement).disabled));
  assert.equal(view.page()!.querySelector("h2")!.textContent, "Matter b");
  assert.ok(view.page()!.contains(document.activeElement));
  assert.equal(window.history.length, depth + 1, "one place in the history for all of them");
  await act(async () => { window.history.replaceState(null, ""); window.dispatchEvent(new dom.Event("popstate") as never); });
  await act(async () => { await delay(400); });
  assert.ok(!view.page());
});

test("a new matter from the plus: one chip at a time, the words begin it and nothing is sent to the talk", async (t) => {
  let removed = 0;
  const own = { chip: { icon: () => null, label: "Owner's own", removeLabel: "Off", onRemove: () => { removed += 1; } } } as unknown as NonNullable<StandingProps["field"]>;
  const view = await open(t, [matter("a")], [chat("a")], { field: own });
  const compose = view.container.querySelector(".standing-compose")!;
  await view.press(compose.querySelector("button[aria-haspopup]"));
  await view.press([...document.querySelectorAll("[role=menuitem]")].find((one) => /of its own/.test(one.textContent!)));
  assert.equal(removed, 1, "the owner's chip gives way");
  assert.doesNotMatch(compose.textContent!, /Owner's own/);
  await view.write(compose.querySelector("textarea"), "Find a lamp");
  await view.press(compose.querySelector(".lean-composer-send"));
  assert.deepEqual([view.started, view.sent], [["Find a lamp"], []]);
});

test("a press near the last one on something just drawn is not meant", () => {
  const last = { id: "a:close", at: 1_000, x: 10, y: 10, keys: false };
  assert.equal(isMeant({ ...last, id: "b:close", at: 1_200 }, 1_100, last), false);
  assert.equal(isMeant({ ...last, id: "b:close", at: 1_200, y: 90 }, 1_100, last), true, "elsewhere it is");
  assert.equal(isMeant({ ...last, id: "b:close", at: 1_100 + REPLACED_MS }, 1_100, last), true, "and later");
  assert.equal(isMeant({ ...last, id: "b:close", at: 1_300, keys: true }, 1_100, { ...last, keys: true }), false, "a key has no place");
  assert.equal(isMeant({ ...last, at: 1_100 }, 900, last), true, "the same action");
});

test("questions and permissions in the words of a matter", () => {
  const item = (options: string[], type = "single") => ({ id: "q", type, prompt: "?", options: options.map((label) => ({ value: label, label })) }) as never;
  assert.ok(quickQuestion([item(["a", "b"])]));
  for (const items of [[], [item([])], [item(["a", "b", "c", "d", "e"])], [item(["x".repeat(60)])], [item(["a"], "multi")], [item(["a"]), item(["b"])]]) assert.equal(quickQuestion(items), null);
  assert.equal(quickQuestion([{ id: "q", type: "single", prompt: "?", options: [{ value: "a", label: "a", preview: "+--+" }] }] as never), null, "a choice with something to look at is not a bare button");
  assert.deepEqual(wholeAnswer([item(["a"]), { ...(item(["a"], "multi") as object), id: "m" } as never], "a, but later"), { q: "a, but later", m: ["a, but later"] });
  const wants = (title: string, lines: string[] = [], permission = "mail_send") => permissionWords({ permission, tool: permission, patterns: ["raw"], preview: { title, lines } } as never);
  assert.equal(wants("Send the letter").title, "Send the letter");
  for (const title of ["mail_send", "mcp::mail", "curl https://x.example/a", "Bash"]) assert.equal(wants(title).title, null, title);
  assert.deepEqual(wants("Send the letter", ["To: Ann", "as it is"]).facts, [{ name: "To", value: "Ann" }, { value: "as it is" }]);
  assert.deepEqual(wants("Send the letter").facts, [{ value: "raw" }], "what is asked for is never hidden");
  assert.deepEqual(wants("Send the letter", ["To: \t Ann"]).facts, [{ name: "To", value: "Ann" }]);
  assert.deepEqual([midSentence("Send it"), midSentence("PDF now")], ["send it", "PDF now"]);
});

test("each person stands on a line of their own, however long the list", () => {
  const to = (value: string) => factWords({ key: "to", value } as never);
  assert.equal(to("Ann <ann@example.com>, bob@example.com, c@example.com"), "Ann <ann@example.com>\nbob@example.com\nc@example.com");
  const started = performance.now();
  const run = "@".repeat(200_000);
  assert.equal(to(run), run);
  assert.ok(performance.now() - started < 2_000);
});

test("the talk keeps the last words of a turn, the steps one line each", () => {
  const says = (id: string, kind: string, text: string, at: number) => ({ id, kind, text, time: at, eventSeq: at, finalized: true });
  const messages = [says("1", "user", "Wrapped: find a lamp", 1), says("2", "assistant", "Looking", 2), says("3", "assistant", "Found", 3), says("4", "user", "Cheaper", 20), says("5", "assistant", "Here", 21)] as never[];
  const { words, answer } = matterTalk(messages, "find a lamp");
  assert.deepEqual(words.map(({ text }) => text), ["Found", "Cheaper", "Here"]);
  assert.equal(answer?.text, "Here");
  const question = { id: "q", kind: "question", status: "answered", questions: [{ id: "q1", prompt: "Which one?", options: [{ value: "a", label: "The brass one" }] }], answers: { q1: "a" }, time: 23, answeredAt: 24, eventSeq: 23 } as never;
  const asked = matterTalk([...messages, says("6", "user", "Show me", 21), says("7", "assistant", "Looking", 22), says("8", "assistant", "Two lamps: ![a](a.png)", 22), question, says("9", "assistant", "Ordered", 25)] as never[], "find a lamp");
  assert.deepEqual(asked.words.slice(-5).map(({ text }) => text), ["Show me", "Two lamps: ![a](a.png)", "Which one?", "The brass one", "Ordered"], "what it asked about stays above the question");
  const tool = (id: string, name: string, status = "done") => ({ id, kind: "tool", tool: name, input: {}, status }) as never;
  const steps = matterSteps([tool("1", "bash"), tool("2", "bash"), tool("3", "agents_matter_result"), tool("4", "bash", "error")], null);
  assert.equal(steps.length, 2);
  assert.match(steps[0]!.words, /×2$/);
  assert.equal(steps[1]!.failed, true);
});

test("a picture from the project is read through the files route of its own chat and opens large", async (t) => {
  const images = [{ path: "shots/знак 1.png", alt: "Sign", caption: "The first" }, { path: "../out.png", alt: "Not ours" }, { url: "https://example.com/a.png", alt: "Web" }];
  const view = await open(t, [matter("pic", { said: "result" })], [chat("pic")], { results: { pic: [version("r1", "picture", { images } as never)] } });
  await view.enter("pic");
  await view.settle(60);
  const shown = [...view.page()!.querySelectorAll<HTMLImageElement>(".matter-pictures img")].map((one) => one.getAttribute("src"));
  assert.deepEqual(shown, [`/api/files/raw?projectId=p1&path=${encodeURIComponent("shots/знак 1.png")}&sessionId=ses-pic`, "https://example.com/a.png"]);
  assert.match(view.page()!.querySelector(".matter-pictures")!.textContent!, /did not open: Not ours/);
  await view.press(view.page()!.querySelector(".matter-pictures button"));
  assert.equal([...document.querySelectorAll("img")].filter((one) => one.getAttribute("src") === shown[0]).length, 2, "the same file, large");
});

const bell = (inside: Element | null) => [...inside?.querySelectorAll<HTMLElement>("button") ?? []].find((one) => /no reminders/.test(one.getAttribute("aria-label") ?? ""));
const choose = async (view: { press(element: Element | null | undefined): Promise<void> }, words: RegExp) => view.press([...document.querySelectorAll("[role=menuitem]")].find((one) => words.test(one.textContent!)));

test("no more reminders, from the page and from the line: a crossed bell stands there and a press on it brings them back", async (t) => {
  const view = await open(t, [matter("m", { line: "Ready", said: "result" })], [chat("m")]);
  const line = () => view.container.querySelector(".standing-scroll .matter, .matter");
  assert.ok(!bell(line()));
  // The last press of the test before is not the first tap of this one.
  await view.settle(REPLACED_MS + 50);
  await view.press([...line()!.querySelectorAll("button")].find((one) => one.getAttribute("aria-haspopup") === "menu"));
  await choose(view, /No more reminders/);
  assert.deepEqual(view.acts, ["mute m"]);
  assert.ok(bell(line()), "it is seen on the line");
  await view.enter("m");
  assert.ok(bell(view.page()!.querySelector(".matter-head")), "and in the head");
  await view.settle(REPLACED_MS + 50);
  await view.press(bell(view.page()));
  assert.deepEqual(view.acts, ["mute m", "unmute m"]);
  assert.ok(!bell(view.container));
  assert.ok(view.page()!.contains(document.activeElement), "the keyboard is not lost with the bell");
  await view.press([...view.page()!.querySelectorAll(".matter-bar button")].at(-1));
  await choose(view, /No more reminders/);
  assert.ok(bell(view.page()));
});

test("a matter looked at on its page is read, as an open chat is, and only while the page is seen", async (t) => {
  const events = { look: [event("look", 1, "user/message", { text: "Find" }), event("look", 2, "assistant/message", { partId: "p", messageId: "m", text: "Found" })] };
  const view = await open(t, [matter("look", { said: "result", line: "Ready" }), matter("other", { said: "result" })], [chat("look"), chat("other")], { events, results: { look: [version("r1", "document", { text: "One" })] } });
  await view.settle(80);
  assert.deepEqual(view.reads, [], "a line in the stream is not its page");
  let seen = "hidden";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => seen });
  t.after(() => { delete (document as unknown as Record<string, unknown>).visibilityState; });
  const show = (state: string) => act(async () => { seen = state; document.dispatchEvent(new dom.Event("visibilitychange") as never); await delay(60); });
  await show("hidden");
  await view.enter("look");
  await view.settle(80);
  assert.deepEqual(view.reads, [], "nobody looks at a hidden page");
  await show("visible");
  assert.deepEqual(view.reads, ["look 2"]);
  await view.settle(80);
  assert.equal(view.reads.length, 1, "once");
  // A new version comes while the page is open.
  events.look.push(event("look", 3, "assistant/message", { partId: "p2", messageId: "m2", text: "Better" }));
  view.results.look!.push(version("r2", "document", { text: "Two" }));
  await act(async () => { setSessions("p1", [chat("look", { updatedAt: 9, lastTurnAt: 9, revision: 2 }), chat("other")]); await delay(20); });
  for (let i = 0; i < 40 && view.reads.length < 2; i += 1) await view.settle(100);
  assert.equal(view.reads.at(-1), "look 3");
});

test("the owner opens a page or the list; the same one goes again", async (t) => {
  const view = await open(t, [matter("a"), matter("b")], [chat("a"), chat("b")], { show: { id: "a" } });
  const name = () => view.page()?.querySelector("h2")?.textContent;
  await view.settle(60);
  assert.equal(name(), "Matter a", "asked for before anything was read");
  await view.render({ id: "b" });
  await view.settle(60);
  assert.equal(name(), "Matter b");
  await act(async () => { window.history.back(); await delay(60); });
  await view.settle(400);
  assert.equal(view.page(), null);
  await view.render({ id: "b" });
  await view.settle(60);
  assert.equal(name(), "Matter b", "a new object goes again");
  await view.render("list");
  await view.render();
  await view.settle(500);
  assert.equal(view.page(), null);
  assert.ok(view.container.querySelector(".matters"), "taken away at once, it still goes");
  await view.press(view.container.querySelector(".standing-door"));
  await view.settle(400);
  assert.equal(view.container.querySelector(".matters"), null);
  await view.render("list");
  await view.settle(60);
  assert.ok(view.container.querySelector(".matters"));
});

test("a matter that is new to the page is read first; a closed or missing one opens the conversation", async (t) => {
  const view = await open(t, [matter("a"), matter("b")], [chat("a"), chat("b"), chat("new")]);
  view.change([matter("a"), matter("b", { closedAt: Date.now() }), matter("new")]);
  await view.render({ id: "new" });
  await view.settle(60);
  assert.equal(view.page()?.querySelector("h2")?.textContent, "Matter new");
  for (const id of ["b", "nowhere"]) {
    await view.render({ id });
    await view.settle(500);
    assert.equal(view.page(), null, id);
    assert.equal(view.container.querySelector(".matters"), null, id);
    await view.render({ id: "a" });
    await view.settle(60);
    assert.ok(view.page());
  }
});

test("the app went on to a place of its own: the page gets a place again, and Back leaves it", async (t) => {
  const view = await open(t, [matter("a")], [chat("a")], { show: { id: "a" } });
  await view.settle(60);
  window.history.pushState({ polyth: true }, "");
  await view.render({ id: "a" });
  await view.settle(60);
  assert.equal((window.history.state as { standingMatter?: string }).standingMatter, "a");
  await act(async () => { window.history.back(); await delay(60); });
  await view.settle(400);
  assert.equal(view.page(), null);
});

test("while one reads up the field stays whole and what is worth going to are pills above it", async (t) => {
  const { StandingDock } = await import("../widgets/Dock.tsx");
  const { StandingProvider } = await import("../widgets/context.ts");
  const gone: string[] = [];
  const still = { subscribe: () => () => undefined, getState: () => NONE, get: () => null };
  const NONE = {};
  const box = document.createElement("div");
  document.body.appendChild(box);
  const root = createRoot(box);
  const talk = { questions: [], permissions: [], secrets: [], sessionId: null };
  const draw = (latest: boolean, news = 0, awaited: string | null = null) => act(async () => {
    root.render(createElement(StandingProvider, { value: { acting: still, compose() {}, stream: still } } as never, createElement(StandingDock, {
      latest, news, onLatest: () => gone.push("latest"), awaited: awaited ? { label: awaited, onGo: () => gone.push("awaited") } : null,
      away: null, talk, cards: null, input: { value: "", onChange() {}, onSend() {}, placeholder: "Write to them", label: "Field" },
    } as never)));
  });
  const field = () => box.querySelector("textarea")!;
  const pills = () => [...box.querySelectorAll<HTMLElement>(".standing-pills > button")];
  t.after(() => act(async () => { root.unmount(); box.remove(); }));
  await draw(false);
  assert.equal(pills().length, 0);
  const same = field();
  await draw(true);
  assert.deepEqual([field() === same, field().placeholder, box.querySelector("[data-folded]")], [true, "Write to them", null]);
  assert.deepEqual(pills().map((pill) => [pill.textContent, pill.getAttribute("aria-label")]), [["", "To the latest"]]);
  await draw(true, 2, "Waits for an answer: 1");
  assert.deepEqual(pills().map((pill) => pill.textContent), ["Waits for an answer: 1", "New: 2"]);
  await act(async () => { for (const pill of pills()) pill.click(); });
  assert.deepEqual(gone, ["awaited", "latest"]);
  await draw(false, 0, "Waits for an answer: 1");
  assert.equal(pills().length, 1, "what waits above is said even at the end");
});
