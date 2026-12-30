/**
 * What the coach may publish to REMATCH. Mirrors `validateStructure` of the app
 * (`customWorkoutService.ts`) and adds bounds and the phone's own catalogue.
 * Every problem is named with its place, so the coach can correct the draft.
 */
import { isRow, rematchError, type RematchCatalog, type RematchFormat } from "./rematchWire.ts";

export interface RematchStep { exerciseId: string; reps?: number; durationSec?: number; label?: string }
export interface RematchStructure {
  format: RematchFormat;
  rounds: Array<{ roundNumber: number; steps: RematchStep[] }>;
  timeCapSec?: number; restBetweenRoundsSec?: number; intervalWorkSec?: number; intervalRestSec?: number; intervalRounds?: number; phases?: true;
}
export interface RematchDraft {
  name: string; description: string; notes: string[]; difficulty: string; suggestedDay: string | null; structure: RematchStructure;
}

const DIFFICULTIES = ["beginner", "intermediate", "advanced", "elite"];
const TIMES = { timeCapSec: [60, 5400], restBetweenRoundsSec: [0, 900], intervalWorkSec: [5, 900], intervalRestSec: [0, 900], intervalRounds: [1, 60] } as const;

export const REMATCH_RULES = [
  "structure = {format, rounds:[{steps:[{exerciseId, reps | durationSec, label?}]}], timeCapSec?, restBetweenRoundsSec?, intervalWorkSec?, intervalRestSec?, intervalRounds?}; rounds are numbered for you.",
  "1-60 rounds, 1-20 steps in a round, reps 1-1000, durationSec 1-3600. Seconds: timeCapSec 60-5400, restBetweenRoundsSec 0-900, intervalWorkSec 5-900, intervalRestSec 0-900. intervalRounds 1-60.",
  "Every step has reps or durationSec, never both; durationSec for the exercises marked timed. Only intervals and tabata steps need neither: the clock is theirs.",
  "fixed_rounds: write out every round. chipper: one round, one long list. ladder: at least 2 rounds (the rungs), each written out.",
  "amrap: timeCapSec is required; one round, repeated until time is up. emom: intervalRounds (how many windows) is required, intervalWorkSec is the window (60 when absent); each round is one window's work, taken in turn.",
  "intervals: intervalWorkSec and intervalRounds (how many work intervals) are required. tabata: intervalWorkSec is required, intervalRounds is per movement (8 when absent).",
  "death_by: every step has reps, the amount added each window.",
];

export function parseRematchDraft(input: Record<string, unknown>, catalog: RematchCatalog): RematchDraft {
  const problems: string[] = [];
  const line = (value: unknown, name: string, max: number, required = false): string => {
    if (value === undefined || value === null) value = "";
    if (typeof value !== "string") { problems.push(`${name} must be text`); return ""; }
    const text = value.replace(/\s+/g, " ").trim();
    if (required && !text) problems.push(`${name} is required`);
    if (text.length > max) problems.push(`${name} has ${text.length} characters, at most ${max} fit`);
    return text;
  };
  const whole = (value: unknown, name: string, min: number, max: number): number | undefined => {
    if (value === undefined || value === null) return undefined;
    if (Number.isInteger(value) && (value as number) >= min && (value as number) <= max) return value as number;
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return undefined;
  };

  const name = line(input.name, "name", 40, true);
  const description = line(input.description, "description", 300);
  if (input.notes !== undefined && input.notes !== null && !Array.isArray(input.notes)) problems.push("notes must be a list of texts");
  const written = Array.isArray(input.notes) ? input.notes : [];
  if (written.length > 6) problems.push(`notes has ${written.length} lines, at most 6 fit`);
  const notes = written.map((note, i) => line(note, `notes[${i}]`, 160)).filter(Boolean);
  if (!DIFFICULTIES.includes(input.difficulty as string)) problems.push(`difficulty must be one of ${DIFFICULTIES.join(", ")}`);
  const suggestedDay = input.suggestedDay === undefined || input.suggestedDay === null || input.suggestedDay === "" ? null : String(input.suggestedDay);
  if (suggestedDay !== null) {
    const at = /^\d{4}-\d{2}-\d{2}$/.test(suggestedDay) ? Date.parse(`${suggestedDay}T00:00:00Z`) : Number.NaN;
    if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== suggestedDay) problems.push("suggestedDay must be a real day, YYYY-MM-DD");
  }

  const raw = isRow(input.structure) ? input.structure : {};
  if (!isRow(input.structure)) problems.push("structure must be an object");
  const format = raw.format as RematchFormat;
  if (!catalog.formats.includes(format)) problems.push(`structure.format must be one of ${catalog.formats.join(", ")}`);
  const clocked = format === "intervals" || format === "tabata";
  const known = new Set(catalog.exercises.map(({ id }) => id));
  const list = Array.isArray(raw.rounds) ? raw.rounds : [];
  if (list.length < 1 || list.length > 60) problems.push(`structure.rounds must hold 1 to 60 rounds, it has ${list.length}`);
  const rounds = list.slice(0, 60).map((round: unknown, r) => {
    const steps = isRow(round) && Array.isArray(round.steps) ? round.steps : [];
    if (steps.length < 1 || steps.length > 20) problems.push(`rounds[${r}].steps must hold 1 to 20 movements, it has ${steps.length}`);
    return {
      roundNumber: r + 1,
      steps: steps.slice(0, 20).map((step: unknown, s): RematchStep => {
        const at = `rounds[${r}].steps[${s}]`;
        const row = isRow(step) ? step : {};
        const exerciseId = typeof row.exerciseId === "string" ? row.exerciseId : "";
        if (!known.has(exerciseId)) problems.push(`${at}.exerciseId "${exerciseId.slice(0, 60)}" is not in the app's catalogue`);
        const reps = whole(row.reps, `${at}.reps`, 1, 1000);
        const durationSec = whole(row.durationSec, `${at}.durationSec`, 1, 3600);
        const label = line(row.label, `${at}.label`, 60);
        if (reps !== undefined && durationSec !== undefined) problems.push(`${at} has both reps and durationSec, keep one`);
        if (format === "death_by" ? row.reps == null : !clocked && row.reps == null && row.durationSec == null) {
          problems.push(format === "death_by" ? `${at} needs a starting number of reps` : `${at} needs reps or durationSec`);
        }
        return { exerciseId, ...(reps !== undefined ? { reps } : {}), ...(durationSec !== undefined ? { durationSec } : {}), ...(label ? { label } : {}) };
      }),
    };
  });
  const times: Partial<Record<keyof typeof TIMES, number>> = {};
  for (const [key, [min, max]] of Object.entries(TIMES) as Array<[keyof typeof TIMES, readonly [number, number]]>) {
    const value = whole(raw[key], `structure.${key}`, min, max);
    if (value !== undefined) times[key] = value;
  }
  const need = (key: keyof typeof TIMES, why: string): void => { if (raw[key] === undefined || raw[key] === null) problems.push(`structure.${key} is required for ${format}: ${why}`); };
  if (format === "ladder" && list.length < 2) problems.push("a ladder needs at least 2 rounds (rungs)");
  if (format === "amrap") need("timeCapSec", "how long it lasts, at least 60");
  if (clocked) need("intervalWorkSec", "seconds of work, at least 5");
  if (format === "intervals") need("intervalRounds", "how many work intervals");
  if (format === "emom") need("intervalRounds", "how many windows it runs");

  if (problems.length) {
    const rest = problems.length - 12;
    throw rematchError("invalid-input", `Not published. Correct this and send the whole workout again: ${problems.slice(0, 12).join("; ")}${rest > 0 ? `; and ${rest} more` : ""}.`);
  }
  return {
    name, description, notes, difficulty: input.difficulty as string, suggestedDay,
    structure: { format, rounds, ...times, ...(raw.phases === true ? { phases: true as const } : {}) },
  };
}
