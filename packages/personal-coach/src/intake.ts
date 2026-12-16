/** The person's intake answers (the stage-by-stage onboarding). Validation and merge live here. */

export type CoachIntakeObstacle = "time" | "forget" | "tired" | "bored" | "pain" | "unsure" | "none";

export type CoachIntakeArea = "health" | "fitness" | "learning" | "career" | "interest" | "habit";

export interface CoachIntake {
  /** The domain the person picked on the first step. */
  area?: CoachIntakeArea;
  goal?: string;
  startingPoint?: string;
  minutesPerDay?: 10 | 20 | 30 | 45 | 60;
  preferredTimes?: Array<"morning" | "midday" | "evening">;
  /** 0 = Sunday .. 6, unique. */
  days?: number[];
  obstacles?: CoachIntakeObstacle[];
  obstacleNote?: string;
  style?: "supportive" | "balanced" | "direct";
  motivation?: string;
  stage?: 1 | 2 | 3 | 4 | 5;
  completedAt?: number;
  updatedAt?: number;
}

const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

const OBSTACLES: readonly CoachIntakeObstacle[] = ["time", "forget", "tired", "bored", "pain", "unsure", "none"];
const AREAS: readonly CoachIntakeArea[] = ["health", "fitness", "learning", "career", "interest", "habit"];
const TIMES = ["morning", "midday", "evening"] as const;
const STYLES = ["supportive", "balanced", "direct"] as const;
const MINUTES = [10, 20, 30, 45, 60] as const;

const text = (value: unknown, name: string, max: number): string => {
  if (typeof value !== "string") throw invalid(`${name} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw invalid(`${name} exceeds ${max} characters`);
  return trimmed;
};

/**
 * Merge a client patch into the stored intake. Only the answer fields are
 * client-writable; `null` clears one. `completedAt` and `updatedAt` belong to
 * the server. Every value is validated before anything is stored.
 */
export function mergeIntake(current: CoachIntake | null, patch: unknown, at: number): CoachIntake {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) throw invalid("intake must be an object");
  const input = patch as Record<string, unknown>;
  const next: Record<string, unknown> = { ...(current ?? {}) };
  const set = (key: keyof CoachIntake, value: unknown): void => {
    if (value === null || value === "") delete next[key];
    else next[key] = value;
  };
  for (const [key, max] of [["goal", 500], ["startingPoint", 500], ["obstacleNote", 300], ["motivation", 300]] as const) {
    if (input[key] === undefined) continue;
    set(key, input[key] === null ? null : text(input[key], key, max));
  }
  if (input.area !== undefined) {
    if (input.area !== null && !AREAS.includes(input.area as never)) throw invalid(`area must be one of ${AREAS.join(", ")}`);
    set("area", input.area);
  }
  if (input.minutesPerDay !== undefined) {
    if (input.minutesPerDay !== null && !MINUTES.includes(input.minutesPerDay as never)) throw invalid(`minutesPerDay must be one of ${MINUTES.join(", ")}`);
    set("minutesPerDay", input.minutesPerDay);
  }
  if (input.preferredTimes !== undefined) {
    const v = input.preferredTimes;
    if (v !== null && (!Array.isArray(v) || v.length > TIMES.length || v.some((t) => !TIMES.includes(t as never)))) {
      throw invalid(`preferredTimes must list some of ${TIMES.join(", ")}`);
    }
    set("preferredTimes", v === null ? null : [...new Set(v as string[])]);
  }
  if (input.days !== undefined) {
    const v = input.days;
    if (v !== null && (!Array.isArray(v) || v.length > 7 || v.some((d) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6))) {
      throw invalid("days must be unique integers from 0 (Sunday) to 6");
    }
    set("days", v === null ? null : [...new Set(v as number[])].sort((a, b) => a - b));
  }
  if (input.obstacles !== undefined) {
    const v = input.obstacles;
    if (v !== null && (!Array.isArray(v) || v.length > OBSTACLES.length || v.some((o) => !OBSTACLES.includes(o as never)))) {
      throw invalid(`obstacles must list some of ${OBSTACLES.join(", ")}`);
    }
    set("obstacles", v === null ? null : [...new Set(v as string[])]);
  }
  if (input.style !== undefined) {
    if (input.style !== null && !STYLES.includes(input.style as never)) throw invalid(`style must be one of ${STYLES.join(", ")}`);
    set("style", input.style);
  }
  if (input.stage !== undefined) {
    if (input.stage !== null && ![1, 2, 3, 4, 5].includes(input.stage as number)) throw invalid("stage must be 1 to 5");
    set("stage", input.stage);
  }
  next.updatedAt = at;
  return next as CoachIntake;
}

/** The first-time completion stamp used when the plan is requested. */
export const withCompletion = (intake: CoachIntake, at: number): CoachIntake =>
  intake.completedAt === undefined ? { ...intake, completedAt: at, updatedAt: at } : intake;

/** The plan request the intake sends to the coach (a server constant). */
export const COACH_PLAN_PROMPT = "Build my starting plan from my Coach intake answers. Follow the plan-building instruction. Reply in the language of my answers.";
