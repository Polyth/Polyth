import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FACTS, dayFacts, milestonesOf, monthMap, practicesWeek, projectionOf, regularityFacts, ringOf, weeksInRow,
  type FactsSnapshot,
} from "../src/facts.ts";
import { localDateAt, shiftLocalDate } from "../src/home.ts";
import type { CoachRoutine } from "../src/index.ts";

const DAY = 86_400_000;
const at = (iso: string): number => Date.parse(iso);

const routine = (id: string, createdIso: string, cadence: CoachRoutine["cadence"] = { kind: "daily" }): CoachRoutine => ({
  id, title: `Routine ${id}`, cadence, status: "active", createdAt: at(createdIso), updatedAt: at(createdIso),
});

function snapshot(input: {
  now: string; zone?: string; routines?: CoachRoutine[];
  planned?: Record<string, number>; completed?: Record<string, number>;
  done?: Array<[string, string]>; skipped?: Array<[string, string]>;
}): FactsSnapshot {
  const timeZone = input.zone ?? "UTC";
  return {
    timeZone,
    today: localDateAt(at(input.now), timeZone),
    routines: input.routines ?? [],
    plannedByDay: new Map(Object.entries(input.planned ?? {})),
    completedByDay: new Map(Object.entries(input.completed ?? {})),
    occurrences: [
      ...(input.done ?? []).map(([routineId, dateKey]) => ({ routineId, dateKey, status: "done" as const })),
      ...(input.skipped ?? []).map(([routineId, dateKey]) => ({ routineId, dateKey, status: "skipped" as const })),
    ],
  };
}

/** Practice every day from `from` (inclusive) to `to` (inclusive) in UTC. */
const daysBetween = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = at(`${from}T00:00:00Z`); t <= at(`${to}T00:00:00Z`); t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

test("the ring is the home count, relabelled", () => {
  assert.deepEqual(ringOf({ done: 2, total: 5 }), { done: 2, due: 5 });
});

test("a day follows the home.week rules: rest, done, partial, open, missed, future", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z"), routine("b", "2026-01-01T00:00:00Z")];
  const s = snapshot({ now: "2026-12-18T12:00:00Z", routines: r, done: [["a", "2026-12-17"], ["b", "2026-12-17"], ["a", "2026-12-16"]] });
  const at_ = (key: string) => dayFacts(s, localDateAt(at(`${key}T12:00:00Z`), "UTC"));
  assert.equal(at_("2026-12-17").state, "done");
  assert.equal(at_("2026-12-16").state, "partial");
  assert.equal(at_("2026-12-15").state, "missed");
  assert.equal(at_("2026-12-18").state, "open");
  assert.equal(at_("2026-12-19").state, "future");
  const none = snapshot({ now: "2026-12-18T12:00:00Z" });
  assert.equal(dayFacts(none, none.today).state, "rest", "an empty day is a rest day, not a miss");
  assert.equal(dayFacts(none, none.today).due, 0);
});

test("a routine does not count before it existed, and weekly cadence makes rest days", () => {
  const weekly = routine("w", "2026-12-10T08:00:00Z", { kind: "weekly", days: [1, 4] }); // Mon, Thu
  const s = snapshot({ now: "2026-12-18T12:00:00Z", routines: [weekly], done: [["w", "2026-12-17"]] });
  const states = Object.fromEntries(monthMap(s).days.map((d) => [d.dateKey, d.state]));
  assert.equal(states["2026-12-03"], "rest", "Thursday before the routine was created");
  assert.equal(states["2026-12-10"], "missed");
  assert.equal(states["2026-12-17"], "done");
  assert.equal(states["2026-12-16"], "rest");
});

test("the month map covers the whole calendar month and flips at the boundary", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z")];
  const dec = monthMap(snapshot({ now: "2026-12-31T12:00:00Z", routines: r }));
  assert.equal(dec.month, "2026-12");
  assert.equal(dec.days.length, 31);
  assert.equal(dec.days[0]!.dateKey, "2026-12-01");
  assert.equal(dec.days[30]!.state, "open");
  const jan = monthMap(snapshot({ now: "2027-01-01T12:00:00Z", routines: r }));
  assert.equal(jan.month, "2027-01");
  assert.equal(jan.days[0]!.state, "open");
  assert.ok(jan.days.slice(1).every((d) => d.state === "future"));
  const feb = monthMap(snapshot({ now: "2028-02-10T12:00:00Z" }));
  assert.equal(feb.days.length, 29, "leap year");
});

test("a time zone near midnight decides the day, month and weekday", () => {
  // 22:30 UTC on 30 Nov is already 1 Dec in Kyiv.
  const instant = "2026-11-30T22:30:00Z";
  const utc = monthMap(snapshot({ now: instant, zone: "UTC" }));
  const kyiv = monthMap(snapshot({ now: instant, zone: "Europe/Kyiv" }));
  assert.equal(utc.month, "2026-11");
  assert.equal(kyiv.month, "2026-12");
  const r = [routine("a", "2026-01-01T00:00:00Z")];
  const s = snapshot({ now: instant, zone: "Europe/Kyiv", routines: r, done: [["a", "2026-12-01"]] });
  assert.equal(dayFacts(s, s.today).state, "done");
  assert.equal(s.today.key, "2026-12-01");
});

test("regularity counts practiced over planned days and leaves today open out", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z")];
  // 10 past days (Dec 8–17): practice on 6 of them. Today (18th) is open.
  const practiced = ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-12", "2026-12-14", "2026-12-17"];
  const s = snapshot({ now: "2026-12-18T12:00:00Z", routines: [{ ...r[0]!, createdAt: at("2026-12-08T00:00:00Z") }], done: practiced.map((d) => ["a", d] as [string, string]) });
  const f = regularityFacts(s);
  assert.deepEqual(f.last30, { pct: 60, planned: 10, practiced: 6 });
  assert.deepEqual(f.month, { pct: 60, planned: 10, practiced: 6 });
  assert.equal(f.bestWeekday, null, "ten days are not three weeks");
  const empty = regularityFacts(snapshot({ now: "2026-12-18T12:00:00Z" }));
  assert.equal(empty.last30.pct, null);
  assert.equal(empty.month.pct, null);
});

test("the calendar month window starts on the 1st while last 30 days reach into the previous month", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z")];
  const done = daysBetween("2026-11-20", "2026-11-30").map((d) => ["a", d] as [string, string]);
  const s = snapshot({ now: "2026-12-05T12:00:00Z", routines: r, done });
  const f = regularityFacts(s);
  assert.deepEqual(f.month, { pct: 0, planned: 4, practiced: 0 }, "Dec 1–4, today open");
  assert.equal(f.last30.practiced, 11);
});

test("the best weekday needs three weeks and three planned occurrences", () => {
  const weekly = routine("w", "2026-10-01T00:00:00Z", { kind: "weekly", days: [1, 3] }); // Mon, Wed
  // Mondays all done, Wednesdays never, over 8 weeks ending Sun 2026-12-13.
  const mondays = daysBetween("2026-10-19", "2026-12-13").filter((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 1);
  const s = snapshot({ now: "2026-12-14T12:00:00Z", routines: [weekly], done: mondays.map((d) => ["w", d] as [string, string]) });
  assert.equal(regularityFacts(s).bestWeekday, 1);
  const young = snapshot({ now: "2026-10-12T12:00:00Z", routines: [weekly], done: [["w", "2026-10-05"]] });
  assert.equal(regularityFacts(young).bestWeekday, null);
});

test("weeks in a row need four practice days in each 7-day window", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z")];
  const strong = (from: string, to: string) => daysBetween(from, to);
  // Windows ending 2026-12-18: Dec 12–18, Dec 5–11, Nov 28–Dec 4 (only 3 days).
  const done = [
    ...strong("2026-12-12", "2026-12-15"), ...strong("2026-12-05", "2026-12-08"), ...strong("2026-11-28", "2026-11-30"),
  ].map((d) => ["a", d] as [string, string]);
  const w = weeksInRow(snapshot({ now: "2026-12-18T12:00:00Z", routines: r, done }));
  assert.equal(w.weeks, 2);
  assert.equal(w.practiceDays, 4);
  assert.equal(weeksInRow(snapshot({ now: "2026-12-18T12:00:00Z", routines: r })).weeks, 0);
});

test("this week lists due, done and skipped per routine and day", () => {
  const r = [routine("a", "2026-01-01T00:00:00Z", { kind: "weekly", days: [1, 5] })]; // Mon, Fri
  const s = snapshot({ now: "2026-12-18T12:00:00Z", routines: r, done: [["a", "2026-12-14"]], skipped: [["a", "2026-12-18"]] });
  const [row] = practicesWeek(s);
  assert.equal(row!.days.length, 7);
  assert.deepEqual(row!.days.filter((d) => d.due).map((d) => d.dateKey), ["2026-12-14", "2026-12-18"]);
  assert.equal(row!.days.find((d) => d.dateKey === "2026-12-14")!.done, true);
  assert.equal(row!.days.find((d) => d.dateKey === "2026-12-18")!.skipped, true);
});

test("this week runs from Monday to Sunday, days ahead included, and knows the next day", () => {
  const thursday = "2026-12-17T12:00:00Z";
  const week = (one: CoachRoutine, more: Partial<FactsSnapshot> = {}, now = thursday) => practicesWeek({ ...snapshot({ now, routines: [one], done: [["a", "2026-12-14"]] }), ...more })[0]!;
  const due = (row: ReturnType<typeof week>) => row.week.filter((d) => d.due).map((d) => d.dateKey.slice(-2)).join(" ");
  const weekdays = week(routine("a", "2026-01-01T00:00:00Z", { kind: "weekly", days: [1, 4, 0] }));
  assert.deepEqual([weekdays.week[0]!.dateKey, weekdays.week[6]!.dateKey], ["2026-12-14", "2026-12-20"]);
  assert.equal(due(weekdays), "14 17 20");
  assert.equal(weekdays.week[0]!.done, true);
  assert.equal(weekdays.next, "2026-12-17", "today is still open");
  // The server alone knows where an interval began.
  const everyThird = week(routine("a", "2026-12-15T09:00:00Z", { kind: "interval", everyDays: 3 }));
  assert.equal(due(everyThird), "15 18");
  assert.equal(everyThird.next, "2026-12-18");
  const answered = week(routine("a", "2026-01-01T00:00:00Z", { kind: "weekly", days: [4] }), { occurrences: [{ routineId: "a", dateKey: "2026-12-17", status: "skipped" }] });
  assert.equal(answered.next, "2026-12-24");
  assert.equal(week(routine("a", "2026-01-01T00:00:00Z"), {}, "2026-12-20T12:00:00Z").week[0]!.dateKey, "2026-12-14", "Sunday ends the week");
});

test("another rhythm does not reach back: days before it are judged by the one that stood then", () => {
  const wednesday = at("2026-12-16T10:00:00Z");
  const due = (cadence: CoachRoutine["cadence"], earlier: CoachRoutine["earlier"]) => {
    const one = { ...routine("a", "2026-01-01T00:00:00Z", cadence), ...(earlier ? { earlier } : {}) };
    return practicesWeek(snapshot({ now: "2026-12-17T12:00:00Z", routines: [one] }))[0]!.week.filter((d) => d.due).map((d) => d.dateKey.slice(-2)).join(" ");
  };
  const monday = { kind: "weekly" as const, days: [1] };
  assert.equal(due({ kind: "daily" }, [{ cadence: monday, until: wednesday }]), "14 16 17 18 19 20", "Tuesday was never planned");
  assert.equal(due(monday, [{ cadence: { kind: "daily" }, until: wednesday }]), "14 15", "and what was planned stays so");
  assert.equal(due({ kind: "interval", everyDays: 3 }, [{ cadence: monday, until: wednesday }]), "14 16 19", "an interval begins with the change");
  const twice = [{ cadence: monday, until: at("2026-12-15T09:00:00Z") }, { cadence: { kind: "daily" as const }, until: wednesday }];
  assert.equal(due({ kind: "weekly", days: [6] }, twice), "14 15 19");
});

test("a day it rests for the sake of health is neither due nor next", () => {
  const daily = routine("a", "2026-01-01T00:00:00Z");
  const hold = (scope: "today" | "until_better", dateKey: string) => [{ id: "h", itemId: "a", scope, reason: "knee", dateKey, createdAt: 0 }] as unknown as FactsSnapshot["holds"];
  const of = (holds: FactsSnapshot["holds"]) => practicesWeek({ ...snapshot({ now: "2026-12-17T12:00:00Z", routines: [daily] }), ...(holds ? { holds } : {}) })[0]!;
  const today = of(hold("today", "2026-12-17"));
  assert.deepEqual([today.week[3]!.due, today.week[4]!.due, today.next], [false, true, "2026-12-18"]);
  const until = of(hold("until_better", "2026-12-16"));
  assert.deepEqual(until.week.map((d) => d.due), [true, true, false, false, false, false, false]);
  assert.equal(until.next, null);
});

const entries = (rows: Array<[string, number]>) => rows.map(([iso, value]) => ({ at: at(iso), value }));

test("milestones for an increasing goal carry the first crossing date", () => {
  const m = milestonesOf({ baseline: 0, target: 100 }, entries([
    ["2026-11-01T10:00:00Z", 10], ["2026-11-10T10:00:00Z", 30], ["2026-11-20T10:00:00Z", 20], ["2026-12-01T10:00:00Z", 80],
  ]), "UTC");
  assert.deepEqual(m.map((x) => [x.pct, x.dateKey]), [[25, "2026-11-10"], [50, "2026-12-01"], [75, "2026-12-01"], [100, null]]);
  assert.equal(m[3]!.reachedAt, null);
});

test("milestones work for a decreasing goal with decimals", () => {
  const m = milestonesOf({ baseline: 92.5, target: 82.5 }, entries([
    ["2026-11-01T10:00:00Z", 92.0], ["2026-11-08T10:00:00Z", 90.0], ["2026-11-15T10:00:00Z", 87.5], ["2026-11-22T10:00:00Z", 82.4],
  ]), "UTC");
  assert.deepEqual(m.map((x) => x.dateKey), ["2026-11-08", "2026-11-15", "2026-11-22", "2026-11-22"]);
  // 0.1 + 0.2 style noise must not push a threshold over.
  const edge = milestonesOf({ baseline: 0, target: 0.4 }, entries([["2026-11-01T10:00:00Z", 0.1]]), "UTC");
  assert.equal(edge[0]!.dateKey, "2026-11-01", "0.1 of 0.4 is exactly 25%");
  assert.deepEqual(milestonesOf({ baseline: 5, target: 5 }, entries([["2026-11-01T10:00:00Z", 5]]), "UTC"), []);
});

const NOW = at("2026-12-18T12:00:00Z");
const weekly = (start: string, step: number, count: number, from: number, each: number) =>
  Array.from({ length: count }, (_, i): [string, number] => [new Date(at(start) + i * step * DAY).toISOString(), from + i * each]);

test("projection: a steady decrease gives a day-rounded date at noon", () => {
  const p = projectionOf({ baseline: 92, target: 82 }, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 92, -1)), NOW, "UTC");
  // slope -1/7 per day, line hits 82 at day 70 from Nov 20.
  assert.equal(p.reason, null);
  assert.equal(p.dateKey, "2027-01-29");
  assert.equal(p.at! % (3_600_000), 0);
});

test("projection: decimals and increasing goals", () => {
  const p = projectionOf({ baseline: 40, target: 50 }, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 41.5, 0.5)), NOW, "UTC");
  assert.equal(p.reason, null);
  assert.ok(p.dateKey! > "2026-12-18");
});

test("projection refuses with too little data, naming why", () => {
  const m = { baseline: 92, target: 82 };
  assert.equal(projectionOf(m, entries(weekly("2026-12-10T09:00:00Z", 3, 2, 92, -1)), NOW, "UTC").reason, "too-few-entries");
  assert.equal(projectionOf(m, entries(weekly("2026-12-14T09:00:00Z", 1, 4, 92, -1)), NOW, "UTC").reason, "too-short-span");
  // Old entries fall out of the 42-day window.
  assert.equal(projectionOf(m, entries(weekly("2026-09-01T09:00:00Z", 7, 4, 92, -1)), NOW, "UTC").reason, "too-few-entries");
  assert.equal(projectionOf(m, [], NOW, "UTC").dateKey, null);
});

test("projection refuses a trend away from the target, or none", () => {
  const m = { baseline: 92, target: 82 };
  assert.equal(projectionOf(m, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 92, 1)), NOW, "UTC").reason, "away-from-target");
  assert.equal(projectionOf(m, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 90, 0)), NOW, "UTC").reason, "no-trend");
  assert.equal(projectionOf({ baseline: 40, target: 50 }, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 41, -1)), NOW, "UTC").reason, "away-from-target");
});

test("projection says reached once the latest entry is past the target, and refuses a far date", () => {
  assert.equal(projectionOf({ baseline: 92, target: 82 }, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 85, -1.5)), NOW, "UTC").reason, "reached");
  assert.equal(projectionOf({ baseline: 100, target: 0 }, entries(weekly("2026-11-20T09:00:00Z", 7, 4, 100, -0.1)), NOW, "UTC").reason, "too-far");
});

test("thresholds are the documented ones", () => {
  assert.equal(FACTS.projectionWindowDays, 42);
  assert.equal(FACTS.projectionMinEntries, 3);
  assert.equal(FACTS.projectionMinSpanDays, 7);
  assert.equal(shiftLocalDate(localDateAt(NOW, "UTC"), -1, "UTC").key, "2026-12-17");
});
