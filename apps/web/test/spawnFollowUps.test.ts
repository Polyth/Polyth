// A follow-up sent while a new chat is still being created (an isolated chat
// has no id until its worktree exists) is taken at once: it shows under the
// first prompt and goes to the chat, in order, the moment the chat has an id.
// Send used to stay switched off for that whole wait.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Window } from "happy-dom";
import type { SessionEvent } from "@polyth/contracts";

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });

const store = await import("../src/store.ts");
const {
  deliverSpawnFollowUps, dropSpawnFollowUps, holdSpawnFollowUp, spawnFollowUpDraft,
} = await import("../src/composer/spawnFollowUps.ts");

const read = (path: string) => readFile(new URL(path, import.meta.url), "utf8");

function event(sessionId: string, seq: number, type: string, data: Record<string, unknown> = {}): SessionEvent {
  return { id: `${sessionId}-${seq}`, sessionId, seq, time: seq, type, data } as SessionEvent;
}

const surfaceTexts = (sessionId: string | null): string[] =>
  store.pendingSendsForSurface(store.getState(), sessionId).map((send) => send.text);

test("a follow-up sent during the create shows on that start's surface only", () => {
  store.activateProject("project-a");
  store.activateSession(null);
  const first = store.beginPendingSend({ sessionId: null, text: "first", attachments: [] });
  const spawn = store.beginSessionSpawn("project-a", { echoId: first });
  const followUp = store.beginPendingSend({ sessionId: null, text: "follow-up", attachments: [] });
  assert.deepEqual(surfaceTexts(null), ["first"], "an unbound echo no start adopted stays hidden");

  store.adoptSpawnFollowUp(spawn, followUp);
  assert.deepEqual(surfaceTexts(null), ["first", "follow-up"]);

  // New chat detaches the start: the fresh new chat shows neither prompt.
  store.finishSessionSpawn(spawn);
  assert.deepEqual(surfaceTexts(null), []);
  store.endPendingSend(first);
  store.endPendingSend(followUp);
});

test("a follow-up bound at the chat's tail waits for its own admission", () => {
  const sessionId = "spawn-follow-up-chat";
  store.activateProject("project-a");
  store.seedSessionCache({
    id: sessionId, projectId: "project-a", title: "", status: "reconciling", createdAt: 1, updatedAt: 1,
  });
  store.activateSession(sessionId);
  // The first prompt already waits on the server queue when the id arrives.
  store.applyEvents([
    event(sessionId, 1, "session/created"),
    event(sessionId, 2, "queue/enqueued", { queueId: "q1", text: "first" }),
  ]);
  const followUp = store.beginPendingSend({ sessionId: null, text: "follow-up", attachments: [] });

  store.bindPendingSend(followUp, sessionId, "tail");
  assert.deepEqual(surfaceTexts(sessionId), ["follow-up"],
    "the first prompt's queue row must not retire the follow-up's echo");

  store.applyEvents([event(sessionId, 3, "queue/enqueued", { queueId: "q2", text: "follow-up" })]);
  assert.deepEqual(surfaceTexts(sessionId), [], "its own queue row takes the echo's place");
});

test("held follow-ups go out in order once the chat has an id", async () => {
  holdSpawnFollowUp(11, { text: "one", echoId: "e1" });
  holdSpawnFollowUp(11, { text: "two", echoId: "e2" });
  holdSpawnFollowUp(12, { text: "another start", echoId: "e9" });
  const sent: string[] = [];
  const unsent = await deliverSpawnFollowUps(11, async (followUp) => {
    sent.push(followUp.text);
    // Sent while the first is still on its way: it joins the same run.
    if (followUp.text === "one") holdSpawnFollowUp(11, { text: "three", echoId: "e3" });
    return true;
  });
  assert.deepEqual(sent, ["one", "two", "three"]);
  assert.deepEqual(unsent, []);
  assert.deepEqual(dropSpawnFollowUps(11), [], "nothing is left to send twice");
  assert.deepEqual(dropSpawnFollowUps(12).map((followUp) => followUp.text), ["another start"]);
});

test("a refused follow-up stops the run and comes back with the rest", async () => {
  holdSpawnFollowUp(21, { text: "one", echoId: "e1" });
  holdSpawnFollowUp(21, { text: "two", echoId: "e2" });
  holdSpawnFollowUp(21, { text: "three", echoId: "e3" });
  const sent: string[] = [];
  const unsent = await deliverSpawnFollowUps(21, async (followUp) => {
    sent.push(followUp.text);
    if (followUp.text === "two") throw new Error("offline");
    return true;
  });
  assert.deepEqual(sent, ["one", "two"], "nothing overtakes a message that did not go");
  assert.deepEqual(unsent.map((followUp) => followUp.text), ["two", "three"]);
  assert.deepEqual(dropSpawnFollowUps(21), []);
  assert.equal(spawnFollowUpDraft("", unsent, "typed since"), "two\n\nthree\n\ntyped since");
  assert.equal(spawnFollowUpDraft("first", unsent, "  "), "first\n\ntwo\n\nthree");
});

test("Send takes a follow-up while the chat is being created", async () => {
  const composer = await read("../src/components/Composer.tsx");
  // Send is live for typed words during the create; other blocks still apply.
  assert.match(composer, /const sendDisabled = \(creatingSession \? !spawnFollowUpReady : sendPending\)/);
  assert.doesNotMatch(composer, /const sendDisabled = creatingSession\s*\n\s*\|\| historyImporting\s*\n\s*\|\| sendPending/);
  // The press is held before the "one create per send" latch refuses it.
  const hold = composer.indexOf("if (holdFollowUpForSpawn(");
  const latch = composer.indexOf("if (creatingSession || sendPending || sendPendingRef.current || isActiveSessionSpawning(getState()) || compactPending) return;");
  assert.ok(hold > 0 && latch > hold, "the hold runs before the latch");
  // The start sends them once its chat exists, and gives them back if not.
  assert.match(composer, /await sendHeldFollowUps\(created\)/);
  assert.match(composer, /const unsentFollowUps = dropSpawnFollowUps\(spawnRequestId\)/);
  assert.match(composer, /const unsentDraft = spawnFollowUpDraft\(t, unsentFollowUps, typedSince === t \? "" : typedSince\);/);
});
