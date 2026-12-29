/**
 * REMATCH coach sync, wire contract v1: the server's reading of a `/sync` body.
 * The canonical types are the app's (`src/domain/coachWire.ts` in the REMATCH
 * repository); both sides ignore fields they do not know. Only a broken
 * envelope is refused. A malformed row inside is left out and counted, so one
 * odd session can never stop a phone from syncing.
 */

export const REMATCH_FORMATS = ["fixed_rounds", "chipper", "ladder", "intervals", "amrap", "emom", "tabata", "death_by"] as const;
export type RematchFormat = (typeof REMATCH_FORMATS)[number];

export const REMATCH_LIMITS = {
  bodyBytes: 512 * 1024, sessions: 400, bests: 300, healthDays: 28, healthWorkouts: 60, acks: 60,
  noteChars: 300, exercises: 1000, limits: 20, muscles: 40, liveWorkouts: 20,
} as const;

export interface RematchExercise {
  id: string; name: string; category: string; equipment: string[]; primaryMuscles: string[]; secondaryMuscles: string[];
  impact: string; timed: boolean; easierId: string | null; harderId: string | null;
}
export interface RematchCatalog { version: string; formats: RematchFormat[]; exercises: RematchExercise[] }
interface Score { type: "time" | "reps"; value: number }
export interface RematchSession {
  id: string; workoutId: string; workoutName: string; kind: string; origin: string; format: string; size: string; scaling: string;
  startedAt: number; day: string; durationMs: number; outcome: string; score: Score; totalReps: number | null; rounds: number | null;
  kcal?: number; feedback?: { intensity: string | null; technique: string | null; pain: boolean; note?: string };
}
export interface RematchBest { workoutId: string; workoutName: string; size: string; scaling: string; score: Score; achievedAt: number }
export interface RematchHealth {
  days: Array<{ day: string; steps: number | null; activeKcal: number | null; exerciseMin: number | null }>;
  vitals: Record<"weightKg" | "weightAt" | "restingHr" | "restingHrAt" | "sleepMin" | "sleepEndedAt", number | null> | null;
  workouts: Array<{ start: number; day: string; durationMin: number; kind: string; kcal: number | null; distanceM: number | null }>;
}
export interface RematchStats {
  profile: { goal: string | null; level: string | null; typicalMinutes: number | null; frequencyDays: number | null; weeklyGoal: number | null; equipment: string[]; limits: string[] };
  summary: { sessions7d: number; sessions28d: number; activeMin7d: number; activeMin28d: number; dayStreak: number; weekStreak: number; muscleLoad: Record<string, number> };
  sessions: RematchSession[];
  bests: RematchBest[];
  health?: RematchHealth;
  /** Rows the phone sent that could not be read. */
  skipped: number;
}
export type RematchAckState = "installed" | "rejected" | "archived";
export interface RematchAck { id: string; revision: number; state: RematchAckState; error?: string }
export interface RematchSync {
  seq: number; app: { version: string; catalogVersion: string }; timeZone: string; locale: string;
  catalog?: RematchCatalog; stats?: RematchStats; acks: RematchAck[];
}

export const rematchError = (code: string, message: string): Error => Object.assign(new Error(message), { code });
const invalid = (message: string): Error => rematchError("invalid-input", message);

type Row = Record<string, unknown>;
export const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown, max: number): string | null => {
  const text = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) : "";
  return text || null;
};
const num = (value: unknown, max = Number.MAX_SAFE_INTEGER): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max ? value : null;
const strings = (value: unknown, count: number, chars: number): string[] =>
  (Array.isArray(value) ? value : []).slice(0, count).flatMap((one) => str(one, chars) ?? []);
const day = (value: unknown): string | null => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null);

function scoreOf(value: unknown): Score | undefined {
  if (!isRow(value) || (value.type !== "time" && value.type !== "reps")) return undefined;
  const amount = num(value.value);
  return amount === null ? undefined : { type: value.type, value: amount };
}

function sessionOf(row: Row): RematchSession | undefined {
  const id = str(row.id, 80), workoutId = str(row.workoutId, 80), workoutName = str(row.workoutName, 120);
  const startedAt = num(row.startedAt), on = day(row.day), score = scoreOf(row.score);
  if (!id || !workoutId || !workoutName || startedAt === null || !on || !score) return undefined;
  if (row.outcome !== "complete" && row.outcome !== "time_cap" && row.outcome !== "abandoned") return undefined;
  const kcal = num(row.kcal), said = isRow(row.feedback) ? row.feedback : undefined, note = str(said?.note, REMATCH_LIMITS.noteChars);
  return {
    id, workoutId, workoutName, kind: str(row.kind, 24) ?? "other", origin: str(row.origin, 24) ?? "library", format: str(row.format, 24) ?? "unknown",
    size: str(row.size, 24) ?? "full", scaling: str(row.scaling, 24) ?? "rx", startedAt, day: on, durationMs: num(row.durationMs) ?? 0,
    outcome: row.outcome, score, totalReps: num(row.totalReps), rounds: num(row.rounds),
    ...(kcal !== null ? { kcal } : {}),
    ...(said ? { feedback: { intensity: str(said.intensity, 40), technique: str(said.technique, 40), pain: said.pain === true, ...(note ? { note } : {}) } } : {}),
  };
}

function statsOf(input: Row): RematchStats {
  let skipped = 0;
  const rows = <T>(value: unknown, max: number, read: (row: Row) => T | undefined): T[] =>
    (Array.isArray(value) ? value : []).slice(0, max).flatMap((one) => {
      const out = isRow(one) ? read(one) : undefined;
      if (out === undefined) { skipped += 1; return []; }
      return [out];
    });
  const profile = isRow(input.profile) ? input.profile : {};
  const summary = isRow(input.summary) ? input.summary : {};
  const count = (name: string): number => num(summary[name]) ?? 0;
  const load = Object.entries(isRow(summary.muscleLoad) ? summary.muscleLoad : {}).slice(0, REMATCH_LIMITS.muscles)
    .flatMap(([muscle, value]) => (/^[a-z][a-z0-9_-]{0,39}$/i.test(muscle) && num(value) !== null ? [[muscle, Math.min(1, value as number)] as const] : []));
  const sessions = rows(input.sessions, REMATCH_LIMITS.sessions, sessionOf);
  const bests = rows<RematchBest>(input.bests, REMATCH_LIMITS.bests, (row) => {
    const workoutId = str(row.workoutId, 80), workoutName = str(row.workoutName, 120), score = scoreOf(row.score), achievedAt = num(row.achievedAt);
    if (!workoutId || !workoutName || !score || achievedAt === null) return undefined;
    return { workoutId, workoutName, size: str(row.size, 24) ?? "full", scaling: str(row.scaling, 24) ?? "rx", score, achievedAt };
  });
  let health: RematchHealth | undefined;
  if (isRow(input.health)) {
    const vitals = isRow(input.health.vitals) ? input.health.vitals : undefined;
    health = {
      days: rows(input.health.days, REMATCH_LIMITS.healthDays, (row) => {
        const on = day(row.day);
        return on ? { day: on, steps: num(row.steps), activeKcal: num(row.activeKcal), exerciseMin: num(row.exerciseMin) } : undefined;
      }),
      vitals: vitals ? {
        weightKg: num(vitals.weightKg, 1000), weightAt: num(vitals.weightAt), restingHr: num(vitals.restingHr, 400),
        restingHrAt: num(vitals.restingHrAt), sleepMin: num(vitals.sleepMin, 2880), sleepEndedAt: num(vitals.sleepEndedAt),
      } : null,
      workouts: rows(input.health.workouts, REMATCH_LIMITS.healthWorkouts, (row) => {
        const on = day(row.day), start = num(row.start), durationMin = num(row.durationMin);
        if (!on || start === null || durationMin === null) return undefined;
        return { start, day: on, durationMin, kind: str(row.kind, 24) ?? "other", kcal: num(row.kcal), distanceM: num(row.distanceM) };
      }),
    };
  }
  return {
    profile: {
      goal: str(profile.goal, 80), level: str(profile.level, 40), typicalMinutes: num(profile.typicalMinutes), frequencyDays: num(profile.frequencyDays),
      weeklyGoal: num(profile.weeklyGoal), equipment: strings(profile.equipment, 40, 40), limits: strings(profile.limits, REMATCH_LIMITS.limits, 80),
    },
    summary: {
      sessions7d: count("sessions7d"), sessions28d: count("sessions28d"), activeMin7d: count("activeMin7d"), activeMin28d: count("activeMin28d"),
      dayStreak: count("dayStreak"), weekStreak: count("weekStreak"), muscleLoad: Object.fromEntries(load),
    },
    sessions, bests, ...(health ? { health } : {}), skipped,
  };
}

function catalogOf(input: Row, version: string): RematchCatalog | undefined {
  const formats = REMATCH_FORMATS.filter((format) => Array.isArray(input.formats) && input.formats.includes(format));
  const exercises = (Array.isArray(input.exercises) ? input.exercises : []).slice(0, REMATCH_LIMITS.exercises).flatMap((row: unknown): RematchExercise[] => {
    if (!isRow(row)) return [];
    const id = str(row.id, 80), name = str(row.name, 120);
    if (!id || !name) return [];
    return [{
      id, name, category: str(row.category, 40) ?? "other", equipment: strings(row.equipment, 12, 40), primaryMuscles: strings(row.primaryMuscles, 20, 40),
      secondaryMuscles: strings(row.secondaryMuscles, 20, 40), impact: str(row.impact, 12) ?? "medium", timed: row.timed === true,
      easierId: str(row.easierId, 80), harderId: str(row.harderId, 80),
    }];
  });
  return formats.length && exercises.length ? { version, formats, exercises } : undefined;
}

export function parseRematchSync(input: unknown): RematchSync {
  if (!isRow(input)) throw invalid("the body must be a JSON object");
  if (!Number.isSafeInteger(input.seq) || (input.seq as number) < 0) throw invalid("seq must be a whole number");
  const catalogVersion = isRow(input.app) ? str(input.app.catalogVersion, 128) : null;
  if (!isRow(input.app) || !catalogVersion) throw invalid("app.catalogVersion is required");
  if (input.stats !== undefined && !isRow(input.stats)) throw invalid("stats must be an object");
  if (input.catalog !== undefined && !isRow(input.catalog)) throw invalid("catalog must be an object");
  const catalog = isRow(input.catalog) ? catalogOf(input.catalog, catalogVersion) : undefined;
  const acks = (Array.isArray(input.coachWorkouts) ? input.coachWorkouts : []).slice(0, REMATCH_LIMITS.acks).flatMap((row: unknown): RematchAck[] => {
    if (!isRow(row) || typeof row.id !== "string" || !Number.isSafeInteger(row.revision)) return [];
    if (row.state !== "installed" && row.state !== "rejected" && row.state !== "archived") return [];
    const error = str(row.error, 300);
    return [{ id: row.id.slice(0, 80), revision: row.revision as number, state: row.state, ...(error ? { error } : {}) }];
  });
  return {
    seq: input.seq as number, app: { version: str(input.app.version, 40) ?? "?", catalogVersion },
    timeZone: str(input.timeZone, 64) ?? "UTC", locale: str(input.locale, 35) ?? "en",
    ...(catalog ? { catalog } : {}), ...(isRow(input.stats) ? { stats: statsOf(input.stats) } : {}), acks,
  };
}
