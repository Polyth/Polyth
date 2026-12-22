import assert from "node:assert/strict";
import test from "node:test";
import type { StandingDayDto } from "@polyth/contracts/standing";
import { pathToDay, telescope, unfold } from "../src/telescope.ts";
import { shiftDay } from "../src/days.ts";

const day = (key: string, kinds: Record<string, number> = { you: 1, them: 1 }): StandingDayDto => ({ day: key, from: 0, to: 0, kinds });
const every = (from: string, to: string): StandingDayDto[] => {
  const days: StandingDayDto[] = [];
  for (let key = from; key <= to; key = shiftDay(key, 1)) days.push(day(key));
  return days;
};

test("near days stay whole, then weeks, months and years", () => {
  const spans = telescope(every("2024-11-01", "2026-12-23"), "2026-12-23");
  const units = spans.map((span) => span.unit);
  // Sorted from far to near, never back and forth.
  assert.deepEqual([...new Set(units)], ["year", "month", "week", "day"]);
  assert.deepEqual(spans.filter((span) => span.unit === "year").map((span) => span.key), ["year:2024"]);
  assert.equal(spans.filter((span) => span.unit === "month").length, 22); // January 2025 .. October 2026
  assert.deepEqual(spans.filter((span) => span.unit === "day").map((span) => span.start).slice(0, 1), ["2026-12-14"]);
  assert.equal(spans.filter((span) => span.unit === "day").length, 10);
  // More than two years of daily talk is still about forty lines.
  assert.ok(spans.length <= 40, `${spans.length} lines`);
  assert.equal(spans.reduce((sum, span) => sum + span.days.length, 0), every("2024-11-01", "2026-12-23").length);
});

test("yesterday is a day of its own on a Monday, and on the first of a month", () => {
  assert.equal(telescope([day("2026-12-20"), day("2026-12-21")], "2026-12-21")[0]!.unit, "day");
  assert.equal(telescope([day("2026-11-30"), day("2026-12-01")], "2026-12-01")[0]!.unit, "day");
});

test("a week next to a folded month names only its own days", () => {
  const spans = telescope(every("2026-10-26", "2026-11-08"), "2026-12-21");
  assert.deepEqual(spans.map(({ key, start, end }) => [key, start, end]), [
    ["month:2026-10", "2026-10-01", "2026-10-31"],
    ["week:2026-10-26", "2026-11-01", "2026-11-01"],
    ["week:2026-11-02", "2026-11-02", "2026-11-08"],
  ]);
});

test("a span opens into its parts and says how to reach a day", () => {
  const spans = telescope([day("2024-05-04"), day("2024-05-09"), day("2024-07-01", { measure: 2 }), day("2026-12-20")], "2026-12-21");
  assert.deepEqual(unfold(spans[0]!).map((span) => span.key), ["month:2024-05", "month:2024-07"]);
  assert.deepEqual(unfold(unfold(spans[0]!)[0]!).map((span) => span.key), ["day:2024-05-04", "day:2024-05-09"]);
  assert.equal(spans[0]!.kinds.measure, 2);
  assert.deepEqual(pathToDay(spans, "2024-05-09"), ["year:2024", "month:2024-05", "day:2024-05-09"]);
  assert.deepEqual(pathToDay(spans, "2026-12-20"), ["day:2026-12-20"]);
  assert.deepEqual(pathToDay(spans, "2024-05-05"), []);
});
