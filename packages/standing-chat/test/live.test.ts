// The end of the stream while words are on their way.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { entryKey, liveWords, withLive, type LiveMessage, type OutgoingWords } from "../src/live.ts";

const user = (seq: number, text = "Слова"): LiveMessage => ({ kind: "user", id: `e${seq}`, eventSeq: seq, time: seq * 1000, text });
const says = (seq: number, text: string, more: Partial<LiveMessage> = {}): LiveMessage =>
  ({ kind: "assistant", id: `p${seq}`, eventSeq: seq, time: seq * 1000, text, finalized: true, ...more });
const entry = (kind: string, seq: number, text: string, more: Partial<StandingEntryDto> = {}): StandingEntryDto =>
  ({ id: `s1:${kind === "you" ? "e" : "p"}${seq}`, kind, at: seq * 1000, text, said: { sessionId: "s1", seq }, ...more });
const words = (id: string, at: number, state: OutgoingWords["state"] = "sent"): OutgoingWords => ({ id, at, text: id, state });

test("only what the page does not have yet is live, under the id the page will give it", () => {
  const page = [entry("you", 4, "Питання"), entry("them", 6, "Відповідь")];
  const live = liveWords([user(4), says(6, "Відповідь"), user(8), says(9, "Нова від")], "s1", page);
  assert.deepEqual(live.map((item) => [item.id, item.text]), [["s1:p9", "Нова від"]]);
  assert.deepEqual(liveWords([says(9, "Нова відповідь")], "s1", [...page, entry("them", 9, "Нова відповідь")]), []);
});

test("another chat's words do not count as read", () => {
  const page = [entry("them", 90, "Стара розмова", { said: { sessionId: "s0", seq: 90 }, id: "s0:p90" })];
  assert.equal(liveWords([user(2), says(3, "Перша відповідь")], "s1", page).length, 1);
});

test("a remark folds behind the words it led to, and reads as words until then", () => {
  const first = [user(1), says(2, "Зараз гляну.")];
  assert.deepEqual(liveWords(first, "s1", []).map((item) => item.text), ["Зараз гляну."]);
  const [answer, ...rest] = liveWords([...first, { kind: "tool", id: "t", eventSeq: 3, time: 3000 }, says(4, "Ось план.", { finalized: false })], "s1", []);
  assert.deepEqual(rest, []);
  assert.equal(answer!.text, "Ось план.");
  assert.deepEqual(answer!.asides, ["Зараз гляну."]);
});

test("empty, taken back and provider's own lines are not words", () => {
  assert.deepEqual(liveWords([says(1, " "), says(2, "Взяте назад", { undone: true }), says(3, "limit", { providerNotice: true })], "s1", []), []);
});

test("words on their way stand by time, and those that wait their turn stand last", () => {
  const page = [entry("them", 1, "Привіт")];
  const live = [entry("them", 5, "Перша частина"), entry("them", 9, "Друга частина")];
  assert.deepEqual(withLive(page, live, [words("asked", 4000), words("next", 7000, "queued")]).map((item) => item.id),
    ["s1:p1", "asked", "s1:p5", "s1:p9", "next"]);
  assert.equal(withLive(page, [], []), page);
});

test("a remark the page ends on folds once its answer is being written", () => {
  const shown = withLive([entry("you", 1, "Питання"), entry("them", 2, "Зараз гляну.")], [entry("them", 3, "Ось план.")], []);
  assert.deepEqual(shown.map((item) => [item.id, item.asides]), [["s1:e1", undefined], ["s1:p3", ["Зараз гляну."]]]);
});

test("the person's words keep one key from sending to the page", () => {
  const [sent] = withLive([], [], [words("c1", 1)]);
  assert.equal(entryKey(sent!), entryKey(entry("you", 7, "c1", { clientId: "c1" })));
  assert.equal(entryKey(entry("them", 7, "x")), "s1:p7");
});
