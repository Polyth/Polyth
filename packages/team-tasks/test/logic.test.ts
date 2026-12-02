// The interface's pure decisions: the stage line, the card's fold over later
// updates, the New task dialog's defaults and what each reader may do.
import test from "node:test";
import assert from "node:assert/strict";
import type { SessionEvent } from "@polyth/contracts";
import type { TeamTask } from "../src/model.ts";
import { parseTeamTask } from "../src/model.ts";
import {
  canMakeTask,
  defaultProjectId,
  draftDefaults,
  foldTask,
  newerTask,
  sessionTask,
  sourceMessages,
  stageLine,
  startRequest,
  coveredSeqs,
  taskActions,
  withBuilder,
} from "../widgets/logic.ts";

const task = (extra: Partial<TeamTask> = {}): TeamTask => ({
  id: "t1", conversationId: "chat", sourceSeqs: [2], title: "Fix login", brief: "", createdBy: "ann",
  builder: "bea", reviewer: "cara", stage: "brief", createdAt: 1, updatedAt: 1, history: [], ...extra,
});
const event = (seq: number, type: string, data: object, sessionId = "chat"): SessionEvent =>
  ({ id: `e${seq}`, sessionId, seq, time: seq, type, data, v: 1 }) as SessionEvent;
const said = (seq: number, author: string, text: string) =>
  event(seq, "person/message", { text, author: { userId: author }, mentions: [] });

test("the stage line marks passed, current and later stages; done passes all five", () => {
  assert.deepEqual(stageLine("brief").map((step) => step.state), ["current", "later", "later", "later", "later"]);
  assert.deepEqual(stageLine("review").map((step) => `${step.stage}:${step.state}`),
    ["brief:done", "plan:done", "build:done", "review:current", "release:later"]);
  assert.ok(stageLine("done").every((step) => step.state === "done"));
  assert.equal(stageLine("done").length, 5);
});

test("the card folds its own later updates and ignores other tasks, earlier rows and bad data", () => {
  const created = event(5, "team-task/created", { task: task() });
  const events = [
    event(4, "team-task/updated", { task: task({ stage: "done" }) }),
    created,
    event(6, "team-task/updated", { task: task({ stage: "plan", updatedAt: 2 }) }),
    event(7, "team-task/updated", { task: task({ id: "t2", stage: "done" }) }),
    event(8, "team-task/updated", { task: { id: "t1" } }),
    event(9, "team-task/updated", { task: task({ stage: "build", sessionId: "agent", updatedAt: 3 }) }),
  ];
  assert.equal(foldTask(created, events)?.stage, "build");
  assert.equal(foldTask(created, [created])?.stage, "brief");
  assert.equal(foldTask(event(1, "team-task/created", {}), events), undefined);
  assert.equal(foldTask(event(1, "person/message", { task: task() }), events), undefined);
  assert.equal(newerTask(task({ updatedAt: 3 }), task({ stage: "done", updatedAt: 4 })).stage, "done");
  assert.equal(newerTask(task({ updatedAt: 3 }), task({ stage: "done", updatedAt: 2 })).stage, "brief");
  assert.equal(newerTask(task(), task({ id: "t2", updatedAt: 9 })).id, "t1");
});

test("a chat's own history names the task it builds", () => {
  const events = [
    event(3, "team-task/updated", { task: task({ stage: "build", sessionId: "agent" }) }, "agent"),
    event(4, "team-task/updated", { task: task({ stage: "review", sessionId: "agent" }) }, "agent"),
  ];
  assert.equal(sessionTask("agent", events)?.stage, "review");
  assert.equal(sessionTask("chat", events), undefined);
});

test("a stored record is validated field by field", () => {
  assert.deepEqual(parseTeamTask(task()), task());
  assert.equal(parseTeamTask({ ...task(), stage: "later" }), undefined);
  assert.equal(parseTeamTask({ ...task(), builder: "" }), undefined);
  assert.equal(parseTeamTask(null), undefined);
});

test("the dialog prefills title, brief, builder and reviewer from the chosen messages", () => {
  const events = [
    said(2, "bea", "  The login\nbutton does nothing  "),
    said(3, "ann", "Please fix it"),
    said(4, "ann", "not chosen"),
  ];
  const messages = sourceMessages(events, [3, 2]);
  const people = [{ userId: "bea" }, { userId: "cara" }];
  assert.deepEqual(draftDefaults(messages, "ann", people), {
    title: "The login button does nothing",
    brief: "The login button does nothing\nPlease fix it",
    builder: "bea",
    reviewer: "ann",
  });
  // The reader builds their own message: nobody reviews yet.
  assert.deepEqual(
    draftDefaults(sourceMessages(events, [3]), "ann", people),
    { title: "Please fix it", brief: "Please fix it", builder: "ann", reviewer: "" },
  );
  // An author who left the conversation cannot build.
  assert.equal(draftDefaults(sourceMessages(events, [2]), "ann", []).builder, "ann");
  const long = draftDefaults([{ seq: 1, text: `${"word ".repeat(40)}` }], "ann", []);
  assert.ok(long.title.length <= 80 && long.title.endsWith("…"));
  const emoji = draftDefaults([{ seq: 1, text: "😀".repeat(100) }], "ann", []);
  assert.ok(emoji.title.length <= 80 && !/[\ud800-\udbff]…$/.test(emoji.title));
  assert.equal(draftDefaults([{ seq: 1, text: "x".repeat(9000) }], "ann", []).brief.length, 8000);
});

test("a new builder stops being the reviewer; the choice and project defaults hold", () => {
  const draft = { title: "t", brief: "", builder: "bea", reviewer: "ann" };
  assert.deepEqual(withBuilder(draft, "ann"), { ...draft, builder: "ann", reviewer: "" });
  assert.deepEqual(withBuilder(draft, "cara"), { ...draft, builder: "cara" });
  assert.equal(canMakeTask([]), false);
  assert.equal(canMakeTask([1]), true);
  assert.equal(canMakeTask(Array.from({ length: 51 }, (_, index) => index + 1)), false);
  const projects = [{ id: "me", personal: true as const }, { id: "a" }, { id: "b" }];
  assert.equal(defaultProjectId(projects, "b"), "b");
  assert.equal(defaultProjectId(projects, "people-room"), "a");
  assert.equal(defaultProjectId([projects[0]!], null), "me");
  assert.equal(defaultProjectId([], null), undefined);
});

test("actions follow the reader: the builder starts, readers of the chat open it, the task's people move", () => {
  const builder = taskActions(task(), "bea", false);
  assert.equal(builder.start, true);
  assert.equal(builder.openChat, false);
  assert.deepEqual(builder.moves, ["plan", "build", "review", "release", "done"]);
  for (const person of ["ann", "cara"]) {
    assert.equal(taskActions(task(), person, false).start, false);
    assert.ok(taskActions(task(), person, false).moves.length > 0);
  }
  assert.deepEqual(taskActions(task(), "dan", false), { start: false, openChat: false, moves: [] });
  assert.deepEqual(taskActions(task(), undefined, false), { start: false, openChat: false, moves: [] });
  const started = task({ sessionId: "agent", stage: "build" });
  assert.deepEqual(taskActions(started, "bea", true), {
    start: false, openChat: true, moves: ["plan", "review", "release", "done"],
  });
  assert.equal(taskActions(started, "dan", true).openChat, true);
  assert.equal(taskActions(started, "dan", false).openChat, false);
  assert.equal(taskActions(task({ stage: "done" }), "bea", false).start, false);
});

test("Start asks for a private chat under one operation id per task", () => {
  const request = startRequest(task({ brief: "Do it", projectId: "prj" }));
  assert.deepEqual(request, {
    sessionId: "chat", sourceSeqs: [2], title: "Fix login", prompt: "Do it", projectId: "prj",
    participants: "none", clientOperationId: "team-task-start:t1",
  });
  assert.equal(startRequest(task({ stage: "plan", updatedAt: 9 })).clientOperationId, request.clientOperationId);
  assert.notEqual(startRequest(task({ id: "t2" })).clientOperationId, request.clientOperationId);
});

test("the block stands for its own notice message and the link to the chat it started, nothing else", () => {
  const created = event(4, "team-task/created", { task: task({ noticeSeq: 3 }) });
  const started = (seq: number, sessionId: string) =>
    event(seq, "conversation/session-started", { sessionId, title: "Fix login", sourceSeqs: [2] });
  // Not started: only the message that announced it.
  assert.deepEqual(coveredSeqs(created, [said(2, "ann", "Fix login please"), said(3, "ann", "Fix login"), created]), [3]);
  // Started: the host's link to the task's chat too, not a link to another chat.
  const events = [
    said(3, "ann", "Fix login"), created, started(5, "other"), started(6, "agent"),
    event(7, "team-task/updated", { task: task({ noticeSeq: 3, stage: "build", sessionId: "agent", updatedAt: 2 }) }),
  ];
  assert.deepEqual(coveredSeqs(created, events), [3, 6]);
  // A task whose message could not post covers no message; bad data covers nothing.
  assert.deepEqual(coveredSeqs(event(4, "team-task/created", { task: task() }), [created]), []);
  assert.deepEqual(coveredSeqs(event(4, "team-task/created", { task: { id: "t1" } }), events), []);
  assert.equal(parseTeamTask(task({ noticeSeq: 3 }))?.noticeSeq, 3);
  assert.equal(parseTeamTask({ ...task(), noticeSeq: -1 })?.noticeSeq, undefined);
});
