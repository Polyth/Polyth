import assert from "node:assert/strict";
import test from "node:test";
import {
  dayOf, daysBetween, endOfMonth, isDay, isMonth, isTimeZone, shiftDay, shiftMonth, startOfDay, weekOf,
} from "../src/days.ts";

test("a day begins at local midnight in any zone, also across a clock change", () => {
  for (const [day, zone, iso] of [
    ["2026-12-21", "Europe/Kyiv", "2026-12-20T22:00:00.000Z"],
    // Summer time begins (29 March) and ends (25 October) in Kyiv.
    ["2026-03-29", "Europe/Kyiv", "2026-03-28T22:00:00.000Z"],
    ["2026-03-30", "Europe/Kyiv", "2026-03-29T21:00:00.000Z"],
    ["2026-10-26", "Europe/Kyiv", "2026-10-25T22:00:00.000Z"],
    ["2026-12-21", "Pacific/Kiritimati", "2026-12-20T10:00:00.000Z"],
    ["2026-12-21", "America/Los_Angeles", "2026-12-21T08:00:00.000Z"],
    // Midnight itself is skipped in Santiago on this day.
    ["2026-09-06", "America/Santiago", "2026-09-06T04:00:00.000Z"],
  ] as const) {
    const start = startOfDay(day, zone);
    assert.equal(new Date(start).toISOString(), iso, `${day} ${zone}`);
    assert.equal(dayOf(start, zone), day);
    assert.notEqual(dayOf(start - 1, zone), day);
  }
});

test("civil arithmetic never touches a clock", () => {
  assert.equal(shiftDay("2026-03-28", 2), "2026-03-30");
  assert.equal(shiftDay("2024-02-28", 1), "2024-02-29");
  assert.equal(daysBetween("2026-10-24", "2026-10-26"), 2);
  assert.equal(weekOf("2026-12-21"), "2026-12-21");
  assert.equal(weekOf("2026-12-20"), "2026-12-14");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  assert.equal(shiftMonth("2025-12", 1), "2026-01");
  assert.equal(endOfMonth("2024-02"), "2024-02-29");
});

test("only real dates and zones pass", () => {
  assert.ok(isDay("2024-02-29"));
  for (const bad of ["2026-02-29", "2026-13-01", "2026-1-1", "", null, 5]) assert.equal(isDay(bad), false, String(bad));
  assert.ok(isMonth("2026-12"));
  assert.equal(isMonth("2026-00"), false);
  assert.ok(isTimeZone("Europe/Kyiv"));
  assert.equal(isTimeZone("Mars/Olympus"), false);
});
