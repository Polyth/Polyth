/**
 * The reply after a practice: a pure, deterministic function of plain records.
 * No model call, no I/O, no clock. The server gathers the records
 * (`results.ts`) and this file decides the headline and the one adjustment
 * offer. Everything is domain-neutral: "20 pages", "2 applications" and
 * "3 × 12" go through the same rules, and a measure may go down (weight,
 * a 5 km time), so every comparison is direction-aware.
 */
import type { CoachStep } from "./practice.ts";

export type CoachFeel = "easy" | "ok" | "hard";
export type CoachRunOutcome = "done" | "partial" | "easy";
export type CoachRunAmount = { minutes: number } | { reps: number; sets?: number; unit?: string };

export type CoachRunHeadline =
  | { kind: "goalReached"; value: number; target: number; unit?: string }
  | { kind: "comeback" }
  | { kind: "best"; value: number; previous: number; unit?: string }
  | { kind: "better"; value: number; previous: number; unit?: string }
  | { kind: "milestone"; pct: 25 | 50 | 75; value: number; target: number; unit?: string }
  | { kind: "partial"; stepsDone: number; stepsTotal: number }
  | { kind: "easy" }
  | { kind: "week"; done: number; due: number }
  | { kind: "first" }
  | { kind: "logged"; title: string; minutes?: number };

export interface CoachRunOffer {
  direction: "up" | "down";
  reason: "easyTwice" | "okThrice" | "hardTwice";
  /** Absent: the practice's own `minutes`. */
  stepIndex?: number;
  title: string;
  from: CoachRunAmount;
  to: CoachRunAmount;
}

export interface CoachRunWeekDay {
  date: string;
  state: "done" | "partial" | "easy" | "missed" | "rest" | "open";
}

export interface CoachReplyInput {
  kind: "routine" | "commitment";
  title: string;
  date: string;
  outcome: CoachRunOutcome;
  stepsDone?: number;
  stepsTotal?: number;
  activeSeconds?: number;
  /** Present when the result carries a linked measure entry. `earlier` = the goal's entries before it, oldest first. */
  measure?: { baseline: number; target: number; unit?: string; value: number; earlier: readonly number[] };
  /** No result and no done occurrence of this item before `date`. */
  first: boolean;
  /** Routines: the due days of the 14 days before `date`, newest first, and whether any earlier day was done. */
  dueBefore?: ReadonlyArray<{ date: string; resolved: "done" | "skipped" | "none" }>;
  hasEarlierDone?: boolean;
  /** Routines: done practice days and due days in the 7 days ending at `date`. */
  week?: { done: number; due: number };
}

export function pickHeadline(input: CoachReplyInput): CoachRunHeadline {
  const m = input.measure;
  if (m && m.baseline !== m.target) {
    const unit = m.unit ? { unit: m.unit } : {};
    const span = m.target - m.baseline;
    const progress = (value: number): number => (value - m.baseline) / span;
    const previous = m.earlier.length ? m.earlier[m.earlier.length - 1]! : undefined;
    const before = previous === undefined ? 0 : progress(previous);
    const now = progress(m.value);
    if (now >= 1 && before < 1) return { kind: "goalReached", value: m.value, target: m.target, ...unit };
    if (comebackOf(input)) return { kind: "comeback" };
    const better = (value: number, than: number): boolean => (m.target > m.baseline ? value > than : value < than);
    if (previous !== undefined && m.earlier.every((value) => better(m.value, value))) {
      return { kind: "best", value: m.value, previous, ...unit };
    }
    if (previous !== undefined && better(m.value, previous)) return { kind: "better", value: m.value, previous, ...unit };
    for (const pct of [75, 50, 25] as const) {
      if (before < pct / 100 && now >= pct / 100) return { kind: "milestone", pct, value: m.value, target: m.target, ...unit };
    }
  } else if (comebackOf(input)) {
    return { kind: "comeback" };
  }
  if (input.outcome === "partial") return { kind: "partial", stepsDone: input.stepsDone ?? 0, stepsTotal: input.stepsTotal ?? 0 };
  if (input.outcome === "easy") return { kind: "easy" };
  if (input.week && input.week.done >= 2) return { kind: "week", done: input.week.done, due: input.week.due };
  if (input.first) return { kind: "first" };
  const minutes = input.activeSeconds === undefined ? 0 : Math.round(input.activeSeconds / 60);
  return { kind: "logged", title: input.title, ...(minutes >= 1 ? { minutes } : {}) };
}

/** The latest due day before `date` (within 14 days) was skipped or missed and an earlier day was done. */
function comebackOf(input: CoachReplyInput): boolean {
  if (input.kind !== "routine") return false;
  const latest = input.dueBefore?.[0];
  return latest !== undefined && latest.resolved !== "done" && input.hasEarlierDone === true;
}

// --- the offer ----------------------------------------------------------

export const MINUTE_LADDER: readonly number[] = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 45, 50, 60, 75, 90, 105, 120, 150, 180, 210, 240];
export const REPS_MAX = 10_000;
const OFFER_WINDOW_DAYS = 14;
const COOLDOWN_DAYS = 7;

/** Smallest of {1,2,5}×10^k that is ≥ x (min 1). */
export function niceCeil(x: number): number {
  if (x <= 1) return 1;
  for (let pow = 1; pow <= 1e9; pow *= 10) {
    for (const mult of [1, 2, 5]) if (x <= mult * pow) return mult * pow;
  }
  return Math.ceil(x);
}

/** The amount one rung up or down, or `undefined` when nothing can change. */
export function stepAmount(from: CoachRunAmount, direction: "up" | "down"): CoachRunAmount | undefined {
  if ("minutes" in from) {
    const rung = direction === "up"
      ? MINUTE_LADDER.find((value) => value > from.minutes)
      : [...MINUTE_LADDER].reverse().find((value) => value < from.minutes);
    return rung === undefined ? undefined : { minutes: rung };
  }
  const inc = niceCeil(from.reps / 10);
  const reps = direction === "up" ? from.reps + inc : from.reps - inc;
  if (reps < 1 || reps > REPS_MAX) return undefined;
  return { ...from, reps };
}

export interface CoachOfferResult {
  date: string;
  feel?: CoachFeel;
  offerState?: "accepted" | "declined";
  updatedAt: number;
}

export interface CoachOfferInput {
  date: string;
  outcome: CoachRunOutcome;
  feel?: CoachFeel;
  /** The routine's own title, minutes and steps. */
  routine: { title: string; minutes?: number; steps?: readonly CoachStep[] };
  /** Every result of this routine, the current one included, in any order. */
  results: readonly CoachOfferResult[];
}

const dayNumber = (key: string): number => Math.trunc(Date.parse(`${key}T00:00:00Z`) / 86_400_000);

/** The one target an offer may change: first counted step, else the longest timed step, else the practice minutes. */
export function offerTarget(routine: CoachOfferInput["routine"]): { stepIndex?: number; title: string; from: CoachRunAmount } | undefined {
  const steps = routine.steps ?? [];
  const counted = steps.findIndex((step) => step.reps !== undefined);
  if (counted >= 0) {
    const step = steps[counted]!;
    return {
      stepIndex: counted,
      title: step.title,
      from: { reps: step.reps!, ...(step.sets !== undefined ? { sets: step.sets } : {}), ...(step.unit ? { unit: step.unit } : {}) },
    };
  }
  let best = -1;
  steps.forEach((step, index) => {
    if (step.minutes !== undefined && (best < 0 || step.minutes > steps[best]!.minutes!)) best = index;
  });
  if (best >= 0) return { stepIndex: best, title: steps[best]!.title, from: { minutes: steps[best]!.minutes! } };
  if (routine.minutes !== undefined) return { title: routine.title, from: { minutes: routine.minutes } };
  return undefined;
}

export function pickOffer(input: CoachOfferInput): CoachRunOffer | undefined {
  if (!input.feel) return undefined;
  const today = dayNumber(input.date);
  const upTo = input.results.filter((r) => dayNumber(r.date) <= today);
  // Cooldown: one answered offer a week.
  if (upTo.some((r) => r.offerState !== undefined && today - dayNumber(r.date) < COOLDOWN_DAYS)) return undefined;
  const withFeel = upTo
    .filter((r) => r.feel !== undefined && today - dayNumber(r.date) <= OFFER_WINDOW_DAYS)
    .sort((a, b) => dayNumber(b.date) - dayNumber(a.date) || b.updatedAt - a.updatedAt);
  const week = withFeel.filter((r) => today - dayNumber(r.date) < COOLDOWN_DAYS);
  const newestTwo = withFeel.slice(0, 2);
  let direction: "up" | "down" | undefined;
  let reason: CoachRunOffer["reason"] | undefined;
  if (newestTwo.length === 2 && newestTwo.every((r) => r.feel === "hard")) {
    direction = "down"; reason = "hardTwice";
  } else if (input.outcome === "done") {
    if (newestTwo.length === 2 && newestTwo.every((r) => r.feel === "easy")) {
      direction = "up"; reason = "easyTwice";
    } else if (week.filter((r) => r.feel === "ok").length >= 3 && !week.some((r) => r.feel === "hard")) {
      direction = "up"; reason = "okThrice";
    }
  }
  if (!direction || !reason) return undefined;
  const target = offerTarget(input.routine);
  if (!target) return undefined;
  const to = stepAmount(target.from, direction);
  if (!to) return undefined;
  return {
    direction,
    reason,
    ...(target.stepIndex !== undefined ? { stepIndex: target.stepIndex } : {}),
    title: target.title,
    from: target.from,
    to,
  };
}

export const sameAmount = (a: CoachRunAmount, b: CoachRunAmount): boolean => {
  if ("minutes" in a || "minutes" in b) return "minutes" in a && "minutes" in b && a.minutes === b.minutes;
  return a.reps === b.reps && a.sets === b.sets && a.unit === b.unit;
};
