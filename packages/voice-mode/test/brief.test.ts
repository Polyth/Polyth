// The spoken brief: facts only from session events, sentences only from
// templates, verbatim parts unchanged, no tool output, secrets never detailed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEvent } from "@polyth/contracts";
import {
  BRIEF_ANSWER_CHARS,
  BRIEF_MESSAGE_CHARS,
  answerOpening,
  briefSentences,
  buildBrief,
  cutWords,
  describeStep,
} from "../src/brief.ts";
import { briefPhrases } from "../src/briefPhrases.ts";

const START = 1_000_000;
const NOW = START + 3 * 60_000 + 59_000;

const ev = (seq: number, type: string, data: Record<string, unknown>, time = START): SessionEvent =>
  ({ id: `e${seq}`, sessionId: "s1", seq, type, data, time, v: 1 }) as unknown as SessionEvent;

const answer = "## Done\nThe clock test is **fixed** in [clock.ts](/repo/clock.ts).\n```ts\nconst CODE_BODY = 1;\n```\n| a | b |\n|---|---|\nAll tests pass.";

const idle: SessionEvent[] = [
  ev(1, "user/message", { text: "Fix the clock test" }),
  ev(2, "turn/started", { turnId: "t1" }),
  ev(3, "tool/call", { callId: "c1", tool: "Read", status: "running", input: { file_path: "/repo/src/clock.ts" } }),
  ev(4, "tool/result", { callId: "c1", tool: "Read", output: "OUTPUT_BODY" }),
  ev(5, "assistant/chunk", { partId: "p1", text: "## Do" }),
  ev(6, "assistant/message", { partId: "p1", text: answer }),
  ev(7, "turn/stopped", { reason: "completed" }),
];

const working: SessionEvent[] = [
  ...idle,
  ev(8, "user/message", { text: "<polyth-voice>be brief</polyth-voice> Now run $& the tests" }),
  ev(9, "user/message", { text: "resume", autoResume: true }),
  ev(10, "turn/started", { turnId: "t2" }),
  ev(11, "assistant/message", { partId: "p2", text: "Running them now." }),
  ev(12, "tool/call", { callId: "c2", tool: "Edit", status: "running", input: { file_path: "/repo/src/clock.ts", new_string: "FILE_BODY" } }),
  ev(13, "tool/result", { callId: "c2", tool: "Edit", output: "OUTPUT_BODY" }),
  ev(14, "tool/call", { callId: "c3", tool: "Bash", status: "running", input: { command: "API_TOKEN=abc123 npm test" } }),
  ev(15, "tool/error", { callId: "c3", tool: "Bash", error: "ERROR_OUTPUT" }),
  ev(16, "tool/call", { callId: "c4", tool: "Bash", status: "pending", input: {} }),
  ev(17, "tool/started", { callId: "c4", tool: "Bash", input: { command: "node --test test/clock.test.ts" } }),
];

const permission = ev(18, "permission/requested", {
  requestId: "r1",
  permission: "bash",
  patterns: ["rm -rf build"],
  preview: { title: "bash", lines: ["rm -rf build", "cwd: /repo"] },
});

test("an idle session is briefed with its request and the opening of its answer", () => {
  const brief = buildBrief(idle, { now: NOW });
  assert.deepEqual(brief, {
    state: "idle",
    asOf: NOW,
    message: "Fix the clock test",
    finished: [{ kind: "read", argument: "/repo/src/clock.ts", target: "clock.ts", outcome: "ok" }],
    stepCount: 1,
    failedCount: 0,
    answer: { text: "Done. The clock test is fixed in clock.ts. All tests pass.", earlier: false },
    otherRequests: 0,
  });
});

test("a working session has its start, the step in progress, finished steps and a failure", () => {
  const brief = buildBrief(working, { now: NOW });
  assert.equal(brief.state, "working");
  assert.equal(brief.turnStartedAt, START);
  assert.equal(brief.message, "Now run $& the tests");
  assert.deepEqual(brief.current, { kind: "test", argument: "node --test test/clock.test.ts", outcome: "running" });
  assert.deepEqual(brief.finished.map((step) => [step.kind, step.outcome]), [["edit", "ok"], ["test", "failed"]]);
  assert.equal(brief.stepCount, 2);
  assert.equal(brief.failedCount, 1);
  assert.equal(brief.answer?.earlier, true, "commentary of the running turn is not a finished answer");
  assert.doesNotMatch(JSON.stringify(brief), /OUTPUT_BODY|ERROR_OUTPUT|FILE_BODY|CODE_BODY|abc123|Running them/);
});

test("sentences come in a fixed order with verbatim parts, in English and Ukrainian", () => {
  const brief = buildBrief(working, { now: NOW });
  assert.deepEqual(briefSentences(brief, briefPhrases("en")), [
    "I'm working. Time so far: 3 minutes.",
    "Running the tests.",
    "The last request: Now run $& the tests.",
    "Before that request, my answer began: Done. The clock test is fixed in clock.ts. All tests pass.",
  ]);
  assert.deepEqual(briefSentences(brief, briefPhrases("uk")), [
    "Я працюю. Минуло часу: 3 хвилини.",
    "Запускаю тести.",
    "Останнє прохання: Now run $& the tests.",
    "До цього прохання моя відповідь починалася так: Done. The clock test is fixed in clock.ts. All tests pass.",
  ]);
  const early = briefSentences({ ...brief, asOf: START + 59_000 }, briefPhrases("en"));
  assert.equal(early[0], "I'm working. Time so far: under a minute.");
  const everything = JSON.stringify([...briefSentences(brief, briefPhrases("en")), ...briefSentences(buildBrief(idle, { now: NOW }), briefPhrases("en"))]);
  assert.doesNotMatch(everything, /OUTPUT_BODY|ERROR_OUTPUT|FILE_BODY|CODE_BODY|abc123/);
});

test("a pending permission is said in the card's own words, and its waiting step is not in progress", () => {
  const brief = buildBrief([...working, permission, ev(19, "question/asked", {
    requestId: "r2",
    questions: [{ question: "Which branch?", options: ["main", { label: "devel", value: "d" }] }],
  })], { now: NOW });
  assert.equal(brief.state, "needs-input");
  assert.deepEqual(brief.request, { kind: "permission", lines: ["rm -rf build", "cwd: /repo"] });
  assert.equal(brief.otherRequests, 1);
  const sentences = briefSentences(brief, briefPhrases("en"));
  assert.equal(sentences[0], "I'm waiting for you. Time since the work started: 3 minutes.");
  assert.ok(!sentences.includes("Running the tests."));
  assert.deepEqual(sentences.slice(-3), [
    "I need your permission: rm -rf build.",
    "cwd: /repo.",
    "Other requests waiting: 1.",
  ]);

  const answered = buildBrief([...working, permission, ev(19, "permission/resolved", { requestId: "r1", reply: "once" }), ev(20, "question/asked", {
    requestId: "r2",
    questions: [{ question: "Which branch?", options: ["main", { label: "devel", value: "d" }] }],
  })], { now: NOW });
  assert.deepEqual(briefSentences(answered, briefPhrases("uk")).slice(-2), [
    "У мене є запитання до вас: Which branch?",
    "Варіанти: main; devel.",
  ]);
  const closed = buildBrief([...working, permission, ev(19, "permission/expired", { requestId: "r1" })], { now: NOW });
  assert.equal(closed.state, "working");
  assert.equal(closed.request, undefined);
});

test("a credential or secret request is only named", () => {
  const secrets: SessionEvent[] = [
    ev(18, "secret/requested", { requestId: "r1", handle: "DEPLOY_HANDLE", label: "Deploy label", purpose: "Deploy purpose" }),
    ev(18, "permission/requested", {
      requestId: "r1",
      permission: "package-tool",
      patterns: ["secure-safe.credential-vault-run"],
      tool: "polyth_credential_vault_run",
      preview: { title: "package-tool via polyth_credential_vault_run", lines: ["command: deploy $POLYTH_SAFE_DEPLOY_HANDLE"] },
    }),
    ev(18, "permission/requested", { requestId: "r1", permission: "bash", patterns: ["echo $POLYTH_SAFE_DEPLOY_HANDLE"] }),
    ev(18, "question/asked", { requestId: "r1", questions: [{ prompt: "Deploy label", metadata: { secureSafe: true } }] }),
  ];
  for (const secret of secrets) {
    const brief = buildBrief([...working, secret], { now: NOW });
    assert.deepEqual(brief.request, { kind: "secret" }, secret.type);
    const sentences = briefSentences(brief, briefPhrases("en"));
    assert.equal(sentences.at(-1), "A credential request needs you on screen.");
    assert.doesNotMatch(JSON.stringify([brief, sentences]), /DEPLOY|Deploy/);
  }
  assert.deepEqual(describeStep("mcp__polyth-agent-tools__polyth_credential_vault_run", { command: "x", purpose: "Deploy" }),
    { kind: "tool", argument: "" });
  const edit = buildBrief([ev(1, "permission/requested", { requestId: "p", permission: "edit", patterns: ["packages/secure-safe/src/a.ts"] })], { now: NOW });
  assert.equal(edit.request?.kind, "permission", "a path of the Vault package is not a credential request");
});

test("a session with no turn yet says only that it is idle", () => {
  const brief = buildBrief([], { now: NOW });
  assert.deepEqual(brief, { state: "idle", asOf: NOW, finished: [], stepCount: 0, failedCount: 0, otherRequests: 0 });
  assert.deepEqual(briefSentences(brief, briefPhrases("en")), ["I'm not working right now."]);
  assert.deepEqual(briefSentences(brief, briefPhrases("zh-CN")), ["我现在没有在工作。"]);
});

test("an aborted turn gives no answer, and cut-off history claims no start it did not read", () => {
  const aborted = buildBrief([
    ev(1, "user/message", { text: "Go" }),
    ev(2, "turn/started", {}),
    ev(3, "tool/call", { callId: "c", tool: "Bash", input: { command: "sleep 9" } }),
    ev(4, "assistant/message", { partId: "p", text: "Half an answer." }),
    ev(5, "turn/stopped", { reason: "aborted" }),
  ], { now: NOW });
  assert.equal(aborted.state, "idle");
  assert.equal(aborted.answer, undefined);
  assert.equal(aborted.current, undefined);
  assert.equal(aborted.stepCount, 0);

  const cut = buildBrief([ev(900, "tool/call", { callId: "c", tool: "Grep", input: { pattern: "clock" } })], { now: NOW, truncated: true });
  assert.equal(cut.state, "working");
  assert.equal(cut.turnStartedAt, undefined);
  assert.equal(cut.partial, true);
  assert.deepEqual(briefSentences(cut, briefPhrases("en")), ["I'm working.", "Searching for “clock”."]);
  const tail = buildBrief([
    ev(900, "assistant/chunk", { partId: "p", text: "of a sentence. " }),
    ev(901, "turn/stopped", { reason: "completed" }),
  ], { now: NOW, truncated: true });
  assert.equal(tail.answer, undefined, "chunks of a turn whose start was not read are not an opening");
});

test("long texts are cut at a word, and an answer's opening keeps whole sentences", () => {
  const message = "word ".repeat(80);
  const brief = buildBrief([ev(1, "user/message", { text: message })], { now: NOW });
  assert.ok(brief.message!.length <= BRIEF_MESSAGE_CHARS + 1);
  assert.match(brief.message!, /word…$/);
  assert.equal(cutWords("short  text", 160), "short text");
  const sentence = `This sentence is ${"quite ".repeat(15)}long.`;
  assert.equal(answerOpening(`${sentence} ${sentence} ${sentence}`), `${sentence} ${sentence}`);
  assert.ok(answerOpening("word ".repeat(100)).length <= BRIEF_ANSWER_CHARS + 1);
  assert.equal(answerOpening("```\nonly code\n```"), "");
});

test("a step is said by a file name, program or site, never a command line or full path", () => {
  assert.equal(describeStep("Bash", { command: "API_TOKEN=abc /usr/bin/make deploy --force" }).target, "make");
  assert.equal(describeStep("write_file", { path: "/a/b/notes.md" }).target, "notes.md");
  assert.equal(describeStep("WebFetch", { url: "https://www.example.com/a?q=1" }).target, "example.com");
  assert.equal(describeStep("Grep", { pattern: "a(b|c)" }).target, undefined);
  assert.equal(describeStep("TodoWrite", {}).kind, "plan");
  assert.equal(describeStep("mcp__github__create_issue", {}).kind, "mcp");
  assert.equal(describeStep("exec_command", { cmd: ["git", "status"] }).kind, "git");
});

test("describeStep and message text stay linear on hostile tool names, paths and tags", () => {
  assert.deepEqual(describeStep("mcp__github__create_issue", {}), { kind: "mcp", argument: "", target: "github" });
  assert.equal(describeStep("Read", { file_path: "/repo/src/app.ts//" }).target, "app.ts");
  const started = performance.now();
  describeStep(`mcp__a__${"a__a".repeat(20_000)}\n`, {});
  describeStep("Read", { file_path: `x${"/".repeat(50_000)}x` });
  buildBrief([ev(1, "user/message", { text: `<polyth-${"-".repeat(20_000)}` })], { now: NOW });
  buildBrief([ev(1, "user/message", { text: `<polyth-->${"<polyth--,".repeat(20_000)}</polyth-->` })], { now: NOW });
  buildBrief([ev(1, "user/message", { text: "<polyth-a>x".repeat(20_000) + "</polyth-b>" })], { now: NOW });
  assert.ok(performance.now() - started < 500);
});
