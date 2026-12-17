/**
 * Shared shapes and validators for what makes a goal measurable and a practice
 * doable: the goal measure, a practice's steps and its easy version. The store,
 * proposals, routes and agent tools all validate through here so one rule
 * decides what is acceptable.
 */

export interface CoachStep {
  title: string;
  minutes?: number;
  sets?: number;
  reps?: number;
  /** What `reps` counts ("pages", "words"); any domain. */
  unit?: string;
  cue?: string;
}

export interface CoachEasyVersion { minutes: number; summary: string }

export interface CoachGoalMeasure {
  label: string;
  unit?: string;
  baseline: number;
  target: number;
  /** Latest logged entry, when there is one. */
  current?: number;
  currentAt?: number;
}

export interface CoachMeasureEntry {
  id: string;
  goalId: string;
  value: number;
  note?: string;
  createdAt: number;
}

export const STEPS_MAX = 12;
export const MEASURE_ABS_MAX = 1e9;
export const ROUTINE_MINUTES_MAX = 600;

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, name: string, min: number, max: number): string | Error => {
  if (typeof value !== "string") return invalid(`${name} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length < min) return invalid(`${name} is required`);
  if (trimmed.length > max) return invalid(`${name} exceeds ${max} characters`);
  return trimmed;
};

const int = (value: unknown, name: string, min: number, max: number): number | Error =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : invalid(`${name} must be an integer from ${min} to ${max}`);

const finite = (value: unknown, name: string): number | Error =>
  typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= MEASURE_ABS_MAX
    ? value
    : invalid(`${name} must be a finite number, at most ${MEASURE_ABS_MAX} in size`);

/** `label`, optional `unit`, `baseline`, `target` (never equal). `current` is not input. */
export function parseMeasure(input: unknown): CoachGoalMeasure | Error {
  if (!isRecord(input)) return invalid("measure must be an object");
  const label = text(input.label, "measure.label", 1, 80);
  if (label instanceof Error) return label;
  let unit: string | undefined;
  if (input.unit !== undefined && input.unit !== null && input.unit !== "") {
    const parsed = text(input.unit, "measure.unit", 1, 16);
    if (parsed instanceof Error) return parsed;
    unit = parsed;
  }
  const baseline = finite(input.baseline, "measure.baseline");
  if (baseline instanceof Error) return baseline;
  const target = finite(input.target, "measure.target");
  if (target instanceof Error) return target;
  if (baseline === target) return invalid("measure.baseline and measure.target must differ");
  return { label, ...(unit ? { unit } : {}), baseline, target };
}

export function parseStep(input: unknown, index = 0): CoachStep | Error {
  const at = `steps[${index}]`;
  if (!isRecord(input)) return invalid(`${at} must be an object`);
  const title = text(input.title, `${at}.title`, 1, 80);
  if (title instanceof Error) return title;
  const step: CoachStep = { title };
  const numeric: Array<["minutes" | "sets" | "reps", number]> = [["minutes", 240], ["sets", 20], ["reps", 10000]];
  for (const [key, max] of numeric) {
    if (input[key] === undefined || input[key] === null) continue;
    const value = int(input[key], `${at}.${key}`, 1, max);
    if (value instanceof Error) return value;
    step[key] = value;
  }
  if (input.unit !== undefined && input.unit !== null && input.unit !== "") {
    const unit = text(input.unit, `${at}.unit`, 1, 24);
    if (unit instanceof Error) return unit;
    step.unit = unit;
  }
  if (input.cue !== undefined && input.cue !== null && input.cue !== "") {
    const cue = text(input.cue, `${at}.cue`, 1, 200);
    if (cue instanceof Error) return cue;
    step.cue = cue;
  }
  return step;
}

/** An array of at most 12 steps. */
export function parseSteps(input: unknown): CoachStep[] | Error {
  if (!Array.isArray(input)) return invalid("steps must be an array");
  if (input.length > STEPS_MAX) return invalid(`steps has more than ${STEPS_MAX} items`);
  const steps: CoachStep[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const step = parseStep(input[i], i);
    if (step instanceof Error) return step;
    steps.push(step);
  }
  return steps;
}

export function parseEasy(input: unknown): CoachEasyVersion | Error {
  if (!isRecord(input)) return invalid("easy must be an object");
  const minutes = int(input.minutes, "easy.minutes", 1, 120);
  if (minutes instanceof Error) return minutes;
  const summary = text(input.summary, "easy.summary", 1, 120);
  if (summary instanceof Error) return summary;
  return { minutes, summary };
}

/** A routine's per-day minutes, 1..600. */
export function parseMinutes(input: unknown): number | Error {
  return int(input, "minutes", 1, ROUTINE_MINUTES_MAX);
}

/** A stored JSON column: bad JSON or a failed validation reads as absent, never a crash. */
export function readJson<T>(raw: string | null, parse: (value: unknown) => T | Error): T | undefined {
  if (raw === null || raw === "") return undefined;
  try {
    const parsed = parse(JSON.parse(raw) as unknown);
    return parsed instanceof Error ? undefined : parsed;
  } catch {
    return undefined;
  }
}

export const unwrap = <T>(value: T | Error): T => {
  if (value instanceof Error) throw value;
  return value;
};

/** Validate the practice fields a proposal payload may carry; the first problem, or `undefined`. */
export function checkProposalPractice(type: string, payload: Record<string, unknown>): Error | undefined {
  const present = (key: string): boolean => payload[key] !== undefined && payload[key] !== null;
  if (type === "goal" && present("measure")) {
    const measure = parseMeasure(payload.measure);
    if (measure instanceof Error) return measure;
  }
  if (type === "routine" || type === "commitment") {
    if (present("steps")) { const r = parseSteps(payload.steps); if (r instanceof Error) return r; }
    if (present("easy")) { const r = parseEasy(payload.easy); if (r instanceof Error) return r; }
  }
  if (type === "routine" && present("minutes")) {
    const r = parseMinutes(payload.minutes);
    if (r instanceof Error) return r;
  }
  return undefined;
}
