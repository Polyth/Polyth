// Golden safety net for reduceEvent: a deterministic event corpus replayed
// through the reducer must reproduce stored per-event model digests and final
// models. Regenerate on purpose only: UPDATE_GOLDEN=1 node --test <this file>.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { JsonObject, SessionEvent } from "@polyth/contracts";

const { emptyModel, reduceEvent } = await import("../src/reduce.ts");

const FIXTURE = new URL("./fixtures/reduceEventGolden.json", import.meta.url);
const SOURCE = new URL("../src/reduce.ts", import.meta.url);
const CASES_DIR = new URL("../src/reduce/", import.meta.url);

let seq = 0;
const ev = (type: string, data: JsonObject = {}, time?: number): SessionEvent => {
  seq += 1;
  return { id: `e${seq}`, sessionId: "s1", seq, time: time ?? 1_700_000_000_000 + seq * 1000, type, data, v: 1 };
};

const scenarios = (): Record<string, SessionEvent[]> => {
  seq = 0;
  const out: Record<string, SessionEvent[]> = {};
  out.conversation = [
    ev("conversation/session-started", { sessionId: "native-1", title: "Hello" }),
    ev("user/message", { text: "hi there", raw: "hi there", displayText: "hi there" }),
    ev("turn/started", { model: { providerID: "p", modelID: "m" }, harnessId: "h", turnId: "t1", agent: "build", runtimeLegId: "leg1", profileId: "pr", viaAccount: "acct" }),
    ev("assistant/reasoning-chunk", { partId: "a1", text: "thinking " }),
    ev("assistant/reasoning-chunk", { partId: "a1", text: "more" }),
    ev("assistant/chunk", { partId: "a1", text: "Hel" }),
    ev("assistant/chunk", { partId: "a1", text: "lo" }),
    ev("tool/call", { callId: "c1", tool: "bash", status: "pending", input: { command: "ls" } }),
    ev("tool/started", { callId: "c1", tool: "bash", input: { command: "ls -la" } }),
    ev("tool/keep-running", { callId: "c1", via: "terminal" }),
    ev("tool/result", { callId: "c1", output: "a\nb", title: "ls", metadata: { exit: 0 }, input: { command: "ls -la" } }),
    ev("tool/call", { callId: "c2", tool: "edit", status: "running", input: { filePath: "/x/a.ts", oldString: "a", newString: "b" } }),
    ev("tool/result", { callId: "c2", output: "ok", title: "edit", metadata: { diff: "@@" }, input: { filePath: "/x/a.ts" } }),
    ev("tool/call", { callId: "c3", tool: "read", input: { filePath: "/x" } }),
    ev("tool/error", { callId: "c3", error: "ENOENT", tool: "read" }),
    ev("tool/call", { callId: "c4", tool: "bash", input: { command: "sleep 9" } }),
    ev("assistant/message", { partId: "a1", text: "Hello done", reasoning: "thinking more", tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 0 } }, cost: 0.01 }),
    ev("assistant/message", { partId: "a2", text: "Standalone", tokens: { input: 1, output: 1 } }),
    ev("usage/recorded", { tokens: { input: 100, output: 20, total: 120 }, cost: 0.02, model: { providerID: "p", modelID: "m" }, harnessId: "h" }),
    ev("usage/recorded", { tokens: { input: 500, output: 90, total: 590 }, cost: 0.1, model: { providerID: "p", modelID: "m" }, aggregate: true }),
    ev("turn/stopped", { reason: "completed", turnId: "t1" }),
    ev("user/message", { text: "second", raw: "second" }),
    ev("turn/started", { turnId: "t2" }),
    ev("assistant/chunk", { partId: "a3", text: "partial" }),
    ev("turn/stopped", { reason: "error", code: "rate_limit", error: "slow down", turnId: "t2", retry: { resumeAt: 1_700_000_900_000, scope: "5h", provider: "p", retryAfterSec: 30, maxAttempts: 3, attempt: 2 } }),
    ev("turn/resume-cancelled", {}),
    ev("turn/incomplete", { kind: "tool-limit", autoContinued: true }),
    ev("turn/incomplete", { kind: "other" }),
    ev("user/message", { text: "resume", hiddenUserMessage: true, autoResume: true }),
    ev("user/message", { text: "fix conflicts", githubConflictResolution: { prNumber: 3 } }),
    ev("turn/started", { turnId: "t3" }),
    ev("turn/stopped", { reason: "aborted", turnId: "t3" }),
    ev("session/compacted", { summary: "s" }),
    ev("runtime/epoch-replaced", { epoch: 2 }),
    ev("context/unknown", { x: 1 }),
    ev("totally/unknown-event", { x: 1 }),
  ];
  out.interaction = [
    ev("user/message", { text: "do risky things" }),
    ev("turn/started", { turnId: "t1" }),
    ev("permission/requested", { requestId: "p1", permission: "bash", patterns: ["rm *"], tool: "bash", allowedScopes: ["once", "always"], preview: { title: "Run", lines: ["rm -rf x"], risk: "high", reasons: ["destructive"] }, manual: true }),
    ev("permission/requested", { requestId: "p1", permission: "bash" }),
    ev("permission/requested", { requestId: "p2", permission: "edit", sourceSessionId: "child-1", preview: { risk: "bogus" } }),
    ev("permission/delegated", { requestId: "p2" }),
    ev("permission/resolved", { requestId: "p1", reply: "once", auto: true }),
    ev("permission/resolved", { requestId: "p2", reply: "reject" }),
    ev("permission/requested", { requestId: "p3", permission: "net" }),
    ev("permission/expired", { requestId: "p3" }),
    ev("question/asked", { requestId: "q1", questions: [{ question: "Pick?", header: "H", options: [{ label: "A" }, { label: "B" }] }] }),
    ev("question/asked", { requestId: "q1", questions: [] }),
    ev("question/asked", { requestId: "q2", questions: [{ question: "Other?", header: "O", options: [] }], sourceSessionId: "child-1" }),
    ev("question/answered", { requestId: "q1", answers: { "0": ["A"] } }),
    ev("question/expired", { requestId: "q2" }),
    ev("question/asked", { requestId: "q3", questions: [{ question: "Rej?", header: "R", options: [] }] }),
    ev("question/answered", { requestId: "q3", rejected: true }),
    ev("secret/requested", { requestId: "sr1", handle: "api", label: "API key", purpose: "deploy", kind: "token", existing: false }),
    ev("secret/requested", { requestId: "sr2", handle: "db", label: "DB", purpose: "x", kind: "password", existing: true }),
    ev("secret/resolved", { requestId: "sr1", action: "saved" }),
    ev("secret/expired", { requestId: "sr2", action: "expired" }),
    ev("turn/stopped", { reason: "completed" }),
  ];
  out.rewind = [
    ev("user/message", { text: "one", raw: "one", attachments: [] }),
    ev("turn/started", {}),
    ev("assistant/message", { partId: "r1", text: "reply one" }),
    ev("tool/call", { callId: "rc1", tool: "bash", input: { command: "x" } }),
    ev("tool/result", { callId: "rc1", output: "y", input: { command: "x" } }),
    ev("turn/stopped", { reason: "completed" }),
    ev("user/message", { text: "two", raw: "two" }),
    ev("turn/started", {}),
    ev("question/asked", { requestId: "rq", questions: [{ question: "Q", header: "H", options: [] }] }),
    ev("question/answered", { requestId: "rq", answers: { "0": ["x"] } }),
    ev("assistant/message", { partId: "r2", text: "reply two" }),
    ev("turn/stopped", { reason: "completed" }),
    ev("session/rewound", { atSeq: 7, restoredText: "two", files: [{ path: "/a", status: "restored" }] }),
    ev("session/rewound", { atSeq: -1 }),
    // rows arriving while the rewind is staged become part of the hidden tail
    ev("turn/started", {}),
    ev("assistant/message", { partId: "r3", text: "stale tail" }),
    ev("turn/stopped", { reason: "completed" }),
    ev("session/rewind-cleared", { rewindSeq: 13, markerSeq: 13, replaced: true }),
    ev("session/rewound", { atSeq: 9 }),
    ev("session/rewind-cleared", { rewindSeq: 19 }),
    ev("session/forked", { fromSessionId: "src", draft: { text: "draft" }, sourceAtSeq: 4 }),
  ];
  out.keepAlive = [
    ev("user/message", { text: "real", raw: "real" }),
    ev("turn/started", {}),
    ev("turn/stopped", { reason: "completed" }),
    ev("user/message", { text: "ka", keepAlive: true }),
    ev("turn/started", {}),
    ev("assistant/message", { partId: "k1", text: "maintenance" }),
    ev("tool/call", { callId: "kc", tool: "bash", input: {} }),
    ev("mutation/uncertainty-recorded", { mutationKind: "turn-submit" }),
    ev("turn/stopped", { reason: "completed" }),
    ev("user/message", { text: "ka2", keepAlive: true }),
    ev("assistant/message", { partId: "k2", text: "more maintenance" }),
    ev("user/message", { text: "steer" }),
    ev("assistant/message", { partId: "k3", text: "visible" }),
  ];
  out.system = [
    ev("isolation/started", { originUncommitted: 3, targetBranch: "feat" }),
    ev("isolation/started", { targetBranch: "feat2" }),
    ev("isolation/merged", { targetBranch: "master", commit: "abcdef1234567" }),
    ev("isolation/discarded", { targetBranch: "master", returned: true }),
    ev("isolation/discarded", {}),
    ev("session/project-moved", { fromProjectName: "A", toProjectName: "B" }),
    ev("github/conflict-resolution-started", { prNumber: 12, title: "T", url: "https://x/pr/12", baseRefName: "main", headRefName: "feat" }),
    ev("mutation/uncertainty-recorded", { mutationKind: "turn-submit" }),
    ev("mutation/fenced", { mutationKind: "tool" }),
    ev("queue/changed", {}),
    ev("delivery/fallback-queued", {}),
    ev("session/start-failed", { code: "boom", message: " bad ", attachments: [{ id: "1", name: "f" }, { nope: 1 }] }),
    ev("session/start-failed", { message: "  " }),
    ev("user/message", { text: "after failure" }),
    ev("person/message", { text: "hello team", carryToAgent: true, replyToSeq: 3 }, 1_700_000_100_000),
    ev("person/message", { text: "same group" }, 1_700_000_130_000),
    ev("person/message", { text: "later day" }, 1_700_090_000_000),
    ev("person/access-resolved", { messageSeq: 15, outcome: "granted", has: true }),
    ev("task/snapshot", { revision: 1, listId: "todo", items: [{ id: "t1", text: "a", status: "pending" }, { id: "t2", text: "b", status: "active" }] }),
    ev("task/snapshot", { revision: 2, items: [{ id: "t1", text: "a", status: "done" }, { id: "t2", text: "b", status: "failed" }, { id: "t3", text: "c", status: "pending" }] }),
    ev("task/snapshot", { revision: 1, items: [] }),
    ev("subagent/snapshot", { revision: 1, agents: [{ id: "g1", name: "x", status: "running" }] }),
    ev("subagent/snapshot", { revision: 1, agents: [] }),
  ];
  out.goals = [
    ev("goal/attached", { objective: "ship it", maxContinuations: 5, budgetTokens: 1000 }),
    ev("goal/audit", { verdict: "continue", reason: "more", note: "n", continuations: 1, tokensUsed: 200, waitingFor: "tests", auditRevision: 1 }),
    ev("goal/audit", { verdict: "complete", continuations: 2, tokensUsed: 300, auditRevision: 2 }),
    ev("goal/paused", { lastReason: "budget" }),
    ev("goal/resumed", { lastReason: "again" }),
    ev("goal/stuck", { lastReason: "loop" }),
    ev("goal/completed", { lastReason: "done" }),
    ev("goal/stopped", {}),
    ev("goal/attached", { objective: "second" }),
    ev("goal/stopped", {}),
  ];
  const node = (id: string, extra: JsonObject = {}): JsonObject => ({ id, role: "worker", status: "pending", ...extra });
  out.orchestration = [
    ev("multirun/started", { multirunId: "m1", prompt: "compare", runs: [{ id: "r1", model: { providerID: "p", modelID: "a" }, status: "running" }, { id: "r2", model: { providerID: "p", modelID: "b" }, status: "running" }] }),
    ev("multirun/run-progress", { multirunId: "m1", runId: "r1", status: "completed", output: "A", tokens: { input: 1, output: 2 }, cost: 0.1, startedAt: 5, finishedAt: 9 }),
    ev("multirun/run-progress", { multirunId: "m1", runId: "r2", status: "failed", error: "bad" }),
    ev("multirun/run-progress", { multirunId: "zz", runId: "r2", status: "done" }),
    ev("multirun/completed", { multirunId: "m1" }),
    ev("multirun/picked", { multirunId: "m1", runId: "r1" }),
    ev("workflow/run-started", { runId: "w1", workflowId: "wf", projectId: "p", parentSessionId: "s0", name: "Flow", input: "go", clientOperationId: "op", retryOf: "w0", context: { a: 1 }, definition: { id: "wf" }, options: { x: 1 }, wake: true, startedAt: 42, nodes: [node("n1"), node("n2")], layers: [["n1"], ["n2", 3]] }),
    ev("workflow/node-progress", { runId: "w1", nodeId: "n1", node: node("n1", { status: "running" }) }),
    ev("workflow/node-progress", { runId: "w1", nodeId: "n3", node: node("n3"), partial: true, outputDelta: "he" }),
    ev("workflow/node-progress", { runId: "w1", nodeId: "n3", node: { status: "running", role: null }, partial: true, outputDelta: "llo" }),
    ev("workflow/node-progress", { runId: "w1", nodeId: "n3", node: { status: "done" }, partial: true }),
    ev("workflow/node-progress", { runId: "other", nodeId: "n1", node: node("n1") }),
    ev("workflow/run-completed", { runId: "w1", status: "done", finishedAt: 99, result: "ok", interrupted: false }),
    ev("workflow/run-completed", { runId: "other", status: "error" }),
    ev("workflow/run-outcome", { runId: "w1", outcome: { value: "accepted", note: "ok", at: 7, by: "agent" } }),
    ev("workflow/run-outcome", { runId: "w1", outcome: { value: "bogus" } }),
    ev("workflow/run-outcome", { runId: "w1" }),
    ev("fusion/started", { fusionId: "f1", prompt: "merge", models: ["a/x", "b/y"] }),
    ev("fusion/completed", { fusionId: "f1", status: "completed", answer: "merged", disagreements: ["d"], weights: [{ model: "a/x", weight: 0.6 }], sources: [{ model: "a/x", text: "t" }] }),
    ev("fusion/completed", { fusionId: "f2", status: "weird", error: "boom" }),
  ];
  const alice = { userId: "u1", name: "Alice" };
  const bob = { userId: "u2", name: "Bob", via: "delegation" };
  const att: JsonObject[] = [{ id: "a", name: "f.png", mime: "image/png", size: 1 }, { name: "bad" }];
  const branches: SessionEvent[] = [];
  const push = (type: string, data: JsonObject = {}, time?: number): SessionEvent => {
    const event = ev(type, data, time);
    branches.push(event);
    return event;
  };
  push("turn/incomplete", { kind: "empty", autoContinued: true });
  push("turn/incomplete", { kind: "length" });
  const pm = push("person/message", { text: "hey @Bob", author: alice, mentions: [alice, { bad: 1 }], attachments: att, carryToAgent: true, accessRequest: { approver: alice, people: [bob] } }, 1_700_000_000_000);
  push("person/message", { text: "again", author: alice }, 1_700_000_050_000);
  push("person/access-resolved", { messageSeq: pm.seq, outcome: "shared", people: [bob, alice, { x: 1 }] });
  push("person/access-resolved", { messageSeq: pm.seq, outcome: "declined" });
  push("person/access-resolved", { messageSeq: 99999, outcome: "shared" });
  push("person/access-resolved", { messageSeq: pm.seq, outcome: "weird" });
  const um = push("user/message", { text: "full prompt", displayText: "shown", raw: "raw text", author: bob, attachments: att });
  push("user/message", { text: "x", displayText: "" });
  push("mutation/fenced", { mutationKind: "turn-submit" });
  push("mutation/fenced", { mutationKind: "turn-submit" });
  push("mutation/uncertainty-recorded", { mutationKind: "other" });
  push("tool/call", { callId: "b1", tool: "bash", status: "pending", input: {} });
  push("tool/call", { callId: "b1", tool: "bash", status: "running", input: { command: "go" } });
  push("tool/call", { callId: "b1", tool: "bash", status: "running", input: { command: "go2" } });
  push("tool/call", { callId: "b2", tool: "bash", status: "pending" });
  push("tool/started", { callId: "b2", input: { command: "z" } });
  push("tool/started", { callId: "b3", tool: "grep", input: { pattern: "x" } });
  push("tool/started", { callId: "b3" });
  push("tool/error", { callId: "b4", tool: "glob", error: "nope" });
  push("tool/error", { callId: "b3", error: "late" });
  push("tool/result", { callId: "b5", output: "orphan", tool: "x" });
  push("tool/call", { callId: "b6", tool: "bash", input: {} }, 1_700_000_500_000);
  push("tool/call", { callId: "shell1", tool: "bash", input: {}, producerPlugin: "composer-shell" } as JsonObject);
  push("turn/started", { turnId: "tb", model: { providerID: "p", modelID: "m1" }, harnessId: "h1" });
  push("usage/recorded", { tokens: { input: 5, output: 5, total: 10 }, model: { providerID: "p", modelID: "m1" }, harnessId: "h1" });
  push("assistant/message", { partId: "ab", text: "answer" });
  push("turn/started", { turnId: "tc", model: { providerID: "p", modelID: "m2" }, harnessId: "h2" });
  push("usage/recorded", { tokens: { input: 7, output: 1, total: 8 }, model: { providerID: "p", modelID: "m3" } });
  push("turn/stopped", { reason: "error", code: "model-unavailable", error: "gone" });
  push("turn/stopped", { reason: "error", code: "quota-exhausted" });
  push("turn/stopped", { reason: "error", code: "context-full", error: "full" });
  push("question/asked", { requestId: "bq", questions: [{ question: "Pick", header: "H", options: [{ label: "A" }] }] });
  const qa = push("question/answered", { requestId: "bq", answers: { "0": ["A"] } });
  push("session/rewound", { atSeq: qa.seq });
  push("session/rewind-cleared", { rewindSeq: 5 });
  push("session/rewind-cleared", { replaced: true });
  push("session/rewound", { atSeq: um.seq, files: [{ path: "/a", status: "restored" }, 5] });
  push("session/rewind-cleared", {});
  push("session/rewound", { atSeq: um.seq, restoredText: "legacy" });
  push("session/rewind-cleared", { replaced: true, rewindSeq: branches[branches.length - 1]!.seq });
  push("multirun/started", { multirunId: "mb", prompt: "p", runs: [] });
  push("multirun/run-progress", { multirunId: "mb", runId: "new", status: "running" });
  out.branches = branches;
  // Appended last so no earlier scenario's seqs (and digests) move.
  out.seeded = [
    ev("session/seed", { role: "assistant", text: "Use a queue.", carriedBy: { userId: "u1" } }),
    ev("session/seed", { role: "user", text: "ignored repeat" }),
    ev("session/seed", { role: "system", text: "malformed" }),
    ev("user/message", { text: "quoted context\n\nwhy?", displayText: "why?" }),
  ];
  // A request to archive the chat, its answer, and someone leaving.
  const max = { userId: "u3", name: "Max" };
  const request = ev("person/message", { text: "", author: alice, chatRequest: { action: "archive", approver: max } }, 1_700_000_000_000);
  out.chatExits = [
    request,
    ev("person/message", { text: "odd", author: alice, chatRequest: { action: "burn", approver: max } }, 1_700_000_010_000),
    ev("person/chat-request-resolved", { messageSeq: request.seq, outcome: "declined", by: max }),
    ev("person/chat-request-resolved", { messageSeq: 99999, outcome: "archived", by: max }),
    ev("person/chat-request-resolved", { outcome: "declined" }),
    ev("person/left", { person: alice }),
    ev("person/left", { person: { nope: 1 } }),
  ];
  const leaves = { permission: "mail", tool: "mail", manual: true, outgoing: { undo: "none" } };
  out.permissionHold = [
    ev("permission/requested", { requestId: "h1", ...leaves }),
    ev("permission/held", { requestId: "h1", until: 1_700_000_020_000 }),
    ev("permission/held", { requestId: "h1", until: null }),
    ev("permission/hold-cancelled", { requestId: "h1" }),
    ev("permission/held", { requestId: "h1", until: 1_700_000_030_000 }),
    ev("permission/hold-cancelled", { requestId: "h1", reason: "server-restarted" }),
    ev("permission/held", { requestId: "h1", until: 1_700_000_040_000 }),
    ev("permission/resolved", { requestId: "h1", reply: "once" }),
    ev("permission/hold-cancelled", { requestId: "h1" }),
    ev("permission/held", { requestId: "nobody", until: 1 }),
  ];
  out.packageAsk = [
    ev("permission/requested", { requestId: "e1", ...leaves }),
    ev("permission/edited", { requestId: "e1" }),
    ev("ask/opened", { requestId: "a1", source: "some-package" }),
    ev("ask/opened", { requestId: "a1", source: "some-package" }),
    ev("ask/opened", { requestId: "a2", source: "some-package" }),
    ev("ask/opened", { source: "some-package" }),
    ev("ask/closed", { requestId: "a1" }),
  ];
  return out;
};

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);

const run = () => {
  const result: Record<string, { digests: string[]; final: unknown }> = {};
  const types = new Set<string>();
  for (const [name, events] of Object.entries(scenarios())) {
    let model = emptyModel();
    const digests: string[] = [];
    for (const event of events) {
      types.add(event.type);
      model = reduceEvent(model, event);
      digests.push(digest(model));
    }
    result[name] = { digests, final: JSON.parse(JSON.stringify(model)) };
  }
  return { result, types };
};

const switchLabels = (): string[] => {
  const sources = [readFileSync(SOURCE, "utf8")];
  if (existsSync(CASES_DIR)) {
    // After the split, family modules own the labels.
    for (const name of readdirSyncSafe()) sources.push(readFileSync(new URL(name, CASES_DIR), "utf8"));
  }
  const labels = new Set<string>();
  for (const source of sources) for (const m of source.matchAll(/^\s+case "([a-z-]+\/[a-z-]+)":/gm)) labels.add(m[1]!);
  return [...labels];
};
import { readdirSync } from "node:fs";
function readdirSyncSafe(): string[] {
  return readdirSync(CASES_DIR).filter((n) => n.endsWith(".ts"));
}

test("the corpus exercises every reduceEvent case label plus the default branch", () => {
  const { types } = run();
  const labels = switchLabels();
  assert.ok(labels.length >= 58, `expected at least 58 case labels, found ${labels.length}`);
  const missing = labels.filter((label) => !types.has(label));
  assert.deepEqual(missing, []);
  assert.ok(types.has("totally/unknown-event"));
});

test("reduceEvent output matches the stored golden models", () => {
  const { result } = run();
  if (process.env.UPDATE_GOLDEN === "1") {
    writeFileSync(FIXTURE, JSON.stringify(result, null, 1) + "\n");
    return;
  }
  const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as typeof result;
  assert.deepEqual(Object.keys(result), Object.keys(golden));
  for (const [name, entry] of Object.entries(result)) {
    const expected = golden[name]!;
    const at = entry.digests.findIndex((d, i) => d !== expected.digests[i]);
    assert.equal(at, -1, `scenario ${name}: model diverges after event index ${at}`);
    assert.equal(entry.digests.length, expected.digests.length);
    assert.deepEqual(entry.final, expected.final);
  }
});
