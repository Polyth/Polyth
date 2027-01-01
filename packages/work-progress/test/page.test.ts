// What the page says of a work: its parts and days, times, money and states.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkDto, WorkEntry, WorkHelper } from "../src/work.ts";
import { placeOf } from "../widgets/places.ts";
import { askLine, dollarLeads, gaugeParts, lengthWords, lineOf, money, threadParts, whenOf } from "../widgets/workWords.ts";

const MIN = 60_000;
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(24, 16, 5);

const helper = (id: string, state: WorkHelper["state"], when: number, line?: string): WorkHelper =>
  ({ kind: "helper", id, title: id, state, at: when, ...(line ? { line } : {}) });
const words = (seq: number, when: number): WorkEntry => ({ kind: "words", seq, at: when, said: [{ text: "Go on" }] });
const work = (over: Partial<WorkDto>): WorkDto => ({
  sessionId: "main", title: "Main", total: 2, working: 0, waits: false, cost: 1, editable: true, startedAt: at(24, 14, 31), busy: false, done: 2, asks: [],
  entries: [], earlier: 0, tokens: 0, unpriced: 0, shares: [], ...over,
});
const told = (entries: WorkEntry[], now = NOW) => threadParts(entries, now)
  .map(({ title, day, entries: own }) => [title ?? "", day ?? "", own.map((entry) => entry.kind === "helper" ? entry.id : `said-${entry.seq}`).join(" ")]);

test("the thread reads from now back: at work, not merged, then the rest", () => {
  assert.deepEqual(told([helper("now", "working", at(24, 16)), helper("held", "held", at(24, 15)), helper("open", "apart", at(24, 16, 3)), helper("a", "merged", at(24, 15)), words(7, at(24, 14, 31))]), [
    ["", "", "now held"], ["Not merged yet", "", "open"], ["Finished", "", "a said-7"],
  ]);
  assert.deepEqual(told([helper("a", "done", at(24, 15)), words(7, at(24, 14, 31))]), [["", "", "a said-7"]], "nothing above it: no heading says what every row says");
});

test("every earlier day stands under its name", () => {
  const entries = [helper("a", "merged", at(24, 9)), helper("b", "done", at(23, 20)), words(3, at(23, 19)), helper("c", "done", at(22, 8))];
  assert.deepEqual(told(entries), [["", "", "a"], ["", "December 23", "b said-3"], ["", "December 22", "c"]]);
  assert.deepEqual(told([helper("now", "working", NOW), ...entries.slice(1)]), [["", "", "now"], ["Finished", "December 23", "b said-3"], ["", "December 22", "c"]]);
  assert.deepEqual(told([helper("a", "merged", at(24, 9))], new Date(2027, 0, 2).getTime()), [["", "December 24, 2026", "a"]]);
  assert.equal(new Set(threadParts(entries, NOW).map(({ id }) => id)).size, 3);
});

test("a row at work counts its minutes, any other says its hour", () => {
  assert.equal(whenOf(helper("a", "working", NOW - 20_000), NOW), "1m");
  assert.equal(whenOf(helper("a", "asks", NOW - 65 * MIN), NOW), "1h 5m");
  assert.equal(whenOf(helper("a", "done", at(24, 15, 12)), NOW).replace(/\s/g, " "), "3:12 PM");
  assert.equal(whenOf(helper("a", "apart", at(22, 15, 12)), NOW), "Dec 22", "it stands under no day's name");
});

test("the head says how long the work goes on, and how long it took", () => {
  assert.equal(lengthWords(work({ working: 1 }), NOW), "1h 34m");
  assert.equal(lengthWords(work({ busy: true, startedAt: at(21, 9) }), NOW), "since December 21");
  assert.equal(lengthWords(work({ entries: [words(9, NOW), helper("a", "done", at(24, 15, 1))] }), NOW), "30m", "the last helper ended it");
  assert.equal(lengthWords(work({ startedAt: at(21, 9), entries: [helper("a", "done", at(24, 15))] }), NOW), "December 21 – December 24");
});

test("a sum is as exact as its size needs", () => {
  assert.deepEqual([0, 0.004, 0.07, 6.54, 51.4, 1234.5].map(money), ["$0", "<$0.01", "$0.07", "$6.5", "$51", "$1,235"]);
  assert.equal(dollarLeads(), true);
});

test("the smallest shares are one part of the line", () => {
  assert.deepEqual(gaugeParts([50, 20, 0.5, 0.25, 0], 100), [50, 20, 0.75]);
  assert.deepEqual(gaugeParts([], 100), []);
});

test("a helper's line says what came of it, and how it stands where that is the point", () => {
  assert.equal(lineOf(helper("a", "merged", NOW, "The queue no longer stalls.")), "The queue no longer stalls.");
  assert.equal(lineOf(helper("a", "failed", NOW, "The model is overloaded.")), "Failed: The model is overloaded.");
  assert.equal(lineOf(helper("a", "failed", NOW)), "Failed");
  assert.equal(lineOf(helper("a", "stopped", NOW, "Half of it.")), "Stopped");
  assert.equal(lineOf(helper("a", "working", NOW)), undefined);
});

test("under a question stands who asks and how many more there are", () => {
  const ask = { id: "q", sessionId: "h", text: "Which one?" };
  assert.equal(askLine({ ...ask, kind: "question" }), "");
  assert.equal(askLine({ ...ask, kind: "approval", from: "Fix the queue", more: 2 }), "Approval required · Fix the queue · and 2 more");
});

test("the page's address is its chat, and under it the spending", () => {
  assert.deepEqual(placeOf("abc"), { id: "abc", spend: false });
  assert.deepEqual(placeOf("abc/spend"), { id: "abc", spend: true });
  assert.deepEqual(placeOf(null), { id: "", spend: false });
});
