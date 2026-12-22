// How days and folded time are named.
import { test } from "node:test";
import assert from "node:assert/strict";
import { standingLabels } from "../src/labels.ts";

const plain = (text: string): string => text.replace(/[\u00a0\u202f\u2009]/g, " ");

test("days carry their weekday, and today and yesterday say so", () => {
  const uk = standingLabels("uk", "Europe/Kyiv", "2026-12-15");
  assert.equal(uk.heading("2026-12-15"), "Сьогодні, вівторок, 15 грудня");
  assert.match(uk.heading("2026-12-14"), /^[УВ]чора, понеділок, 14 грудня$/);
  assert.equal(uk.heading("2026-12-13"), "Неділя, 13 грудня");
  assert.match(plain(uk.heading("2025-11-03")), /^Понеділок, 3 листопада 2025/);
  assert.equal(standingLabels("en", "Europe/Kyiv", "2026-12-15").heading("2026-12-15"), "Today, Tuesday, December 15");
  assert.match(standingLabels("ar", "UTC", "2026-12-15").heading("2026-12-15"), /^اليوم، الثلاثاء/);
  assert.match(standingLabels("zh-CN", "UTC", "2026-12-15").heading("2026-12-15"), /^今天，12月15日/);
});

test("folded time is named by its size, with the year when it is another one", () => {
  const uk = standingLabels("uk", "Europe/Kyiv", "2026-12-15");
  const span = (unit: "day" | "week" | "month" | "year", start: string, end: string) => plain(uk.span({ unit, start, end }));
  assert.match(span("week", "2026-11-30", "2026-12-06"), /^30 листопада\s?–\s?6 грудня$/);
  assert.match(span("week", "2026-12-07", "2026-12-13"), /^7\s?–\s?13 грудня$/);
  assert.equal(span("month", "2026-10-01", "2026-10-31"), "Жовтень");
  assert.match(span("month", "2025-10-01", "2025-10-31"), /^Жовтень 2025/);
  assert.equal(span("year", "2024-01-01", "2024-12-31"), "2024");
  assert.equal(span("day", "2026-12-13", "2026-12-13"), "Неділя, 13 грудня");
});

test("the clock is the conversation's, not the reader's device", () => {
  const at = Date.UTC(2026, 11, 15, 12, 5);
  assert.equal(standingLabels("uk", "Europe/Kyiv", "2026-12-15").time(at), "14:05");
  assert.equal(standingLabels("uk", "UTC", "2026-12-15").time(at), "12:05");
});
