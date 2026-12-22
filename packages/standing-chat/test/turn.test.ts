import assert from "node:assert/strict";
import test from "node:test";
import { MOMENT_MS, turnOf, type MatterSession, type MatterState, type MatterTurn } from "../src/turn.ts";

const now = 1_000_000;
const idle: MatterSession = { status: "idle", lastTurnAt: 500 };
const asking = (questions: number, permissions = 0): MatterSession["attention"] => ({ questions, permissions, unread: 0 });

const table: Array<[string, Parameters<typeof turnOf>[0], MatterSession | undefined, MatterTurn, MatterState, number?]> = [
  ["a question", {}, { ...idle, status: "waiting", attention: asking(1) }, "you", "question"],
  ["waits, not counted yet", {}, { ...idle, status: "waiting" }, "you", "question"],
  ["a permission goes before a question", {}, { ...idle, status: "waiting", attention: asking(1, 1) }, "you", "permission"],
  ["a question in one that was put away", { closedAt: 900 }, { ...idle, attention: asking(1) }, "you", "question"],
  ["works", {}, { ...idle, status: "working" }, "it", "working"],
  ["works after it was put away", { closedAt: 400 }, { ...idle, status: "working" }, "it", "working"],
  ["is being recovered", {}, { ...idle, status: "reconciling" }, "it", "working"],
  ["goes on behind its last turn", {}, { ...idle, nativeBackgroundTasks: { tasks: [{ id: "b" }] } }, "it", "working"],
  ["was made a moment ago", {}, { status: "idle" }, "it", "working"],
  ["failed", {}, { ...idle, status: "failed" }, "you", "failed"],
  ["failed, though it said done before", { said: "done" }, { ...idle, status: "failed" }, "you", "failed"],
  ["a limit with a moment to go on", {}, { ...idle, status: "failed", resume: { resumeAt: 2_000_000, scope: "unknown", attempt: 1, userMessageSeq: 1 } }, "time", "resumes", 2_000_000],
  ["the person stopped it on the way", {}, { ...idle, paused: { at: 1, stopSeq: 1 } }, "you", "paused"],
  ["waits for a wake", {}, { ...idle, waits: [{ id: "a", kind: "seconds", since: 1, deadline: 3_000_000 }, { id: "b", kind: "file", since: 1, deadline: 2_500_000 }] }, "time", "wakes", 2_500_000],
  ["waits for a wake without a moment", {}, { ...idle, waits: [{ id: "a", kind: "file", since: 1 }] }, "time", "wakes"],
  ["sent, others have to answer", { said: "waiting" }, idle, "theirs", "waiting"],
  ["others have time until then", { said: "waiting", until: now + 1 }, idle, "theirs", "waiting", now + 1],
  ["others did not answer in time", { said: "waiting", until: now }, idle, "you", "late", now],
  ["watches for the answer of others", { said: "waiting" }, { ...idle, waits: [{ id: "a", kind: "seconds", since: 1 }] }, "theirs", "waiting"],
  ["an agreed moment is ahead", { said: "planned", until: now + 1 }, idle, "time", "planned", now + 1],
  ["an agreed moment goes on: late, or there right now", { said: "planned", until: now - MOMENT_MS + 1 }, idle, "time", "planned", now - MOMENT_MS + 1],
  ["an agreed moment is behind", { said: "planned", until: now - MOMENT_MS }, idle, "you", "after", now - MOMENT_MS],
  ["an agreed moment, and it asks before it", { said: "planned", until: now + 1 }, { ...idle, attention: asking(1) }, "you", "question"],
  ["an agreed moment, and it writes to them", { said: "planned", until: now + 1 }, { ...idle, status: "working" }, "it", "working"],
  ["an agreed moment that was put away", { said: "planned", until: now + 1, closedAt: 600 }, idle, "over", "closed"],
  ["a result", { said: "result" }, idle, "you", "result"],
  ["ended without a word about itself", {}, idle, "you", "result"],
  ["ended, by another word for it", {}, { ...idle, status: "finished" }, "you", "result"],
  ["done", { said: "done" }, idle, "over", "done"],
  ["nothing to bring", { said: "nothing" }, idle, "over", "nothing"],
  ["put away", { said: "result", closedAt: 600 }, idle, "over", "closed"],
  ["put away while others were to answer", { said: "waiting", until: now, closedAt: 600 }, idle, "over", "closed"],
  ["put away after it failed", { closedAt: 600 }, { ...idle, status: "failed" }, "over", "closed"],
  ["put away, then taken up again", { said: "result", closedAt: 400 }, idle, "you", "result"],
  ["its chat is archived", {}, { ...idle, status: "archived" }, "over", "closed"],
  ["its chat is not known yet", {}, undefined, "time", "unknown"],
  ["its chat is not known, its end is", { said: "done" }, undefined, "over", "done"],
];

test("whose move it is", () => {
  for (const [name, matter, session, turn, state, at] of table) {
    assert.deepEqual(turnOf(matter, session, { now }), { turn, state, ...(at === undefined ? {} : { at }) }, name);
  }
});

test("without a network work stands still, what waits for the person does not change", () => {
  assert.deepEqual(turnOf({}, { ...idle, status: "working" }, { now, offline: true }), { turn: "time", state: "offline" });
  assert.deepEqual(turnOf({}, { status: "idle" }, { now, offline: true }), { turn: "time", state: "offline" });
  assert.equal(turnOf({}, { ...idle, status: "waiting", attention: asking(1) }, { now, offline: true }).turn, "you");
});

test("just begun and its chat not known yet: it works, it is not a matter of time", () => {
  const begun = { at: 1_000, spokeAt: 1_000 };
  assert.deepEqual(turnOf(begun, undefined, { now: 1_050 }), { turn: "it", state: "working" });
  assert.deepEqual(turnOf(begun, undefined, { now: 1_050, offline: true }), { turn: "time", state: "offline" });
  assert.equal(turnOf(begun, undefined, { now: 1_000 + 3_600_000 }).state, "unknown", "a chat that never comes does not work for ever");
  assert.equal(turnOf({ ...begun, spokeAt: 1_020, line: "Looking" }, undefined, { now: 1_050 }).state, "unknown", "one that has spoken was begun before");
});
