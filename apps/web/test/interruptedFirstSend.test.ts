// A reload in the middle of a first send.
//
// The page that sent the message is gone, the request it made is not: the
// server usually creates the chat and runs its first turn. The reloaded page
// used to restore the same message into the New chat composer. It now finds
// the create's key on the stored record, holds the words back and asks the
// server what became of that create (interruptedFirstSend.ts).
//
// A "reload" here is what a reload leaves behind: the stored record with its
// mark, and none of the sending page's in-memory state.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project, SessionEvent } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost:3000/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  Event: dom.Event,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
Object.defineProperty(globalThis, "location", { value: dom.location, configurable: true });
Object.defineProperty(dom, "matchMedia", {
  configurable: true,
  value: (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  }),
});
(globalThis as { fetch?: unknown }).fetch = async () =>
  ({ ok: true, status: 200, statusText: "OK", json: async () => [], text: async () => "[]" });

register("./tsxHooks.mjs", import.meta.url);

const store = await import("../src/store.ts");
const { loadScopedDraftRecord, updateScopedDraftRecord } = await import("../src/draftRecord.ts");
const { clientPersistenceScope } = await import("../src/reliabilityContext.ts");
const {
  reconcileInterruptedFirstSend, startOwnedByServer, INTERRUPTED_SEND_SETTLE_MS,
} = await import("../src/interruptedFirstSend.ts");
type Send = import("../src/store.ts").InterruptedNewSessionSend;
type Deps = import("../src/interruptedFirstSend.ts").InterruptedFirstSendDeps;

const project: Project = { id: "p1", path: "/work/p1", name: "P1", createdAt: 1 };
store.publishProjectList(store.beginProjectListRequest(), [project]);
store.activateProject("p1");

const scope = () => clientPersistenceScope({ projectId: "p1" });
const stored = () => loadScopedDraftRecord(null, scope());
const draft = () => store.getState().newSessionIntent?.draft;
const event = (type: string, data: unknown): SessionEvent => ({ seq: 1, time: 1, type, data } as unknown as SessionEvent);
const createdWithStart = [event("session/created", { start: { firstTurnQueueId: "q1" } })];
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const transportError = () => new TypeError("Failed to fetch");

let nextKey = 0;
/** What a reload mid-create leaves behind, then the page's first look at it. */
function reloadMidCreate(text: string, sentAt = Date.now()): { operationId: string; asked: Send[] } {
  const operationId = `op-${++nextKey}`;
  store.startNewSession("p1", { draft: "" });
  updateScopedDraftRecord(null, { text, sending: { operationId, text, attachmentIds: "", at: sentAt } }, scope());
  const asked: Send[] = [];
  store.setInterruptedNewSessionSendReconciler((send) => { asked.push(send); });
  // Boot restores the project's unsent chat.
  store.startNewSession("p1");
  return { operationId, asked };
}

function depsFor(overrides: Partial<Deps>): Deps & { opened: string[]; listed: string[] } {
  const opened: string[] = [];
  const listed: string[] = [];
  return {
    status: async () => ({ state: "absent" }),
    firstEvents: async () => [],
    settle: store.settleInterruptedNewSessionSend,
    open: (sessionId) => { opened.push(sessionId); },
    list: (projectId) => { listed.push(projectId); },
    wait: async () => {},
    opened,
    listed,
    ...overrides,
  };
}

test("the start marker is read from the chat's creation event only", () => {
  assert.equal(startOwnedByServer(createdWithStart), true);
  assert.equal(startOwnedByServer([event("session/created", {})]), false, "a server that ignored start made a bare chat");
  assert.equal(startOwnedByServer([event("session/created", { start: { autoTitle: true } })]), false);
  assert.equal(startOwnedByServer([event("user/message", { start: { firstTurnQueueId: "q1" } })]), false);
  assert.equal(startOwnedByServer([]), false);
});

test("the chat was created with its first turn: the words stay out and the chat opens", async () => {
  const { operationId, asked } = reloadMidCreate("ship the beta signup");
  assert.equal(draft(), "", "the composer is not seeded with the sent message while the server is asked");
  assert.equal(stored().text, "ship the beta signup", "nothing is dropped before the answer");
  await flush();
  assert.equal(asked.length, 1, "one question per interrupted send");
  assert.equal(asked[0]!.operationId, operationId);
  store.startNewSession("p1");
  await flush();
  assert.equal(asked.length, 1, "entering New chat again does not ask twice");

  const probes: string[] = [];
  const deps = depsFor({
    status: async (key) => { probes.push(key); return { state: "created", sessionId: "s-made" }; },
    firstEvents: async (sessionId, beforeSeq) => { probes.push(`${sessionId}<${beforeSeq}`); return createdWithStart; },
  });
  assert.equal(await reconcileInterruptedFirstSend(asked[0]!, deps), "created");
  assert.deepEqual(probes, [operationId, "s-made<8"]);
  assert.equal(stored().text, "", "the chat owns the message");
  assert.equal(stored().sending, undefined);
  assert.deepEqual(deps.opened, ["s-made"], "the empty new chat it was sent from was still on screen");
  store.startFreshSession("p1");
  assert.equal(draft(), "");
});

test("a create still running on the server is waited for instead of read as absent", async () => {
  const { asked } = reloadMidCreate("slow worktree");
  await flush();
  let calls = 0;
  const waits: number[] = [];
  const deps = depsFor({
    status: async () => (++calls < 3 ? { state: "absent" } : { state: "created", sessionId: "s-late" }),
    firstEvents: async () => createdWithStart,
    wait: async (ms) => { waits.push(ms); },
  });
  assert.equal(await reconcileInterruptedFirstSend(asked[0]!, deps), "created");
  assert.equal(calls, 3);
  assert.equal(waits.length, 2);
  assert.equal(stored().text, "");
});

test("nothing was created: the words come back into the composer that is on screen", async () => {
  const sentAt = 1_000_000;
  const { asked } = reloadMidCreate("never arrived", sentAt);
  await flush();
  assert.equal(draft(), "");
  const deps = depsFor({ now: () => sentAt + INTERRUPTED_SEND_SETTLE_MS });
  assert.equal(await reconcileInterruptedFirstSend(asked[0]!, deps), "restored");
  assert.equal(draft(), "never arrived");
  assert.equal(stored().text, "never arrived");
  assert.equal(stored().sending, undefined, "an answered question is not asked again");
  assert.deepEqual(deps.opened, []);
  store.startNewSession("p1", { draft: "" });
});

test("a failed create and a bare chat without the first turn both give the words back", async () => {
  const failed = reloadMidCreate("create failed");
  await flush();
  assert.equal(await reconcileInterruptedFirstSend(failed.asked[0]!, depsFor({
    status: async () => ({ state: "failed", sessionId: "s-failed" }),
  })), "restored");
  assert.equal(draft(), "create failed");

  const bare = reloadMidCreate("older server");
  await flush();
  const deps = depsFor({
    status: async () => ({ state: "created", sessionId: "s-bare" }),
    firstEvents: async () => [event("session/created", {})],
  });
  assert.equal(await reconcileInterruptedFirstSend(bare.asked[0]!, deps), "restored");
  assert.equal(draft(), "older server", "the chat exists but never took the message");
  assert.deepEqual(deps.opened, []);
  store.startNewSession("p1", { draft: "" });
});

test("an unreachable server gives the words back and keeps the mark for the next load", async () => {
  const sentAt = 2_000_000;
  const { operationId, asked } = reloadMidCreate("offline", sentAt);
  await flush();
  let clock = sentAt;
  const deps = depsFor({
    status: async () => { throw transportError(); },
    now: () => clock,
    wait: async (ms) => { clock += ms; },
  });
  assert.equal(await reconcileInterruptedFirstSend(asked[0]!, deps), "restored");
  assert.equal(draft(), "offline");
  assert.equal(stored().sending?.operationId, operationId);
  store.startNewSession("p1");
  assert.equal(draft(), "offline", "this page already answered: it does not hold the words back again");
  store.startNewSession("p1", { draft: "" });
});

test("a server without keyed creates answers once and the words come back", async () => {
  const { asked } = reloadMidCreate("old server");
  await flush();
  let calls = 0;
  const deps = depsFor({
    status: async () => { calls += 1; throw Object.assign(new Error("HTTP 404"), { status: 404 }); },
  });
  assert.equal(await reconcileInterruptedFirstSend(asked[0]!, deps), "restored");
  assert.equal(calls, 1);
  assert.equal(draft(), "old server");
  assert.equal(stored().sending, undefined);
  store.startNewSession("p1", { draft: "" });
});

test("words typed while the server is asked are kept either way", async () => {
  // The chat was created: the newer words stay, the chat is listed, not opened.
  const made = reloadMidCreate("first message");
  await flush();
  store.saveNewSessionDraftText("p1", "next thought");
  const madeDeps = depsFor({
    status: async () => ({ state: "created", sessionId: "s-made-2" }),
    firstEvents: async () => createdWithStart,
  });
  assert.equal(await reconcileInterruptedFirstSend(made.asked[0]!, madeDeps), "created");
  assert.equal(stored().text, "next thought");
  assert.deepEqual(madeDeps.opened, []);
  assert.deepEqual(madeDeps.listed, ["p1"]);
  store.startNewSession("p1", { draft: "" });

  // Nothing was created: the newer words stay and the sent ones wait on the shelf.
  const sentAt = 3_000_000;
  const lost = reloadMidCreate("lost message", sentAt);
  await flush();
  store.saveNewSessionDraftText("p1", "typed meanwhile");
  assert.equal(await reconcileInterruptedFirstSend(lost.asked[0]!, depsFor({ now: () => sentAt + INTERRUPTED_SEND_SETTLE_MS })), "restored");
  assert.equal(stored().text, "typed meanwhile");
  assert.deepEqual(stored().previousNewSessionDrafts?.map((item) => item.text), ["lost message"]);
  store.startNewSession("p1", { draft: "" });
});

test("the page that sends marks the record and never asks about its own send", async () => {
  const asked: Send[] = [];
  store.setInterruptedNewSessionSendReconciler((send) => { asked.push(send); });
  store.startNewSession("p1", { draft: "" });
  store.saveNewSessionDraftText("p1", "in this page");
  const hold = store.holdNewSessionSend("p1", scope(), "op-own");
  assert.equal(stored().sending?.operationId, "op-own");
  assert.equal(stored().sending?.text, "in this page");
  store.startFreshSession("p1");
  await flush();
  assert.equal(draft(), "");
  assert.deepEqual(asked, []);

  // An unknown outcome keeps the mark for a later load; a plain failure drops it.
  hold.release(false, true);
  assert.equal(stored().sending?.operationId, "op-own");
  assert.equal(stored().text, "in this page");
  const again = store.holdNewSessionSend("p1", scope(), "op-own-2");
  again.release();
  assert.equal(stored().sending, undefined);
  assert.equal(stored().text, "in this page");

  const done = store.holdNewSessionSend("p1", scope(), "op-own-3");
  done.consume();
  assert.equal(stored().text, "");
  assert.equal(stored().sending, undefined);
  assert.deepEqual(asked, []);
});

test("an edited record is an ordinary draft whatever mark it carries", async () => {
  store.startNewSession("p1", { draft: "" });
  updateScopedDraftRecord(null, { text: "edited since", sending: { operationId: "op-stale", text: "what was sent", attachmentIds: "", at: 1 } }, scope());
  const asked: Send[] = [];
  store.setInterruptedNewSessionSendReconciler((send) => { asked.push(send); });
  store.startNewSession("p1");
  await flush();
  assert.equal(draft(), "edited since");
  assert.deepEqual(asked, []);
  store.startNewSession("p1", { draft: "" });
});
