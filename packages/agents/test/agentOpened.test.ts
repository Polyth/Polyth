import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSessionOrigin, parseSessionOpener, type SessionProjection } from "@polyth/contracts";
import { openedLines } from "../src/agentOpened.ts";
import { runHarness } from "./fakeRuns.ts";

const chat = (id: string, patch: Partial<SessionProjection> = {}): SessionProjection => ({
  id, projectId: "prj", title: `Chat ${id}`, status: "idle", createdAt: 1, updatedAt: 1,
  openedBy: { sessionId: "ses1", source: "agents", id: "agent" }, ...patch,
});
const words = (lines: readonly string[]): string[] => lines.filter((line) => line.startsWith("- ")).map((line) => line.replace(/^- \[@Chat (\w+)\]\([^)]+\)/, "$1"));

test("a new conversation is told of the chats that are not settled", () => {
  const lines = openedLines([
    chat("asks", { status: "working", attention: { permissions: 1 } as SessionProjection["attention"] }),
    chat("works", { status: "working" }),
    chat("broke", { status: "failed" }),
    chat("apart", { isolationSummary: "git-worktree" }),
    chat("merged", { isolationMerge: { targetBranch: "devel", commit: "c", at: 2 } }),
    chat("talked"),
  ]);
  assert.deepEqual(words(lines), [
    "asks: waits for the user's answer",
    "works: working",
    "broke: stopped with an error",
    "apart: ended; its changes are not merged yet",
  ]);
  assert.match(lines[1]!, /do not open a second one for the same work/);
  assert.deepEqual(openedLines([chat("talked")]), [], "nothing is said when nothing is left to do");
});

test("a conversation that goes on hears only what moved since its last run", () => {
  const rows = [
    chat("merged", { updatedAt: 20, isolationMerge: { targetBranch: "devel", commit: "c", at: 20 } }),
    chat("still", { updatedAt: 5, isolationSummary: "git-worktree" }),
  ];
  assert.deepEqual(words(openedLines(rows, 10)), ["merged: ended and merged into devel"]);
  assert.deepEqual(openedLines(rows, 20), []);
  const many = Array.from({ length: 11 }, (_, index) => chat(`c${index}`, { status: "working" }));
  assert.equal(openedLines(many).at(-1), "- and 3 more");
});

test("an agent's run carries its id, and its next run hears of the chats it opened", async (t) => {
  const rows: SessionProjection[] = [];
  const asked: unknown[] = [];
  const { agents, created, sent, settled } = await runHarness(t, {
    sessions: {
      async summaries(query: unknown) { asked.push(query); return { sessions: rows, complete: true, revision: 1 }; },
    },
  });
  const agent = agents.create({
    projectId: "prj", spaceId: "spc", title: "Bug triage", prompt: "Triage.", kind: "every", everyMinutes: 60, target: { mode: "dedicated-session" },
  });
  await agents.runNow(agent.id);
  await settled(agent.id);
  assert.equal(created[0]!.origin?.id, agent.id);
  assert.doesNotMatch(sent[0]!.text, /Chats you opened/);

  rows.push(chat("fix", { updatedAt: Date.now() + 1_000, isolationSummary: "git-worktree" }), chat("old", { updatedAt: 1, status: "failed" }));
  await agents.runNow(agent.id);
  await settled(agent.id);
  assert.equal(sent[1]!.sessionId, sent[0]!.sessionId, "the conversation goes on");
  assert.match(sent[1]!.text, /Chats you opened that moved since your last run:\n- \[@Chat fix\]\(polyth:\/\/session\/fix\): ended; its changes are not merged yet\n/);
  assert.doesNotMatch(sent[1]!.text, /Chat old/);
  assert.deepEqual(asked.at(-1), { openedBy: { source: "agents", id: agent.id }, archived: false, limit: 50 });
});

test("a conversation begun before agents kept their id is given it on its next run", async (t) => {
  const { agents, rows, sent, settled } = await runHarness(t);
  const agent = agents.create({
    projectId: "prj", spaceId: "spc", title: "Old", prompt: "Look.", kind: "every", everyMinutes: 60, target: { mode: "dedicated-session" },
  });
  await agents.runNow(agent.id);
  await settled(agent.id);
  const sessionId = sent[0]!.sessionId;
  rows.set(sessionId, { ...rows.get(sessionId)!, origin: { source: "agents", wake: "schedule", label: "Old" } });
  await agents.runNow(agent.id);
  await settled(agent.id);
  assert.deepEqual(rows.get(sessionId)!.origin, { source: "agents", wake: "schedule", label: "Old", id: agent.id });
});

test("an opener is read from a request only when both of its parts are well formed", () => {
  assert.deepEqual(parseSessionOpener("agents:0b9f-1"), { source: "agents", id: "0b9f-1" });
  for (const bad of ["", "agents", "agents:", ":id", "Agents:id", "agents:a b"]) assert.equal(parseSessionOpener(bad), null);
  assert.equal(normalizeSessionOrigin({ source: "agents", wake: "manual", label: "A", id: "a b" })?.id, undefined);
  assert.equal(normalizeSessionOrigin({ source: "agents", wake: "manual", label: "A", id: "a-1" })?.id, "a-1");
});
