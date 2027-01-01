// DOM-free smoke tests for the web render pipeline: reducer, sync dedupe, slots, goal, utils.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { buildModel, emptyModel, reduceEvent } from "../src/reduce.ts";
import { createSeqDedupe } from "../src/sync.ts";
import { registerSlot, listSlots, renderSlot } from "../src/slots.ts";
import {
  copyText,
  diffStat,
  filterCommands,
  filterSnippets,
  firstUserText,
  lastUserText,
  goalChecklist,
  groupActivity,
  loadDraft,
  parseDiffLines,
  saveDraft,
  toolSummary,
} from "../src/utils.ts";
import {
  drainComposerReplacement,
  drainInserts,
  queueInsert,
  requestComposerInsert,
  requestComposerReplace,
} from "../src/composerInsert.ts";
import { ago, deriveSessionTitle, fmtDuration, fmtMs, fmtSessionElapsed, fullSessionTitle, modKey, modelBadge, providerColor } from "../src/format.ts";
import { setLocale } from "../src/i18n/index.ts";
import { parsePrefs } from "../src/prefs.ts";
import { filterPalette, type PaletteCommand } from "../src/commands.ts";
import { highlight, highlightLines, langOf } from "../src/highlight.ts";
import { PATH_MIME, dragKind, getDragPath, setDragPath } from "../src/dnd.ts";
import { formatFileChat, formatSelectionChat, lineRangeOf } from "../src/chatclip.ts";
import { filterPickerItems, type PickerItem } from "../src/picker.ts";
import { MODEL_PREFS_KEY, parseModelPrefs } from "@polyth/models";
import {
  getModelPrefs,
  noteModelUsed,
  setModelSort,
  toggleModelFavorite,
} from "@polyth/models/web-prefs";
import { accountStorageKey } from "../src/accountStorage.ts";
import {
  UI_DEFAULTS,
  UI_SETTINGS_KEY,
  applyUiSettings,
  getUiSettings,
  parseUiSettings,
  setUiSettings,
} from "../src/uiPrefs.ts";
import { agentPickerDefaultLabel, modelPickerDefaultLabel } from "../src/composerDefaults.ts";
import { extractChangedFiles, selectPendingChanges, sessionEditedPaths } from "../src/pendingChanges.ts";
import { sessionSurfaceKind, type SurfaceModel } from "../src/sessionSurface.ts";
import { mergeThinking } from "../src/utils.ts";
import { tr } from "../src/i18n/index.ts";
import { stripRecoveryContextBlocks } from "../src/recoveryDisplay.ts";
import {
  JUMP_TO_LATEST_NAME,
  OPEN_TIMELINE_NAME,
  PROMPT_NAV_NAME,
  assistantArticleName,
  assistantTime,
  boundedPromptPreview,
  copyActionName,
  copyAnnouncement,
  copyJson,
  copyMarkdown,
  draftStateOf,
  forkActionName,
  forkAvailability,
  forkSeedKey,
  guardsFromModel,
  mutationErrorMessage,
  normalizedDuration,
  promptJumpName,
  reasoningToggleName,
  revertActionName,
  revertAvailability,
  rewindSeedKey,
  shouldApplySeed,
  timeIso,
  timeFull,
  timeShort,
  responseTiming,
  turnDurationMs,
  turnFooterLine,
  userArticleName,
} from "../src/messageActions.ts";

let seqCounter = 0;
function ev(type: string, data: JsonObject, sessionId = "s1"): SessionEvent {
  seqCounter += 1;
  return { id: `e${seqCounter}`, sessionId, seq: seqCounter, time: 1_700_000_000_000 + seqCounter, type, data, v: 1 };
}

test("display text removes leading internal recovery blocks but keeps the prompt", () => {
  const block = [
    '<polyth-runtime-epoch-recovery epoch="1" marker-seq="13">',
    "Recovery context",
    "The execution runtime was replaced.",
    "</polyth-runtime-epoch-recovery>",
  ].join("\n");
  assert.equal(
    stripRecoveryContextBlocks(`${block}\n\nWhat are we working on in polyth?`),
    "What are we working on in polyth?",
  );
  assert.equal(stripRecoveryContextBlocks(`Prompt includes\n${block}`), `Prompt includes\n${block}`);
  assert.equal(stripRecoveryContextBlocks(`${block}\n\n${block}\n\ncontinue`), "continue");
  const pressure = '<polyth-context-pressure level="50%">\nDelegate.\n</polyth-context-pressure>';
  assert.equal(stripRecoveryContextBlocks(`${block}\n\n${pressure}\n\ncontinue`), "continue");

  const model = buildModel([ev("user/message", { text: `${block}\n\ncontinue` })]);
  assert.equal(model.messages[0]?.kind, "user");
  assert.equal((model.messages[0] as { text: string }).text, "continue");
});

test("a steered follow-up is visible as the user prompt it stands in for", () => {
  const model = buildModel([
    ev("user/message", { text: "investigate" }),
    ev("turn/started", { turnId: "t1" }),
    ev("user/message", { text: "look at the queue instead", delivery: "steer" }),
    ev("delivery/steered", { text: "look at the queue instead" }),
  ]);
  assert.equal(model.messages.length, 2);
  assert.equal(model.messages[1]?.kind, "user");
  assert.equal((model.messages[1] as { text: string }).text, "look at the queue instead");
});

test("assistant chunks stream into one message and finalize on assistant/message", () => {
  const events = [
    ev("user/message", { text: "hi" }),
    ev("turn/started", { turnId: "t1", model: { providerID: "openai", modelID: "gpt-x" }, agent: "build" }),
    ev("assistant/chunk", { partId: "p1", text: "Hel" }),
    ev("assistant/chunk", { partId: "p1", text: "lo" }),
    ev("assistant/reasoning-chunk", { partId: "p1", text: "think " }),
    ev("assistant/reasoning-chunk", { partId: "p1", text: "hard" }),
  ];

  // Mid-stream: chunks accumulate, not finalized.
  const streaming = buildModel(events);
  assert.equal(streaming.messages.length, 2);
  const a = streaming.messages[1];
  assert.equal(a?.kind, "assistant");
  assert.equal((a as { text: string }).text, "Hello");
  assert.equal((a as { reasoning: string }).reasoning, "think hard");
  assert.equal((a as { finalized: boolean }).finalized, false);
  // Reasoning wall-clock bounds power the collapsed "Thinking · Ns" label.
  assert.equal((a as { reasoningStartedAt?: number }).reasoningStartedAt, events[4]!.time);
  assert.equal((a as { reasoningEndedAt?: number }).reasoningEndedAt, events[5]!.time);
  assert.equal(streaming.turn?.status, "working");

  // Finalize: assistant/message replaces streamed text, turn stops, usage totals.
  const done = reduceEvent(
    streaming,
    ev("assistant/message", { partId: "p1", text: "Hello!", reasoning: "think hard", tokens: { input: 10, output: 5 }, cost: 0.001 }),
  );
  const done2 = reduceEvent(
    done,
    ev("usage/recorded", { model: { providerID: "openai", modelID: "gpt-x" }, tokens: { input: 10, output: 5 }, cost: 0.001 }),
  );
  const stopped = reduceEvent(done2, ev("turn/stopped", { turnId: "t1", reason: "completed" }));
  const last = stopped.messages[1] as { kind: string; text: string; reasoning: string; finalized: boolean };
  assert.equal(last.kind, "assistant");
  assert.equal(last.text, "Hello!");
  assert.equal(last.reasoning, "think hard");
  assert.equal(last.finalized, true);
  assert.equal(stopped.turn?.status, "stopped");
  assert.equal(stopped.totals.input, 10);
  assert.equal(stopped.totals.output, 5);
  assert.ok(Math.abs(stopped.totals.cost - 0.001) < 1e-9);
});

test("uncertainty and fenced turn-submit mark the nearest unmarked user message", () => {
  let model = buildModel([
    ev("user/message", { text: "first" }),
    ev("user/message", { text: "second" }),
  ]);
  model = reduceEvent(model, ev("mutation/uncertainty-recorded", { mutationKind: "turn-submit" }));
  const second = model.messages[1] as { kind: string; text: string; uncertain?: boolean };
  const first = model.messages[0] as { kind: string; uncertain?: boolean };
  assert.equal(second.kind, "user");
  assert.equal(second.uncertain, true);
  assert.equal(first.uncertain, undefined);
  model = reduceEvent(model, ev("mutation/fenced", { mutationKind: "permission-reply" }));
  assert.equal((model.messages[0] as { uncertain?: boolean }).uncertain, undefined);
  model = reduceEvent(model, ev("mutation/fenced", { mutationKind: "turn-submit" }));
  assert.equal((model.messages[0] as { uncertain?: boolean }).uncertain, true);
});

test("hidden repeated prompts stay out of chat and do not taint the visible prompt", () => {
  let model = buildModel([
    ev("user/message", { text: "original" }),
    ev("user/message", { text: "original", hiddenUserMessage: true }),
  ]);
  assert.equal(model.messages.length, 1);
  assert.equal((model.messages[0] as { kind: string; text: string }).text, "original");

  model = reduceEvent(model, ev("mutation/uncertainty-recorded", { mutationKind: "turn-submit" }));
  assert.equal((model.messages[0] as { uncertain?: boolean }).uncertain, undefined);

  model = reduceEvent(model, ev("user/message", { text: "original", autoResume: true }));
  assert.equal(model.messages.length, 1);
});

test("a prompt with display text shows those words; an empty one stays out of chat", () => {
  const events = [
    ev("user/message", { text: "Charter…\n---\nYou were woken by your schedule.", displayText: "" }),
    ev("user/message", { text: "Charter…\n---\nYou were woken manually.\n\nInput from the user:\nhow is it going?", displayText: "how is it going?" }),
  ];
  const model = buildModel(events);
  assert.equal(model.messages.length, 1, "the wake with nothing the person wrote is not drawn");
  assert.equal((model.messages[0] as { kind: string; text: string }).text, "how is it going?");
  assert.equal((model.messages[0] as { raw?: string }).raw, undefined);
  assert.equal(model.lastUserMessageHidden, false);
  assert.equal(reduceEvent(model, ev("user/message", { text: "Charter…", displayText: "" })).lastUserMessageHidden, true);
  assert.equal(firstUserText(events), "how is it going?", "the composed charter never titles the chat");
  assert.equal(lastUserText(events), "how is it going?");
  assert.equal(firstUserText(events.slice(0, 1)), undefined);
});

test("a reply to a prompt the chat does not draw keeps that prompt's time as its turn start", () => {
  const wake = ev("user/message", { text: "Charter…", displayText: "" });
  let model = buildModel([wake, ev("assistant/message", { partId: "a1", text: "All quiet." })]);
  const first = model.messages.find((message) => message.kind === "assistant") as { hiddenPromptAt?: number };
  assert.equal(first.hiddenPromptAt, wake.time);
  model = reduceEvent(model, ev("user/message", { text: "Charter…\nInput from the user:\nhi", displayText: "hi" }));
  model = reduceEvent(model, ev("assistant/message", { partId: "a2", text: "Hello." }));
  const second = model.messages.at(-1) as { kind: string; hiddenPromptAt?: number };
  assert.equal(second.kind, "assistant");
  assert.equal(second.hiddenPromptAt, undefined, "a drawn prompt is the turn's start itself");
});

test("a prompt-cache keep-alive turn stays out of chat but its usage counts", () => {
  let model = buildModel([
    ev("user/message", { text: "real question" }),
    ev("turn/started", { turnId: "t1" }),
    ev("assistant/message", { partId: "p1", text: "real answer" }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ]);
  const before = model.messages.length;
  const turn = model.turn;
  for (const event of [
    ev("user/message", { text: "keep-alive", hiddenUserMessage: true, keepAlive: true }),
    ev("turn/started", { turnId: "t2" }),
    ev("assistant/chunk", { partId: "p2", text: "O" }),
    ev("assistant/chunk", { partId: "p2", text: "K" }),
    ev("tool/call", { callId: "c9", tool: "read_file", input: {} }),
    ev("assistant/message", { partId: "p2", text: "OK" }),
    ev("usage/recorded", { tokens: { input: 5, output: 2, cacheRead: 80_000, cacheWrite: 10 } }),
    ev("turn/stopped", { turnId: "t2", reason: "completed" }),
  ]) model = reduceEvent(model, event);
  assert.equal(model.messages.length, before, "no prompt, reply or tool row from the keep-alive");
  assert.equal(model.turn, turn, "the visible turn and its footer stay the person's");
  assert.equal(model.lastUserMessageHidden, false);
  assert.equal(model.contextUsage?.cacheReadTokens, 80_000, "the keep-alive's usage is the live context");
  assert.equal(model.totals.cacheRead, 80_000);
  assert.equal(model.keepAliveTurn, undefined);
  model = reduceEvent(model, ev("assistant/message", { partId: "p3", text: "next real answer" }));
  assert.equal(model.messages.length, before + 1, "later rows render again");
});

test("tool call → result fills the card; call → error marks it failed", () => {
  const m = buildModel([
    ev("tool/call", { callId: "c1", tool: "read_file", input: { path: "a.ts" } }),
  ]);
  const t0 = m.messages[0] as { kind: string; status: string };
  assert.equal(t0.kind, "tool");
  assert.equal(t0.status, "running");

  const withResult = reduceEvent(m, ev("tool/result", { callId: "c1", tool: "read_file", output: "export const x = 1", title: "a.ts" }));
  const t1 = withResult.messages[0] as { status: string; output: string; finishTime?: number };
  assert.equal(t1.status, "done");
  assert.equal(t1.output, "export const x = 1");
  assert.ok(t1.finishTime !== undefined);

  const m2 = buildModel([ev("tool/call", { callId: "c2", tool: "bash", input: { cmd: "rm -rf /" } })]);
  const withError = reduceEvent(m2, ev("tool/error", { callId: "c2", tool: "bash", error: "permission denied" }));
  const t2 = withError.messages[0] as { status: string; error: string };
  assert.equal(t2.status, "error");
  assert.equal(t2.error, "permission denied");
});

test("tool/result merges richer late input onto the call payload", () => {
  const model = buildModel([
    ev("tool/call", { callId: "e1", tool: "edit", input: { filePath: "src/a.ts" } }),
  ]);
  const after = reduceEvent(model, ev("tool/result", {
    callId: "e1",
    tool: "edit",
    output: "ok",
    input: { filePath: "src/a.ts", oldString: "a", newString: "b" },
  }));
  const message = after.messages[0];
  assert.equal(message?.kind, "tool");
  if (message?.kind === "tool") {
    assert.deepEqual(message.input, { filePath: "src/a.ts", oldString: "a", newString: "b" });
  }
});

test("pending tool calls transition to running without duplicating the execution row", () => {
  const pending = ev("tool/call", {
    callId: "queued",
    tool: "bash",
    input: { command: "npm test" },
    status: "pending",
  });
  const started = ev("tool/started", {
    callId: "queued",
    tool: "bash",
    input: { command: "npm test -- --test-name-pattern execution" },
  });
  const model = buildModel([pending]);
  const queued = model.messages[0];
  assert.equal(queued?.kind === "tool" ? queued.status : "", "pending");
  reduceEvent(model, started);
  const executions = model.messages.filter((message) => message.kind === "tool");
  assert.equal(executions.length, 1);
  assert.equal(executions[0]?.status, "running");
  assert.deepEqual(executions[0]?.input, { command: "npm test -- --test-name-pattern execution" });
  assert.equal(executions[0]?.time, started.time, "running duration starts at the lifecycle transition");
});

test("assistant/message adopts a streamed row when the final partId differs", () => {
  const model = buildModel([
    ev("turn/started", { turnId: "t1" }),
    ev("assistant/chunk", { partId: "t1:stream:0:1", text: "Hey! Ready to work. What's the task?" }),
    ev("assistant/message", { partId: "assistant-uuid:0", text: "Hey! Ready to work. What's the task?" }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ]);
  const assistants = model.messages.filter((message) => message.kind === "assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0]?.finalized, true);
  assert.equal(assistants[0]?.partId, "assistant-uuid:0");
  assert.equal(assistants[0]?.text, "Hey! Ready to work. What's the task?");
});

test("turn/stopped finalizes orphaned pending/running tools without inventing output", () => {
  const aborted = buildModel([
    ev("turn/started", { turnId: "t1" }),
    ev("tool/call", { callId: "run", tool: "bash", input: { command: "sleep 60" }, status: "pending" }),
    ev("tool/started", { callId: "run", tool: "bash", input: { command: "sleep 60" } }),
    ev("tool/call", { callId: "queued", tool: "read", input: { path: "a.ts" }, status: "pending" }),
    ev("turn/stopped", { turnId: "t1", reason: "aborted" }),
  ]);
  const abortedTools = aborted.messages.filter((message) => message.kind === "tool");
  assert.equal(abortedTools.length, 2);
  for (const tool of abortedTools) {
    assert.equal(tool.status, "error");
    assert.equal(tool.error, "Interrupted");
    assert.equal(tool.output, undefined);
    assert.equal(tool.finishTime, aborted.turn?.stoppedAt);
  }
  assert.equal(aborted.turn?.status, "aborted");
  const activity = groupActivity(aborted.messages).find((item) => item.kind === "activity");
  assert.equal(activity?.kind === "activity" ? activity.settled : false, true);

  const failed = buildModel([
    ev("turn/started", { turnId: "t2" }),
    ev("tool/call", { callId: "c1", tool: "bash", input: { command: "x" } }),
    ev("turn/stopped", { turnId: "t2", reason: "error", error: "provider boom" }),
  ]);
  const failedTool = failed.messages.find((message) => message.kind === "tool");
  assert.equal(failedTool?.kind === "tool" ? failedTool.status : "", "error");
  assert.equal(failedTool?.kind === "tool" ? failedTool.error : "", "Turn ended before tool completed");
  assert.equal(failed.turn?.status, "failed");

  const stopped = buildModel([
    ev("turn/started", { turnId: "t3" }),
    ev("tool/call", { callId: "c2", tool: "bash", input: { command: "y" } }),
    ev("turn/stopped", { turnId: "t3", reason: "completed" }),
  ]);
  const stoppedTool = stopped.messages.find((message) => message.kind === "tool");
  assert.equal(stoppedTool?.kind === "tool" ? stoppedTool.status : "", "error");
  assert.equal(stoppedTool?.kind === "tool" ? stoppedTool.error : "", "Stopped");
  assert.equal(stopped.turn?.status, "stopped");
});

test("late tool/result after turn/stopped interrupt replaces the orphan reason", () => {
  const model = buildModel([
    ev("turn/started", { turnId: "t1" }),
    ev("tool/call", { callId: "late", tool: "bash", input: { command: "echo hi" } }),
    ev("turn/stopped", { turnId: "t1", reason: "aborted" }),
  ]);
  const interrupted = model.messages[0];
  assert.equal(interrupted?.kind === "tool" ? interrupted.status : "", "error");
  assert.equal(interrupted?.kind === "tool" ? interrupted.error : "", "Interrupted");

  reduceEvent(model, ev("tool/result", { callId: "late", tool: "bash", output: "hi\n" }));
  const settled = model.messages[0];
  assert.equal(settled?.kind === "tool" ? settled.status : "", "done");
  assert.equal(settled?.kind === "tool" ? settled.output : "", "hi\n");
  assert.equal(settled?.kind === "tool" ? settled.error : undefined, undefined);

  const errored = buildModel([
    ev("turn/started", { turnId: "t2" }),
    ev("tool/call", { callId: "late-err", tool: "bash", input: { command: "false" } }),
    ev("turn/stopped", { turnId: "t2", reason: "aborted" }),
  ]);
  reduceEvent(errored, ev("tool/error", { callId: "late-err", tool: "bash", error: "exit 1" }));
  const realError = errored.messages[0];
  assert.equal(realError?.kind === "tool" ? realError.status : "", "error");
  assert.equal(realError?.kind === "tool" ? realError.error : "", "exit 1");
});

test("turn/stopped leaves already-settled tools untouched", () => {
  const model = buildModel([
    ev("turn/started", { turnId: "t1" }),
    ev("tool/call", { callId: "ok", tool: "read", input: { path: "a.ts" } }),
    ev("tool/result", { callId: "ok", tool: "read", output: "contents" }),
    ev("tool/call", { callId: "bad", tool: "bash", input: { command: "nope" } }),
    ev("tool/error", { callId: "bad", tool: "bash", error: "permission denied" }),
    ev("tool/call", { callId: "orphan", tool: "bash", input: { command: "sleep 1" } }),
    ev("turn/stopped", { turnId: "t1", reason: "aborted" }),
  ]);
  const byId = Object.fromEntries(
    model.messages.filter((message) => message.kind === "tool").map((tool) => [tool.callId, tool]),
  );
  assert.equal(byId.ok?.status, "done");
  assert.equal(byId.ok?.output, "contents");
  assert.equal(byId.ok?.error, undefined);
  assert.equal(byId.bad?.status, "error");
  assert.equal(byId.bad?.error, "permission denied");
  assert.equal(byId.orphan?.status, "error");
  assert.equal(byId.orphan?.error, "Interrupted");
});


test("cursor StrReplace and claude file_path results populate session edited paths", () => {
  const model = buildModel([
    ev("tool/call", { callId: "sr", tool: "StrReplace", input: { path: "apps/web/src/pendingChanges.ts" } }),
    ev("tool/result", { callId: "sr", tool: "StrReplace", output: "ok" }),
    ev("tool/call", { callId: "w", tool: "Write", input: { file_path: "src/claude.ts" } }),
    ev("tool/result", { callId: "w", tool: "tool", output: "ok" }),
  ]);
  assert.deepEqual(sessionEditedPaths(model.messages), [
    "apps/web/src/pendingChanges.ts",
    "src/claude.ts",
  ]);
});

test("edit tool results derive changed files and a new prompt clears the turn summary", () => {
  const model = buildModel([
    ev("tool/call", { callId: "read", tool: "read_file", input: { path: "src/read.ts" } }),
    ev("tool/result", { callId: "read", tool: "read_file", output: "ok" }),
    ev("tool/call", { callId: "write", tool: "apply_patch", input: {
      patchText: "*** Update File: src/a.ts\n*** Add File: src/b.ts",
    } }),
    ev("tool/result", {
      callId: "write",
      tool: "apply_patch",
      output: "done",
      metadata: { files: ["src/b.ts", "src/c.ts"] },
    }),
  ]);
  assert.deepEqual(model.changedFiles, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  const write = model.messages.find((message) => message.kind === "tool" && message.callId === "write");
  assert.deepEqual(write?.kind === "tool" ? write.changedFiles : undefined, model.changedFiles);

  reduceEvent(model, ev("user/message", { text: "next turn" }));
  assert.deepEqual(model.changedFiles, []);
});

test("a turn claims only what its own successful tool calls wrote", () => {
  // A rejected or failed edit changed nothing on disk, so it must not appear
  // in the turn's summary even though the call carried a path.
  const failed = buildModel([
    ev("tool/call", { callId: "ok", tool: "write", input: { path: "src/written.ts" } }),
    ev("tool/result", { callId: "ok", tool: "write", output: "done" }),
    ev("tool/call", { callId: "denied", tool: "write", input: { path: "src/refused.ts" } }),
    ev("tool/error", { callId: "denied", tool: "write", error: "permission denied" }),
  ]);
  assert.deepEqual(failed.changedFiles, ["src/written.ts"]);

  // Two agents working the same repository at once. Each session's summary is
  // derived from its own log, so neither can claim the other's file.
  const a = buildModel([
    ev("tool/call", { callId: "a", tool: "edit", input: { path: "src/a.ts" } }),
    ev("tool/result", { callId: "a", tool: "edit", output: "done" }),
  ]);
  const b = buildModel([
    ev("tool/call", { callId: "b", tool: "edit", input: { path: "src/b.ts" } }),
    ev("tool/result", { callId: "b", tool: "edit", output: "done" }),
  ]);
  assert.deepEqual(a.changedFiles, ["src/a.ts"]);
  assert.deepEqual(b.changedFiles, ["src/b.ts"]);

  // Touching the same file twice keeps its first-touch position.
  const repeat = buildModel([
    ev("tool/call", { callId: "1", tool: "write", input: { path: "src/first.ts" } }),
    ev("tool/result", { callId: "1", tool: "write", output: "done" }),
    ev("tool/call", { callId: "2", tool: "write", input: { path: "src/second.ts" } }),
    ev("tool/result", { callId: "2", tool: "write", output: "done" }),
    ev("tool/call", { callId: "3", tool: "write", input: { path: "src/first.ts" } }),
    ev("tool/result", { callId: "3", tool: "write", output: "done" }),
  ]);
  assert.deepEqual(repeat.changedFiles, ["src/first.ts", "src/second.ts"]);
});

test("an artifact Git ignores is not also a changed file; ignored config and dirty files stay", () => {
  const status = { branch: "main", ahead: 0, behind: 0, staged: [], unstaged: [{ path: "docs/logo.png", status: "M" }], untracked: [], conflicted: [] } as never;
  const edited = ["/repo/_inbox/report.html", "/repo/docs/logo.png", "/repo/.env", ".scratch/plan.md"];
  const shelf = ["_inbox/report.html", ".scratch/plan.md"];
  assert.deepEqual(selectPendingChanges(status, edited, "/repo", shelf).paths, ["docs/logo.png", ".env"]);
  assert.deepEqual(selectPendingChanges(null, edited, "/repo", shelf).paths, ["/repo/docs/logo.png", "/repo/.env"]);
});

test("only the ignored artifact itself leaves the changed files, not a namesake in a subfolder", () => {
  const edited = ["/repo/notes.md", "/repo/docs/notes.md", "src/notes.md"];
  assert.deepEqual(selectPendingChanges(null, edited, "/repo", ["notes.md"]).paths, ["/repo/docs/notes.md", "src/notes.md"]);
  // An isolated chat writes in its own checkout, not in the project's folder.
  assert.deepEqual(selectPendingChanges(null, ["/wt/notes.md", "/wt/docs/notes.md"], "/repo", ["notes.md"], "/wt").paths, ["/wt/docs/notes.md"]);
  // Merged: its tool calls still name the checkout that is gone.
  assert.deepEqual(selectPendingChanges(null, ["/wt/_inbox/report.html", "/wt/src/a.ts"], "/repo", ["_inbox/report.html"]).paths, ["/wt/src/a.ts"]);
});

test("pending-change source lists session tool paths independently of leftover git dirt", () => {
  assert.deepEqual(extractChangedFiles("read_file", { path: "src/a.ts" }), []);
  assert.deepEqual(extractChangedFiles("write", { filePath: "./src/a.ts" }, { changedFiles: ["src/a.ts", "src/b.ts"] }), [
    "src/a.ts",
    "src/b.ts",
  ]);
  assert.deepEqual(extractChangedFiles("StrReplace", { path: "apps/web/src/pendingChanges.ts" }), [
    "apps/web/src/pendingChanges.ts",
  ]);
  assert.deepEqual(extractChangedFiles("Write", { file_path: "src/claude.ts" }), ["src/claude.ts"]);
  assert.deepEqual(extractChangedFiles("Delete", { path: "src/gone.ts" }), ["src/gone.ts"]);
  assert.deepEqual(extractChangedFiles("NotebookEdit", { target: "notes.ipynb" }), ["notes.ipynb"]);
  assert.deepEqual(extractChangedFiles("edit", { changes: [{ path: "src/codex.ts" }] }), ["src/codex.ts"]);
  assert.deepEqual(extractChangedFiles("replace_file_content", {
    TargetFile: "src/agy.ts",
    TargetContent: "a",
    ReplacementContent: "b",
  }), ["src/agy.ts"]);
  assert.deepEqual(extractChangedFiles("write_to_file", { TargetFile: "src/new.ts", CodeContent: "x" }), ["src/new.ts"]);
  assert.deepEqual(extractChangedFiles("multi_replace_file_content", {
    TargetFile: "src/multi.ts",
    ReplacementChunks: [{ TargetContent: "a", ReplacementContent: "b" }],
  }), ["src/multi.ts"]);
  assert.deepEqual(extractChangedFiles("sed_file", { TargetFile: "src/sed.ts" }), ["src/sed.ts"]);
  assert.deepEqual(extractChangedFiles("edit", { path: "src/pi.ts", edits: [{ oldText: "a", newText: "b" }] }), ["src/pi.ts"]);
  assert.deepEqual(extractChangedFiles("read_file", { file_path: "src/skip.ts" }), []);
  assert.deepEqual(extractChangedFiles("TodoWrite", { path: "todos.md" }), []);
  assert.deepEqual(extractChangedFiles("other", {
    filePath: "src/acp.ts",
    oldString: "a",
    newString: "b",
  }), ["src/acp.ts"]);
  assert.deepEqual(extractChangedFiles("other", { path: "src/skip.ts" }), []);
  const dirty = {
    branch: "main",
    ahead: 0,
    behind: 0,
    staged: [{ path: "src/a.ts", status: "modified", staged: true }],
    unstaged: [],
    untracked: [{ path: "leftover.ts", status: "untracked", staged: false }],
    conflicted: [],
  };
  const clean = { ...dirty, staged: [], untracked: [] };
  const leftoverOnly = { ...dirty, staged: [] };
  assert.deepEqual(selectPendingChanges(dirty, ["src/a.ts"]), {
    source: "git",
    paths: ["src/a.ts"],
    dirtyPaths: ["src/a.ts"],
  });
  assert.deepEqual(selectPendingChanges(dirty, ["/tmp/polyth-demo-repo/src/a.ts"]), {
    source: "git",
    paths: ["src/a.ts"],
    dirtyPaths: ["src/a.ts"],
  });
  assert.deepEqual(selectPendingChanges(dirty, ["C:\\tmp\\polyth-demo-repo\\src\\a.ts"]), {
    source: "git",
    paths: ["src/a.ts"],
    dirtyPaths: ["src/a.ts"],
  });
  assert.deepEqual(
    selectPendingChanges(dirty, ["/tmp/polyth-demo-repo/src/a.ts"], "/tmp/polyth-demo-repo"),
    { source: "git", paths: ["src/a.ts"], dirtyPaths: ["src/a.ts"] },
  );
  assert.deepEqual(selectPendingChanges(leftoverOnly, ["src/a.ts"]), {
    source: "tools",
    paths: ["src/a.ts"],
    dirtyPaths: [],
  });
  assert.deepEqual(selectPendingChanges(clean, ["src/a.ts"]), {
    source: "tools",
    paths: ["src/a.ts"],
    dirtyPaths: [],
  });
  assert.deepEqual(
    selectPendingChanges(clean, ["/tmp/polyth-demo-repo/src/a.ts"], "/tmp/polyth-demo-repo"),
    { source: "tools", paths: ["src/a.ts"], dirtyPaths: [] },
  );
  assert.deepEqual(
    selectPendingChanges(clean, ["/tmp/polyth-demo-repo/src/a.ts"], "/tmp/polyth-demo-repo/"),
    { source: "tools", paths: ["src/a.ts"], dirtyPaths: [] },
  );
  assert.deepEqual(selectPendingChanges(null, ["src/a.ts", "./src/a.ts", "src/b.ts"]), {
    source: "tools",
    paths: ["src/a.ts", "src/b.ts"],
    dirtyPaths: [],
  });
  assert.deepEqual(selectPendingChanges(dirty, []), {
    source: "git",
    paths: [],
    dirtyPaths: [],
  });
  assert.deepEqual(selectPendingChanges(null, []), {
    source: "tools",
    paths: [],
    dirtyPaths: [],
  });
  const nested = {
    ...dirty,
    staged: [
      { path: "src/a.ts", status: "modified", staged: true },
      { path: "pkg/src/a.ts", status: "modified", staged: true },
    ],
  };
  assert.deepEqual(selectPendingChanges(nested, ["/repo/pkg/src/a.ts"]), {
    source: "git",
    paths: ["pkg/src/a.ts"],
    dirtyPaths: ["pkg/src/a.ts"],
  });
  const suffixTrap = {
    ...dirty,
    staged: [{ path: "barfoo.ts", status: "modified", staged: true }],
    untracked: [],
  };
  assert.deepEqual(selectPendingChanges(suffixTrap, ["foo.ts"]), {
    source: "tools",
    paths: ["foo.ts"],
    dirtyPaths: [],
  });
});

test("sessionEditedPaths unions edit-tool files across turns", () => {
  const model = buildModel([
    ev("user/message", { text: "first" }),
    ev("tool/call", { callId: "w1", tool: "write", input: { filePath: "./src/a.ts" } }),
    ev("tool/result", { callId: "w1", tool: "write", output: "ok" }),
    ev("user/message", { text: "second" }),
    ev("tool/call", { callId: "read", tool: "read_file", input: { path: "src/skip.ts" } }),
    ev("tool/result", { callId: "read", tool: "read_file", output: "ok" }),
    ev("tool/call", { callId: "w2", tool: "write", input: { filePath: "src/b.ts" } }),
    ev("tool/result", { callId: "w2", tool: "write", output: "ok" }),
  ]);
  assert.deepEqual(model.changedFiles, ["src/b.ts"]);
  assert.deepEqual(sessionEditedPaths(model.messages), ["src/a.ts", "src/b.ts"]);
});

test("task snapshot revisions derive ordered semantic activity exactly once", () => {
  const model = buildModel([
    ev("task/snapshot", {
      listId: "todo",
      revision: 1,
      items: [
        { id: "a", text: "Inspect", status: "pending" },
        { id: "b", text: "Build", status: "active" },
      ],
    }),
    ev("task/snapshot", {
      listId: "todo",
      revision: 2,
      items: [
        { id: "a", text: "Inspect", status: "active" },
        { id: "b", text: "Build", status: "done" },
      ],
    }),
    ev("task/snapshot", {
      listId: "todo",
      revision: 2,
      items: [{ id: "a", text: "duplicate", status: "done" }],
    }),
    ev("task/snapshot", {
      listId: "todo",
      revision: 3,
      items: [
        { id: "a", text: "Inspect", status: "active" },
        { id: "b", text: "Build", status: "done" },
      ],
    }),
  ]);
  const activities = model.messages.filter((message) => message.kind === "task");
  assert.deepEqual(activities.map((activity) => [activity.action, activity.text]), [
    ["created", "Inspect"],
    ["started", "Build"],
    ["started", "Inspect"],
    ["completed", "Build"],
  ]);
  assert.equal(new Set(activities.map((activity) => activity.id)).size, activities.length);
  assert.equal(model.tasks?.revision, 3);
});

test("a parent's mirrored subagent request keeps its source and shows its delegation", () => {
  const m = buildModel([
    ev("permission/requested", { requestId: "r1", permission: "bash", patterns: ["npm test"], sourceSessionId: "child-1" }),
    ev("permission/requested", { requestId: "r2", permission: "bash", patterns: ["ls"] }),
    ev("permission/delegated", { requestId: "r1", sourceSessionId: "child-1" }),
  ]);
  assert.equal(m.permissions[0]?.sourceSessionId, "child-1");
  assert.equal(m.permissions[0]?.delegated, true);
  assert.equal(m.permissions[1]?.sourceSessionId, undefined);
  assert.equal(m.permissions[1]?.delegated, undefined);
});

test("permission requested → resolved (and questions close when answered or expired)", () => {
  const change = { area: "appearance", page: "Appearance", rows: [{ title: "Color mode", before: "system", after: "dark" }] };
  const m = buildModel([
    ev("permission/requested", { requestId: "r1", permission: "bash", patterns: ["ls *"], tool: "bash", change }),
    ev("question/asked", { requestId: "q1", questions: [{ question: "Continue?" }] }),
  ]);
  assert.deepEqual(m.permissions[0]?.change, change);
  assert.equal(m.permissions.length, 1);
  assert.equal(m.permissions[0]?.status, "pending");
  assert.equal(m.permissions[0]?.sessionId, "s1");
  assert.deepEqual(m.permissions[0]?.patterns, ["ls *"]);
  assert.equal(m.questions.length, 1);
  assert.equal(m.questions[0]?.status, "pending");
  assert.equal(m.questions[0]?.sessionId, "s1");

  const m2 = reduceEvent(m, ev("permission/resolved", { requestId: "r1", reply: "once" }));
  assert.equal(m2.permissions[0]?.status, "resolved");
  assert.equal(m2.permissions[0]?.reply, "once");

  const m3 = reduceEvent(m2, ev("question/answered", { requestId: "q1", answers: { "0": "yes" } }));
  assert.equal(m3.questions[0]?.status, "answered");
  assert.deepEqual(m3.questions[0]?.answers, { "0": "yes" });

  const m4 = reduceEvent(m3, ev("question/asked", { requestId: "q2", questions: [{ question: "Still there?" }] }));
  const m5 = reduceEvent(m4, ev("question/expired", { requestId: "q2" }));
  assert.equal(m5.questions[1]?.status, "rejected");
});

test("secret/requested adds a pending credential handle and secret/resolved clears it", () => {
  const requested = ev("secret/requested", {
    requestId: "secret-1",
    handle: "deploy-token",
    label: "Deployment token",
    purpose: "Publish releases",
    kind: "token",
    existing: true,
  });
  const model = buildModel([requested]);

  assert.deepEqual(model.secrets, [{
    sessionId: "s1",
    requestId: "secret-1",
    handle: "deploy-token",
    label: "Deployment token",
    purpose: "Publish releases",
    kind: "token",
    existing: true,
    status: "pending",
    time: requested.time,
  }]);

  reduceEvent(model, ev("secret/resolved", {
    requestId: "secret-1",
    action: "saved",
    handle: "deploy-token",
  }));
  assert.equal(model.secrets[0]?.status, "resolved");
  assert.equal(model.secrets[0]?.action, "saved");
  assert.equal(model.secrets.filter((secret) => secret.status === "pending").length, 0);
});

test("secret/expired closes the credential form instead of leaving a dead card", () => {
  // 2026-11-23: an expired form stayed pending, so the person typed the
  // token into it and the save could only fail.
  const model = buildModel([
    ev("secret/requested", { requestId: "secret-2", handle: "deploy-token", label: "Deployment token" }),
    ev("secret/expired", { requestId: "secret-2" }),
  ]);
  assert.equal(model.secrets[0]?.status, "resolved");
  assert.equal(model.secrets[0]?.action, undefined);
  assert.equal(model.secrets.filter((secret) => secret.status === "pending").length, 0);
});

test("replayed seq is deduped per (sessionId, seq)", () => {
  const d = createSeqDedupe();
  assert.equal(d.has("s1", 3), false);
  d.add("s1", 3);
  assert.equal(d.has("s1", 3), true); // replay of the same event → already seen
  assert.equal(d.has("s2", 3), false); // same seq, different session → not a dup
  d.add("s2", 3);
  d.add("s1", 4);
  assert.equal(d.size(), 3);
});

test("replaying the event log reconstructs an identical model (fold === buildModel)", () => {
  const events = [
    ev("user/message", { text: "hi" }),
    ev("turn/started", { turnId: "t1", model: { providerID: "anthropic", modelID: "claude-x" } }),
    ev("assistant/chunk", { partId: "p1", text: "Part 1" }),
    ev("tool/call", { callId: "c1", tool: "grep", input: { pattern: "x" } }),
    ev("tool/result", { callId: "c1", tool: "grep", output: "a.ts:1" }),
    ev("assistant/chunk", { partId: "p1", text: " Part 2" }),
    ev("assistant/message", { partId: "p1", text: "Part 1 Part 2" }),
    ev("permission/requested", { requestId: "r1", permission: "write", patterns: [] }),
    ev("permission/resolved", { requestId: "r1", reply: "reject" }),
    ev("secret/requested", { requestId: "secret-1", handle: "token", label: "Token" }),
    ev("secret/resolved", { requestId: "secret-1", action: "dismissed" }),
    ev("usage/recorded", { model: { providerID: "anthropic", modelID: "claude-x" }, tokens: { input: 3, output: 7 }, cost: 0.01 }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ];
  const a = buildModel(events);
  const b = events.reduce(reduceEvent, emptyModel());
  assert.deepEqual(a.messages, b.messages);
  assert.deepEqual(a.permissions, b.permissions);
  assert.deepEqual(a.secrets, b.secrets);
  assert.deepEqual(a.totals, b.totals);
  assert.deepEqual(a.turn, b.turn);
  assert.equal(a.version, events.length);
  assert.equal(b.version, events.length);
});

test("slot registry orders by order and disposes cleanly", () => {
  const a = registerSlot("contextRail.tabs", "a", () => "A", 20);
  const b = registerSlot("contextRail.tabs", "b", () => "B", 5);
  assert.deepEqual(listSlots("contextRail.tabs").map((i) => i.id), ["b", "a"]);
  assert.deepEqual(renderSlot("contextRail.tabs", {}), ["B", "A"]);
  a();
  assert.deepEqual(listSlots("contextRail.tabs").map((i) => i.id), ["b"]);
  b();
  assert.deepEqual(listSlots("contextRail.tabs"), []);
});

test("parsePrefs restores persona, drops unknown plugins, and fills empty lists", () => {
  const restored = parsePrefs(JSON.stringify({
    persona: "engineer",
    plugins: ["session", "git", "schedule", "github", "dictation", "nope"],
  }));
  assert.equal(restored.persona, "engineer");
  assert.deepEqual(restored.plugins, ["session", "git", "schedule", "github", "dictation"]);
  assert.deepEqual(parsePrefs("not-json"), { persona: null, plugins: [] });
  const creator = parsePrefs(JSON.stringify({ persona: "creator", plugins: [] }));
  assert.equal(creator.persona, "creator");
  assert.deepEqual(creator.plugins, ["session", "browser", "files"]);
  assert.deepEqual(parsePrefs(JSON.stringify({ plugins: ["preview"] })).plugins, ["browser"]);
});

test("model preference wrapper updates and persists favorites, sort, and recents", () => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) { return values.get(key) ?? null; },
      setItem(key: string, value: string) { values.set(key, value); },
    },
  });
  const key = "opencode::test-provider/test-model";
  if (getModelPrefs().favorites.includes(key)) toggleModelFavorite(key);

  toggleModelFavorite(key);
  noteModelUsed("opencode::other/model");
  noteModelUsed(key);
  setModelSort("recent");

  assert.equal(getModelPrefs().favorites.includes(key), true);
  assert.deepEqual(getModelPrefs().recents.slice(0, 2), [key, "opencode::other/model"]);
  assert.equal(getModelPrefs().sort, "recent");
  assert.deepEqual(parseModelPrefs(values.get(accountStorageKey(MODEL_PREFS_KEY)) ?? null), getModelPrefs());
});

test("parseUiSettings defaults invalid values and sanitizes MCP servers", () => {
  assert.deepEqual(parseUiSettings(null), UI_DEFAULTS);
  assert.deepEqual(parseUiSettings("not-json"), UI_DEFAULTS);
  const servers = Array.from({ length: 35 }, (_, i) => ({ name: `server-${i}`, url: `https://mcp/${i}` }));
  const parsed = parseUiSettings(JSON.stringify({
    density: "compact",
    fontSize: "l",
    rounding: 10,
    chatWidth: "wide",
    notifyOnComplete: true,
    notifySound: "yes",
    confirmSessionArchive: true,
    autoScroll: false,
    showMessageActions: false,
    messageCopyFormat: "json",
    mcpServers: [null, { name: 1, url: "bad" }, ...servers],
  }));

  assert.deepEqual(
    {
      density: parsed.density,
      fontSize: parsed.fontSize,
      rounding: parsed.rounding,
      chatWidth: parsed.chatWidth,
      notifyOnComplete: parsed.notifyOnComplete,
      notifySound: parsed.notifySound,
      confirmSessionArchive: parsed.confirmSessionArchive,
      autoScroll: parsed.autoScroll,
      showMessageActions: parsed.showMessageActions,
      messageCopyFormat: parsed.messageCopyFormat,
    },
    {
      density: "compact",
      fontSize: "l",
      rounding: 10,
      chatWidth: "wide",
      notifyOnComplete: true,
      notifySound: false,
      confirmSessionArchive: true,
      autoScroll: false,
      showMessageActions: false,
      messageCopyFormat: "json",
    },
  );
  assert.equal(parsed.mcpServers.length, 32);
  assert.deepEqual(parsed.mcpServers[0], servers[0]);
  assert.equal(parseUiSettings(JSON.stringify({ rounding: "rounded" })).rounding, 10);
  // A saved record with an unusable value keeps the rounding records had before the setting existed.
  assert.equal(parseUiSettings(JSON.stringify({ rounding: 11 })).rounding, 5);
  assert.equal(parseUiSettings(JSON.stringify({ messageCopyFormat: "xml" })).messageCopyFormat, "markdown");
  assert.equal(UI_DEFAULTS.largeTextPasteBehavior, "ask");
  assert.equal(parseUiSettings(JSON.stringify({ largeTextPasteBehavior: "attach" })).largeTextPasteBehavior, "attach");
  assert.equal(parseUiSettings(JSON.stringify({ largeTextPasteBehavior: "inline" })).largeTextPasteBehavior, "inline");
  assert.equal(parseUiSettings(JSON.stringify({ largeTextPasteBehavior: "dump" })).largeTextPasteBehavior, "ask");
  assert.equal(UI_DEFAULTS.actionGrouping, "grouped");
  assert.equal(parseUiSettings(JSON.stringify({ actionGrouping: "ungrouped" })).actionGrouping, "ungrouped");
  assert.equal(parseUiSettings(JSON.stringify({ actionGrouping: "separate" })).actionGrouping, "grouped");
  assert.equal(parseUiSettings(JSON.stringify({ thinkingDisplayMode: "expanded" })).thinkingDisplayMode, "expanded");
  assert.equal(parseUiSettings(JSON.stringify({ thinkingDisplayMode: "activity" })).thinkingDisplayMode, "activity");
  assert.equal(parseUiSettings(JSON.stringify({ actionGrouping: "ungrouped", thinkingDisplayMode: "activity" })).thinkingDisplayMode, "collapsed");
  assert.equal(parseUiSettings(JSON.stringify({ collapsibleThinkingBlocks: false })).thinkingDisplayMode, "expanded");
  assert.equal(parseUiSettings(JSON.stringify({ collapsibleThinkingBlocks: true })).thinkingDisplayMode, "collapsed");
});

test("setUiSettings persists and applies visual data attributes", () => {
  const values = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const styles = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) { return values.get(key) ?? null; },
      setItem(key: string, value: string) { values.set(key, value); },
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      body: { dataset, style: { setProperty: (name: string, value: string) => styles.set(name, value) } },
      documentElement: { style: { setProperty: (name: string, value: string) => styles.set(name, value) } },
    },
  });

  setUiSettings({ density: "compact", fontSize: "s", cornerRounding: 10, chatWidth: "wide" });
  // Exact set on purpose: a visual preference that publishes a data attribute
  // without appearing here has no guard against being silently dropped.
  assert.deepEqual(dataset, {
    density: "compact",
    rounding: "10",
    glass: UI_DEFAULTS.glassEffect,
    hideBorders: "true",
    panelLines: "medium",
    shellLook: "standard",
    chatwidth: "wide",
    technical: "true",
    dictate: "true",
    autoApprove: "true",
    goals: "true",
    quickActions: "true",
    mobileSessionTitle: UI_DEFAULTS.mobileSessionTitle,
    activityStyle: UI_DEFAULTS.activityBlockStyle,
    topRailSurface: UI_DEFAULTS.topRailSurface,
  });
  assert.deepEqual(parseUiSettings(values.get(UI_SETTINGS_KEY) ?? null), getUiSettings());
  assert.equal(styles.get("--corner-radius-scale"), "1.8", "past the middle notch a style keeps its own radii as the base");
  assert.equal(styles.get("--corner-full"), "1", "the last notch is the fully rounded shape");
  assert.equal(getUiSettings().rounding, 10, "an older shell is given the closest value on its own scale");
  assert.equal(styles.has("--corner-max"), false, "no separate last-notch geometry jumps past the curve");
  assert.equal(styles.has("--radius-control"), false, "semantic radii derive from the shared scale");

  setUiSettings({ actionGrouping: "ungrouped", thinkingDisplayMode: "activity" });
  assert.equal(getUiSettings().thinkingDisplayMode, "collapsed", "ungrouped actions cannot contain Thinking blocks");
  setUiSettings({ actionGrouping: "grouped", thinkingDisplayMode: "collapsed" });

  // An older shell's value still moves the shape: 7 there drew what 3 draws.
  setUiSettings({ rounding: 7 });
  assert.equal(getUiSettings().cornerRounding, 3);
  assert.equal(styles.get("--corner-radius-scale"), "1.08");
  assert.equal(styles.get("--corner-full"), "0");
  setUiSettings({ cornerRounding: 0 });
  assert.equal(getUiSettings().rounding, 0);
  assert.equal(styles.get("--corner-radius-scale"), "0");
  assert.equal(styles.has("--radius-control"), false);

  Object.defineProperty(globalThis, "document", { configurable: true, value: undefined });
  assert.doesNotThrow(() => applyUiSettings());
});

test("filterPalette matches label, id, and group case-insensitively", () => {
  const commands: PaletteCommand[] = [
    { id: "session.new", label: "New Session", group: "Workspace", run() {} },
    { id: "settings.open", label: "Preferences", group: "Account", run() {} },
    { id: "git.commit", label: "Create commit", group: "Source Control", run() {} },
  ];

  assert.deepEqual(filterPalette(commands, " SESSION ").map((c) => c.id), ["session.new"]);
  assert.deepEqual(filterPalette(commands, "settings").map((c) => c.id), ["settings.open"]);
  assert.deepEqual(filterPalette(commands, "source control").map((c) => c.id), ["git.commit"]);
  assert.equal(filterPalette(commands, ""), commands);
  assert.deepEqual(filterPalette(commands, "missing"), []);
});

// ---- goal reducer paths -----------------------------------------------------

test("goal/attached sets initial goal state", () => {
  const m = buildModel([
    ev("goal/attached", { objective: "Refactor auth", budgetTokens: 500000, maxContinuations: 8 }),
  ]);
  assert.ok(m.goal);
  assert.equal(m.goal!.objective, "Refactor auth");
  assert.equal(m.goal!.status, "active");
  assert.equal(m.goal!.budgetTokens, 500000);
  assert.equal(m.goal!.maxContinuations, 8);
  assert.equal(m.goal!.continuations, 0);
});

test("goal/audit updates verdict", () => {
  const m = buildModel([
    ev("goal/attached", { objective: "Fix bug" }),
    ev("goal/audit", { verdict: "keep", note: "still working" }),
  ]);
  assert.equal(m.goal!.lastVerdict, "keep");
  assert.equal(m.goal!.lastReason, "still working");
});

test("goal lifecycle: paused → resumed → completed", () => {
  let m = buildModel([
    ev("goal/attached", { objective: "Write tests" }),
    ev("goal/paused", {}),
  ]);
  assert.equal(m.goal!.status, "paused");
  m = reduceEvent(m, ev("goal/resumed", {}));
  assert.equal(m.goal!.status, "active");
  m = reduceEvent(m, ev("goal/completed", {}));
  assert.equal(m.goal!.status, "completed");
});

test("goal stop clears the active projection so a replacement can be attached", () => {
  let m = buildModel([
    ev("goal/attached", { objective: "Deploy" }),
    ev("goal/stuck", {}),
  ]);
  assert.equal(m.goal!.status, "stuck");
  m = reduceEvent(m, ev("goal/stopped", {}));
  assert.equal(m.goal, null);
  m = reduceEvent(m, ev("goal/attached", { objective: "Deploy replacement" }));
  assert.equal(m.goal?.objective, "Deploy replacement");
  assert.equal(m.goal?.status, "active");
});

test("goal/attached with defaults when fields missing", () => {
  const m = buildModel([ev("goal/attached", {} as JsonObject)]);
  assert.ok(m.goal);
  assert.equal(m.goal!.objective, "");
  assert.equal(m.goal!.maxContinuations, 12);
  assert.equal(m.goal!.budgetTokens, 0);
});

test("goal events without a prior goal/attached are safely ignored", () => {
  const m = buildModel([ev("goal/audit", { verdict: "done" })]);
  assert.equal(m.goal, null);
});

// ---- git/snapshot safely ignored --------------------------------------------

test("git/snapshot event does not crash the reducer", () => {
  const m = buildModel([
    ev("user/message", { text: "hi" }),
    ev("git/snapshot", { branch: "main" } as JsonObject),
    ev("turn/started", { turnId: "t1" }),
  ]);
  assert.equal(m.messages.length, 1);
  assert.equal(m.version, 3);
});

// ---- user/message with raw field -------------------------------------------

test("user/message carries raw field when text differs", () => {
  const m = buildModel([
    ev("user/message", { text: "expanded prompt body", raw: "/review src/\nextra" }),
  ]);
  const um = m.messages[0];
  assert.ok(um);
  assert.equal(um!.kind, "user");
  if (um!.kind === "user") {
    assert.equal(um!.text, "expanded prompt body");
    assert.equal(um!.raw, "/review src/\nextra");
  }
});

test("user/message without raw field has no raw", () => {
  const m = buildModel([ev("user/message", { text: "plain" })]);
  const um = m.messages[0];
  assert.ok(um && um.kind === "user");
  if (um.kind === "user") {
    assert.equal(um.raw, undefined);
  }
});

test("user/message with raw === text does not set raw", () => {
  const m = buildModel([ev("user/message", { text: "hello", raw: "hello" })]);
  const um = m.messages[0];
  assert.ok(um && um.kind === "user");
  if (um.kind === "user") {
    assert.equal(um.raw, undefined);
  }
});

test("an answered question stays in the conversation and rewinds to its answer like a prompt", () => {
  const events = [
    ev("user/message", { text: "plan it" }),
    ev("assistant/message", { partId: "a1", text: "One question first." }),
    ev("question/asked", {
      requestId: "q1",
      questions: [{ id: "db", prompt: "Which database?", options: [{ value: "pg", label: "Postgres" }, { value: "my", label: "MySQL" }] }],
    }),
  ];
  const asked = buildModel(events);
  const record = asked.messages.find((message) => message.kind === "question");
  assert.ok(record && record.kind === "question");
  assert.equal(record.status, "pending");
  assert.equal(record.eventSeq, events[2]!.seq);

  const answer = ev("question/answered", { requestId: "q1", answers: { db: "pg" } });
  const after = ev("assistant/message", { partId: "a2", text: "Using Postgres." });
  const answered = buildModel([...events, answer, after]);
  const kept = answered.messages.find((message) => message.kind === "question");
  assert.ok(kept && kept.kind === "question");
  assert.equal(kept.status, "answered");
  assert.equal(kept.answeredSeq, answer.seq);
  assert.equal(kept.answeredAt, answer.time);
  assert.deepEqual(kept.answers, { db: "pg" });
  // The record is its own row: activity before and after it never merge.
  assert.deepEqual(groupActivity(answered.messages).map((row) => row.kind), ["user", "assistant", "question", "assistant"]);

  const marker = ev("session/rewound", { atSeq: answer.seq });
  const rewound = buildModel([...events, answer, after, marker]);
  const cut = rewound.messages.find((message) => message.kind === "question");
  assert.ok(cut && cut.kind === "question");
  assert.equal(cut.undone, undefined, "the question stays in the conversation");
  assert.equal(cut.answerRewindMarkerSeq, marker.seq);
  assert.equal(rewound.messages.find((message) => message.id === "a2")?.undone, true);
  assert.deepEqual(rewound.rewind?.draft, { text: "> Which database?\nPostgres" });

  const restored = buildModel([...events, answer, after, marker, ev("session/rewind-cleared", { rewindSeq: marker.seq })]);
  const back = restored.messages.find((message) => message.kind === "question");
  assert.ok(back && back.kind === "question");
  assert.equal(back.answerRewindMarkerSeq, undefined);

  const replaced = buildModel([...events, answer, after, marker, ev("session/rewind-cleared", { rewindSeq: marker.seq, replaced: true })]);
  const dropped = replaced.messages.find((message) => message.kind === "question");
  assert.ok(dropped && dropped.kind === "question");
  assert.equal(dropped.answerRewindMarkerSeq, marker.seq);
  assert.equal(dropped.answerReplaced, true);
});

test("rewind collapses its target tail, redo restores it, replacement keeps it hidden", () => {
  const events = [
    ev("user/message", { text: "first" }),
    ev("assistant/message", { partId: "a1", text: "one" }),
    ev("user/message", { text: "second" }),
    ev("assistant/message", { partId: "a2", text: "two" }),
  ];
  const targetSeq = events[2]!.seq;
  const marker = ev("session/rewound", { atSeq: targetSeq, restoredText: "second" });
  const rewound = buildModel([...events, marker]);
  assert.deepEqual(rewound.messages.filter((message) => !message.undone).map((message) => message.id), [
    events[0]!.id,
    "a1",
  ]);
  assert.deepEqual(rewound.messages.filter((message) => message.undone).map((message) => message.id), [
    events[2]!.id,
    "a2",
  ]);
  // The composer seed is replay-derived from the target
  // user/message (raw ?? text); legacy restoredText stays readable.
  assert.deepEqual(rewound.rewind, {
    markerSeq: marker.seq,
    atSeq: targetSeq,
    restoredText: "second",
    draft: { text: "second" },
  });

  const lateActivity = ev("tool/call", { callId: "late", tool: "read", input: { path: "late.ts" } });
  reduceEvent(rewound, lateActivity);
  assert.deepEqual(
    rewound.messages.find((message) => message.id === "late"),
    {
      kind: "tool",
      id: "late",
      callId: "late",
      eventSeq: lateActivity.seq,
      tool: "read",
      input: { path: "late.ts" },
      status: "running",
      time: lateActivity.time,
      undone: true,
      rewindMarkerSeq: marker.seq,
      rev: 1,
    },
  );

  const redone = reduceEvent(rewound, ev("session/rewind-cleared", { rewindSeq: marker.seq }));
  assert.equal(redone.rewind, null);
  assert.equal(redone.messages.some((message) => message.undone), false);

  const replacedBase = buildModel([...events, marker]);
  const replaced = reduceEvent(
    replacedBase,
    ev("session/rewind-cleared", { rewindSeq: marker.seq, replaced: true }),
  );
  reduceEvent(replaced, ev("user/message", { text: "replacement" }));
  assert.equal(replaced.messages.filter((message) => message.undone).length, 2);
  assert.equal(replaced.messages.at(-1)?.undone, undefined);
});

// ---- replay idempotency including goal --------------------------------------

test("replaying with goal events reconstructs identical model", () => {
  const events = [
    ev("user/message", { text: "start" }),
    ev("goal/attached", { objective: "Do thing" }),
    ev("goal/audit", { verdict: "keep" }),
    ev("goal/paused", {}),
    ev("goal/resumed", {}),
    ev("goal/completed", {}),
    ev("turn/started", { turnId: "t1" }),
    ev("assistant/chunk", { partId: "p1", text: "done" }),
    ev("assistant/message", { partId: "p1", text: "done" }),
    ev("usage/recorded", { tokens: { input: 5, output: 2 }, cost: 0.001 }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ];
  const a = buildModel(events);
  const b = events.reduce(reduceEvent, emptyModel());
  assert.deepEqual(a.goal, b.goal);
  assert.deepEqual(a.messages, b.messages);
  assert.deepEqual(a.totals, b.totals);
});

// ---- pure helper tests: autocomplete filtering ------------------------------

test("filterCommands matches name and description, case-insensitive", () => {
  const cmds = [
    { name: "init", description: "Analyse repo", prompt: "do init", scope: "builtin" as const },
    { name: "review", description: "Review changes", prompt: "do review", scope: "builtin" as const },
    { name: "compact", description: "Summarise conversation", prompt: "sum", scope: "builtin" as const },
  ];
  const byName = filterCommands(cmds, "rev");
  assert.equal(byName.length, 1);
  assert.equal(byName[0]!.label, "/review");
  const byDesc = filterCommands(cmds, tr("commands.compactDescription"));
  assert.equal(byDesc.length, 1);
  assert.equal(byDesc[0]!.label, "/compact");
  const all = filterCommands(cmds, "");
  assert.equal(all.length, 3);
});

test("filterSnippets matches alias", () => {
  const snips = [
    { alias: "sig", text: "Best regards", scope: "user" as const },
    { alias: "debug", text: "Debug this", scope: "project" as const },
  ];
  const hits = filterSnippets(snips, "sig");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.label, "#sig");
  const none = filterSnippets(snips, "zzz");
  assert.equal(none.length, 0);
});

test("filterSnippets truncates long text", () => {
  const long = "x".repeat(100);
  const hits = filterSnippets([{ alias: "a", text: long, scope: "user" }], "a");
  assert.ok(hits[0]!.detail.endsWith("…"));
  assert.ok(hits[0]!.detail.length < 60);
});

// ---- pure helper tests: diff parsing ----------------------------------------

test("parseDiffLines classifies additions, deletions, hunks, context", () => {
  const diff = [
    "--- a/file.ts",
    "+++ b/file.ts",
    "@@ -1,3 +1,4 @@",
    " import foo from 'bar';",
    "+import baz from 'qux';",
    " const x = 1;",
    "-const y = 2;",
  ].join("\n");
  const lines = parseDiffLines(diff);
  assert.equal(lines.length, 7);
  assert.equal(lines[0]!.kind, "ctx"); // --- is ctx
  assert.equal(lines[1]!.kind, "ctx"); // +++ is ctx
  assert.equal(lines[2]!.kind, "hunk");
  assert.equal(lines[3]!.kind, "ctx");
  assert.equal(lines[4]!.kind, "add");
  assert.equal(lines[5]!.kind, "ctx");
  assert.equal(lines[6]!.kind, "del");
});

test("parseDiffLines returns empty array for empty string", () => {
  assert.deepEqual(parseDiffLines(""), []);
});

test("diffStat excludes diff headers from added and removed counts", () => {
  const diff = "--- a/file.ts\n+++ b/file.ts\n-old\n+new\n context";
  assert.deepEqual(diffStat(diff), { add: 1, del: 1 });
});

test("toolSummary selects a useful argument and truncates long values", () => {
  assert.equal(toolSummary({ path: "src/App.tsx", query: "ignored" }), "src/App.tsx");
  assert.equal(toolSummary({ count: 2 }), "");
  const summary = toolSummary({ command: "x".repeat(200) });
  assert.equal(summary, `${"x".repeat(157)}…`);
});

test("groupActivity spans a run's elapsed time, folds in task deltas, and breaks on the next prompt", () => {
  const messages = [
    { kind: "tool" as const, id: "a", callId: "a", eventSeq: 1, tool: "read", input: {}, status: "done" as const, time: 100, finishTime: 250 },
    { kind: "tool" as const, id: "b", callId: "b", eventSeq: 2, tool: "write", input: {}, status: "done" as const, time: 260, finishTime: 375 },
    { kind: "user" as const, id: "u", eventSeq: 3, text: "next", time: 400 },
  ];
  const grouped = groupActivity(messages);
  const activity = grouped[0];
  assert.ok(activity && activity.kind === "activity");
  assert.equal(activity.ms, 275, "elapsed time spans the first start to the last finish");
  assert.deepEqual(activity.tools, messages.slice(0, 2));
  assert.equal(grouped[1], messages[2], "the next prompt closes the group instead of joining it");

  const loneTool = groupActivity(messages.slice(0, 1));
  const loneGroup = loneTool[0];
  assert.ok(loneGroup && loneGroup.kind === "activity", "a single tool still reads as activity, not as an answer");
  assert.equal(loneGroup.items.length, 1);

  const withTask = groupActivity([
    messages[0]!,
    { kind: "task", id: "task-1", taskId: "1", eventSeq: 2, text: "Build", action: "started", time: 200 },
  ]);
  const taskGroup = withTask[0];
  assert.ok(taskGroup && taskGroup.kind === "activity");
  assert.equal(taskGroup.tools.length, 1);
  assert.equal(taskGroup.tasks[0]?.action, "started");
  assert.equal(taskGroup.settled, false, "a started task keeps the run unsettled");
});

test("groupActivity keeps technical work together and separates reasoning from the activity box", () => {
  const thought = {
    kind: "assistant" as const, id: "thought", partId: "thought", eventSeq: 1,
    text: "", reasoning: "Inspecting", finalized: true, time: 100, rev: 0,
  };
  const tool = {
    kind: "tool" as const, id: "tool", callId: "tool", eventSeq: 2,
    tool: "read", input: {}, status: "done" as const, time: 120, finishTime: 180,
  };
  const answer = {
    kind: "assistant" as const, id: "answer", partId: "answer", eventSeq: 3,
    text: "Done", reasoning: "", finalized: true, time: 200, rev: 0,
  };
  const grouped = groupActivity([thought, tool, answer]);
  assert.equal(grouped.length, 3);
  assert.equal(grouped[0]?.kind, "assistant", "reasoning is a standalone separator, not a folded activity item");
  assert.equal(grouped[0]?.kind === "assistant" ? grouped[0].reasoning : "", "Inspecting");
  const activity = grouped[1];
  assert.ok(activity && activity.kind === "activity");
  assert.deepEqual(activity.items, [tool], "the activity box contains only technical work");
  assert.equal(activity.settled, true);
  assert.equal(grouped[2], answer);

  const activityMode = groupActivity([thought, tool, answer], "activity");
  assert.deepEqual(activityMode.map((row) => row.kind), ["activity", "assistant"]);
  const activityWithThought = activityMode[0];
  assert.ok(activityWithThought && activityWithThought.kind === "activity");
  assert.equal(activityWithThought.items[0]?.id, "thought-thinking");
  assert.equal(activityWithThought.items[0]?.kind, "assistant");
  assert.equal(activityWithThought.items[1]?.id, "tool");
  assert.deepEqual(activityWithThought.tools, [tool]);
  assert.equal(activityWithThought.thoughts.length, 1);
  assert.deepEqual(groupActivity([thought], "activity"), [], "a thought without technical activity stays hidden");

  const ungrouped = groupActivity([thought, tool, answer], "activity", "ungrouped");
  assert.deepEqual(ungrouped, [thought, tool, answer], "ungrouped actions and thinking stay as independent rows");

  const between = groupActivity([tool, thought, { ...tool, id: "tool-2", callId: "tool-2", eventSeq: 3, time: 220, finishTime: 260 }]);
  assert.deepEqual(between.map((row) => row.kind), ["activity", "assistant", "activity"]);
  assert.equal(between[1]?.kind === "assistant" ? between[1].text : "answer", "", "the separator keeps the reasoning-only surface");
  assert.equal(between[2]?.kind === "activity" ? between[2].items.length : 0, 1);

  const stillWorking = groupActivity([{ ...answer, id: "progress", text: "Checking" }, tool]);
  assert.equal(stillWorking.length, 2);
  assert.equal(stillWorking[0]?.kind, "assistant", "visible assistant prose stays in timeline order before later activity");
  assert.equal(stillWorking[1]?.kind, "activity");

  const streamingAnswer = {
    ...answer,
    id: "streaming-answer",
    partId: "streaming-answer",
    eventSeq: 4,
    text: "Still working",
    finalized: false,
    completedAt: undefined,
  };
  const streamingGrouped = groupActivity([streamingAnswer, tool]);
  assert.equal(streamingGrouped.length, 2, "a visible streaming answer also anchors following actions");
  assert.equal(streamingGrouped[0]?.kind, "assistant");
  assert.equal(streamingGrouped[1]?.kind, "activity");

  const legacyAcpAnswer = {
    ...answer,
    id: "legacy-acp-answer",
    partId: "legacy-acp-answer",
    eventSeq: 5,
    time: 100,
    completedAt: 400,
  };
  const legacyGrouped = groupActivity([legacyAcpAnswer, tool]);
  assert.equal(legacyGrouped.length, 2);
  const legacyActivity = legacyGrouped[0];
  assert.ok(legacyActivity && legacyActivity.kind === "activity");
  assert.deepEqual(legacyActivity.items, [tool]);
  assert.equal(legacyGrouped[1], legacyAcpAnswer, "a late-finalized legacy ACP part remains a visible answer");
});

test("groupActivity starts a new block when a turn resumes after visible assistant prose", () => {
  const firstTool = {
    kind: "tool" as const, id: "first-tool", callId: "first-tool", eventSeq: 1,
    tool: "read", input: {}, status: "done" as const, time: 100, finishTime: 180,
  };
  const progress = {
    kind: "assistant" as const, id: "progress", partId: "progress", eventSeq: 2,
    text: "I found the relevant file.", reasoning: "", finalized: true,
    time: 200, completedAt: 240, rev: 0,
  };
  const resumedTool = {
    kind: "tool" as const, id: "resumed-tool", callId: "resumed-tool", eventSeq: 3,
    tool: "write", input: {}, status: "running" as const, time: 260,
  };

  const grouped = groupActivity([firstTool, progress, resumedTool]);
  assert.equal(grouped.length, 3, "the visible prose sits between two activity blocks");
  assert.deepEqual(grouped[0]?.kind === "activity" ? grouped[0].items : [], [firstTool]);
  assert.equal(grouped[1], progress, "the completed prose remains a reading surface");
  assert.deepEqual(grouped[2]?.kind === "activity" ? grouped[2].items : [], [resumedTool]);
  assert.equal(grouped[2]?.kind === "activity" ? grouped[2].settled : true, false,
    "the resumed block stays active while its tool is running");
});

test("draft helpers persist per session and remove empty drafts", () => {
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem(key: string) { return values.get(key) ?? null; },
      setItem(key: string, value: string) { values.set(key, value); },
      removeItem(key: string) { values.delete(key); },
    },
  });

  saveDraft("s1", "unfinished");
  saveDraft("s2", "other");
  assert.equal(loadDraft("s1"), "unfinished");
  assert.equal(loadDraft("s2"), "other");
  saveDraft("s1", "");
  assert.equal(loadDraft("s1"), "");
  assert.equal(values.has("polyth.draft.s1"), false);
});

test("fmtMs formats elapsed milliseconds and seconds", () => {
  assert.equal(fmtMs(999), "999ms");
  assert.equal(fmtMs(1_250), "1.3s");
});

test("fmtDuration formats elapsed wall-clock spans", () => {
  assert.equal(fmtDuration(-1), "0s");
  assert.equal(fmtDuration(45_600), "46s");
  assert.equal(fmtDuration(181_000), "3m 1s");
  assert.equal(fmtDuration(3_840_000), "1h 4m");
  // Zero parts are dropped.
  assert.equal(fmtDuration(60_000), "1m");
  assert.equal(fmtDuration(7_200_000), "2h");
  assert.equal(fmtDuration(7_500_000), "2h 5m");
  assert.equal(fmtDuration(3_600_400), "1h");
});

test("fmtDuration uses the active locale's duration units", async () => {
  await setLocale("uk");
  try {
    assert.equal(fmtDuration(3_840_000), "1 год 4 хв");
    assert.equal(fmtDuration(120_000), "2 хв");
  } finally {
    await setLocale("en");
  }
});

test("fmtSessionElapsed keeps sub-hour seconds and drops seconds after one hour", () => {
  assert.equal(fmtSessionElapsed(-1), "00:00");
  assert.equal(fmtSessionElapsed(59_999), "00:59");
  assert.equal(fmtSessionElapsed(3_599_999), "59:59");
  assert.equal(fmtSessionElapsed(3_600_000), "1:00");
  assert.equal(fmtSessionElapsed(4_136_000), "1:08");
  assert.equal(fmtSessionElapsed(90_000_000), "25:00");
});

test("multirun events reconstruct runs, output, and pick from the log", () => {
  const m = buildModel([
    ev("multirun/started", {
      multirunId: "mr1",
      prompt: "compare",
      runs: [
        { runId: "r1", model: { providerID: "openai", modelID: "gpt-x" }, agent: "build" },
        { runId: "r2", model: { providerID: "anthropic", modelID: "sonnet" } },
      ],
    }),
    ev("multirun/run-progress", { multirunId: "mr1", runId: "r1", status: "completed", output: "alpha", tokens: { input: 3, output: 4 }, cost: 0.01 }),
    ev("multirun/run-progress", { multirunId: "mr1", runId: "r2", status: "completed", output: "beta" }),
    ev("multirun/completed", { multirunId: "mr1" }),
    ev("multirun/picked", { multirunId: "mr1", runId: "r2" }),
  ]);
  assert.equal(m.multirun?.id, "mr1");
  assert.equal(m.multirun?.prompt, "compare");
  assert.equal(m.multirun?.runs.length, 2);
  assert.equal(m.multirun?.runs[0]?.output, "alpha");
  assert.equal(m.multirun?.runs[1]?.output, "beta");
  assert.equal(m.multirun?.pickedRunId, "r2");
});

test("fusion events reconstruct answer, weights, and disagreements from the log", () => {
  const m = buildModel([
    ev("fusion/started", { fusionId: "f1", prompt: "merge me", models: ["openai/gpt-x", "anthropic/sonnet"] }),
    ev("fusion/completed", {
      fusionId: "f1",
      status: "completed",
      answer: "fused",
      weights: [{ model: "openai/gpt-x", weight: 0.7 }, { model: "anthropic/sonnet", weight: 0.3 }],
      disagreements: ["tone"],
    }),
  ]);
  assert.equal(m.fusionPrompt, "merge me");
  assert.equal(m.fusion?.answer, "fused");
  assert.equal(m.fusion?.weights[0]?.weight, 0.7);
  assert.deepEqual(m.fusion?.disagreements, ["tone"]);
});

test("goalChecklist splits lines and strikes completed items", () => {
  const open = goalChecklist("1. one\n2. two", "active");
  assert.equal(open.length, 2);
  assert.equal(open[0]!.text, "one");
  assert.equal(open[0]!.done, false);
  const done = goalChecklist("- a\n- b", "completed");
  assert.equal(done[1]!.done, true);
});

test("providerColor maps known vendors; modelBadge splits provider/id", () => {
  assert.equal(providerColor("anthropic"), "var(--accent)");
  assert.equal(modelBadge("openai/gpt-4o").label, "gpt-4o");
  assert.equal(modelBadge({ providerID: "xai", modelID: "grok" }).color, "var(--purple)");
});

// ---- highlight tokenizer ------------------------------------------------------

test("highlight wraps kw/str/cmt/num in spans and escapes HTML", () => {
  const html = highlight('const n = 42; // note\nconst s = "<b>";', "ts");
  assert.ok(html.includes('<span class="tok-kw">const</span>'));
  assert.ok(html.includes('<span class="tok-num">42</span>'));
  assert.ok(html.includes('<span class="tok-cmt">// note</span>'));
  assert.ok(html.includes('<span class="tok-str">"&lt;b&gt;"</span>'));
  assert.ok(!html.includes("<b>"));
});

test("highlight uses hash comments for py/sh/yaml and html comments for md", () => {
  assert.ok(highlight("# hi", "py").includes('<span class="tok-cmt"># hi</span>'));
  assert.ok(highlight("# hi", "sh").includes("tok-cmt"));
  assert.ok(highlight("<!-- x -->", "md").includes("tok-cmt"));
  assert.ok(highlight('key: "v" # c', "yaml").includes("tok-str"));
});

test("langOf maps extensions and aliases", () => {
  assert.equal(langOf("src/App.tsx"), "ts");
  assert.equal(langOf("a/b.yml"), "yaml");
  assert.equal(langOf("main.rs"), "rs");
});

test("highlightLines splits highlighted code into self-contained line HTML", () => {
  const lines = highlightLines("const a = 1;\nconst b = 2;", "ts");
  assert.equal(lines.length, 2);
  assert.ok(lines[0]!.includes('<span class="tok-kw">const</span>'));
  assert.ok(lines[1]!.includes('<span class="tok-num">2</span>'));
});

test("highlightLines reopens tokens that span newlines", () => {
  const lines = highlightLines("/* a\nb */ x", "ts");
  assert.equal(lines.length, 2);
  // The block comment closes at the break and reopens on the next line.
  assert.ok(lines[0]!.endsWith("</span>"));
  assert.ok(lines[1]!.startsWith('<span class="tok-cmt">'));
  assert.equal(highlightLines("", "ts").length, 1);
});

// ---- dnd helpers --------------------------------------------------------------

test("dnd path mime helpers set and read the polyth path", () => {
  const data = new Map<string, string>();
  const dt = {
    setData: (t: string, v: string) => void data.set(t, v),
    getData: (t: string) => data.get(t) ?? "",
  };
  setDragPath(dt, "src/app.ts");
  assert.equal(data.get(PATH_MIME), "src/app.ts");
  assert.equal(data.get("text/plain"), "@src/app.ts");
  assert.equal(getDragPath(dt), "src/app.ts");
  assert.equal(getDragPath({ ...dt, getData: () => "" }), null);
});

test("dragKind detects polyth paths, desktop files, or nothing", () => {
  assert.equal(dragKind({ types: [PATH_MIME, "text/plain"] }), "path");
  assert.equal(dragKind({ types: ["Files"] }), "files");
  assert.equal(dragKind({ types: ["text/html"] }), null);
});

test("formatSelectionChat includes the file, line range, and fenced selection", () => {
  assert.equal(
    formatSelectionChat("src/view.tsx", "<Button>\n  Save\n</Button>", 12, 14),
    "@src/view.tsx (lines 12-14)\n```\n<Button>\n  Save\n</Button>\n```",
  );
});

test("formatFileChat fences small files and omits oversized content", () => {
  assert.equal(
    formatFileChat("src/tiny.ts", "export {};\n", 11),
    "@src/tiny.ts\n```\nexport {};\n```",
  );
  assert.equal(formatFileChat("src/large.ts", "12345", 4), "@src/large.ts");
});

test("lineRangeOf maps character offsets to 1-based line ranges", () => {
  const content = "one\ntwo\nthree";
  assert.deepEqual(lineRangeOf(content, 0, 3), { startLine: 1, endLine: 1 });
  assert.deepEqual(lineRangeOf(content, 4, 7), { startLine: 2, endLine: 2 });
  assert.deepEqual(lineRangeOf(content, 0, content.length), { startLine: 1, endLine: 3 });
  // A selection ending exactly on a newline does not reach the next line.
  assert.deepEqual(lineRangeOf(content, 0, 4), { startLine: 1, endLine: 1 });
  // Clamped: offsets beyond the content never produce out-of-range lines.
  assert.deepEqual(lineRangeOf(content, 50, 99), { startLine: 3, endLine: 3 });
  assert.deepEqual(lineRangeOf("", 0, 0), { startLine: 1, endLine: 1 });
});

// ---- UX fix-list helpers ------------------------------------------------------

test("ago formats compact relative times", () => {
  const now = 1_700_000_000_000;
  assert.equal(ago(now - 5_000, now), "5s");
  assert.equal(ago(now - 3 * 60_000, now), "3m");
  assert.equal(ago(now - 6 * 3_600_000, now), "6h");
  assert.equal(ago(now - 2 * 86_400_000, now), "2d");
  assert.equal(ago(now + 10_000, now), "0s"); // clock skew never goes negative
});

test("modKey picks ⌘ on Apple platforms, Ctrl elsewhere", () => {
  assert.equal(modKey("MacIntel"), "⌘");
  assert.equal(modKey("iPhone"), "⌘");
  assert.equal(modKey("Win32"), "Ctrl");
  assert.equal(modKey(""), "Ctrl");
});

test("deriveSessionTitle replaces placeholders with the first user line", () => {
  assert.equal(deriveSessionTitle("Real title", "hello"), "Real title");
  assert.equal(deriveSessionTitle("New session", "Fix the login bug\nmore"), "Fix the login bug");
  assert.equal(deriveSessionTitle("", "  \n  second line  "), "second line");
  assert.equal(deriveSessionTitle("(untitled)", undefined), "(untitled)");
  const long = "x".repeat(60);
  const derived = deriveSessionTitle("new session", long);
  assert.equal(derived.length, 48);
  assert.ok(derived.endsWith("…"));
});

test("fullSessionTitle preserves the complete derived title for tooltips", () => {
  const full = "Investigate the unusually long authentication regression before release";
  assert.equal(fullSessionTitle("New session", full), full);
  assert.notEqual(deriveSessionTitle("New session", full), full);
});

test("composer defaults show resolved model and agent names", () => {
  const models = [
    { providerID: "google", modelID: "gemini-2", name: "Gemini Pro" },
    { providerID: "openai", modelID: "gpt-5", name: "GPT 5" },
  ];
  const agents = [{ name: "build", mode: "primary" as const }];
  assert.equal(modelPickerDefaultLabel(undefined, models), "Default: Gemini Pro");
  assert.equal(modelPickerDefaultLabel({ providerID: "openai", modelID: "gpt-5" }, models), "GPT 5");
  assert.equal(agentPickerDefaultLabel(undefined, agents), "Default: build");
});

test("firstUserText finds the first non-empty user message", () => {
  const events = [
    ev("turn/started", { turnId: "t1" }),
    ev("user/message", { text: "   " }),
    ev("user/message", { text: "actual question" }),
  ];
  // First user/message wins even when blank → undefined, so blank logs fall back.
  assert.equal(firstUserText(events), undefined);
  assert.equal(firstUserText([ev("user/message", { text: "hi" })]), "hi");
  assert.equal(firstUserText(undefined), undefined);
  assert.equal(firstUserText([]), undefined);
});

test("lastUserText finds the latest non-empty user message", () => {
  assert.equal(lastUserText([
    ev("user/message", { text: "first" }),
    ev("user/message", { text: "second" }),
  ]), "second");
  assert.equal(lastUserText([ev("user/message", { text: "   " })]), undefined);
});

test("copyText supports an injected clipboard and reports failure without a fallback", async () => {
  let copied = "";
  assert.equal(await copyText("abc", { writeText: async (t) => void (copied = t) }), true);
  assert.equal(copied, "abc");
  assert.equal(await copyText("abc", { writeText: async () => { throw new Error("denied"); } }), false);
});

test("copyText uses the secure Clipboard API then falls back to execCommand", async () => {
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const secureDescriptor = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  let textareaValue = "";
  let selected = false;
  let removed = false;
  let execCalls = 0;
  let execResult = true;
  const textarea = {
    value: "",
    style: {} as Record<string, string>,
    setAttribute() {},
    select() { selected = true; },
    setSelectionRange() {},
    remove() { removed = true; },
  };
  const restore = (key: "document" | "navigator" | "isSecureContext", descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  };

  try {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: {
        body: { appendChild() { textareaValue = textarea.value; } },
        createElement(tag: string) {
          assert.equal(tag, "textarea");
          return textarea;
        },
        execCommand(command: string) {
          assert.equal(command, "copy");
          execCalls += 1;
          return execResult;
        },
      },
    });

    let nativeText = "";
    Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async (text: string) => void (nativeText = text) } },
    });
    assert.equal(await copyText("native"), true);
    assert.equal(nativeText, "native");
    assert.equal(execCalls, 0);

    Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: false });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    const fallback = copyText("legacy");
    assert.equal(execCalls, 1, "fallback runs in the user-gesture call stack");
    assert.equal(await fallback, true);
    assert.equal(textareaValue, "legacy");
    assert.equal(selected, true);
    assert.equal(removed, true);

    assert.equal(await copyText("rejected", { writeText: async () => { throw new Error("denied"); } }), true);
    assert.equal(textareaValue, "rejected");
    assert.equal(execCalls, 2);

    execResult = false;
    assert.equal(await copyText("blocked"), false);
  } finally {
    restore("document", documentDescriptor);
    restore("navigator", navigatorDescriptor);
    restore("isSecureContext", secureDescriptor);
  }
});

test("composer insert queue holds inserts until drained", () => {
  drainInserts(); // isolate
  queueInsert("@src/a.ts ");
  queueInsert("@src/b.ts ");
  assert.deepEqual(drainInserts(), ["@src/a.ts ", "@src/b.ts "]);
  assert.deepEqual(drainInserts(), []);
});

test("requestComposerInsert queues when no composer consumes the event", () => {
  drainInserts();
  // Node has no window: the insert must land in the queue, not vanish.
  assert.equal(requestComposerInsert("@x.ts "), false);
  assert.deepEqual(drainInserts(), ["@x.ts "]);
});

test("composer replacement queue keeps the newest replacement across an unmounted gap", () => {
  drainComposerReplacement();
  assert.equal(requestComposerReplace("stale"), false);
  assert.equal(requestComposerReplace("accepted"), false);
  assert.equal(drainComposerReplacement(), "accepted");
  assert.equal(drainComposerReplacement(), undefined);
});

test("filterPickerItems handles empty and case-insensitive grouped searches", () => {
  const items: PickerItem[] = [
    { id: "file.app", label: "App.tsx", group: "Files", detail: "src/App.tsx" },
    { id: "command.commit", label: "Create commit", group: "Source Control" },
    { id: "session.new", label: "New session", group: "Workspace", keywords: ["Start"] },
  ];

  assert.deepEqual(filterPickerItems(items, "  "), items);
  assert.deepEqual(filterPickerItems(items, "SOURCE"), [items[1]]);
  assert.deepEqual(filterPickerItems(items, "app.TSX"), [items[0]]);
  assert.deepEqual(filterPickerItems(items, "start"), [items[2]]);
  assert.deepEqual(filterPickerItems(items, "missing"), []);
});

// ---- Message actions: timing, seeds, fork lineage, reasoning, copy ---------

test("turn footer uses one terminal turn's own start/stop and usage with normalized carry", () => {
  const events = [
    ev("user/message", { text: "go" }),
    ev("turn/started", { turnId: "t1", model: { providerID: "p", modelID: "m" } }),
    ev("assistant/message", { partId: "p1", text: "done" }),
    ev("usage/recorded", { tokens: { input: 1200, output: 300 }, cost: 0.01 }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ];
  // Force a 299.6s wall clock between start and stop (the "4m 60s" trap).
  events[1]!.time = 1_000_000;
  events[4]!.time = 1_000_000 + 299_600;
  const m = buildModel(events);
  assert.equal(m.turn?.startedAt, 1_000_000);
  assert.equal(m.turn?.stoppedAt, 1_000_000 + 299_600);
  assert.equal(normalizedDuration(299_600), "5m 0s"); // never "4m 60s"
  assert.deepEqual(m.turn?.usage, { tokens: { input: 1200, output: 300, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0.01 });
  const line = turnFooterLine(m);
  assert.ok(line);
  assert.match(line!, /worked 5m 0s/);
  assert.match(line!, /1\.2k in · 300 out/);
});

test("response details time the first output and the turn's output speed", () => {
  const events = [
    ev("user/message", { text: "go" }),
    ev("turn/started", { turnId: "t1" }),
    ev("tool/call", { callId: "c1", tool: "read", input: {} }),
    ev("assistant/chunk", { partId: "p1", text: "do" }),
    ev("assistant/message", { partId: "p1", text: "done" }),
    ev("usage/recorded", { tokens: { input: 1200, output: 300 } }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
  ];
  events[1]!.time = 1_000_000;
  events[2]!.time = 1_001_500; // first output: a tool call
  events[3]!.time = 1_005_000;
  events[4]!.time = 1_007_000;
  events[6]!.time = 1_011_500;
  const m = buildModel(events);
  assert.equal(m.turn?.firstOutputAt, 1_001_500);
  const answer = m.messages.find((row) => row.kind === "assistant");
  assert.ok(answer?.kind === "assistant");
  // An older answer keeps the timing after the turn state moves on.
  assert.equal(answer.turnStartedAt, 1_000_000);
  assert.equal(answer.turnFirstOutputAt, 1_001_500);
  const timing = responseTiming({
    startedAt: answer.turnStartedAt,
    firstOutputAt: answer.turnFirstOutputAt,
    endedAt: m.turn?.stoppedAt,
    outputTokens: m.turn?.usage?.tokens.output,
  });
  assert.equal(timing.ttftMs, 1500);
  assert.equal(timing.tokensPerSecond, 30);
  // Too short a span gives no speed rather than a wild number.
  assert.equal(responseTiming({ firstOutputAt: 0, endedAt: 400, outputTokens: 50 }).tokensPerSecond, null);
});

test("an unmatched copied stop yields no duration and inherited totals never leak into the footer turn", () => {
  // A branch child log that (hypothetically) carried a stop without a start:
  const m = buildModel([
    ev("user/message", { text: "seed" }),
    ev("turn/stopped", { turnId: "ghost", reason: "completed" }),
  ]);
  assert.equal(turnDurationMs(m.turn), null);
  const line = turnFooterLine(m);
  assert.equal(line === null || !/worked/.test(line), true); // no "worked 0s"
  // Working turns render no footer at all.
  const working = buildModel([ev("turn/started", { turnId: "t" })]);
  assert.equal(turnFooterLine(working), null);
});

test("a tail window without the turn's start labels it from the identity its stop carries", () => {
  // A long turn's turn/started lies before the loaded tail: the server copies
  // the turn's model, harness and start onto turn/stopped.
  const stop = ev("turn/stopped", {
    turnId: "long",
    reason: "completed",
    model: { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" },
    harnessId: "pi",
    startedAt: 1_000,
  });
  stop.time = 91_000;
  const m = buildModel([ev("assistant/message", { partId: "p", text: "done" }), stop]);
  assert.deepEqual(m.turn?.model, { providerID: "opencode-go", modelID: "deepseek-v4.1-flash" });
  assert.equal(m.turn?.harnessId, "pi");
  assert.equal(turnDurationMs(m.turn), 90_000);
  // A start that would come after the stop is not trusted.
  const skewed = ev("turn/stopped", { turnId: "x", reason: "completed", startedAt: 99_000 });
  skewed.time = 91_000;
  assert.equal(turnDurationMs(buildModel([skewed]).turn), null);
});

test("assistant completion time is the final assistant/message time, not the first chunk", () => {
  const chunk = ev("assistant/chunk", { partId: "pt", text: "he" });
  const fin = ev("assistant/message", { partId: "pt", text: "hello" });
  chunk.time = 5_000;
  fin.time = 9_000;
  const m = buildModel([chunk, fin]);
  const a = m.messages[0];
  assert.ok(a && a.kind === "assistant");
  if (a.kind === "assistant") {
    assert.equal(a.time, 5_000); // stream anchor unchanged
    assert.equal(a.completedAt, 9_000);
    assert.equal(assistantTime(a), 9_000);
  }
});

test("session/forked marker owns the child draft and a child prompt consumes the seed exactly once", () => {
  const prefix = [
    ev("user/message", { text: "turn one" }),
    ev("assistant/message", { partId: "f1", text: "answer one" }),
  ];
  const marker = ev("session/forked", {
    fromSessionId: "source-1",
    sourceAtSeq: 42,
    copiedThroughSeq: 41,
    draft: { text: "excluded prompt", attachments: [] },
  });
  const m = buildModel([...prefix, marker]);
  assert.deepEqual(m.fork, {
    fromSessionId: "source-1",
    markerSeq: marker.seq,
    sourceAtSeq: 42,
    draft: { text: "excluded prompt" },
    seedConsumed: false,
  });
  // The excluded prompt is NOT in the child timeline (draft only).
  assert.equal(m.messages.filter((x) => x.kind === "user").length, 1);
  // A child-origin prompt after the marker flips seedConsumed; replay agrees.
  const sent = reduceEvent(m, ev("user/message", { text: "excluded prompt" }));
  assert.equal(sent.fork?.seedConsumed, true);
  const replayed = buildModel([...prefix, marker, ev("user/message", { text: "again" })]);
  assert.equal(replayed.fork?.seedConsumed, true);
});

test("copied fork events keep their source times through the reducer", () => {
  const u = ev("user/message", { text: "original" });
  u.time = 123_456_789;
  const m = buildModel([u]);
  assert.equal(m.messages[0]?.time, 123_456_789);
});

test("full replay and incremental reduction are deeply equal for messages, reasoning, tail, turn, and usage", () => {
  const events = [
    ev("user/message", { text: "one" }),
    ev("turn/started", { turnId: "t1" }),
    ev("assistant/reasoning-chunk", { partId: "r1", text: "hmm " }),
    ev("assistant/message", { partId: "r1", text: "", reasoning: "hmm done" }),
    ev("assistant/chunk", { partId: "a1", text: "ans" }),
    ev("assistant/message", { partId: "a1", text: "answer" }),
    ev("usage/recorded", { tokens: { input: 10, output: 4 }, cost: 0.002 }),
    ev("turn/stopped", { turnId: "t1", reason: "completed" }),
    ev("user/message", { text: "two" }),
  ];
  const rewound = ev("session/rewound", { atSeq: events[8]!.seq });
  const all = [...events, rewound];
  const replay = buildModel(all);
  const incremental = all.reduce(reduceEvent, emptyModel());
  assert.deepEqual(replay.messages, incremental.messages);
  assert.deepEqual(replay.turn, incremental.turn);
  assert.deepEqual(replay.totals, incremental.totals);
  assert.deepEqual(replay.rewind, incremental.rewind);
  assert.deepEqual(replay.fork, incremental.fork);
  // The rewind derives the exact prompt as the draft; the tail is hidden.
  assert.equal(replay.rewind?.draft?.text, "two");
  assert.equal(replay.messages.filter((x) => x.undone).length, 1);
});

test("a reasoning-only final record stays one disclosure and never an answer bubble", () => {
  const m = buildModel([
    ev("assistant/reasoning-chunk", { partId: "rz", text: "step " }),
    ev("assistant/message", { partId: "rz", text: "", reasoning: "step by step" }),
    ev("assistant/message", { partId: "az", text: "final answer" }),
  ]);
  const merged = mergeThinking(m.messages);
  // One merged assistant row: reasoning attached to the answer, no bare bubble.
  assert.equal(merged.length, 1);
  const only = merged[0]!;
  assert.equal(only.kind, "assistant");
  if (only.kind === "assistant") {
    assert.equal(only.text, "final answer");
    assert.equal(only.reasoning, "step by step");
  }
});

test("copy payloads: exact markdown, stable JSON with ISO+epoch time and sanitized attachments", () => {
  const events = [
    ev("user/message", {
      text: "expanded body",
      raw: "/cmd body",
      attachments: [{
        id: "att-1", name: "notes.md", mime: "text/markdown", size: 42,
        kind: "file", path: "notes.md", url: "/api/files/raw?projectId=p&path=notes.md",
      }],
    }),
    ev("assistant/chunk", { partId: "cp", text: "he" }),
    ev("assistant/message", { partId: "cp", text: "hello **world**", reasoning: "quietly" }),
  ];
  const m = buildModel(events);
  const user = m.messages[0]!;
  const asst = m.messages[1]!;
  assert.ok(user.kind === "user" && asst.kind === "assistant");
  if (user.kind !== "user" || asst.kind !== "assistant") return;

  assert.equal(copyMarkdown(user), "expanded body"); // exact projected text
  assert.equal(copyMarkdown(asst), "hello **world**");

  const uj = JSON.parse(copyJson(user)) as Record<string, unknown>;
  assert.equal(uj.role, "user");
  assert.equal(uj.text, "expanded body");
  assert.equal(uj.time, new Date(user.time).toISOString());
  assert.equal(uj.timeMs, user.time);
  assert.deepEqual(uj.attachments, [{ name: "notes.md", mime: "text/markdown", size: 42, kind: "file" }]);
  // No backend ids, urls, paths, or local provenance leave the app.
  const raw = copyJson(user);
  for (const secret of ["att-1", "url", "\"path\"", "backend", "eventSeq", "raw"]) {
    assert.equal(raw.includes(secret), false, `copy JSON must not include ${secret}`);
  }

  const aj = JSON.parse(copyJson(asst)) as Record<string, unknown>;
  assert.equal(aj.role, "assistant");
  assert.equal(aj.text, "hello **world**");
  assert.equal(aj.reasoning, "quietly");
  assert.equal(aj.time, new Date(assistantTime(asst)).toISOString());
  assert.equal(aj.timeMs, assistantTime(asst));
});

test("purpose-and-target names and one announcement per copy outcome", () => {
  assert.equal(copyActionName("user", "markdown"), tr("messageActions.copyAs", {
    target: tr("messageActions.userMessage"),
    format: tr("common.markdown"),
  }));
  assert.equal(copyActionName("assistant", "json"), tr("messageActions.copyAs", {
    target: tr("messageActions.assistantAnswer"),
    format: tr("common.json"),
  }));
  assert.equal(copyAnnouncement("markdown"), tr("messageActions.copiedMarkdown"));
  assert.equal(copyAnnouncement("json"), tr("messageActions.copiedJson"));
  assert.equal(copyAnnouncement("reasoning"), tr("messageActions.reasoningCopied"));
  assert.equal(copyAnnouncement("failed"), tr("messageActions.copyFailed"));
  assert.equal(reasoningToggleName(false), tr("messageActions.showReasoning"));
  assert.equal(reasoningToggleName(true), tr("messageActions.hideReasoning"));
  const sentAt = 1_700_000_000_000;
  assert.equal(revertActionName(sentAt), tr("messageActions.revertSentAt", { date: timeFull(sentAt) }));
  assert.equal(forkActionName(sentAt), tr("messageActions.forkSentAt", { date: timeFull(sentAt) }));
  // Semantic time attributes: valid ISO dateTime, locale-formatted visuals.
  assert.equal(timeIso(0), "1970-01-01T00:00:00.000Z");
  assert.equal(typeof timeShort(1_700_000_000_000), "string");
});

test("timeline layout names: purpose-and-target labels for nav, jump, and turn containers", () => {
  // Fixed control names.
  assert.equal(JUMP_TO_LATEST_NAME, tr("messageActions.jumpToLatest"));
  assert.equal(OPEN_TIMELINE_NAME, tr("messageActions.openTimeline"));
  assert.equal(PROMPT_NAV_NAME, tr("messageActions.promptNavigation"));

  // Bounded previews: first non-empty line, truncated, honest about emptiness.
  assert.equal(boundedPromptPreview("Fix the flaky test\nplease"), "Fix the flaky test");
  assert.equal(boundedPromptPreview("\n\n  second line only  \n"), "second line only");
  assert.equal(boundedPromptPreview(""), tr("messageActions.emptyPrompt"));
  assert.equal(boundedPromptPreview("   \n \t "), tr("messageActions.emptyPrompt"));
  const long = "x".repeat(200);
  const bounded = boundedPromptPreview(long);
  assert.equal(bounded.length, 80);
  assert.ok(bounded.endsWith("…"));
  assert.equal(boundedPromptPreview(long, 10), `${"x".repeat(9)}…`);

  // Ordered, window-aware prompt jump names carry position AND target.
  assert.equal(
    promptJumpName(0, 3, "Refactor the parser"),
    tr("messageActions.jumpToPrompt", { index: 1, total: 3, prompt: "Refactor the parser" }),
  );
  assert.equal(promptJumpName(2, 3, ""), tr("messageActions.jumpToPrompt", {
    index: 3,
    total: 3,
    prompt: tr("messageActions.emptyPrompt"),
  }));

  // Turn container names: role via the accessible name, streaming is honest.
  const sentAt = 1_700_000_000_000;
  const fullTime = timeFull(sentAt);
  assert.equal(userArticleName(sentAt), tr("messageActions.userSentAt", { date: fullTime }));
  assert.equal(assistantArticleName(true, sentAt), tr("messageActions.assistantCompletedAt", { date: fullTime }));
  assert.equal(assistantArticleName(false, sentAt), tr("messageActions.assistantStreaming"));
});

test("session surface: unresolved replay is loading, never the fresh-session hero", () => {
  // While a
  // canonical event load is in flight, an otherwise-fresh surface presents
  // as loading; a populated surface stays visible during a session switch.
  const fresh: SurfaceModel = { messages: [], permissions: [], questions: [], secrets: [], workflowRun: null };
  const populated = {
    messages: [{ kind: "user" }],
    permissions: [],
    questions: [],
    secrets: [],
  } as unknown as SurfaceModel;
  const idle = { status: "idle" } as const;

  // Genuinely fresh states keep the hero.
  assert.equal(sessionSurfaceKind(null, null, fresh, null), "hero");
  assert.equal(sessionSurfaceKind("s1", null, fresh, idle), "hero");
  assert.equal(sessionSurfaceKind(null, null, fresh, null, true), "session");
  assert.equal(
    sessionSurfaceKind("s1", null, fresh, idle, true),
    "session",
    "an in-flight first-send echo keeps the timeline instead of remounting the hero composer",
  );

  // Any in-flight open turns a would-be hero into the loading row — the boot
  // deep-link case has no active session yet, the reload case reopens its own.
  assert.equal(sessionSurfaceKind(null, "s1", fresh, null), "loading");
  assert.equal(sessionSurfaceKind("s1", "s1", fresh, idle), "loading");

  // Real content always wins: a visible session stays visible while another
  // one loads, and once messages exist the loading claim is irrelevant.
  assert.equal(sessionSurfaceKind("s1", "s2", populated, idle), "session");
  assert.equal(sessionSurfaceKind("s1", null, populated, idle), "session");
  const workflowOnly = {
    ...fresh,
    workflowRun: {
      id: "run",
      workflowId: "workflow",
      name: "Release",
      input: "Ship",
      status: "stopped",
      startedAt: 1,
      finishedAt: 2,
      layers: [["review"]],
      nodes: [{ id: "review", role: "Reviewer", status: "stopped" }],
    },
  } as unknown as SurfaceModel;
  assert.equal(sessionSurfaceKind("s1", null, workflowOnly, idle), "session");

  // Archived and pending-request sessions never regress to hero or loading.
  assert.equal(sessionSurfaceKind("s1", null, fresh, { status: "archived" }), "session");
  const pendingQuestion = {
    messages: [],
    permissions: [],
    questions: [{ status: "pending" }],
    secrets: [],
  } as unknown as SurfaceModel;
  assert.equal(sessionSurfaceKind("s1", "s1", pendingQuestion, idle), "session");
  const pendingSecret = {
    messages: [],
    permissions: [],
    questions: [],
    secrets: [{ status: "pending" }],
  } as unknown as SurfaceModel;
  assert.equal(sessionSurfaceKind("s1", "s1", pendingSecret, idle), "session");

  // A chat whose start failed has no message, yet it is no new chat: it opens
  // onto its timeline, which says why it never ran (an automation's chat whose
  // native create stayed uncertain opened onto the New chat screen instead).
  const startFailed = {
    ...fresh,
    startFailure: { code: "runtime-outcome-unknown", message: "Claude Code did not confirm the operation", eventSeq: 7, attachments: [], promptReturned: false },
  } satisfies SurfaceModel;
  assert.equal(sessionSurfaceKind("s1", null, startFailed, { status: "unknown" }), "session");
  assert.equal(sessionSurfaceKind("s1", "s1", startFailed, { status: "unknown" }), "session", "never the loading row either");
  assert.equal(sessionSurfaceKind("s1", null, { ...fresh, startFailure: null }, idle), "hero", "a cleared failure is fresh again");
});

test("truthful guards explain exactly why revert/fork are unavailable", () => {
  const idle = { turnWorking: false, pendingRequest: false, queuedCount: 0, rewindActive: false, archived: false };
  assert.deepEqual(revertAvailability(idle), { enabled: true });
  assert.deepEqual(forkAvailability(idle), { enabled: true });
  assert.deepEqual(
    revertAvailability({ ...idle, turnWorking: true }),
    { enabled: true },
  );
  // Revert is a soft marker: no live state refuses it, only an archived chat.
  for (const busy of [
    { pendingRequest: true },
    { queuedCount: 2 },
    { sessionBlocked: true },
    { rewindActive: true },
    { turnWorking: true, pendingRequest: true, queuedCount: 2, sessionBlocked: true, rewindActive: true },
  ]) {
    assert.deepEqual(revertAvailability({ ...idle, ...busy }), { enabled: true });
  }
  assert.deepEqual(
    revertAvailability({ ...idle, archived: true }),
    { enabled: false, reason: "Revert unavailable in an archived session" },
  );
  // Fork never needs the source at rest: only an archived chat or an active
  // revert refuse it.
  assert.deepEqual(
    forkAvailability({ ...idle, turnWorking: true, pendingRequest: true, queuedCount: 2, sessionBlocked: true }),
    { enabled: true },
  );
  assert.deepEqual(
    forkAvailability({ ...idle, archived: true }),
    { enabled: false, reason: "Fork unavailable in an archived session" },
  );
  assert.deepEqual(
    forkAvailability({ ...idle, rewindActive: true }),
    { enabled: false, reason: "Restore or replace the current revert first" },
  );
  // guardsFromModel derives from the live render model.
  const working = buildModel([ev("turn/started", { turnId: "g1" })]);
  assert.equal(guardsFromModel(working).turnWorking, true);
  const waiting = buildModel([ev("question/asked", { requestId: "q1", questions: [] })]);
  assert.equal(guardsFromModel(waiting).pendingRequest, true);
  const waitingForSecret = buildModel([ev("secret/requested", { requestId: "s1", handle: "token", label: "Token" })]);
  assert.equal(guardsFromModel(waitingForSecret).pendingRequest, true);
});

test("marker-owned seeds apply at most once and never overwrite edits or deliberate clears", () => {
  const key = rewindSeedKey(57);
  assert.equal(shouldApplySeed(null, key), true);
  assert.equal(shouldApplySeed({ key, seedText: "orig" }, key), false);
  assert.equal(shouldApplySeed({ key: rewindSeedKey(3), seedText: "old" }, key), true);
  assert.equal(shouldApplySeed({ key: forkSeedKey("src", 42), seedText: "x" }, forkSeedKey("src", 42)), false);
  assert.notEqual(forkSeedKey("src", 42), forkSeedKey("src", 43));
  assert.equal(forkSeedKey("src"), "fork:src:all");
  // Draft states derive from the record + current text: seed → edited → cleared.
  const record = { key, seedText: "orig" };
  assert.equal(draftStateOf(null, "whatever"), "none");
  assert.equal(draftStateOf(record, "orig"), "seed");
  assert.equal(draftStateOf(record, "orig + more"), "edited");
  assert.equal(draftStateOf(record, ""), "cleared");
});

test("typed mutation errors become bounded actionable messages", () => {
  const mismatch = Object.assign(new Error("child history diverged"), { code: "history-mismatch" });
  assert.equal(mutationErrorMessage("fork", mismatch), tr("messageActions.historyMismatch", {
    action: tr("sidebar.sessionlist.fork"),
  }));
  const conflict = Object.assign(new Error("busy"), { code: "conflict" });
  assert.equal(mutationErrorMessage("revert", conflict), tr("messageActions.sessionStateChanged", {
    action: tr("messageActions.revert"),
  }));
  const unsupported = Object.assign(new Error("nope"), { code: "unsupported" });
  assert.equal(mutationErrorMessage("fork", unsupported), tr("messageActions.backendUnsupported", {
    action: tr("sidebar.sessionlist.fork"),
  }));
  assert.equal(mutationErrorMessage("restore", new Error("boom")), tr("messageActions.actionFailedValue", {
    action: tr("common.restore"),
    message: "boom",
  }));
});
