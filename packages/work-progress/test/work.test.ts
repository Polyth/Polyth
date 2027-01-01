import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { buildWork, helperEntry, helperState, helperTail, neverStarted, raisedLimit, readMain, type WorkChat } from "../src/work.ts";

const chat = (over: Partial<WorkChat> = {}): WorkChat => ({
  id: "h", title: "Helper", status: "idle", parentId: "main", createdAt: 10, updatedAt: 90, lastTurnAt: 20, ...over,
} as WorkChat);

let seq = 0;
const event = (type: string, data: JsonObject = {}, time = 0): SessionEvent =>
  ({ id: `e${seq += 1}`, sessionId: "main", seq, time: time || seq, type, data, v: 1 });

test("where a helper stands, from its chat and the end of its last turn", () => {
  const ended = (reason: string, error?: string) => ({ ended: { at: 50, reason, ...(error ? { error } : {}) } });
  assert.equal(helperState(chat({ status: "working" })), "working");
  assert.equal(helperState(chat({ status: "waiting" })), "asks");
  assert.equal(helperState(chat({ attention: { questions: 0, permissions: 1, unread: 0 } })), "asks");
  assert.equal(helperState(chat({ paused: { at: 1 } } as Partial<WorkChat>)), "held");
  assert.equal(helperState(chat({ waits: [{ id: "w" }] } as unknown as Partial<WorkChat>)), "working", "it goes on by itself");
  assert.equal(helperState(chat(), ended("error")), "failed");
  assert.equal(helperState(chat(), ended("aborted")), "stopped");
  assert.equal(helperState(chat(), ended("completed")), "done");
  assert.equal(helperState(chat({ isolationSummary: "git-worktree" }), ended("completed")), "apart");
  assert.equal(helperState(chat({ isolationMerge: { at: 60 } } as unknown as Partial<WorkChat>), ended("completed")), "merged");
  assert.equal(helperState(chat(), { ...ended("completed"), droppedAt: 70 }), "dropped");
  // Nobody works in an archived chat, whatever its last turn left behind.
  assert.equal(helperState(chat({ status: "archived", isolationMerge: { at: 60 } } as unknown as Partial<WorkChat>), ended("error")), "merged");
});

test("a helper at work tells its task, one that ended tells what came of it", () => {
  const working = helperTail([
    event("turn/started"), event("assistant/message", { text: "Looking at the queue first. Then the tests." }),
    event("task/snapshot", { items: [{ text: "Read the log", status: "completed" }, { text: "Fix the stall", status: "in_progress" }] }),
  ]);
  assert.equal(helperEntry(chat({ status: "working" }), working).line, "Fix the stall");
  const done = helperTail([
    event("turn/started"), event("task/snapshot", { items: [{ text: "Fix the stall", status: "in_progress" }] }),
    event("assistant/message", { text: "Here it is.\n\nResult: The queue no longer stalls." }), event("turn/stopped", { reason: "completed" }, 500),
  ]);
  assert.deepEqual(helperEntry(chat(), done), { kind: "helper", id: "h", title: "Helper", state: "done", at: 500, line: "The queue no longer stalls." });
  const again = helperTail([event("assistant/message", { text: "Old report of the turn before." }), event("turn/stopped", { reason: "completed" }), event("turn/started")]);
  assert.equal(helperEntry(chat({ status: "working" }), again).line, undefined, "an old report is not what it does now");
  const failed = helperTail([event("turn/stopped", { reason: "error", error: "The model is overloaded. Try later." })]);
  assert.equal(helperEntry(chat(), failed).line, "The model is overloaded.");
});

test("a copy dropped with nothing in it is no dropped work", () => {
  const turn = [event("turn/started"), event("assistant/message", { text: "Two findings, both fixed." }), event("turn/stopped", { reason: "completed" })];
  const after = (...more: SessionEvent[]) => helperEntry(chat(), helperTail([...turn, ...more]));
  for (const data of [{ changes: false }, { returned: true }, { cleanup: true }] as Record<string, boolean>[]) {
    assert.deepEqual([after(event("isolation/discarded", data)).state, after(event("isolation/discarded", data)).line], ["done", "Two findings, both fixed."]);
  }
  assert.equal(after(event("isolation/discarded", { changes: true })).state, "dropped");
  assert.equal(after(event("isolation/discarded", { targetBranch: "main" })).state, "dropped", "an old log does not say");
  assert.equal(after(event("isolation/discarded", { changes: true }), ...turn).state, "done", "a later turn is work of its own");
});

test("a chat nobody started is left out", () => {
  assert.equal(neverStarted(chat({ lastTurnAt: undefined })), true);
  assert.equal(neverStarted(chat({ lastTurnAt: undefined, status: "working" })), false);
  assert.equal(neverStarted(chat()), false);
});

test("the person's words are theirs alone: no wakes, no agents, no quotes", () => {
  const { words } = readMain("main", [
    event("user/message", { text: "ctx\n\nFix the sidebar", displayText: "> quoted report\nFix the sidebar" }),
    event("user/message", { text: "helper finished", sentBySessionId: "h" }),
    event("user/message", { text: "go on", autoResume: true }),
    event("user/message", { text: "wake", displayText: "" }),
    event("user/message", { text: "hidden", hiddenUserMessage: true }),
    event("question/asked", { requestId: "q", questions: [{ id: "a", title: "View", prompt: "Which one?", options: [{ value: "page", label: "Page (Recommended)" }] }] }),
    event("question/answered", { requestId: "q", answers: { a: "page" } }),
    event("question/asked", { requestId: "r", questions: [{ id: "b", prompt: "Merge it now?" }] }),
    event("question/answered", { requestId: "r", answers: {}, rejected: true }),
  ]);
  assert.deepEqual(words.map(({ said }) => said), [[{ text: "Fix the sidebar" }], [{ label: "View", text: "Page" }]]);
});

test("the person's words of any shape and length are read at once", () => {
  const many = 200_000;
  const started = performance.now();
  for (const text of ["[@".repeat(many), "[@a](polyth:".repeat(many), `a${" ".repeat(many)}b`]) {
    readMain("main", [
      event("user/message", { text }),
      event("question/asked", { requestId: "q", questions: [{ id: "a", prompt: text, options: [{ value: "v", label: text }] }] }),
      event("question/answered", { requestId: "q", answers: { a: "v" } }),
    ]);
  }
  assert.ok(performance.now() - started < 3_000, `${Math.round(performance.now() - started)} ms`);
  assert.equal(readMain("main", [event("user/message", { text: "Ask [@Review: page](polyth://session/1) again" })]).words[0]!.said[0]!.text, "Ask @Review: page again");
});

test("what still waits for the person, with the chat it is answered in", () => {
  const { asks } = readMain("main", [
    event("permission/requested", { requestId: "p", permission: "bash", preview: { title: "Run a command", lines: ["npm test\nmore"] }, sourceSessionId: "h" }),
    event("question/asked", { requestId: "q", questions: [{ id: "a", prompt: "Which one of the two?" }, { id: "b", prompt: "And when?" }] }),
    event("question/asked", { requestId: "old", questions: [{ id: "a", prompt: "Old one?" }] }),
    event("question/expired", { requestId: "old" }),
  ]);
  assert.deepEqual(asks, [
    { id: "permission:p", kind: "approval", sessionId: "h", text: "Run a command: npm test" },
    { id: "question:q", kind: "question", sessionId: "main", text: "Which one of the two?", more: 1 },
  ]);
});

test("the thread starts with the words that led to the first helper and keeps who works on top", () => {
  const words = readMain("main", [
    event("user/message", { text: "Something else entirely" }, 1), event("user/message", { text: "Do the big thing" }, 5), event("user/message", { text: "Yes, like that" }, 40),
  ]).words;
  const ended = (at: number) => ({ ended: { at, reason: "completed" } });
  const facts = {
    main: chat({ id: "main", title: "Main", parentId: undefined, costTotal: 2, status: "idle" }), words, asks: [{ id: "a", kind: "approval" as const, sessionId: "one", text: "Run" }],
    helpers: [
      { chat: chat({ id: "one", title: "One", createdAt: 10, costTotal: 3 }), tail: ended(30) },
      { chat: chat({ id: "two", title: "Two", createdAt: 12, tokenTotals: { input: 90, output: 10 } } as Partial<WorkChat>), tail: ended(60) },
      { chat: chat({ id: "three", title: "Three", createdAt: 14, lastTurnAt: 14, status: "working" }), tail: {} },
      { chat: chat({ id: "four", title: "Four", createdAt: 16, isolationSummary: "git-worktree" }), tail: ended(20) },
      { chat: chat({ id: "five", title: "Five", createdAt: 18, status: "failed" }), tail: ended(25) },
    ],
  };
  const work = buildWork({ ...facts, limit: 60 });
  assert.deepEqual(work.entries.map((entry) => entry.kind === "helper" ? entry.id : entry.said[0]!.text), ["three", "four", "two", "Yes, like that", "one", "five", "Do the big thing"]);
  assert.deepEqual([work.startedAt, work.total, work.working, work.done, work.earlier, work.cost, work.tokens, work.unpriced], [5, 5, 1, 3, 0, 5, 100, 1]);
  assert.deepEqual(work.shares.map(({ id }) => id), ["one", "main", "two"]);
  assert.equal(work.asks[0]!.from, "One");
  const cut = buildWork({ ...facts, limit: 3 });
  assert.deepEqual([cut.entries.length, cut.earlier], [3, 4]);
  const shortest = buildWork({ ...facts, limit: 1 }).entries;
  assert.deepEqual(shortest.map((entry) => entry.kind === "helper" && entry.id), ["three", "four"], "who works and what waits to be merged are never cut");
});

test("going on adds a round part of the limit and always leaves room", () => {
  assert.deepEqual([[75, 76.4], [75, 90], [10, 14], [3, 3.1], [100_000, 100_001]].map(([cost, spent]) => raisedLimit(cost!, spent!)), [100, 125, 20, 4, 100_000]);
});
