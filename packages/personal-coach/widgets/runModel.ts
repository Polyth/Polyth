// The step-by-step run as pure state. No DOM, no React, no network: every
// function takes `now` and returns the next state, so the timer math can be
// tested across pause, resume and reload. The view only draws this state.
import type {
  CoachEasyVersionDto, CoachResultInput, CoachStepDto,
} from "./api.ts";

export type RunStepKind = "timed" | "counted" | "action";
export type RunOutcome = "done" | "partial" | "easy";

export interface RunStep {
  title: string;
  kind: RunStepKind;
  /** Timed: seconds of one round. */
  seconds?: number;
  /** Counted: repetitions in one round. */
  reps?: number;
  unit?: string;
  /** Repeated rounds of the same block (>= 1). */
  rounds: number;
  cue?: string;
}

export interface RunPlan {
  kind: "routine" | "commitment";
  itemId: string;
  title: string;
  steps: RunStep[];
  easy?: CoachEasyVersionDto;
  /** The length the plan gives the whole practice, when it gives one. */
  minutes?: number;
  /** True for the single-step easy version. */
  isEasy: boolean;
  /** Changes when the steps, the minutes or the easy version change. */
  hash: string;
}

export interface RunState {
  v: 1;
  kind: "routine" | "commitment";
  itemId: string;
  /** Local day the run belongs to (`YYYY-MM-DD`). */
  date: string;
  hash: string;
  mode: "full" | "easy";
  index: number;
  /** 0-based round of the current step. */
  round: number;
  stepElapsedMs: number;
  /** Added to the current round by `+30 s`. */
  bonusMs: number;
  /** Epoch ms the clock started running, or null while paused. */
  runningSince: number | null;
  /** Active time folded so far, excluding the running segment. */
  activeMs: number;
  done: boolean[];
  finished: boolean;
  /** «Get ready»: what was left of it when the clock last started. It passes before the step's own time. */
  leadMs?: number;
  /** Repetitions made fewer, by step. */
  reps?: Record<number, number>;
  /** Put aside by the person: opening it again goes on, a page that was merely reloaded stays as it was. */
  left?: boolean;
  /** Epoch ms of the last persist (a stale running clock is folded up to it on load). */
  savedAt: number;
}

const FNV = (text: string): string => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
};

export interface RunSource {
  kind: "routine" | "commitment";
  id: string;
  title: string;
  steps?: readonly CoachStepDto[];
  minutes?: number;
  easy?: CoachEasyVersionDto;
}

/** What the run needs to know about a practice. */
export function runSource(row: {
  kind: "task" | "routine" | "event"; id: string; title: string;
  steps?: readonly CoachStepDto[]; minutes?: number; easy?: CoachEasyVersionDto;
}): RunSource | null {
  if (row.kind === "event") return null;
  return {
    kind: row.kind === "routine" ? "routine" : "commitment", id: row.id, title: row.title,
    ...(row.steps?.length ? { steps: row.steps } : {}),
    ...(row.minutes ? { minutes: row.minutes } : {}),
    ...(row.easy ? { easy: row.easy } : {}),
  };
}

/** A practice is runnable when it has steps or a length. */
export const runnable = (source: Pick<RunSource, "steps" | "minutes">): boolean =>
  (source.steps?.length ?? 0) > 0 || (source.minutes ?? 0) > 0;

function toRunStep(step: CoachStepDto): RunStep {
  const rounds = Math.max(1, step.sets ?? 1);
  const base = { title: step.title, rounds, ...(step.cue ? { cue: step.cue } : {}) };
  if (step.reps) return { ...base, kind: "counted", reps: step.reps, ...(step.unit ? { unit: step.unit } : {}) };
  if (step.minutes) return { ...base, kind: "timed", seconds: Math.round(step.minutes * 60) };
  return { ...base, kind: "action", rounds: 1 };
}

export function buildPlan(source: RunSource): RunPlan {
  const steps = source.steps?.length
    ? source.steps.map(toRunStep)
    : source.minutes ? [{ title: source.title, kind: "timed" as const, seconds: source.minutes * 60, rounds: 1 }] : [];
  return {
    kind: source.kind, itemId: source.id, title: source.title, steps, isEasy: false,
    ...(source.easy ? { easy: source.easy } : {}),
    ...(source.minutes ? { minutes: source.minutes } : {}),
    hash: FNV(JSON.stringify([source.steps ?? null, source.minutes ?? null, source.easy ?? null])),
  };
}

/** The easy version: one timed step of the easy length. */
export function easyPlan(plan: RunPlan): RunPlan {
  const minutes = plan.easy?.minutes ?? 1;
  return {
    ...plan, isEasy: true,
    steps: [{ title: plan.easy?.summary || plan.title, kind: "timed", seconds: minutes * 60, rounds: 1 }],
  };
}

export const planFor = (plan: RunPlan, state: RunState): RunPlan => state.mode === "easy" ? easyPlan(plan) : plan;

export function createRun(plan: RunPlan, date: string, now: number, mode: "full" | "easy" = "full"): RunState {
  const active = mode === "easy" ? easyPlan(plan) : plan;
  return {
    v: 1, kind: plan.kind, itemId: plan.itemId, date, hash: plan.hash, mode,
    index: 0, round: 0, stepElapsedMs: 0, bonusMs: 0,
    runningSince: now, activeMs: 0,
    done: active.steps.map(() => false), finished: false, savedAt: now,
  };
}

const roundMs = (step: RunStep | undefined, state: RunState): number =>
  step?.kind === "timed" ? (step.seconds ?? 0) * 1000 + state.bonusMs : 0;

/** How long the clock has run since it was last started, the lead-in included. */
const ranMs = (state: RunState, now: number): number => state.runningSince === null ? 0 : Math.max(0, now - state.runningSince);
/** The part of it that is practice. */
const segmentMs = (state: RunState, now: number): number => Math.max(0, ranMs(state, now) - (state.leadMs ?? 0));

export const leadLeftMs = (state: RunState, now: number): number => Math.max(0, (state.leadMs ?? 0) - ranMs(state, now));

export const stepElapsedMs = (state: RunState, now: number): number => state.stepElapsedMs + segmentMs(state, now);

export const activeElapsedMs = (state: RunState, now: number): number => state.activeMs + segmentMs(state, now);

const withLead = ({ leadMs: _, ...state }: RunState, leadMs: number): RunState => leadMs > 0 ? { ...state, leadMs } : state;

export const remainingMs = (plan: RunPlan, state: RunState, now: number): number => {
  const step = plan.steps[state.index];
  return Math.max(0, roundMs(step, state) - stepElapsedMs(state, now));
};

/** Folds the running segment into the totals and stops the clock. */
export function pause(state: RunState, now: number): RunState {
  if (state.runningSince === null) return state;
  const seg = segmentMs(state, now);
  return { ...withLead(state, leadLeftMs(state, now)), stepElapsedMs: state.stepElapsedMs + seg, activeMs: state.activeMs + seg, runningSince: null };
}

export function play(state: RunState, now: number): RunState {
  if (state.finished || state.runningSince !== null) return state;
  return { ...state, runningSince: now };
}

const enter = (plan: RunPlan, state: RunState, index: number, done: boolean[], now: number): RunState => {
  if (index >= plan.steps.length) {
    return { ...state, index: plan.steps.length - 1, round: 0, stepElapsedMs: 0, bonusMs: 0, runningSince: null, done, finished: true };
  }
  const next = plan.steps[index]!;
  // A timed step waits for the person's play; the others have no timer to wait for.
  return {
    ...withLead(state, 0), index, round: 0, stepElapsedMs: 0, bonusMs: 0, done, finished: false,
    runningSince: next.kind === "timed" ? null : (state.runningSince ?? now),
  };
};

/** The current step ended (round by round), as done. */
function completeCurrent(plan: RunPlan, state: RunState, now: number): RunState {
  const step = plan.steps[state.index];
  if (!step) return state;
  if (state.round + 1 < step.rounds) {
    return { ...state, round: state.round + 1, stepElapsedMs: 0, bonusMs: 0, runningSince: step.kind === "timed" ? null : state.runningSince };
  }
  const done = state.done.slice();
  done[state.index] = true;
  return enter(plan, state, state.index + 1, done, now);
}

/** The primary ✓ of a counted or action step (a round, then the step). */
export function tickPrimary(plan: RunPlan, state: RunState, now: number): RunState {
  if (state.finished) return state;
  const step = plan.steps[state.index];
  if (!step || step.kind === "timed") return state;
  return completeCurrent(plan, state.runningSince === null ? { ...state, runningSince: now } : state, now);
}

/**
 * If the running timed step has reached zero (also while the tab was hidden),
 * it counts as done and the next one loads paused. Time past the end is not active time.
 */
export function expire(plan: RunPlan, state: RunState, now: number): { state: RunState; expired: boolean; overshootMs: number } {
  const step = plan.steps[state.index];
  if (state.finished || state.runningSince === null || step?.kind !== "timed") return { state, expired: false, overshootMs: 0 };
  const left = roundMs(step, state) - stepElapsedMs(state, now);
  if (left > 0) return { state, expired: false, overshootMs: 0 };
  const upTo = now + left;
  const folded = pause(state, Math.max(state.runningSince, upTo));
  return { state: completeCurrent(plan, folded, now), expired: true, overshootMs: -left };
}

export function skip(plan: RunPlan, state: RunState, now: number): RunState {
  if (state.finished) return state;
  return enter(plan, state, state.index + 1, state.done.slice(), now);
}

/** Previous step: the step before is reset (not done); on the first step the current one restarts. */
export function previous(plan: RunPlan, state: RunState, now: number): RunState {
  if (state.finished) return state;
  const done = state.done.slice();
  const index = Math.max(0, state.index - 1);
  done[index] = false;
  return enter(plan, state, index, done, now);
}

export function addThirty(state: RunState): RunState {
  return { ...state, bonusMs: state.bonusMs + 30_000 };
}

export function markAllDone(plan: RunPlan, state: RunState, now: number): RunState {
  return { ...pause(state, now), done: plan.steps.map(() => true), finished: true };
}

/** Switches to the easy version; active time so far stays. */
export function switchToEasy(plan: RunPlan, state: RunState, now: number): RunState {
  const folded = pause(state, now);
  const easy = easyPlan(plan);
  return {
    ...folded, mode: "easy", index: 0, round: 0, stepElapsedMs: 0, bonusMs: 0, runningSince: now,
    done: easy.steps.map(() => false), finished: false,
  };
}

// ---- the practice as the person meets it: a breath before each step --------

export const FIRST_LEAD_MS = 10_000;
export const NEXT_LEAD_MS = 5_000;
/** Longer away than this after a step ended by itself, and the next one waits for the person. */
const AWAY_MS = 90_000;

/** Into the current step from `at`. An action ("write to Olha") has nothing to get ready for. */
const leadIn = (plan: RunPlan, state: RunState, ms: number, at: number): RunState =>
  ({ ...withLead(state, plan.steps[state.index]?.kind === "action" ? 0 : ms), runningSince: at });

/** Opened: a new practice gives time to stand up, one put aside a shorter one; after a reload it is as it was. */
export function begin(plan: RunPlan, state: RunState, now: number): RunState {
  if (state.finished) return state;
  const { left, ...rest } = state;
  if (left) return leadIn(plan, rest, NEXT_LEAD_MS, now);
  const fresh = state.leadMs === undefined && state.index === 0 && state.round === 0 && state.stepElapsedMs === 0 && state.activeMs === 0 && !state.done.some(Boolean)
    && state.runningSince !== null && now - state.runningSince < 2000;
  if (fresh) return leadIn(plan, rest, FIRST_LEAD_MS, now);
  // Only a timed step can stand paused; the others wait for the person anyway.
  return plan.steps[state.index]?.kind === "timed" ? rest : play(rest, now);
}

/** Time has passed. Steps that ended meanwhile follow each other from their real ends. */
export function elapse(plan: RunPlan, state: RunState, now: number): { state: RunState; ended: boolean } {
  let current = state;
  for (let ended = false; ; ended = true) {
    const next = expire(plan, current, now);
    if (!next.expired) return { state: current, ended };
    if (next.state.finished) return { state: next.state, ended: true };
    current = leadIn(plan, next.state, NEXT_LEAD_MS, now - next.overshootMs);
    if (next.overshootMs > AWAY_MS) return { state: { ...current, runningSince: null }, ended: true };
  }
}

/** The one main key, and a tap anywhere on the stage: start now, pause, go on, or done. */
export function press(plan: RunPlan, state: RunState, now: number): RunState {
  if (state.finished) return state;
  if (state.runningSince !== null && leadLeftMs(state, now) > 0) return { ...withLead(state, 0), runningSince: now };
  if (plan.steps[state.index]?.kind === "timed") return state.runningSince === null ? play(state, now) : pause(state, now);
  const next = tickPrimary(plan, pause(state, now), now);
  return next.finished || next.index === state.index ? next : leadIn(plan, next, NEXT_LEAD_MS, now);
}

export function move(plan: RunPlan, state: RunState, direction: 1 | -1, now: number): RunState {
  const paused = state.runningSince === null;
  const next = (direction === 1 ? skip : previous)(plan, pause(state, now), now);
  if (next.finished) return next;
  const ready = leadIn(plan, next, NEXT_LEAD_MS, now);
  return paused && plan.steps[next.index]?.kind === "timed" ? { ...ready, runningSince: null } : ready;
}

/** `+30 s`: of the step, or of the time to get ready. */
export const longer = (state: RunState, now: number): RunState =>
  leadLeftMs(state, now) > 0 ? { ...state, leadMs: state.leadMs! + 30_000 } : addThirty(state);

export const repsOf = (plan: RunPlan, state: RunState): number => state.reps?.[state.index] ?? plan.steps[state.index]?.reps ?? 0;

/** A fifth fewer (10 → 8), for this set and the ones that remain. */
export function fewer(plan: RunPlan, state: RunState): RunState {
  const reps = repsOf(plan, state);
  return reps > 1 ? { ...state, reps: { ...state.reps, [state.index]: Math.max(1, reps - Math.max(1, Math.round(reps / 5))) } } : state;
}

/** Put aside until later today. */
export const putAside = (state: RunState, now: number): RunState => ({ ...pause(state, now), left: true });

export const stepsDone = (state: RunState): number => state.done.filter(Boolean).length;

export function outcomeOf(plan: RunPlan, state: RunState): RunOutcome {
  // The easy version is recorded as such for a task too (the server completes it with variant "easy").
  if (state.mode === "easy") return "easy";
  if (plan.kind === "commitment") return "done";
  return state.done.length > 0 && state.done.every(Boolean) ? "done" : "partial";
}

/** The `POST /results` body for a finished (or stopped) run. */
export function resultInput(plan: RunPlan, state: RunState, now: number, outcome: RunOutcome = outcomeOf(plan, state)): CoachResultInput {
  const active = planFor(plan, state);
  return {
    kind: plan.kind, id: plan.itemId, date: state.date, outcome,
    ...(active.steps.length > 0 ? {
      stepsDone: outcome === "done" ? active.steps.length : stepsDone(state),
      stepsTotal: active.steps.length,
    } : {}),
    activeSeconds: Math.round(activeElapsedMs(state, now) / 1000),
  };
}

/** Nothing done and under 30 s active: leaving just discards the run. */
export const isTrivial = (state: RunState, now: number): boolean =>
  stepsDone(state) === 0 && activeElapsedMs(state, now) < 30_000;

// ---- persistence -----------------------------------------------------------

export const RUN_KEY = "polyth.personal-coach.run.v1";
export const SIGNAL_KEY = "polyth.personal-coach.runSignal";
export const runKey = (projectId: string): string => `${RUN_KEY}:${projectId}`;

export interface RunStorage { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
const defaultStorage = (): RunStorage | null => { try { return globalThis.localStorage ?? null; } catch { return null; } };

const isState = (value: unknown): value is RunState => {
  const s = value as Partial<RunState> | null;
  return !!s && typeof s === "object" && s.v === 1 && typeof s.itemId === "string" && typeof s.date === "string"
    && typeof s.hash === "string" && Array.isArray(s.done) && typeof s.index === "number" && typeof s.activeMs === "number";
};

export function saveRun(projectId: string, state: RunState, now: number, storage: RunStorage | null = defaultStorage()): RunState {
  const saved = { ...state, savedAt: now };
  try { storage?.setItem(runKey(projectId), JSON.stringify(saved)); } catch { /* private mode or full */ }
  return saved;
}

export function clearRun(projectId: string, storage: RunStorage | null = defaultStorage()): void {
  try { storage?.removeItem(runKey(projectId)); } catch { /* private mode */ }
}

/**
 * The stored run, or null when it must be dropped: another day, an item that
 * is no longer open, or steps that changed. A running timer keeps its start, so
 * after a reload it shows the true remaining time (`expire` completes a step
 * that ended meanwhile, silently). Any other running clock (a counted or action
 * step) is folded up to the last save and paused, so time away is not counted.
 */
export function loadRun(projectId: string, valid: { today: string; plan(itemId: string): RunPlan | null }, storage: RunStorage | null = defaultStorage()): RunState | null {
  let state: unknown;
  try {
    const raw = storage?.getItem(runKey(projectId));
    state = raw ? JSON.parse(raw) : null;
  } catch { state = null; }
  if (!isState(state) || state.date !== valid.today) { if (state) clearRun(projectId, storage); return null; }
  const plan = valid.plan(state.itemId);
  if (!plan || plan.hash !== state.hash || state.finished) { clearRun(projectId, storage); return null; }
  if (state.runningSince !== null && planFor(plan, state).steps[state.index]?.kind === "timed") return state;
  return pause(state, Math.max(state.runningSince ?? 0, state.savedAt));
}

export const readSignal = (storage: RunStorage | null = defaultStorage()): boolean => {
  try { return storage?.getItem(SIGNAL_KEY) !== "off"; } catch { return true; }
};
export const writeSignal = (on: boolean, storage: RunStorage | null = defaultStorage()): void => {
  try { storage?.setItem(SIGNAL_KEY, on ? "on" : "off"); } catch { /* private mode */ }
};

// ---- numbers and clocks ----------------------------------------------------

export const formatClock = (ms: number): string => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const currentLocale = (): string | undefined => {
  try { return globalThis.document?.documentElement?.lang || globalThis.navigator?.language || undefined; } catch { return undefined; }
};

/** 85.5 → «85,5» in uk, «85.5» in en; at most two decimals. */
export function formatNumber(value: number, locale: string | undefined = currentLocale()): string {
  try { return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(value); }
  catch { return String(Number(value.toFixed(2))); }
}

/** Accepts `85,5` and `85.5`; null for anything else. */
export function parseDecimal(text: string): number | null {
  const clean = text.trim().replace(/\s/g, "").replace(",", ".");
  if (!/^-?\d+(\.\d+)?$/.test(clean)) return null;
  const value = Number(clean);
  return Number.isFinite(value) ? value : null;
}

/** The stepper's step: 1, or 0.1 when the value has decimals (the sum is rounded, never 85.39999). */
export function nudge(value: number, direction: 1 | -1): number {
  const decimals = !Number.isInteger(value);
  const step = decimals ? 0.1 : 1;
  return Math.round((value + direction * step) * 100) / 100;
}
