// The reported order: a prompt, some tools, an answer with pictures, then the
// agent's question about it. The words a question is about are read in full
// right above it, while it waits and after it was answered.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { JsonObject, SessionEvent } from "@polyth/contracts";
import { buildModel } from "../src/reduce.ts";
import { textsBeforeAsk } from "../src/askedText.ts";
import { groupActivity, mergeThinking } from "../src/utils.ts";
import type { ActionGrouping } from "../src/uiPrefs.ts";
import { createTimelineDerivation } from "../src/timelineDerivation.ts";

const MEDIA = "Two directions:\n\n```ui\nmedia Mockups\n- shots/a.png | A\n- shots/b.png | B\n```";
const script = () => {
  const events: SessionEvent[] = [];
  const add = (type: string, data: JsonObject) => {
    const seq = events.length + 1;
    events.push({ id: `e${seq}`, sessionId: "s", seq, time: seq * 1000, type, data, v: 1 } as SessionEvent);
  };
  return {
    add,
    user: (text: string) => { add("user/message", { text }); add("turn/started", { turnId: `t${events.length}` }); },
    text: (partId: string, text: string) => add("assistant/message", { partId, text }),
    call: (callId: string, tool = "Read") => add("tool/call", { callId, tool, input: {} }),
    done: (callId: string, tool = "Read") => add("tool/result", { callId, tool, output: "ok" }),
    ask: (requestId: string) => add("question/asked", { requestId, questions: [{ id: "q1", prompt: "Which one?", options: [{ value: "A", label: "A" }, { value: "B", label: "B" }] }] }),
    answer: (requestId: string) => add("question/answered", { requestId, answers: { q1: "A" } }),
    rows: (grouping: ActionGrouping = "grouped", waiting = false) => {
      const rows = groupActivity(mergeThinking(buildModel(events).messages), "collapsed", grouping);
      return { rows, kinds: rows.map((row) => row.kind), full: [...textsBeforeAsk(rows, waiting)] };
    },
    events,
  };
};

for (const grouping of ["grouped", "ungrouped"] as const) {
  test(`text with pictures stands right above the question it is about, before and after the answer (${grouping})`, () => {
    const s = script();
    const work = grouping === "grouped" ? "activity" : "tool";
    s.user("Show me variants.");
    s.text("note", "Looking around first.");
    s.call("r1"); s.done("r1");
    s.text("proposal", MEDIA);
    // The call streams in before the runtime asks: the text is not quieted for it.
    s.call("ask1", "AskUserQuestion");
    assert.deepEqual(s.rows(grouping).full, ["proposal"], "nothing changes when the question arrives");
    s.ask("ask1");
    const open = s.rows(grouping);
    assert.deepEqual(open.kinds, ["user", "assistant", work, "assistant", "question"]);
    assert.deepEqual(open.full, ["proposal"], "the earlier note stays quiet");
    const text = open.rows[3]!;
    assert.ok(text.kind === "assistant" && text.text === MEDIA);

    s.answer("ask1"); s.done("ask1", "AskUserQuestion");
    assert.deepEqual(s.rows(grouping).kinds, open.kinds);
    assert.deepEqual(s.rows(grouping).full, ["proposal"]);
    s.call("r2"); s.done("r2");
    s.text("final", "Built A.");
    const later = s.rows(grouping);
    assert.deepEqual(later.kinds, [...open.kinds, work, "assistant"]);
    assert.deepEqual(later.full, ["proposal"]);

    // Live rows and reloaded history agree.
    const live = createTimelineDerivation()(buildModel(s.events), "collapsed", grouping, () => true);
    assert.deepEqual(live.rows.map((row) => row.id), later.rows.map((row) => row.id));
  });
}

test("a text followed by real work before the question stays quiet, unless it is the turn's only one", () => {
  const s = script();
  s.user("Go.");
  s.text("one", "First thought.");
  s.text("two", "Now checking.");
  s.call("r1"); s.done("r1");
  s.call("ask1", "AskUserQuestion"); s.ask("ask1");
  assert.deepEqual(s.rows().full, []);
  assert.deepEqual(s.rows().kinds.slice(-2), ["activity", "question"], "the other tools keep their block");

  const only = script();
  only.user("Go.");
  only.text("sole", MEDIA);
  only.call("r1"); only.done("r1");
  only.ask("ask1");
  assert.deepEqual(only.rows().full, ["sole"]);
});

test("a harness that names the call differently from the request still has it stand for the question", () => {
  const s = script();
  s.user("Go.");
  s.text("proposal", MEDIA);
  s.call("call-9", "question"); s.ask("que-1");
  assert.deepEqual(s.rows().kinds, ["user", "assistant", "question"]);
  assert.deepEqual(s.rows().full, ["proposal"]);
});

test("a question call that never reached the person keeps its row", () => {
  const s = script();
  s.user("Go.");
  s.text("proposal", "Which?");
  s.call("ask1", "AskUserQuestion");
  s.add("tool/error", { callId: "ask1", tool: "AskUserQuestion", error: "unreadable" });
  assert.deepEqual(s.rows().kinds, ["user", "assistant", "activity"]);
});

test("an approval, plan or key waiting on the person leaves the text before it in full", () => {
  const s = script();
  s.user("Go.");
  s.text("earlier", "Looking.");
  s.call("r1"); s.done("r1");
  s.text("plan", "Here is the plan.");
  s.call("p1", "ExitPlanMode");
  assert.deepEqual(s.rows("grouped", false).full, [], "an ordinary running step quiets it as before");
  assert.deepEqual(s.rows("grouped", true).full, ["plan"]);
  s.done("p1", "ExitPlanMode"); s.call("r2"); s.done("r2");
  assert.deepEqual(s.rows("grouped", true).full, [], "work done after the text quiets it");
});
