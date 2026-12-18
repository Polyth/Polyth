// The coach thread on the web side: the client's choice between the sheet and
// the host chat, the sheet around host `conversation.View`, and the earlier-chats filter.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { ReactNode } from "react";
import type { CoachHomeDto } from "../widgets/api.ts";
import type { CoachJourneyApi } from "../widgets/journeyApi.ts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { createCoachClient } = await import("../widgets/client.ts");
const { ConversationSheet, withoutThread, sinceLabel } = await import("../widgets/ConversationSheet.tsx");

const home = (state: "new" | "complete"): CoachHomeDto => ({
  revision: 1, date: "2026-12-18",
  profile: { tone: "balanced", initiative: "balanced", timeZone: "UTC", challengeAssumptions: false, onboardingState: state, updatedAt: 1 },
  today: { actions: [], total: 0, routines: [] },
  attention: { overdue: [], overdueTotal: 0, overloaded: false },
  upcoming: { items: [], total: 0 },
  activeGoals: [], activeGoalTotal: 0, suggestionCount: 0, reviewDue: false,
} as unknown as CoachHomeDto);
const friendlyError = (action: string, cause: unknown) => `${action}: ${(cause as Error).message}`;

function rig(state: "new" | "complete" = "complete", reply: { sessionId: string; startError?: string } = { sessionId: "thread-1" }) {
  const sent: Array<{ title?: string; options?: Record<string, unknown> }> = [];
  const opened: string[] = [];
  let current = reply;
  const api = {
    home: async () => home(state),
    createSession: async (title?: string, options?: Record<string, unknown>) => { sent.push({ title, options }); return current; },
  } as unknown as CoachJourneyApi;
  const client = createCoachClient({ api, openSession: async (id) => { opened.push(id); }, friendlyError });
  return { client, sent, opened, reply: (next: typeof current) => { current = next; } };
}

test("with a sheet mounted, the composer's send goes to the thread and opens the sheet, not the host chat", async () => {
  const r = rig();
  await r.client.ensureLoaded();
  r.client.registerSheet();
  assert.equal(await r.client.sendToThread("How am I doing?", "UTC", "c1"), true);
  assert.deepEqual(r.sent[0]!.options, { thread: true, text: "How am I doing?", timeZone: "UTC", clientId: "c1" });
  assert.deepEqual(r.client.getSnapshot().sheet, { sessionId: "thread-1" });
  assert.deepEqual(r.opened, []);
  r.client.closeSheet();
  assert.equal(r.client.getSnapshot().sheet, undefined);
});

test("an old host without View has no sheet: the thread opens as a host chat", async () => {
  const r = rig();
  await r.client.ensureLoaded();
  assert.equal(await r.client.sendToThread("hi"), true);
  assert.deepEqual(r.opened, ["thread-1"]);
  assert.equal(r.client.getSnapshot().sheet, undefined);
  const release = r.client.registerSheet();
  release();
  await r.client.openThread();
  assert.deepEqual(r.opened, ["thread-1", "thread-1"], "a sheet that unmounted no longer counts");
});

test("every ask joins the thread once the plan is made; setup keeps its own flow", async () => {
  const done = rig("complete");
  await done.client.ensureLoaded();
  done.client.registerSheet();
  await done.client.talk("Let's look at goal g1");
  assert.deepEqual(done.sent[0]!.options, { thread: true, text: "Let's look at goal g1" });
  assert.equal(done.client.getSnapshot().sheet?.sessionId, "thread-1");

  const setup = rig("new");
  await setup.client.ensureLoaded();
  setup.client.registerSheet();
  await setup.client.talk("Help me start");
  assert.deepEqual(setup.sent[0]!.options, { resume: true, text: "Help me start" });
  assert.deepEqual(setup.opened, ["thread-1"]);
});

test("the View's send posts to the thread, rejects when unconfirmed, and follows a replaced thread", async () => {
  const r = rig();
  await r.client.ensureLoaded();
  r.client.registerSheet();
  await r.client.openThread();
  await r.client.sendThread("one", "c-1");
  assert.deepEqual(r.sent.at(-1)!.options, { thread: true, text: "one", clientId: "c-1" });
  r.reply({ sessionId: "thread-2" });
  await r.client.sendThread("two", "c-2");
  assert.equal(r.client.getSnapshot().sheet?.sessionId, "thread-2");
  r.reply({ sessionId: "thread-2", startError: "not confirmed" });
  await assert.rejects(r.client.sendThread("three", "c-3"), /not confirmed/);
});

type ViewProps = { sessionId: string; placeholder?: string; className?: string; send?(input: { text: string; clientId: string }): Promise<void> };

async function mountSheet(extra: { onClose?(): void; since?: string } = {}) {
  const views: ViewProps[] = [];
  const View = (props: ViewProps) => { views.push(props); return h("div", { "data-view": props.sessionId, className: props.className }, props.placeholder); };
  const ui = { IconButton: ({ label, icon: _i, size: _s, variant: _v, ...rest }: Record<string, unknown>) => h("button", { type: "button", "aria-label": label, ...rest }) };
  const sends: Array<{ text: string; clientId: string }> = [];
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let closed = 0;
  await act(async () => {
    root.render(h(ConversationSheet as never, {
      View, ui, sessionId: "thread-1", since: extra.since ?? "2026-11-27",
      send: async (input: { text: string; clientId: string }) => { sends.push(input); },
      onClose: () => { closed += 1; extra.onClose?.(); },
    } as never) as ReactNode);
  });
  return { container, views, sends, closed: () => closed, unmount: () => act(async () => { root.unmount(); container.remove(); }) };
}

test("the sheet renders host View on the thread with the coach placeholder and the package send", async () => {
  const s = await mountSheet();
  try {
    const view = s.container.querySelector("[data-view='thread-1']")!;
    assert.ok(view, "the host View is the body");
    assert.ok(view.classList.contains("coach-convo-view"), "styled only through the documented className");
    assert.equal(s.views.at(-1)!.placeholder, "Message your coach…");
    await s.views.at(-1)!.send!({ text: "hi", clientId: "x" });
    assert.deepEqual(s.sends, [{ text: "hi", clientId: "x" }]);
    const head = s.container.querySelector(".coach-convo-head")!;
    assert.match(head.textContent!, /Coach/);
    assert.match(head.textContent!, /one conversation, since November 27/);
  } finally { await s.unmount(); }
});

test("the chevron and Escape close the sheet; a swipe down closes it too", async () => {
  const s = await mountSheet();
  try {
    await act(async () => { (s.container.querySelector("[aria-label='Close the conversation']") as HTMLElement).click(); });
    assert.equal(s.closed(), 1);
    await act(async () => {
      s.container.querySelector(".coach-convo")!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event);
    });
    assert.equal(s.closed(), 2);
    const top = s.container.querySelector(".coach-convo-top")!;
    const pointer = (type: string, y: number) => top.dispatchEvent(Object.assign(new dom.Event(type, { bubbles: true }), { pointerId: 1, clientY: y }) as unknown as Event);
    await act(async () => { pointer("pointerdown", 100); pointer("pointerup", 140); });
    assert.equal(s.closed(), 2, "a short drag does nothing");
    await act(async () => { pointer("pointerdown", 100); pointer("pointerup", 220); });
    assert.equal(s.closed(), 3);
  } finally { await s.unmount(); }
});

test("Earlier chats keeps the day chats and excludes the thread", () => {
  const list = [{ sessionId: "day-1" }, { sessionId: "thread-1" }, { sessionId: "old" }];
  assert.deepEqual(withoutThread(list, "thread-1", null).map((c) => c.sessionId), ["day-1", "old"]);
  assert.equal(withoutThread(list).length, 3);
  assert.equal(sinceLabel("garbage"), "");
});

test("opening the live thread from the whisper shows the sheet; other chats open in the host", async () => {
  const r = rig();
  await r.client.ensureLoaded();
  r.client.registerSheet();
  await r.client.openChat("day-chat");
  assert.deepEqual(r.opened, ["day-chat"]);
  r.client.noteThread("thread-1");
  await r.client.openChat("thread-1");
  assert.equal(r.client.getSnapshot().sheet?.sessionId, "thread-1");
  assert.deepEqual(r.opened, ["day-chat"]);
});
