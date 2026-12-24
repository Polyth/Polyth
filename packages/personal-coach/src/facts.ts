/**
 * Coach stage 2: server facts for the Today ring and the Path screen. Pure
 * functions over a plain snapshot of the store's records: no I/O, no clock
 * (callers pass `today`), no model. `factsLoad.ts` reads the store.
 *
 * Every number here is counted from records; nothing is estimated except the
 * projection, which is a stated linear fit that refuses to answer without
 * enough data.
 */
import {
  classifyDay, localDateAt, routineDueOn, shiftLocalDate, startOfLocalDay,
  type LocalDate,
} from "./home.ts";
import type { CoachPracticeHold, CoachRoutine } from "./index.ts";
import { holdAppliesOn } from "./holds.ts";

const DAY_MS = 86_400_000;

/** Thresholds, in one place so the README and the tests quote the same numbers. */
export const FACTS = {
  regularityDays: 30,
  /** How far back the loader reads: covers the 30-day window, a month and the weekday fit. */
  historyDays: 56,
  bestWeekdayMinSpanDays: 21,
  bestWeekdayMinPlannedPerDay: 3,
  projectionWindowDays: 42,
  projectionMinEntries: 3,
  projectionMinSpanDays: 7,
  projectionMaxDaysAhead: 730,
  strongWeekMinPracticeDays: 4,
  milestones: [25, 50, 75, 100],
} as const;

/** The heat-map vocabulary. `open` is today with nothing done yet: neither missed nor future. */
export type HeatState = "done" | "partial" | "missed" | "rest" | "future" | "open";

/** What the pure functions read. Counts per local day are built by the loader. */
export interface FactsSnapshot {
  timeZone: string;
  today: LocalDate;
  /** Active routines only, as in `home.week`. */
  routines: readonly CoachRoutine[];
  /** Non-cancelled commitments planned on a day, by `dateKey`. */
  plannedByDay: ReadonlyMap<string, number>;
  /** Commitments completed on a day, by `dateKey`. */
  completedByDay: ReadonlyMap<string, number>;
  /** Routine occurrences resolved on a day. */
  occurrences: readonly { routineId: string; dateKey: string; status: "done" | "skipped" }[];
  /** Active holds: a held due practice is neither skipped nor missed. */
  holds?: readonly CoachPracticeHold[];
}

export interface DayFacts {
  dateKey: string;
  weekday: number;
  due: number;
  done: number;
  state: HeatState;
}

const doneByDay = (snapshot: FactsSnapshot): Map<string, number> => {
  const map = new Map<string, number>();
  for (const o of snapshot.occurrences) if (o.status === "done") map.set(o.dateKey, (map.get(o.dateKey) ?? 0) + 1);
  return map;
};

/**
 * One day's counts and state by the `home.week` rule (`classifyDay`): due =
 * routines due by cadence plus planned commitments, done = routine
 * occurrences plus completed commitments. After today the day is `future`.
 */
export function dayFacts(snapshot: FactsSnapshot, day: LocalDate, practiceDone: Map<string, number> = doneByDay(snapshot)): DayFacts {
  const held = new Set((snapshot.holds ?? []).filter((hold) => holdAppliesOn(hold, day.key)).map((hold) => hold.itemId));
  const due = snapshot.routines.filter((r) => !held.has(r.id) && routineDueOn(r, day, snapshot.timeZone)).length + (snapshot.plannedByDay.get(day.key) ?? 0);
  const done = (practiceDone.get(day.key) ?? 0) + (snapshot.completedByDay.get(day.key) ?? 0);
  const state: HeatState = day.ordinal > snapshot.today.ordinal ? "future" : classifyDay(due, done, day.ordinal === snapshot.today.ordinal);
  return { dateKey: day.key, weekday: day.weekDay, due, done, state };
}

/** The day ring is `home.today.count`, relabelled; it is never recounted. */
export const ringOf = (count: { done: number; total: number }): { done: number; due: number } =>
  ({ done: count.done, due: count.total });

export const lastDays = (snapshot: FactsSnapshot, n: number): DayFacts[] => {
  const practiceDone = doneByDay(snapshot);
  const out: DayFacts[] = [];
  for (let delta = -(n - 1); delta <= 0; delta++) out.push(dayFacts(snapshot, shiftLocalDate(snapshot.today, delta, snapshot.timeZone), practiceDone));
  return out;
};

// --- regularity -------------------------------------------------------------

export interface Regularity {
  /** Share of planned days with practice, 0–100, or null with no planned day. */
  pct: number | null;
  planned: number;
  practiced: number;
}

/** A planned day counts once it is over or already practiced; today still open is neither. */
function regularityOf(days: readonly DayFacts[]): Regularity {
  let planned = 0;
  let practiced = 0;
  for (const d of days) {
    if (d.state === "done" || d.state === "partial") { planned++; practiced++; }
    else if (d.state === "missed") planned++;
  }
  return { pct: planned === 0 ? null : Math.round((practiced / planned) * 100), planned, practiced };
}

export interface RegularityFacts {
  last30: Regularity;
  month: Regularity;
  /** 0 = Sunday. Null with fewer than three weeks of planned days. */
  bestWeekday: number | null;
}

export function monthStart(today: LocalDate, timeZone: string): LocalDate {
  return shiftLocalDate(today, 1 - today.day, timeZone);
}

export function regularityFacts(snapshot: FactsSnapshot): RegularityFacts {
  const days = lastDays(snapshot, FACTS.historyDays);
  const last30 = regularityOf(days.slice(-FACTS.regularityDays));
  const first = monthStart(snapshot.today, snapshot.timeZone);
  const month = regularityOf(days.filter((d) => d.dateKey >= first.key));

  // Best weekday: needs planned days across three weeks, and three planned
  // occurrences of a weekday before it may win; ties go to the later weekday
  // number in Monday-first order, so the answer never flips on equal data.
  const planned = days.filter((d) => d.state === "done" || d.state === "partial" || d.state === "missed");
  let bestWeekday: number | null = null;
  if (planned.length > 0) {
    const oldest = days.find((d) => d.state === "done" || d.state === "partial" || d.state === "missed")!;
    const span = Math.round((Date.parse(`${snapshot.today.key}T00:00:00Z`) - Date.parse(`${oldest.dateKey}T00:00:00Z`)) / DAY_MS);
    if (span >= FACTS.bestWeekdayMinSpanDays) {
      let bestRate = 0;
      for (const order of [1, 2, 3, 4, 5, 6, 0]) {
        const mine = planned.filter((d) => d.weekday === order);
        if (mine.length < FACTS.bestWeekdayMinPlannedPerDay) continue;
        const rate = mine.filter((d) => d.state !== "missed").length / mine.length;
        if (rate > 0 && rate >= bestRate) { bestRate = rate; bestWeekday = order; }
      }
    }
  }
  return { last30, month, bestWeekday };
}

/** Consecutive 7-day windows ending today, each with at least four practice days. */
export function weeksInRow(snapshot: FactsSnapshot, maxWeeks = Math.floor(FACTS.historyDays / 7)): { weeks: number; practiceDays: number; plannedDays: number } {
  const days = lastDays(snapshot, maxWeeks * 7);
  let weeks = 0;
  let firstWindow = { practiceDays: 0, plannedDays: 0 };
  for (let w = 0; w < maxWeeks; w++) {
    const window = days.slice(days.length - 7 * (w + 1), days.length - 7 * w);
    const practiceDays = window.filter((d) => d.state === "done" || d.state === "partial").length;
    const plannedDays = window.filter((d) => d.state !== "rest" && d.state !== "future").length;
    if (w === 0) firstWindow = { practiceDays, plannedDays };
    if (practiceDays < FACTS.strongWeekMinPracticeDays) break;
    weeks++;
  }
  return { weeks, ...firstWindow };
}

// --- month map and week of practices ------------------------------------------

export interface MonthMap {
  /** `YYYY-MM` of the calendar month in the Coach time zone. */
  month: string;
  days: DayFacts[];
}

export function monthMap(snapshot: FactsSnapshot): MonthMap {
  const { today, timeZone } = snapshot;
  const length = new Date(Date.UTC(today.year, today.month, 0)).getUTCDate();
  const first = monthStart(today, timeZone);
  const practiceDone = doneByDay(snapshot);
  const days: DayFacts[] = [];
  for (let i = 0; i < length; i++) days.push(dayFacts(snapshot, shiftLocalDate(first, i, timeZone), practiceDone));
  return { month: first.key.slice(0, 7), days };
}

export interface PracticeDay { dateKey: string; due: boolean; done: boolean; skipped: boolean }

export interface PracticeWeekRow {
  routineId: string;
  title: string;
  /** The last seven days, by rhythm alone. */
  days: PracticeDay[];
  /** Monday to Sunday of this week; a day it rests for the sake of health is not due. */
  week: PracticeDay[];
  /** The nearest day it is still for, today included; null while it rests. */
  next: string | null;
}

/** Per active routine: what each of the last seven days and of this week's days holds, and when it is next. */
export function practicesWeek(snapshot: FactsSnapshot): PracticeWeekRow[] {
  const { today, timeZone, holds = [] } = snapshot;
  const span = (from: number): LocalDate[] => Array.from({ length: 7 }, (_, index) => shiftLocalDate(today, from + index, timeZone));
  const [last, week] = [span(-6), span(-((today.weekDay + 6) % 7))];
  const status = new Map(snapshot.occurrences.map((o) => [`${o.routineId}|${o.dateKey}`, o.status] as const));
  return snapshot.routines.map((routine) => {
    const mine = holds.filter(({ itemId }) => itemId === routine.id);
    const rests = (day: LocalDate): boolean => mine.some((hold) => holdAppliesOn(hold, day.key));
    const on = (day: LocalDate): PracticeDay => {
      const s = status.get(`${routine.id}|${day.key}`);
      return { dateKey: day.key, due: routineDueOn(routine, day, timeZone), done: s === "done", skipped: s === "skipped" };
    };
    const next = (): string | null => {
      if (mine.some((hold) => hold.scope === "until_better" && holdAppliesOn(hold, today.key))) return null;
      const far = routine.cadence.kind === "interval" ? routine.cadence.everyDays : 7;
      for (let ahead = 0; ahead <= far; ahead++) {
        const day = shiftLocalDate(today, ahead, timeZone);
        const { due, done, skipped } = on(day);
        if (due && !done && !skipped && !rests(day)) return day.key;
      }
      return null;
    };
    return {
      routineId: routine.id, title: routine.title, days: last.map(on),
      week: week.map((day) => { const facts = on(day); return { ...facts, due: facts.due && !rests(day) }; }),
      next: next(),
    };
  });
}

// --- goal: progress, milestones, projection ------------------------------------

export interface MeasureInput { baseline: number; target: number }
export interface EntryInput { at: number; value: number }

/** Fraction of the way from baseline to target (negative before the baseline, above 1 past the target). */
export function progressOf(measure: MeasureInput, value: number): number | null {
  const span = measure.target - measure.baseline;
  return span === 0 ? null : (value - measure.baseline) / span;
}

export interface Milestone { pct: number; reachedAt: number | null; dateKey: string | null }

const EPS = 1e-9;

/**
 * 25/50/75/100 % of the way from baseline to target, each with the first
 * entry that crossed it. Direction-free (decreasing goals work) and
 * tolerant of decimal noise. Empty when baseline equals target.
 */
export function milestonesOf(measure: MeasureInput, entries: readonly EntryInput[], timeZone: string): Milestone[] {
  if (measure.baseline === measure.target) return [];
  const ordered = [...entries].sort((a, b) => a.at - b.at);
  return FACTS.milestones.map((pct) => {
    const hit = ordered.find((e) => (progressOf(measure, e.value) ?? -Infinity) >= pct / 100 - EPS);
    return { pct, reachedAt: hit?.at ?? null, dateKey: hit ? localDateAt(hit.at, timeZone).key : null };
  });
}

export type ProjectionReason =
  | "too-few-entries" | "too-short-span" | "no-trend" | "away-from-target" | "reached" | "too-far";

export interface Projection { at: number | null; dateKey: string | null; reason: ProjectionReason | null }

/**
 * Least-squares line through the measure entries of the last 42 days. Only
 * with three or more entries spanning a week or more and a slope toward the
 * target; the date is the day the line meets the target, never earlier than
 * today and never more than two years out.
 */
export function projectionOf(measure: MeasureInput, entries: readonly EntryInput[], now: number, timeZone: string): Projection {
  const none = (reason: ProjectionReason): Projection => ({ at: null, dateKey: null, reason });
  const window = entries.filter((e) => e.at <= now && e.at >= now - FACTS.projectionWindowDays * DAY_MS).sort((a, b) => a.at - b.at);
  if (window.length < FACTS.projectionMinEntries) return none("too-few-entries");
  const t0 = window[0]!.at;
  if (window[window.length - 1]!.at - t0 < FACTS.projectionMinSpanDays * DAY_MS) return none("too-short-span");
  const latest = window[window.length - 1]!.value;
  const direction = Math.sign(measure.target - measure.baseline);
  if (direction === 0 || (latest - measure.target) * direction >= -EPS) return none("reached");

  const xs = window.map((e) => (e.at - t0) / DAY_MS);
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = window.reduce((a, e) => a + e.value, 0) / n;
  let sxx = 0;
  let sxy = 0;
  window.forEach((e, i) => { sxx += (xs[i]! - mx) ** 2; sxy += (xs[i]! - mx) * (e.value - my); });
  const slope = sxy / sxx;
  if (!Number.isFinite(slope) || Math.abs(slope) < EPS) return none("no-trend");
  if (Math.sign(slope) !== direction) return none("away-from-target");

  const days = (measure.target - (my - slope * mx)) / slope;
  const at = Math.max(now, t0 + days * DAY_MS);
  if (at - now > FACTS.projectionMaxDaysAhead * DAY_MS) return none("too-far");
  const day = localDateAt(at, timeZone);
  // Rounded to a day: the instant is local noon of that day.
  return { at: startOfLocalDay(day, timeZone) + 12 * 3_600_000, dateKey: day.key, reason: null };
}
