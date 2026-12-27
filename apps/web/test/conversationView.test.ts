// `host.conversation.View`: the host's own timeline for one session plus a lean
// composer. Reads follow openSession's access (an unreadable session shows one
// neutral empty state), sends go through the package's `send` when given, and
// unmounting leaves no timer or subscription behind.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import type { RenderMessage } from "../src/reduce/types.ts";

register("./tsxHooks.mjs", import.meta.url);

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
});
Object.assign(globalThis, {
  Event: dom.Event,
  getComputedStyle: (elt: Element, pseudo?: string | null) =>
    (dom as unknown as { getComputedStyle(el: Element, pseudo?: string | null): CSSStyleDeclaration }).getComputedStyle(elt, pseudo),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addEventListener() {}, removeEventListener() {} }),
});
Object.defineProperty(dom, "matchMedia", { configurable: true, value: (globalThis as { matchMedia: unknown }).matchMedia });
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(globalThis, "HTMLElement", {
  value: (dom as unknown as { HTMLElement: typeof HTMLElement }).HTMLElement,
  configurable: true,
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { api } = await import("@polyth/session/web-api");
const store = await import("../src/store.ts");
const { messageAt } = await import("../src/conversationMoment.ts");
const { default: ConversationView } = await import("../src/components/ConversationView.tsx");
const { webPackageHost: webHost } = await import("../src/packages/webHost.ts").catch(() => ({ webPackageHost: undefined }));

const event = (sessionId: string, seq: number, text: string): SessionEvent => ({
  id: `${sessionId}-${seq}`, sessionId, seq, time: seq, type: "user/message", data: { text }, v: 1,
});
const FIXTURES = new Map<string, SessionEvent[]>([["s-ok", [event("s-ok", 1, "hello from the fixture")]]]);
let eventReads: string[] = [];
const original = { getEvents: api.getEvents, getSession: api.getSession };

before(() => {
  api.getEvents = (async (id: string) => {
    eventReads.push(id);
    const rows = FIXTURES.get(id);
    if (!rows) throw Object.assign(new Error("not found"), { status: 404 });
    return rows;
  }) as typeof api.getEvents;
  api.getSession = (async (id: string) => {
    throw Object.assign(new Error(`not found ${id}`), { status: 404 });
  }) as typeof api.getSession;
});
after(() => {
  api.getEvents = original.getEvents;
  api.getSession = original.getSession;
});

const settle = async (ms = 20) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

async function mount(props: Parameters<typeof ConversationView>[0]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(createElement(ConversationView, props)); });
  await settle(40);
  return {
    container,
    unmount: async () => { await act(async () => { root.unmount(); }); container.remove(); },
  };
}

async function typeAndSubmit(container: HTMLElement, value: string) {
  const area = container.querySelector("textarea")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(area, value);
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  await act(async () => {
    container.querySelector("form")!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  });
  await settle();
}

test("renders the given session's messages through the host timeline", async () => {
  const view = await mount({ sessionId: "s-ok", placeholder: "Say something" });
  assert.match(view.container.textContent ?? "", /hello from the fixture/);
  assert.equal(view.container.querySelector("textarea")?.getAttribute("placeholder"), "Say something");
  await view.unmount();
});

test("an absent or foreign session shows the neutral empty state and no composer", async () => {
  const view = await mount({ sessionId: "s-foreign" });
  assert.equal(view.container.querySelector("textarea"), null);
  assert.equal(view.container.querySelector(".conversation-view")?.getAttribute("data-feed"), "failed");
  assert.doesNotMatch(view.container.textContent ?? "", /hello from the fixture/);
  // Same output as a session that never existed: nothing reveals which.
  const other = await mount({ sessionId: "s-never-existed" });
  assert.equal(view.container.textContent, other.container.textContent);
  await view.unmount();
  await other.unmount();
});

test("send goes through the package's send, with a client id, when provided", async () => {
  const calls: Array<{ text: string; clientId: string }> = [];
  const view = await mount({ sessionId: "s-ok", send: async (input) => { calls.push(input); } });
  await typeAndSubmit(view.container, "  plan my week ");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.text, "plan my week");
  assert.ok(calls[0]!.clientId.length > 8);
  assert.equal(view.container.querySelector("textarea")!.value, "");
  await view.unmount();
});

test("without a package send, the host's normal send path carries the text to this session", async () => {
  const sent: Array<{ id: string; text: unknown }> = [];
  const real = api.sendMessage;
  api.sendMessage = (async (id: string, body: { text?: unknown }) => { sent.push({ id, text: body.text }); return {}; }) as unknown as typeof api.sendMessage;
  try {
    const view = await mount({ sessionId: "s-ok" });
    await typeAndSubmit(view.container, "via host");
    assert.deepEqual(sent, [{ id: "s-ok", text: "via host" }]);
    await view.unmount();
  } finally { api.sendMessage = real; }
});

test("the composer is the chat composer's card: Enter sends, Shift+Enter and an empty draft do not", async () => {
  const calls: string[] = [];
  const view = await mount({ sessionId: "s-ok", send: async ({ text }) => { calls.push(text); } });
  const card = view.container.querySelector(".conversation-view-composer .composer-card");
  assert.ok(card, "the lean composer draws the chat's .composer-card");
  const area = view.container.querySelector("textarea")!;
  const sendButton = card!.querySelector<HTMLButtonElement>("button.send")!;
  assert.equal(sendButton.disabled, true, "nothing to send yet");
  const key = (init: Record<string, unknown>) => act(async () => {
    area.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(area, "two lines");
    area.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
  assert.equal(sendButton.disabled, false);
  await key({ shiftKey: true });
  await settle();
  assert.deepEqual(calls, [], "Shift+Enter breaks the line");
  await key({});
  await settle();
  assert.deepEqual(calls, ["two lines"]);
  assert.equal(area.value, "");
  await view.unmount();
});

test("a failing package send keeps the draft", async () => {
  const view = await mount({ sessionId: "s-ok", send: async () => { throw new Error("nope"); } });
  await typeAndSubmit(view.container, "keep me");
  assert.equal(view.container.querySelector("textarea")!.value, "keep me");
  await view.unmount();
});

/** A package send the test settles itself. */
function heldSend() {
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  const send = () => new Promise<void>((resolve, reject) => { settle = { resolve, reject }; });
  return { send, resolve: () => settle.resolve(), reject: () => settle.reject(new Error("nope")) };
}
const echoOf = (container: HTMLElement) => container.querySelector(".timeline [data-pending-send]");
const field = (container: HTMLElement) => container.querySelector("textarea")!;
async function type(container: HTMLElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(field(container), value);
    field(container).dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

test("a sent message stands in the transcript at once, and its recorded turn takes the place", async () => {
  const held = heldSend();
  const view = await mount({ sessionId: "s-ok", send: held.send });
  await typeAndSubmit(view.container, "plan my week");
  assert.match(echoOf(view.container)?.textContent ?? "", /plan my week/);
  assert.equal(field(view.container).value, "", "the words have left the field");
  assert.equal(field(view.container).disabled, false, "which keeps the focus and the keyboard");
  await act(async () => { store.applyEvents([event("s-ok", 2, "plan my week")]); held.resolve(); });
  await settle();
  assert.equal(echoOf(view.container), null);
  assert.equal(view.container.querySelectorAll(".timeline .msg.user").length, 2);
  assert.deepEqual(store.getState().pendingSends, []);
  await view.unmount();
});

test("a rejected message leaves the transcript and goes back ahead of what was typed since", async () => {
  const held = heldSend();
  const view = await mount({ sessionId: "s-ok", send: held.send });
  await typeAndSubmit(view.container, "first thought");
  await type(view.container, "second thought");
  await act(async () => { held.reject(); });
  await settle();
  assert.equal(echoOf(view.container), null);
  assert.equal(field(view.container).value, "first thought\n\nsecond thought");
  await view.unmount();
});

test("a message to a working agent waits in its queue and shows once admitted; a closed view leaves nothing pending", async () => {
  const project = (status: string) => store.upsertSession({
    id: "s-ok", projectId: "p1", title: "t", status, createdAt: 1, updatedAt: 1,
  } as unknown as SessionProjection);
  project("working");
  const held = heldSend();
  const busy = await mount({ sessionId: "s-ok", send: held.send });
  await typeAndSubmit(busy.container, "and then?");
  assert.equal(echoOf(busy.container), null);
  await act(async () => { held.resolve(); });
  await busy.unmount();
  project("idle");
  const closed = await mount({ sessionId: "s-ok", send: heldSend().send });
  await typeAndSubmit(closed.container, "never mind");
  assert.equal(store.getState().pendingSends.length, 1);
  await closed.unmount();
  assert.deepEqual(store.getState().pendingSends, []);
});

test("a view-only reader gets the timeline without a composer", async () => {
  store.upsertSession({
    id: "s-ok", projectId: "p1", title: "t", status: "idle", createdAt: 1, updatedAt: 1,
    sharing: { shared: true, access: "view" },
  } as unknown as SessionProjection);
  const view = await mount({ sessionId: "s-ok" });
  assert.equal(view.container.querySelector("textarea"), null);
  assert.match(view.container.textContent ?? "", /hello from the fixture/);
  await view.unmount();
});

test("unmount stops the feed: no further reads after teardown", async () => {
  const view = await mount({ sessionId: "s-ok" });
  await view.unmount();
  eventReads = [];
  await settle(1500);
  assert.deepEqual(eventReads, []);
});

test("a moment finds the message said then: the person's opens its turn, the answer had ended it", () => {
  const said = (kind: "user" | "assistant", eventSeq: number, time: number, over: object = {}) => ({ kind, id: `m${eventSeq}`, eventSeq, time, text: "words", ...over }) as unknown as RenderMessage;
  const messages = [said("user", 1, 10_000), said("assistant", 2, 14_000), said("assistant", 5, 20_000), said("user", 7, 60_000), said("assistant", 9, 65_000)];
  const at = (time: number, by: "user" | "assistant") => messageAt(messages, { at: time, by })?.eventSeq;
  assert.equal(at(20_400, "assistant"), 5, "the last answer before the run ended");
  assert.equal(at(9_900, "user"), 1);
  assert.equal(at(59_800, "user"), 7);
  assert.equal(at(62_000, "assistant"), 7, "a run that failed without an answer is at its own prompt");
  assert.equal(at(90_000, "user"), undefined);
  assert.equal(messageAt([said("assistant", 2, 100, { undone: true }), said("assistant", 3, 200, { text: " " })], { at: 300, by: "assistant" }), null);
});

test("it opens at a moment, reading older history until it has it", async () => {
  const id = "s-long";
  const all = [event(id, 1, "the first question"), event(id, 2, "a later one"), event(id, 3, "the newest one")]
    .map((row, index) => ({ ...row, time: (index + 1) * 100_000 }));
  const reads: Array<number | undefined> = [];
  const kept = api.getEvents;
  api.getEvents = (async (_id: string, _after?: number, options?: { beforeSeq?: number }) => {
    reads.push(options?.beforeSeq);
    return options?.beforeSeq ? all.filter(({ seq }) => seq < options.beforeSeq!) : all.slice(2);
  }) as typeof api.getEvents;
  const seen: Element[] = [];
  const proto = window.HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
  const scroll = proto.scrollIntoView;
  proto.scrollIntoView = function (this: Element) { seen.push(this); };
  try {
    const view = await mount({ sessionId: id, moment: { at: 100_000, by: "user" } });
    await settle(120);
    assert.ok(reads.includes(3), "older messages were asked for");
    assert.ok(seen.some((node) => node.textContent?.includes("the first question")), "and the one said then is brought into view");
    await view.unmount();
  } finally {
    api.getEvents = kept;
    proto.scrollIntoView = scroll;
  }
});

test("the host exposes the view on conversation.View", () => {
  if (!webHost) return;
  assert.equal((webHost as { conversation: { View?: unknown } }).conversation.View, ConversationView);
});
