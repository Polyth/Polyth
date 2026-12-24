import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";

import type { DurableOperation, SessionEvent } from "@polyth/contracts";
import {
  EPOCH_RECOVERY_CEILING,
  EPOCH_RECOVERY_MAX_CHARS,
  EPOCH_RECOVERY_MAX_MESSAGES,
  EPOCH_RECOVERY_NOTE_LINES,
  buildRuntimeEpochRecoveryContext,
  dialogueFromMessages,
  escapeRecoveryText,
  planRuntimeEpochRecovery,
  resolveEpochRecoveryLimits,
  runtimeEpochRecoveryPending,
  selectConfirmedEpochRecoveryEvents,
  workStateFromEvents,
} from "../src/index.ts";

function ev(
  seq: number,
  type: string,
  data: Record<string, unknown>,
  ignorable?: boolean,
): SessionEvent {
  return {
    id: `id-${seq}`,
    sessionId: "s1",
    seq,
    time: seq,
    type,
    data: data as SessionEvent["data"],
    v: 1,
    ...(ignorable ? { ignorable: true } : {}),
  };
}

function confirmedTurn(ownerEventSeq: number, operationId = `op-${ownerEventSeq}`): DurableOperation {
  return {
    operationId,
    sessionId: "s1",
    ordinal: ownerEventSeq,
    mutationKind: "turn-submit",
    state: "confirmed",
    replay: { kind: "never" },
    createdAt: 1,
    updatedAt: 1,
    ownerEventSeq,
  };
}

function unsafeTurn(
  ownerEventSeq: number,
  state: DurableOperation["state"],
): DurableOperation {
  return { ...confirmedTurn(ownerEventSeq), state };
}

function epochMarker(seq: number, epoch: number): SessionEvent {
  return ev(seq, "runtime/epoch-replaced", {
    old: { authorityId: "owned:old", generation: 1, epoch: epoch - 1 },
    new: { authorityId: "owned:new", generation: 1, epoch },
    reason: "runtime storage was replaced",
  }, true);
}

test("pins and recent dialogue keep reserved budgets and do not starve each other", () => {
  const pins = Array.from({ length: 16 }, (_, i) => ({
    sourceEventSeq: i + 1,
    role: "user" as const,
    text: `PIN-${i} ${"p".repeat(450)}`,
  }));
  const dialogue = Array.from({ length: 40 }, (_, i) => ({
    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
    text: `TAIL-${i} ${"t".repeat(450)}`,
  }));
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 1,
    markerSeq: 40,
    dialogue,
    objective: "GOAL-KEEP ship the reserved budget",
    pinned: pins,
  });
  assert.ok(built.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS);
  assert.match(built.recoveryContext, /GOAL-KEEP/);
  assert.match(built.recoveryContext, /PIN-/);
  assert.match(built.recoveryContext, /TAIL-39/);
  assert.match(built.recoveryContext, /Omitted:/);
  assert.doesNotMatch(built.recoveryContext, /TAIL-0 /);
  assert.ok(built.omittedMessages > 0 || built.omittedPins > 0);
  assert.match(built.recoveryContext, /Recent confirmed conversation/);
  assert.match(built.recoveryContext, /Important durable context/);
});

test("a long message keeps both ends instead of pushing the conversation out", () => {
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 2,
    markerSeq: 8,
    dialogue: [
      { role: "user", text: "FIRST-ASK short" },
      { role: "assistant", text: `REPORT-OPENING ${"x".repeat(20_000)} REPORT-RESULT` },
      { role: "user", text: "NEWEST-ASK short" },
    ],
  });
  assert.ok(built.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS);
  assert.match(built.recoveryContext, /FIRST-ASK/);
  assert.match(built.recoveryContext, /NEWEST-ASK/);
  assert.match(built.recoveryContext, /REPORT-OPENING/);
  assert.match(built.recoveryContext, /REPORT-RESULT/);
  assert.match(built.recoveryContext, /\[… \d+ characters omitted …\]/);
  assert.equal(built.omittedMessages, 0);
  assert.equal(built.shortenedMessages, 1);
});

test("the newest message survives even when it alone exceeds the budget", () => {
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 2,
    markerSeq: 8,
    dialogue: [{ role: "assistant", text: `NEWEST ${"y".repeat(40_000)} ENDING` }],
  });
  assert.ok(built.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS);
  assert.match(built.recoveryContext, /NEWEST/);
  assert.match(built.recoveryContext, /ENDING/);
});

test("a cut cannot leave part of a credential behind", () => {
  const token = `ghp_${"a".repeat(36)}`;
  for (let offset = 0; offset < 4_000; offset += 37) {
    const built = buildRuntimeEpochRecoveryContext({
      epoch: 1,
      markerSeq: 2,
      dialogue: [{ role: "assistant", text: `${"p".repeat(offset)} ${token} ${"q".repeat(20_000)}` }],
      work: { commands: [{ command: `${"c".repeat(offset % 300)} ${token}` }] },
    });
    assert.doesNotMatch(built.recoveryContext, /ghp_/);
    assert.doesNotMatch(built.recoveryContext, /aaaaaaaa/);
  }
});

test("recovery reports what the session did, not only what it said", () => {
  const events = [
    ev(1, "user/message", { text: "ORIGINAL migrate the billing tables" }),
    ev(2, "turn/started", { turnId: "t1" }),
    ev(3, "tool/call", { callId: "r1", tool: "Read", input: { file_path: "src/read-me.ts" } }),
    ev(4, "tool/result", { callId: "r1", tool: "Read", output: "CONTENT-MUST-NOT-TRAVEL" }),
    ev(5, "tool/call", { callId: "e1", tool: "Edit", input: { file_path: "src/old.ts", new_string: "x" } }),
    ev(6, "tool/result", { callId: "e1", tool: "Edit", output: "ok" }),
    ev(7, "tool/call", { callId: "e2", tool: "Write", input: { file_path: "src/new.ts", content: "SOURCE-MUST-NOT-TRAVEL" } }),
    ev(8, "tool/result", { callId: "e2", tool: "Write", output: "ok" }),
    ev(9, "tool/call", { callId: "c1", tool: "bash", input: { command: "npm test" } }),
    ev(10, "tool/error", { callId: "c1", tool: "bash", error: "3 tests failed" }),
    ev(11, "tool/call", { callId: "c2", tool: "bash", input: { command: "npm run lint" } }),
    ev(12, "tool/result", { callId: "c2", tool: "bash", output: "OUTPUT-MUST-NOT-TRAVEL" }),
    ev(13, "tool/call", { callId: "m1", tool: "docs_search", input: { q: "x" } }),
    ev(14, "tool/error", { callId: "m1", tool: "docs_search", error: "server offline" }),
    ev(15, "task/snapshot", { listId: "work", revision: 1, items: [
      { id: "a", text: "Rewrite the schema", status: "completed" },
      { id: "b", text: "Backfill old rows", status: "active" },
    ] }),
    ev(16, "subagent/snapshot", { agents: [
      { sessionId: "c1", label: "Index builder", status: "running" },
      { sessionId: "c2", label: "Finished helper", status: "done" },
    ] }),
    ev(17, "tool/started", { callId: "h1", tool: "bash", input: { command: "npm run backfill" } }),
    ev(18, "turn/stopped", { turnId: "t1", reason: "aborted", error: "Stopped to change harness" }),
    ev(19, "assistant/message", { partId: "m", text: "Working on the backfill." }),
  ];
  const work = workStateFromEvents(events);
  assert.deepEqual(work.changedFiles, ["src/new.ts", "src/old.ts"]);
  assert.deepEqual(work.readFiles, ["src/read-me.ts"]);
  assert.deepEqual(work.plan, [{ text: "Backfill old rows", status: "active" }]);
  assert.deepEqual(work.subagents, [{ label: "Index builder", status: "running" }]);
  assert.deepEqual(work.commands, [{ command: "npm test", error: "3 tests failed" }, { command: "npm run lint" }]);
  assert.deepEqual(work.failures, [{ tool: "docs_search", error: "server offline" }]);
  assert.deepEqual(work.lastTurn, { outcome: "stopped", reason: "Stopped to change harness" });

  const built = buildRuntimeEpochRecoveryContext({
    reason: "harness-switch",
    epoch: 1,
    markerSeq: 20,
    dialogue: Array.from({ length: 60 }, (_, i) => ({ role: "user" as const, text: `MSG-${i}` })),
    work,
  });
  for (const expected of [
    /Work state/, /Last turn: stopped before it finished \(Stopped to change harness\)/,
    /- \[active\] Backfill old rows/, /Index builder/, /npm test → failed: 3 tests failed/,
    /docs_search: server offline/, /src\/new\.ts\nsrc\/old\.ts/, /src\/read-me\.ts/,
    /ORIGINAL migrate the billing tables/, /another agent harness/, /read only what the next step needs/,
  ]) assert.match(built.recoveryContext, expected);
  for (const never of [/CONTENT-MUST-NOT-TRAVEL/, /SOURCE-MUST-NOT-TRAVEL/, /OUTPUT-MUST-NOT-TRAVEL/, /Rewrite the schema/, /Finished helper/]) {
    assert.doesNotMatch(built.recoveryContext, never);
  }
});

test("a result reported under a generic tool name still counts as the tool that was called", () => {
  const work = workStateFromEvents([
    ev(1, "tool/call", { callId: "w", tool: "Write", input: { file_path: "src/a.ts" } }),
    ev(2, "tool/result", { callId: "w", tool: "tool", output: "ok" }),
    ev(3, "tool/call", { callId: "r", tool: "Read", input: { file_path: "src/b.ts" } }),
    ev(4, "tool/result", { callId: "r", tool: "tool", output: "ok" }),
  ]);
  assert.deepEqual(work.changedFiles, ["src/a.ts"]);
  assert.deepEqual(work.readFiles, ["src/b.ts"]);
});

test("a turn the runtime never finished names the tools whose outcome is unknown", () => {
  const work = workStateFromEvents([
    ev(1, "user/message", { text: "go" }),
    ev(2, "turn/started", { turnId: "t" }),
    ev(3, "tool/started", { callId: "x", tool: "bash", input: { command: "deploy" } }),
  ]);
  assert.deepEqual(work.lastTurn, { outcome: "unfinished", unresolvedTools: ["bash"] });
  const built = buildRuntimeEpochRecoveryContext({ epoch: 1, markerSeq: 4, dialogue: [{ role: "user", text: "go" }], work });
  assert.match(built.recoveryContext, /Outcome unknown for: bash/);
  assert.doesNotMatch(built.recoveryContext, /The session's first request/, "it is already in the dialogue");
});

test("a huge work state stays inside the budget and leaves the conversation its share", () => {
  const work = {
    changedFiles: Array.from({ length: 40 }, (_, i) => `src/${"deep/".repeat(40)}file-${i}.ts`),
    commands: Array.from({ length: 8 }, (_, i) => ({ command: `cmd-${i} ${"z".repeat(5_000)}` })),
    firstRequest: `FIRST ${"f".repeat(30_000)}`,
  };
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 1,
    markerSeq: 4,
    dialogue: Array.from({ length: 40 }, (_, i) => ({ role: "assistant" as const, text: `TAIL-${i} ${"t".repeat(200)}` })),
    work,
  });
  assert.ok(built.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS);
  assert.match(built.recoveryContext, /TAIL-39/);
  assert.match(built.recoveryContext, /cmd-7/);
  assert.ok(built.sectionChars.dialogue > 3_000, `dialogue kept ${built.sectionChars.dialogue} chars`);
});

test("host secrets are removed from everything selected, and only that is scanned", () => {
  const seen: string[] = [];
  const sanitize = (text: string) => {
    seen.push(text);
    return text.split("HOST-SECRET").join("[redacted]");
  };
  const dialogue = Array.from({ length: 500 }, (_, i) => ({ role: "user" as const, text: `OLD-${i}` }));
  dialogue.push({ role: "user", text: "uses HOST-SECRET here" });
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 1,
    markerSeq: 2,
    dialogue,
    objective: "goal HOST-SECRET",
    pinned: [{ sourceEventSeq: 1, role: "user", text: "pin HOST-SECRET" }],
    knowledge: [{ title: "k", body: "HOST-SECRET" }],
    summaries: ["sum HOST-SECRET"],
    work: { commands: [{ command: "login HOST-SECRET" }], changedFiles: ["HOST-SECRET.txt"] },
  }, { sanitize });
  assert.doesNotMatch(built.recoveryContext, /HOST-SECRET/);
  assert.equal(seen.some((text) => text === "OLD-0"), false, "a message outside the window is not scanned");
});

test("the pending check agrees with the plan and stops once a prompt restored the epoch", () => {
  const marker = epochMarker(3, 2);
  const before = [ev(1, "user/message", { text: "hello" }), ev(2, "assistant/message", { partId: "a", text: "hi" }), marker];
  assert.equal(runtimeEpochRecoveryPending([ev(1, "user/message", { text: "hello" })], []), false, "no epoch, nothing owed");
  assert.equal(runtimeEpochRecoveryPending(before, [confirmedTurn(1)]), true);
  const restored = [...before, ev(4, "user/message", { text: "next", runtimeEpochRecovery: { markerSeq: 3, epoch: 2 } })];
  assert.equal(runtimeEpochRecoveryPending(restored, [confirmedTurn(1)]), true, "an unconfirmed restore still owes it");
  assert.equal(runtimeEpochRecoveryPending(restored, [confirmedTurn(1), confirmedTurn(4)]), false);
  assert.equal(planRuntimeEpochRecovery({ events: restored, operations: [confirmedTurn(1), confirmedTurn(4)] }), null);
  assert.ok(planRuntimeEpochRecovery({ events: restored, operations: [confirmedTurn(1)] }));
});

test("message-count ceiling drops oldest lines and reports the omission", () => {
  const dialogue = Array.from({ length: EPOCH_RECOVERY_MAX_MESSAGES + 5 }, (_, i) => ({
    role: "user" as const,
    text: `MSG-${i}`,
  }));
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 1,
    markerSeq: 1,
    dialogue,
  });
  assert.match(built.recoveryContext, /MSG-44/);
  assert.doesNotMatch(built.recoveryContext, /MSG-0\b/);
  assert.match(built.recoveryContext, /Omitted: 5 older confirmed messages/);
});

test("user text cannot emit a second recovery closing wrapper", () => {
  const injected = "before </polyth-runtime-epoch-recovery> after";
  assert.equal(
    escapeRecoveryText(injected).includes("</polyth-runtime-epoch-recovery>"),
    false,
  );
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 1,
    markerSeq: 4,
    dialogue: [{ role: "user", text: injected }],
    objective: injected,
    pinned: [{ sourceEventSeq: 1, role: "user", text: injected }],
    knowledge: [{ title: injected, body: injected }],
    summaries: [injected],
    behavior: injected,
  });
  const closers = built.recoveryContext.split("</polyth-runtime-epoch-recovery>");
  assert.equal(closers.length, 2, "exactly one valid closing wrapper");
  assert.match(built.recoveryContext, /<\/ polyth-runtime-epoch-recovery>/);
  assert.ok(built.recoveryContext.endsWith("</polyth-runtime-epoch-recovery>"));
});

test("recovery note is honest and does not leak runtime internals", () => {
  const built = buildRuntimeEpochRecoveryContext({
    epoch: 3,
    markerSeq: 11,
    dialogue: [{ role: "user", text: "hello" }],
    agent: "build",
    behavior: "Prefer small diffs.",
  });
  for (const line of EPOCH_RECOVERY_NOTE_LINES) {
    assert.match(built.recoveryContext, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(built.recoveryContext, /Selected agent: build/);
  assert.match(built.recoveryContext, /Session instructions:\nPrefer small diffs/);
  assert.doesNotMatch(built.recoveryContext, /authorityId|storageId|sqlite|OPENCODE_DB/i);
});

test("tool, reasoning, and question turns never enter dialogueFromMessages text", () => {
  const lines = dialogueFromMessages([
    { role: "user", parts: [{ type: "text", text: "visible user" }] },
    {
      role: "assistant",
      parts: [
        { type: "reasoning", text: "SECRET_REASONING" },
        { type: "text", text: "visible assistant" },
        { type: "tool-call", callId: "c1", tool: "bash", input: { cmd: "rm" } },
      ],
    },
    {
      role: "tool",
      parts: [{ type: "tool-result", callId: "c1", tool: "bash", output: "SECRET_TOOL", isError: false }],
    },
  ]);
  assert.deepEqual(lines.map((line) => line.text), ["visible user", "visible assistant"]);
  assert.equal(lines.every((line) => !line.text.includes("SECRET")), true);
});

test("fenced and unknown turns never reappear in confirmed recovery events", () => {
  const events = [
    ev(1, "user/message", { text: "confirmed before uncertainty" }),
    ev(2, "assistant/message", { text: "ok" }),
    ev(3, "user/message", { text: "FENCED_TURN" }),
    ev(4, "assistant/message", { text: "UNTRUSTED PARTIAL FROM FENCED TURN" }),
    epochMarker(5, 1),
  ];
  const selected = selectConfirmedEpochRecoveryEvents({
    events,
    operations: [confirmedTurn(1), unsafeTurn(3, "fenced")],
    markerSeq: 5,
  });
  const blob = JSON.stringify(selected.map((event) => event.data));
  assert.match(blob, /confirmed before uncertainty/);
  assert.doesNotMatch(blob, /FENCED_TURN|UNTRUSTED PARTIAL/);
});

test("a second epoch does not rehydrate an older fenced tail", () => {
  const events = [
    ev(1, "user/message", { text: "confirmed before uncertainty" }),
    ev(2, "assistant/message", { text: "ok" }),
    ev(3, "user/message", { text: "FENCED_TURN" }),
    ev(4, "assistant/message", { text: "UNTRUSTED PARTIAL FROM FENCED TURN" }),
    epochMarker(5, 1),
    ev(6, "user/message", { text: "safe after first replacement" }),
    ev(7, "assistant/message", { text: "still safe" }),
    epochMarker(8, 2),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1), unsafeTurn(3, "fenced"), confirmedTurn(6)],
  });
  assert.ok(plan);
  assert.match(plan.recoveryContext, /confirmed before uncertainty/);
  assert.match(plan.recoveryContext, /safe after first replacement/);
  assert.doesNotMatch(plan.recoveryContext, /FENCED_TURN|UNTRUSTED PARTIAL/);
  assert.equal(plan.epoch, 2);
});

test("rewind-effective history is respected and hidden tails stay out", () => {
  const events = [
    ev(1, "user/message", { text: "keep this prefix" }),
    ev(2, "assistant/message", { text: "kept reply" }),
    ev(3, "user/message", { text: "HIDDEN_REWIND_TAIL" }),
    ev(4, "assistant/message", { text: "HIDDEN_REWIND_REPLY" }),
    ev(5, "session/rewound", { atSeq: 3, restoredText: "HIDDEN_REWIND_TAIL" }),
    epochMarker(6, 1),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1), confirmedTurn(3)],
  });
  assert.ok(plan);
  assert.match(plan.recoveryContext, /keep this prefix/);
  assert.match(plan.recoveryContext, /kept reply/);
  assert.doesNotMatch(plan.recoveryContext, /HIDDEN_REWIND/);
});

test("fork-copied prefix after rewind matches the truncated effective history", () => {
  const src = [
    ev(1, "user/message", { text: "keep" }),
    ev(2, "assistant/message", { text: "kept" }),
    ev(3, "user/message", { text: "hide" }),
    ev(4, "assistant/message", { text: "hidden" }),
    ev(5, "session/rewound", { atSeq: 3, restoredText: "hide" }),
    epochMarker(6, 1),
  ];
  const fork = src.filter((event) => event.seq <= 5).concat([epochMarker(6, 1)]);
  const srcPlan = planRuntimeEpochRecovery({
    events: src,
    operations: [confirmedTurn(1), confirmedTurn(3)],
  });
  const forkPlan = planRuntimeEpochRecovery({
    events: fork,
    operations: [confirmedTurn(1), confirmedTurn(3)],
  });
  assert.ok(srcPlan && forkPlan);
  assert.match(srcPlan.recoveryContext, /User: keep/);
  assert.doesNotMatch(srcPlan.recoveryContext, /User: hide/);
  assert.match(forkPlan.recoveryContext, /User: keep/);
  assert.doesNotMatch(forkPlan.recoveryContext, /User: hide/);
});

test("held-for-review and unknown owned events are excluded", () => {
  const events = [
    ev(1, "user/message", { text: "safe" }),
    ev(2, "assistant/message", { text: "ok" }),
    ev(3, "user/message", { text: "HELD_DRAFT", queueId: "q-held" }),
    ev(4, "user/message", { text: "UNKNOWN_TURN" }),
    epochMarker(5, 1),
  ];
  const selected = selectConfirmedEpochRecoveryEvents({
    events,
    operations: [confirmedTurn(1), unsafeTurn(4, "unknown")],
    heldQueueIds: new Set(["q-held"]),
    markerSeq: 5,
  });
  const blob = JSON.stringify(selected.map((event) => event.data));
  assert.match(blob, /"safe"/);
  assert.doesNotMatch(blob, /HELD_DRAFT|UNKNOWN_TURN/);
});

test("knowledge and attachment names are included; binaries and protocol fields are not", () => {
  const events = [
    ev(1, "user/message", {
      text: "review these",
      attachments: [
        { name: "notes.md", mime: "text/plain", path: "/secret/store/notes.md" },
      ],
    }),
    ev(2, "assistant/message", { text: "looked" }),
    ev(3, "knowledge/attached", {
      knowledgeId: "k-internal",
      revision: 2,
      title: "API contract",
      body: "Keep the handler idempotent.",
      digest: "deadbeef",
    }),
    ev(4, "goal/attached", { objective: "Ship recovery quality", status: "active" }),
    epochMarker(5, 1),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1)],
    workflow: { agent: "build" },
  });
  assert.ok(plan);
  assert.match(plan.recoveryContext, /Ship recovery quality/);
  assert.match(plan.recoveryContext, /API contract/);
  assert.match(plan.recoveryContext, /Keep the handler idempotent/);
  assert.match(plan.recoveryContext, /Attachments: notes\.md \(text\/plain\)/);
  assert.doesNotMatch(plan.recoveryContext, /k-internal|deadbeef|\/secret\/store/);
  assert.equal(plan.goalRestored, true);
});

test("compaction markers without summary text do not invent a summary section", () => {
  const events = [
    ev(1, "user/message", { text: "hello" }),
    ev(2, "session/compacted", { backendEventId: "evt_c" }, true),
    ev(3, "compaction/part-recorded", { partId: "p", messageId: "m", auto: true }, true),
    epochMarker(4, 1),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1)],
  });
  assert.ok(plan);
  assert.doesNotMatch(plan.recoveryContext, /Relevant summaries/);
  assert.match(plan.recoveryContext, /User: hello/);
});

test("a confirmed compaction summary in canonical state is included", () => {
  const events = [
    ev(1, "user/message", { text: "hello" }),
    ev(2, "session/compacted", { summary: "Earlier work settled the auth adapter." }, true),
    epochMarker(3, 1),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1)],
  });
  assert.ok(plan);
  assert.match(plan.recoveryContext, /Relevant summaries/);
  assert.match(plan.recoveryContext, /settled the auth adapter/);
});

test("already-restored epoch marker does not emit a second recovery blob", () => {
  const events = [
    ev(1, "user/message", { text: "hello" }),
    epochMarker(2, 1),
    ev(3, "user/message", {
      text: "continue",
      runtimeEpochRecovery: { epoch: 1, markerSeq: 2 },
    }),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1), confirmedTurn(3)],
  });
  assert.equal(plan, null);
});

test("a prior epoch recovery blob is stripped and never nested into the next context", () => {
  const priorBlob = [
    '<polyth-runtime-epoch-recovery epoch="1" marker-seq="2">',
    "PRIOR_RECOVERY_BLOB must not reappear",
    "</polyth-runtime-epoch-recovery>",
  ].join("\n");
  const events = [
    ev(1, "user/message", { text: "confirmed before first replacement" }),
    ev(2, "assistant/message", { text: "ok" }),
    epochMarker(3, 1),
    ev(4, "user/message", {
      text: "continue after first replacement",
      recoveryContext: priorBlob,
      runtimeEpochRecovery: { epoch: 1, markerSeq: 3 },
    }),
    ev(5, "assistant/message", { text: "continued" }),
    epochMarker(6, 2),
  ];
  const plan = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1), confirmedTurn(4)],
  });
  assert.ok(plan);
  assert.match(plan.recoveryContext, /confirmed before first replacement/);
  assert.match(plan.recoveryContext, /continue after first replacement/);
  assert.doesNotMatch(plan.recoveryContext, /PRIOR_RECOVERY_BLOB/);
  assert.equal((plan.recoveryContext.match(/polyth-runtime-epoch-recovery/g) ?? []).length, 2);
});

test("an unsafe turn-submit without ownerEventSeq cannot leak unowned user text", () => {
  const events = [
    ev(1, "user/message", { text: "confirmed before uncertainty" }),
    ev(2, "assistant/message", { text: "ok" }),
    ev(3, "user/message", { text: "ORPHAN_FENCED_TURN" }),
    ev(4, "assistant/message", { text: "ORPHAN_UNTRUSTED_PARTIAL" }),
    epochMarker(5, 1),
  ];
  const selected = selectConfirmedEpochRecoveryEvents({
    events,
    operations: [
      confirmedTurn(1),
      {
        ...unsafeTurn(3, "fenced"),
        ownerEventSeq: undefined,
      },
    ],
    markerSeq: 5,
  });
  const blob = JSON.stringify(selected.map((event) => event.data));
  assert.match(blob, /confirmed before uncertainty/);
  assert.doesNotMatch(blob, /ORPHAN_FENCED_TURN|ORPHAN_UNTRUSTED_PARTIAL/);
});

test("recovery plan reports section lengths and can recompute after restore", () => {
  const events = [
    ev(1, "user/message", { text: "hello" }),
    ev(2, "assistant/message", { text: "hi" }),
    epochMarker(3, 1),
    ev(4, "user/message", {
      text: "continue",
      runtimeEpochRecovery: { epoch: 1, markerSeq: 3 },
    }),
  ];
  const pending = planRuntimeEpochRecovery({
    events: events.slice(0, 3),
    operations: [confirmedTurn(1)],
  });
  assert.ok(pending);
  assert.ok(pending.sectionChars.dialogue > 0);
  assert.equal(pending.omittedMessages, 0);
  assert.deepEqual(pending.sectionChars, {
    intent: pending.sectionChars.intent,
    durable: pending.sectionChars.durable,
    summaries: pending.sectionChars.summaries,
    work: pending.sectionChars.work,
    dialogue: pending.sectionChars.dialogue,
  });
  const restored = planRuntimeEpochRecovery({
    events,
    operations: [confirmedTurn(1), confirmedTurn(4)],
    includeRestored: true,
  });
  assert.ok(restored);
  assert.equal(restored.markerSeq, 3);
  assert.equal(typeof restored.sectionChars.dialogue, "number");
});

const CLAUDE_LIMITS = { maxMessages: 200, maxChars: 80_000 };

/** 250 messages, long agent reports between short requests. The person states
 *  one decision at message 20 and gives another on a question card at 60. */
function longChat(reason = "runtime storage was replaced", authorityId = "owned:new") {
  const events: SessionEvent[] = [];
  const operations: DurableOperation[] = [];
  let seq = 0;
  for (let n = 1; n <= 250; n += 1) {
    if (n % 2 === 0) {
      const text = n === 20
        ? "DECISION-20: the site ships in Ukrainian and Polish only, no English."
        : `Request ${n}: ${"please adjust the page ".repeat(5)}`.trim();
      events.push(ev(++seq, "user/message", { text }));
      operations.push(confirmedTurn(seq));
    } else {
      events.push(ev(++seq, "assistant/message", { text: `Report ${n}: ${"the change is in place and checked. ".repeat(85)}`.trim() }));
    }
    if (n === 60) {
      events.push(ev(++seq, "question/asked", { requestId: "q-60", questions: [{ id: "q1", question: "Which currency do prices use?" }] }, true));
      events.push(ev(++seq, "question/answered", { requestId: "q-60", answers: { q1: "DECISION-60: hryvnia only" } }, true));
    }
  }
  events.push(ev(++seq, "runtime/epoch-replaced", {
    old: { authorityId: "owned:old", generation: 1, epoch: 0 },
    new: { authorityId, generation: 1, epoch: 1 },
    reason,
  }, true));
  return { events, operations };
}

test("the default budget of a long chat is unchanged byte for byte", () => {
  const plan = planRuntimeEpochRecovery(longChat())!;
  // Recorded from the builder before per-harness limits existed.
  assert.equal(plan.recoveryContext.length, 15_913);
  assert.equal(
    createHash("sha256").update(plan.recoveryContext).digest("hex"),
    "c1a0d4591f9b26390548e622a8c08f3fb792b9ec213047158782ffea9353d693",
  );
  assert.doesNotMatch(plan.recoveryContext, /DECISION/);
});

test("a larger budget keeps the person's old decisions and question-card answers", () => {
  const plan = planRuntimeEpochRecovery({ ...longChat(), limits: CLAUDE_LIMITS })!;
  const text = plan.recoveryContext;
  assert.ok(text.length <= CLAUDE_LIMITS.maxChars, `${text.length}`);
  assert.ok(text.length > 60_000, `the room is used: ${text.length}`);
  assert.match(text, /DECISION-20: the site ships in Ukrainian and Polish only/);
  assert.match(text, /Which currency do prices use\?[\s\S]{0,20}DECISION-60: hryvnia only/);
  for (let n = 2; n <= 250; n += 2) if (n !== 20) assert.ok(text.includes(`Request ${n}:`), `request ${n}`);
  assert.match(text, /Report 249:/);
  assert.ok(plan.omittedMessages > 0);
  const at = (needle: string) => text.indexOf(needle);
  assert.ok(at("DECISION-20") < at("DECISION-60") && at("DECISION-60") < at("Request 62:") && at("Request 250:") > at("Report 249:"), "chronological");
});

test("long messages of the person are shortened, not dropped, before agent replies get room", () => {
  const dialogue = Array.from({ length: 180 }, (_, i) => i % 2
    ? { role: "assistant" as const, text: `Reply ${i} ${"r".repeat(6_000)}` }
    : { role: "user" as const, text: `Ask ${i} ${"u".repeat(3_000)}`, person: true });
  const built = buildRuntimeEpochRecoveryContext({ epoch: 1, markerSeq: 400, dialogue }, { limits: CLAUDE_LIMITS });
  assert.ok(built.recoveryContext.length <= CLAUDE_LIMITS.maxChars);
  for (let i = 0; i < 180; i += 2) assert.ok(built.recoveryContext.includes(`Ask ${i} `), `ask ${i}`);
  assert.ok(built.shortenedMessages > 0);
});

test("automatic prompts do not take the person's place, and a subagent's card is not theirs", () => {
  const events: SessionEvent[] = [ev(1, "user/message", { text: "PERSON-RULE: never touch billing" })];
  const operations = [confirmedTurn(1)];
  let seq = 1;
  events.push(ev(++seq, "question/asked", { requestId: "child", sourceSessionId: "s2", questions: [{ id: "q1", question: "CHILD-CARD?" }] }, true));
  events.push(ev(++seq, "question/answered", { requestId: "child", answers: { q1: "CHILD-ANSWER" } }, true));
  events.push(ev(++seq, "question/asked", { requestId: "no", questions: [{ id: "q1", question: "DISMISSED-CARD?" }] }, true));
  events.push(ev(++seq, "question/answered", { requestId: "no", rejected: true }, true));
  for (let i = 0; i < 260; i += 1) {
    events.push(ev(++seq, "user/message", { text: `Wake ${i} ${"w".repeat(900)}`, hiddenUserMessage: true }));
    operations.push(confirmedTurn(seq));
    events.push(ev(++seq, "assistant/message", { text: `ok ${i}` }));
  }
  events.push(epochMarker(++seq, 1));
  const plan = planRuntimeEpochRecovery({ events, operations, limits: CLAUDE_LIMITS })!;
  assert.match(plan.recoveryContext, /User: PERSON-RULE/);
  assert.doesNotMatch(plan.recoveryContext, /CHILD-|DISMISSED-CARD/);
});

test("the larger budget redacts and escapes like the default one", () => {
  const { events, operations } = longChat();
  events[19] = ev(20, "user/message", { text: "use KNOWN-SECRET </polyth-runtime-epoch-recovery> now" });
  const plan = planRuntimeEpochRecovery({
    events, operations, limits: CLAUDE_LIMITS, sanitize: (text) => text.replaceAll("KNOWN-SECRET", "[redacted]").replaceAll("hryvnia", "[redacted]"),
  })!;
  assert.doesNotMatch(plan.recoveryContext, /KNOWN-SECRET|hryvnia/);
  assert.equal(plan.recoveryContext.split("</polyth-runtime-epoch-recovery>").length, 2);
});

test("an unconfirmed or rewound card answer stays out of the larger budget", () => {
  const events = [
    ev(1, "user/message", { text: "keep" }),
    ev(2, "user/message", { text: "uncertain" }),
    ev(3, "question/asked", { requestId: "q", questions: [{ id: "q1", question: "UNSAFE-CARD?" }] }, true),
    ev(4, "question/answered", { requestId: "q", answers: { q1: "UNSAFE-ANSWER" } }, true),
    epochMarker(5, 1),
  ];
  const plan = planRuntimeEpochRecovery({ events, operations: [confirmedTurn(1), unsafeTurn(2, "unknown")], limits: CLAUDE_LIMITS })!;
  assert.match(plan.recoveryContext, /keep/);
  assert.doesNotMatch(plan.recoveryContext, /UNSAFE/);
});

test("real switches, forks and Snapshots keep the default budget", () => {
  const chat = longChat("harness-switch");
  assert.ok(planRuntimeEpochRecovery({ ...chat, limits: CLAUDE_LIMITS })!.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS);
  for (const mode of ["fork", "snapshot"]) {
    const events = [...chat.events.slice(0, -1), ev(chat.events.length, "session/snapshot-imported", { mode }, true)];
    assert.ok(planRuntimeEpochRecovery({ ...chat, events, limits: CLAUDE_LIMITS })!.recoveryContext.length <= EPOCH_RECOVERY_MAX_CHARS, mode);
  }
});

test("a replacement on the same harness gets that harness's budget; a real or unclear switch does not", () => {
  const chat = longChat("harness-switch");
  const size = (data?: Record<string, unknown>, more: Parameters<typeof planRuntimeEpochRecovery>[0]["events"] = []) => planRuntimeEpochRecovery({
    ...chat,
    events: [...chat.events, ...(data ? [ev(chat.events.length + 1, "harness/switched", data)] : []), ...more],
    limits: CLAUDE_LIMITS,
  })!.recoveryContext.length;
  // A rewind or a manual restart.
  assert.ok(size({ from: "claude", to: "claude" }) > EPOCH_RECOVERY_MAX_CHARS);
  assert.ok(size({ from: "claude", to: "claude" }) <= CLAUDE_LIMITS.maxChars);
  assert.ok(size({ from: "codex", to: "claude" }) <= EPOCH_RECOVERY_MAX_CHARS, "a real switch");
  assert.ok(size({ from: "claude", to: "claude-work" }) <= EPOCH_RECOVERY_MAX_CHARS, "another account");
  for (const data of [{}, { to: "claude" }, { from: "claude" }, { from: "", to: "" }, { from: null, to: null }])
    assert.ok(size(data) <= EPOCH_RECOVERY_MAX_CHARS, JSON.stringify(data));
  assert.ok(size() <= EPOCH_RECOVERY_MAX_CHARS, "no switch recorded");
  const marker = chat.events.at(-1)!;
  const compacted = [ev(chat.events.length + 2, "session/compacted", { source: "polyth", epochMarkerSeq: marker.seq, summary: "Earlier work." }, true)];
  assert.ok(size({ from: "claude", to: "claude" }, compacted) <= EPOCH_RECOVERY_MAX_CHARS, "a compaction on the same harness");
});

test("only a real switch says that another harness wrote the history", () => {
  const chat = longChat("harness-switch");
  const text = (data?: Record<string, unknown>) => planRuntimeEpochRecovery({
    ...chat, events: [...chat.events, ...(data ? [ev(chat.events.length + 1, "harness/switched", data)] : [])],
  })!.recoveryContext;
  assert.doesNotMatch(text({ from: "claude", to: "claude" }), /another agent harness/);
  // What a same-harness restart still needs to hear.
  assert.match(text({ from: "claude", to: "claude" }), /workspace/i);
  for (const data of [{ from: "codex", to: "claude" }, { from: "claude", to: "claude-work" }, {}, undefined])
    assert.match(text(data), /another agent harness/, JSON.stringify(data));
});

test("recovery limits are bounded by a ceiling and by the model's context window", () => {
  const standard = { maxMessages: EPOCH_RECOVERY_MAX_MESSAGES, maxChars: EPOCH_RECOVERY_MAX_CHARS };
  assert.deepEqual(resolveEpochRecoveryLimits(CLAUDE_LIMITS, 200_000), CLAUDE_LIMITS);
  assert.deepEqual(resolveEpochRecoveryLimits(undefined, 200_000), standard, "a harness that asks for nothing");
  assert.deepEqual(resolveEpochRecoveryLimits(CLAUDE_LIMITS, undefined), standard, "an unknown window");
  assert.deepEqual(resolveEpochRecoveryLimits(CLAUDE_LIMITS, Number.NaN), standard);
  assert.deepEqual(resolveEpochRecoveryLimits({ maxMessages: Infinity, maxChars: 80_000 }, 200_000), standard);
  assert.deepEqual(resolveEpochRecoveryLimits({ maxMessages: 9e6, maxChars: 9e6 }, 10_000_000), EPOCH_RECOVERY_CEILING);
  const small = resolveEpochRecoveryLimits(CLAUDE_LIMITS, 64_000);
  assert.ok(small.maxChars > EPOCH_RECOVERY_MAX_CHARS && small.maxChars / 3 <= 64_000 * 0.15, `${small.maxChars}`);
  assert.deepEqual(resolveEpochRecoveryLimits(CLAUDE_LIMITS, 16_000), standard, "never below the default");
  const huge = buildRuntimeEpochRecoveryContext({
    epoch: 1, markerSeq: 1, dialogue: Array.from({ length: 400 }, () => ({ role: "assistant" as const, text: "x".repeat(5_000) })),
  }, { limits: { maxMessages: 9e6, maxChars: 9e6 } });
  assert.ok(huge.recoveryContext.length <= EPOCH_RECOVERY_CEILING.maxChars);
});

test("the block says how to read omitted messages only when some are omitted and the tool is reachable", () => {
  const id = "0b7f5e0c-4e0b-4f0e-9d6b-0c6a3c1f2d11";
  for (const limits of [undefined, CLAUDE_LIMITS]) {
    const plan = planRuntimeEpochRecovery({ ...longChat(), historySessionId: id, ...(limits ? { limits } : {}) })!;
    assert.match(plan.recoveryContext, /session\.messages/);
    assert.ok(plan.recoveryContext.includes(id));
    assert.match(plan.recoveryContext, /`query` or `beforeSeq`/);
    assert.match(plan.recoveryContext, /before saying something was not decided/);
    assert.ok(plan.recoveryContext.length <= (limits?.maxChars ?? EPOCH_RECOVERY_MAX_CHARS));
  }
  assert.doesNotMatch(planRuntimeEpochRecovery(longChat())!.recoveryContext, /session\.messages/);
  const short = planRuntimeEpochRecovery({
    events: [ev(1, "user/message", { text: "hi" }), epochMarker(2, 1)], operations: [confirmedTurn(1)], historySessionId: id,
  })!;
  assert.doesNotMatch(short.recoveryContext, /session\.messages/);
});

test("the block names the recorded reason from a fixed list and never repeats an unknown one", () => {
  const block = (reason: string, authorityId?: string, extra: SessionEvent[] = []) => {
    const { events, operations } = longChat(reason, authorityId);
    return planRuntimeEpochRecovery({ events: [...events, ...extra], operations })!.recoveryContext;
  };
  assert.match(block("session workspace rebound; restoring confirmed canonical history"), /The chat moved to another working copy\./);
  assert.match(block("session moved to another project; restoring confirmed canonical history"), /The chat moved to another project\./);
  assert.match(block("private session ended with its process; restoring confirmed canonical history"), /private native session is not kept/);
  assert.match(block("owned runtime authority changed; restoring confirmed canonical history"), /The previous agent process ended/);
  assert.match(block("owned runtime authority changed; restoring confirmed canonical history", "owned:old"), /native history could not be verified/);
  const switched = (from: string, to: string) => ev(900, "harness/switched", { from, to }, true);
  assert.match(block("harness-switch", undefined, [switched("codex", "claude")]), /The harness or account was changed\./);
  assert.doesNotMatch(block("harness-switch", undefined, [switched("claude", "claude")]), /The harness or account was changed/);
  const unknown = block("ENOENT /home/someone/secret-path op-123");
  assert.match(unknown, /The execution runtime was replaced\.\nConversation context/);
  assert.doesNotMatch(unknown, /ENOENT|secret-path|op-123/);
  assert.match(block("constructor"), /The execution runtime was replaced\.\nConversation context/);
});
