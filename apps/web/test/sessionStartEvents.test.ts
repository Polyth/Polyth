import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { SessionEvent } from "@polyth/contracts";

// A started chat in the event log: its first prompt reads as the prompt while
// the chat starts (also after a reload, with no local echo), and a failed
// start says why, never crashing on a malformed event.

const dom = new Window({ url: "http://127.0.0.1:4400/" });
Object.assign(globalThis, {
  window: dom as unknown as Window & typeof globalThis,
  document: dom.document as unknown as Document,
  localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
register("./tsxHooks.mjs", import.meta.url);

const { buildModel } = await import("../src/reduce.ts");
const { startingQueuePrompts, sessionStartingFromServer, startFailureText } = await import("../src/sessionStart.ts");
const { tr } = await import("../src/i18n/index.ts");
const { retiredPendingSends, upsertSession, upsertSessions, getState } = await import("../src/store.ts");
const queueList = await import("../src/components/QueuedMessageList.tsx");

let seq = 0;
const ev = (type: string, data: unknown): SessionEvent =>
  ({ id: `e${++seq}`, sessionId: "s1", seq, time: seq, v: 1, type, data } as unknown as SessionEvent);

const starting = () => {
  seq = 0;
  return [
    ev("session/created", { projectId: "p1" }),
    ev("delivery/fallback-queued", { queueId: "q1", reason: "session-starting" }),
    ev("queue/enqueued", {
      queueId: "q1", text: "build the thing", delivery: "normal",
      attachments: [{ id: "a1", name: "spec.md", mime: "text/markdown", size: 3, path: "spec.md" }],
    }),
  ];
};

test("a starting chat's queued first prompt is its one prompt row, also after a reload", () => {
  const events = starting();
  const rows = startingQueuePrompts(events, "s1");
  assert.equal(rows.length, 1);
  assert.deepEqual({ text: rows[0]!.text, attachments: rows[0]!.attachments.map((a) => a.id) },
    { text: "build the thing", attachments: ["a1"] });
  assert.equal(sessionStartingFromServer("reconciling", events), true, "the startup dock follows the server");
  // The runtime came up (`idle`, or a passing `unknown`) but the prompt is not
  // admitted yet: still starting, or the new-chat hero would flash back.
  assert.equal(sessionStartingFromServer("idle", events), true);
  assert.equal(sessionStartingFromServer("unknown", events), true);
  assert.equal(sessionStartingFromServer("failed", events), false);
  // The canonical user/message with the same queueId replaces it.
  const landed = [...events, ev("user/message", { queueId: "q1", text: "build the thing" })];
  assert.deepEqual(startingQueuePrompts(landed, "s1"), []);
  assert.equal(sessionStartingFromServer("reconciling", landed), false);
  // An ordinary queued follow-up is not a starting prompt.
  assert.deepEqual(startingQueuePrompts([
    ev("delivery/fallback-queued", { queueId: "q9", reason: "turn-active" }),
    ev("queue/enqueued", { queueId: "q9", text: "later", delivery: "queue" }),
  ], "s1"), []);
});

test("a fork cut before the started prompt's admission does not inherit its start", () => {
  // Fork and edit on the first prompt: the copy ends before its user/message
  // and queue/dispatched, then the child's marker.
  const forked = [...starting(), ev("session/forked", { fromSessionId: "src", sourceAtSeq: 4, copiedThroughSeq: 3 })];
  assert.deepEqual(startingQueuePrompts(forked, "s1"), [], "no stuck prompt row under the history");
  assert.equal(sessionStartingFromServer("idle", forked), false, "no endless Spawning agent…");
});

test("a harness switch while the chat spawns ends its start: the waiting prompt is a queue row", () => {
  // The person switched harness before the first prompt was admitted: the
  // runtime was replaced and the row never left the queue (it runs on the new
  // harness, or it was held for review). Read as a start it showed under the
  // history with "Spawning agent…" on an idle chat, for good.
  const { startingQueueIds } = queueList;
  const switched = [
    ...starting(),
    ev("harness/switch-requested", { targetHarnessId: "copilot", timing: "stop-now" }),
    ev("runtime/epoch-replaced", { old: { epoch: 0 }, new: { epoch: 1 } }),
    ev("harness/switched", { from: "claude", to: "copilot" }),
  ];
  assert.deepEqual(startingQueuePrompts(switched, "s1"), [], "no prompt row under the history");
  assert.equal(sessionStartingFromServer("idle", switched), false, "no Spawning agent… on an idle chat");
  assert.equal(startingQueueIds(switched).has("q1"), false, "the queue list shows the row, with its controls");
});

test("the submit-frame echo hands over to the queued prompt, and a failed start retires it", () => {
  const echo = { id: "echo", sessionId: "s1", text: "build the thing", attachments: [], afterSeq: 0 };
  // The start's queue/enqueued retires the echo; the starting row takes over.
  assert.equal(retiredPendingSends([echo], starting()).length, 1);
  seq = 0;
  assert.equal(retiredPendingSends([echo], [ev("session/start-failed", { code: "runtime", message: "no" })]).length, 1);
});

test("session/start-failed shows why; a later prompt clears it; malformed data does not crash", () => {
  const failed = buildModel([
    ...starting(),
    ev("queue/removed", { queueId: "q1" }),
    ev("session/start-failed", {
      code: "runtime-unavailable", message: "Claude could not start", text: "build the thing",
      attachments: [{ id: "a1", name: "spec.md", mime: "text/markdown", size: 3, path: "spec.md" }, { bogus: true }],
    }),
  ]);
  assert.deepEqual(failed.startFailure && {
    code: failed.startFailure.code,
    message: failed.startFailure.message,
    attachments: failed.startFailure.attachments.map((a) => a.id),
  }, { code: "runtime-unavailable", message: "Claude could not start", attachments: ["a1"] });
  assert.deepEqual(startingQueuePrompts([
    ...starting(),
    ev("queue/removed", { queueId: "q1" }),
  ], "s1"), [], "a removed first prompt is not shown as waiting");

  const authored = buildModel([ev("session/start-failed", { code: "x", message: "y", text: "hi", author: { userId: "u1", name: "Ann" } })]);
  assert.equal(authored.startFailure?.text, "hi");
  assert.equal(authored.startFailure?.authorId, "u1", "only the author's composer takes the prompt back");

  const retried = buildModel([
    ev("session/start-failed", { code: "x", message: "y" }),
    ev("user/message", { text: "again" }),
  ]);
  assert.equal(retried.startFailure, null);

  for (const data of [null, "oops", 42, [], { code: 5, message: { nested: true } }]) {
    const model = buildModel([ev("session/start-failed", data)]);
    assert.equal(model.startFailure?.code, "start-failed");
    assert.equal(model.startFailure?.message, "");
    assert.deepEqual(model.startFailure?.attachments, []);
    assert.equal(model.startFailure?.promptReturned, false);
  }
});

test("the start-failure notice promises only what is true", () => {
  seq = 0;
  const withPrompt = buildModel([
    ev("session/start-failed", { code: "runtime-unavailable", message: "Claude could not start", text: "build the thing" }),
  ]).startFailure!;
  assert.equal(withPrompt.promptReturned, true);
  const attachmentOnly = buildModel([
    ev("session/start-failed", { code: "x", message: "", text: "  ", attachments: [{ id: "a1", name: "spec.md" }] }),
  ]).startFailure!;
  assert.equal(attachmentOnly.promptReturned, true, "an attachment alone is handed back too");
  // An automation's direct create carries no prompt: nothing went back.
  const direct = buildModel([
    ev("session/start-failed", { code: "runtime-outcome-unknown", message: "Claude Code did not confirm the operation" }),
  ]).startFailure!;
  assert.equal(direct.promptReturned, false);

  // A refused or uncertain create alike starts again on the next send.
  const retry = tr("timeline.startFailedRetryHint");
  assert.equal(startFailureText(withPrompt), `Claude could not start. ${tr("timeline.startFailedHint")} ${retry}`);
  assert.equal(startFailureText({ message: "", promptReturned: false }), retry);
  assert.equal(startFailureText(direct), `Claude Code did not confirm the operation. ${retry}`);
  assert.equal(startFailureText({ message: "Selected harness is unavailable!", promptReturned: true }),
    `Selected harness is unavailable! ${tr("timeline.startFailedHint")} ${retry}`, "a reason that already ends a sentence keeps its stop");
  assert.ok(!startFailureText(direct).includes(tr("timeline.startFailedHint")),
    "no claim that a message went back to the composer");
});

test("a chat whose start failed stays listed while it holds the prompt as a draft", () => {
  const row = (id: string, extra: Record<string, unknown>) =>
    ({ id, projectId: "p1", title: "New session", status: "unknown", createdAt: 1, updatedAt: 1, ...extra }) as never;
  const listed = (id: string) => getState().sessions.some((session) => session.id === id);
  upsertSession(row("failed-with-draft", { draft: "keep my words" }));
  upsertSessions([row("failed-summary-draft", { summary: true, draftPreview: "keep my words" }), row("failed-empty", {})]);
  assert.equal(listed("failed-with-draft"), true);
  assert.equal(listed("failed-summary-draft"), true);
  // Nothing of the person's is in it: still swept away.
  assert.equal(listed("failed-empty"), false);
  upsertSession(row("failed-empty-2", { status: "failed" }));
  assert.equal(listed("failed-empty-2"), false);
});
