import assert from "node:assert/strict";
import test from "node:test";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import { asks, dayRows, type StandingStance } from "../src/rhythm.ts";

const MIN = 60_000;
const at = (hour: number, minute = 0): number => Date.UTC(2026, 11, 15, hour, minute);
let made = 0;
const entry = (kind: string, time: number, text = ""): StandingEntryDto => ({ id: `${kind}-${made += 1}`, kind, at: time, text });

const COACH: Record<string, StandingStance> = { offer: { stands: "turn" }, cheer: { stands: "apart" } };
const AGENT: Record<string, StandingStance> = {
  you: { ownTime: true },
  report: { stands: "turn", ownTime: true },
  quiet: { stands: "turn", ownTime: true, gathers: true, quiet: true },
};
const by = (kinds: Record<string, StandingStance>) => (kind: string): StandingStance => kinds[kind] ?? {};
/** "time/first, them/close": each row with the space above it. */
const reads = (rows: ReturnType<typeof dayRows>): string[] =>
  rows.map((row) => `${row.type === "entry" ? row.entries.map((item) => item.kind).join("+") : row.type}/${row.gap}`);

test("an hour stands where a part of the day begins, and what follows belongs to it", () => {
  const rows = dayRows([
    entry("them", at(8), "Доброго ранку."), entry("offer", at(8)),
    entry("you", at(13, 40), "Пройшла 6,5 км."), entry("them", at(13, 41), "Чудово."), entry("fact", at(13, 41)),
    entry("you", at(13, 50), "Нагадай завтра"), entry("reminder", at(13, 50)),
  ], by(COACH));
  assert.deepEqual(reads(rows), [
    "time/first", "them/close", "offer/turn",
    "time/turn", "you/close", "them/part", "fact/part",
    "you/turn", "reminder/part",
  ]);
  assert.deepEqual(rows.filter((row) => row.type === "entry" && row.opens).map((row) => (row.type === "entry" ? row.entries[0]!.kind : "")), ["them", "you"]);
});

test("what stands apart has the same air below it as above it", () => {
  const rows = dayRows([
    entry("them", at(8), "Ось тиждень."), entry("cheer", at(8)), entry("them", at(8, 1), "Далі легше."),
    entry("cheer", at(8, 2)), entry("fact", at(8, 2)), entry("cheer", at(8, 3)), entry("you", at(8, 4), "Дякую"),
  ], by(COACH));
  assert.deepEqual(reads(rows).slice(1), ["them/close", "cheer/turn", "them/turn", "cheer/turn", "fact/turn", "cheer/turn", "you/turn"]);
});

test("a talk that goes on without a pause still tells the hour, once an hour", () => {
  const talk = Array.from({ length: 16 }, (_, index) => entry(index % 2 ? "them" : "you", at(10) + index * 10 * MIN));
  const hours = dayRows(talk, by(COACH)).filter((row) => row.type === "time").map((row) => (row.type === "time" ? (row.at - at(10)) / MIN : 0));
  assert.deepEqual(hours, [0, 60, 120]);
});

test("the person's words stand close to their own last ones and to the question they answer", () => {
  const rows = dayRows([
    entry("them", at(8), "Чи болить коліно?"), entry("you", at(8, 1), "Трохи"), entry("you", at(8, 2), "Але ходити можу"),
    entry("them", at(8, 3), "Добре."), entry("you", at(8, 4), "Дякую"),
  ], by(COACH));
  assert.deepEqual(reads(rows), ["time/first", "them/close", "you/part", "you/next", "them/part", "you/turn"]);
});

test("a question is told by its last sign, in any script and behind any mark", () => {
  for (const text of ["Як ти?", "Як ти сьогодні? ", "**Можеш стати на ногу?**", "你好吗？", "كيف حالك؟", "Вона спитала: «Як ти?»"]) assert.ok(asks(text), text);
  for (const text of ["Як ти? Напиши потім.", "", undefined, "Добре."]) assert.ok(!asks(text), String(text));
});

const since = (after: number, until = Infinity) => ({ after, until });

test("the unread begins above the counterpart's first new entry, never above the person's own or a quiet one", () => {
  const day = [
    entry("report", at(9)), entry("quiet", at(10)), entry("quiet", at(11)), entry("you", at(12), "Порахуй"), entry("report", at(12, 5)), entry("report", at(15)),
  ];
  assert.deepEqual(reads(dayRows(day, by(AGENT), since(at(9, 30)))), [
    "report/first", "quiet+quiet/turn", "you/turn", "new/turn", "report/part", "report/turn",
  ]);
  assert.ok(!dayRows(day, by(AGENT), since(at(16))).some((row) => row.type === "new"), "nothing is new");
  assert.ok(!dayRows(day, by(AGENT), null).some((row) => row.type === "new"), "it was never opened before: everything is");
  assert.ok(!dayRows(day, by(AGENT), since(at(12, 30), at(14))).some((row) => row.type === "new"), "the last one came before their eyes");
});

test("under the date the hour alone says that all of the day is new", () => {
  assert.deepEqual(reads(dayRows([entry("them", at(8), "Доброго ранку.")], by(COACH), since(at(1)))), ["time/first", "them/close"]);
  // An entry with its own hour has no such line, so the mark stands there itself.
  assert.deepEqual(reads(dayRows([entry("report", at(8))], by(AGENT), since(at(1)))), ["new/first", "report/part"]);
  // Later in the day both are there, the hour closest to its words.
  assert.deepEqual(reads(dayRows([entry("you", at(8), "Готово"), entry("them", at(21), "Твій день")], by(COACH), since(at(9)))), [
    "time/first", "you/close", "new/turn", "time/close", "them/close",
  ]);
});

test("neighbours of a gathering kind are one row, and an unread one never joins the read", () => {
  const checks = Array.from({ length: 6 }, (_, index) => entry("check", at(10 + index)));
  const gathers = by({ check: { stands: "turn", ownTime: true, gathers: true } });
  const rows = dayRows(checks, gathers);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.type === "entry" && rows[0]!.entries.length, 6);
  assert.deepEqual(reads(dayRows(checks, gathers, since(at(12, 30)))), ["check+check+check/first", "new/turn", "check+check+check/part"]);
});
