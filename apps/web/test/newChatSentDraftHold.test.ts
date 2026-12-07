// A first send owns its message from the moment Send is pressed.
//
// While the chat is being created (an isolated create takes seconds) the
// stored new-chat record still holds the sent words: they are that send's
// recovery copy, so a reload mid-create brings them back. In the same page
// they are not an unsent draft. Entering New chat meanwhile (its control, a
// shortcut, profile navigation) used to read them back into the composer and
// detach the start: the chat was created in the background while the sent
// message sat in the input again.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { Project } from "@polyth/contracts";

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
const { loadScopedDraftRecord } = await import("../src/draftRecord.ts");
const { clientPersistenceScope } = await import("../src/reliabilityContext.ts");

const project: Project = { id: "p1", path: "/work/p1", name: "P1", createdAt: 1 };
const ticket = store.beginProjectListRequest();
store.publishProjectList(ticket, [project]);
store.activateProject("p1");

const scope = () => clientPersistenceScope({ projectId: "p1" });
const stored = () => loadScopedDraftRecord(null, scope());
const draft = () => store.getState().newSessionIntent?.draft;

/** What the composer does on Send in a new chat, up to the create request. */
function pressSend(text: string) {
  store.startNewSession("p1", { draft: "" });
  store.saveNewSessionDraftText("p1", text);
  const requestId = store.beginSessionSpawn("p1");
  return { requestId, hold: store.holdNewSessionSend("p1", scope()) };
}

test("New chat entered while the create is pending starts empty and keeps the recovery copy", () => {
  const { hold } = pressSend("ship the beta signup");
  store.startFreshSession("p1");
  assert.equal(store.getState().activeSessionId, null);
  assert.equal(draft(), "", "the sent message is not offered as an unsent draft");
  assert.equal(stored().text, "ship the beta signup", "a reload mid-create still finds the words");

  // Any other entry reads the same: plain navigation and a metadata choice.
  store.startNewSession("p1");
  assert.equal(draft(), "");
  store.setNewSessionIsolation("p1", true);
  assert.equal(draft(), "");
  assert.equal(stored().text, "ship the beta signup");

  hold.consume();
  assert.equal(stored().text, "", "the created chat owns the message");
  store.startFreshSession("p1");
  assert.equal(draft(), "");
});

test("a shelved older draft is not promoted over the pending send's recovery copy", () => {
  store.startNewSession("p1", { draft: "older idea" });
  // A chat started from a message shelves what the unsent chat held.
  store.startNewSession("p1", { draft: "", seedMessage: { role: "assistant", text: "seed" } });
  assert.equal(store.hasPreviousNewSessionDraft("p1"), true);

  const { hold } = pressSend("the sent one");
  store.startFreshSession("p1");
  assert.equal(draft(), "");
  assert.equal(stored().text, "the sent one");

  hold.consume();
  store.startFreshSession("p1");
  assert.equal(draft(), "older idea", "the shelf is offered again once the send settled");
  store.startNewSession("p1", { draft: "" });
});

test("a failed create gives the words back: in place, or on the shelf of a fresh chat", () => {
  // Still on the surface that sent it: the composer restores the text itself;
  // the store only has to treat the record as a draft again.
  const first = pressSend("lost on the way");
  first.hold.release();
  store.startFreshSession("p1");
  assert.equal(draft(), "lost on the way");

  // A fresh new chat was opened meanwhile and keeps its own input.
  const second = pressSend("lost again");
  store.startFreshSession("p1");
  assert.equal(draft(), "");
  second.hold.release(true);
  assert.equal(stored().text, "");
  assert.equal(store.hasPreviousNewSessionDraft("p1"), true);
  store.startFreshSession("p1");
  assert.equal(draft(), "lost again");
  store.startNewSession("p1", { draft: "" });
});

test("words written into the new chat after the send are a newer draft and survive it", () => {
  const { hold } = pressSend("first message");
  store.startFreshSession("p1");
  store.saveNewSessionDraftText("p1", "next thought");
  hold.consume();
  assert.equal(stored().text, "next thought");
  store.startFreshSession("p1");
  assert.equal(draft(), "next thought");
  store.startNewSession("p1", { draft: "" });
});

test("without a pending send the stored new-chat text is restored as before", () => {
  store.startNewSession("p1", { draft: "" });
  store.saveNewSessionDraftText("p1", "unsent");
  store.startFreshSession("p1");
  assert.equal(draft(), "unsent");
  store.startNewSession("p1", { draft: "" });
});
