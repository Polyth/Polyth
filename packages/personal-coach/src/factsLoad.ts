/**
 * Coach stage 2: the I/O side of the facts engine. Reads the store (bounded,
 * indexed queries), hands plain snapshots to `facts.ts` / `phrases.ts` and, for
 * the home phrase, remembers which line was shown in `coach_kv`.
 */
import {
  FACTS, lastDays, milestonesOf, monthMap, practicesWeek, progressOf, projectionOf, regularityFacts, ringOf,
  weeksInRow, type FactsSnapshot, type Milestone, type MonthMap, type PracticeWeekRow, type Projection, type Regularity,
} from "./facts.ts";
import {
  isCoachTimeZone, localDateAt, localDayWindow, shiftLocalDate,
} from "./home.ts";
import type { CoachGoal, CoachStore } from "./index.ts";
import { holdAppliesOn } from "./holds.ts";
import { PHRASE_KV_PREFIX, pickPhrase, type Phrase, type PhraseContext, type PhraseId } from "./phrases.ts";

const LIMIT = 500;
const RECENT_DAYS = 3;

export function snapshotOf(store: CoachStore, now: number): FactsSnapshot {
  const profile = store.profile();
  const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
  const today = localDateAt(now, timeZone);
  const first = shiftLocalDate(today, -(FACTS.historyDays - 1), timeZone);
  const span = { start: Math.max(0, localDayWindow(first, timeZone).start), end: localDayWindow(today, timeZone).end };
  const keyOf = (epochMs: number): string => localDateAt(epochMs, timeZone).key;
  const holds = store.listPracticeHolds({ activeOnly: true });
  const plannedByDay = new Map<string, number>();
  for (const item of store.listCommitments({ from: span.start, to: span.end, limit: LIMIT })) {
    if (item.status === "cancelled" || item.plannedFor === undefined) continue;
    const key = keyOf(item.plannedFor);
    if (holds.some((hold) => hold.itemId === item.id && holdAppliesOn(hold, key))) continue;
    plannedByDay.set(key, (plannedByDay.get(key) ?? 0) + 1);
  }
  const completedByDay = new Map<string, number>();
  for (const item of store.listDoneBetween(span, LIMIT)) {
    if (item.completedAt === undefined) continue;
    const key = keyOf(item.completedAt);
    completedByDay.set(key, (completedByDay.get(key) ?? 0) + 1);
  }
  const dateKeys: string[] = [];
  for (let delta = -(FACTS.historyDays - 1); delta <= 0; delta++) dateKeys.push(shiftLocalDate(today, delta, timeZone).key);
  const occurrences = store.listRoutineOccurrences({ dateKeys, limit: LIMIT })
    .map((o) => ({ routineId: o.routineId, dateKey: o.dateKey, status: o.status }));
  return { timeZone, today, routines: store.listRoutines("active"), plannedByDay, completedByDay, occurrences, holds };
}

/** The goal the Path screen is about: the one asked for, else the first active goal with a measure. */
export function pathGoal(store: CoachStore, goalId: string | undefined): CoachGoal | undefined {
  if (goalId) return store.getGoal(goalId);
  return store.listGoals("active").find((g) => g.measure);
}

export interface PathGoal {
  id: string;
  title: string;
  measure: { label: string; unit?: string; baseline: number; target: number };
  current: number | null;
  /** 0–100, clamped; null when baseline equals target. */
  progressPct: number | null;
  series: { at: number; dateKey: string; value: number }[];
  milestones: Milestone[];
  projection: Projection;
}

export interface CoachPath {
  date: string;
  goal: PathGoal | null;
  regularity: { last30: Regularity; month: Regularity; bestWeekday: number | null };
  month: MonthMap;
  practices: PracticeWeekRow[];
  /** Steps finished from Monday on. */
  finished: { id: string; goalId?: string; dateKey: string }[];
}

const SERIES_MAX = 120;

export function buildPath(store: CoachStore, now: number, goalId?: string): CoachPath {
  const snapshot = snapshotOf(store, now);
  const goal = pathGoal(store, goalId);
  let pathGoalOut: PathGoal | null = null;
  if (goal?.measure) {
    const m = goal.measure;
    const entries = store.listMeasureEntries(goal.id, LIMIT).map((e) => ({ at: e.createdAt, value: e.value }))
      .sort((a, b) => a.at - b.at);
    const measure = { baseline: m.baseline, target: m.target };
    const latest = entries[entries.length - 1];
    const fraction = latest ? progressOf(measure, latest.value) : null;
    pathGoalOut = {
      id: goal.id,
      title: goal.title,
      measure: { label: m.label, ...(m.unit ? { unit: m.unit } : {}), baseline: m.baseline, target: m.target },
      current: latest ? latest.value : null,
      progressPct: fraction === null ? null : Math.round(Math.min(1, Math.max(0, fraction)) * 1000) / 10,
      series: entries.slice(-SERIES_MAX).map((e) => ({ ...e, dateKey: localDateAt(e.at, snapshot.timeZone).key })),
      milestones: milestonesOf(measure, entries, snapshot.timeZone),
      projection: projectionOf(measure, entries, now, snapshot.timeZone),
    };
  }
  const { today, timeZone } = snapshot;
  const monday = shiftLocalDate(today, -((today.weekDay + 6) % 7), timeZone);
  const week = { start: localDayWindow(monday, timeZone).start, end: localDayWindow(today, timeZone).end };
  return {
    date: today.key,
    goal: pathGoalOut,
    regularity: regularityFacts(snapshot),
    month: monthMap(snapshot),
    practices: practicesWeek(snapshot),
    finished: store.listDoneBetween(week, LIMIT).map(({ id, goalId: of, completedAt }) => ({ id, ...(of ? { goalId: of } : {}), dateKey: localDateAt(completedAt!, timeZone).key })),
  };
}

const numberText = (value: number, unit?: string): string => `${Number(value.toFixed(2))}${unit ? ` ${unit}` : ""}`;

export function phraseContextOf(store: CoachStore, now: number, ring: { done: number; due: number }): PhraseContext {
  const snapshot = snapshotOf(store, now);
  const { today, timeZone } = snapshot;
  const recentFrom = shiftLocalDate(today, -(RECENT_DAYS - 1), timeZone).key;

  const profile = store.profile();
  const firstDay = profile.onboardingCompletedAt !== undefined && profile.onboardingCompletedAt > 0
    && localDateAt(profile.onboardingCompletedAt, timeZone).key === today.key;

  let milestone: PhraseContext["milestone"];
  let record: PhraseContext["record"];
  let monthAgo: PhraseContext["monthAgo"];
  const goal = pathGoal(store, undefined);
  if (goal?.measure) {
    const m = goal.measure;
    const entries = store.listMeasureEntries(goal.id, LIMIT).map((e) => ({ at: e.createdAt, value: e.value }))
      .sort((a, b) => a.at - b.at);
    const hit = milestonesOf(m, entries, timeZone).filter((x) => x.dateKey !== null && x.dateKey >= recentFrom).pop();
    if (hit) milestone = { pct: hit.pct, goal: goal.title };
    const latest = entries[entries.length - 1];
    const direction = Math.sign(m.target - m.baseline);
    if (latest && entries.length >= 3 && direction !== 0 && localDateAt(latest.at, timeZone).key >= recentFrom
      && entries.slice(0, -1).every((e) => (latest.value - e.value) * direction > 0)) {
      record = { label: m.label, value: numberText(latest.value, m.unit) };
    }
    const todayEntries = entries.filter((e) => localDateAt(e.at, timeZone).key === today.key);
    const todayValue = todayEntries[todayEntries.length - 1];
    const ago = entries.filter((e) => {
      const age = now - e.at;
      return age >= 25 * 86_400_000 && age <= 35 * 86_400_000;
    });
    if (todayValue && ago.length > 0 && direction !== 0) {
      const better = (a: { value: number }, b: { value: number }): boolean =>
        direction > 0 ? a.value > b.value : a.value < b.value;
      const oldBest = ago.reduce((best, entry) => better(entry, best) ? entry : best);
      const oldA = { value: oldBest.value };
      if (todayValue.value !== oldA.value && (direction > 0 ? todayValue.value > oldA.value : todayValue.value < oldA.value)) {
        monthAgo = { value: numberText(todayValue.value, m.unit) };
      }
    }
  }

  const days = lastDays(snapshot, 15);
  const before = days.slice(0, -1).reverse().find((d) => d.state !== "rest");
  const comeback = before?.state === "missed";

  const done = new Set(snapshot.occurrences.filter((o) => o.dateKey === today.key && o.status === "done").map((o) => o.routineId));
  const doneToday = snapshot.routines.filter((r) => done.has(r.id));
  let nth: PhraseContext["nth"];
  for (const routine of doneToday) {
    const n = store.listRoutineOccurrences({ routineId: routine.id, limit: LIMIT }).filter((o) => o.status === "done").length;
    if (!nth || n > nth.n || (n === nth.n && routine.title.localeCompare(nth.title) < 0)) nth = { n, title: routine.title };
  }

  const energyDay = localDayWindow(today, timeZone);
  const checkIn = store.listCheckIns({ since: energyDay.start, limit: 1 })[0];
  const lowEnergy = checkIn !== undefined && checkIn.createdAt >= energyDay.start && checkIn.energy <= 2;
  const easyAvailable = snapshot.routines.some((r) => r.easy !== undefined);

  return {
    today, ring, firstDay,
    ...(milestone ? { milestone } : {}), ...(record ? { record } : {}), ...(monthAgo ? { monthAgo } : {}),
    comeback, week: weeksInRow(snapshot),
    ...(nth ? { nth } : {}), lowEnergy, easyAvailable,
  };
}

/**
 * The home line: picked by priority, never one that rested less than seven
 * days, and remembered in `coach_kv` as `phrase:last:<id>` = the local day it
 * was first shown (a refresh the same day keeps it). Reading never fails the
 * page: a store that refuses the note still shows the line.
 */
export function homePhrase(store: CoachStore, now: number, count: { done: number; total: number }): { id: PhraseId; text: string } | null {
  const profile = store.profile();
  const timeZone = isCoachTimeZone(profile.timeZone) ? profile.timeZone : "UTC";
  const stored = store.cheerForDay(localDateAt(now, timeZone).key);
  if (stored) return { id: stored.phraseId as PhraseId, text: stored.text };
  const ctx = phraseContextOf(store, now, ringOf(count));
  const phrase: Phrase | null = pickPhrase(ctx, store.locale(), (id) => store.kvGet(PHRASE_KV_PREFIX + id));
  if (!phrase) return null;
  if (store.kvGet(PHRASE_KV_PREFIX + phrase.id) !== ctx.today.key) {
    try { store.kvSet(PHRASE_KV_PREFIX + phrase.id, ctx.today.key); } catch { /* the line still shows */ }
  }
  return phrase;
}
