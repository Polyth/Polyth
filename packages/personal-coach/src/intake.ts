/** What the person answered at the beginning. The conversation (`lines/beginning.ts`) writes it. */

export type CoachIntakeObstacle = "time" | "forget" | "tired" | "bored" | "pain" | "unsure" | "none";

export type CoachIntakeArea = "health" | "fitness" | "learning" | "career" | "interest" | "habit";

export interface CoachIntake {
  /** The domain the person picked on the first step. */
  area?: CoachIntakeArea;
  goal?: string;
  minutesPerDay?: 5 | 10 | 15 | 20 | 30 | 45 | 60;
  preferredTimes?: Array<"morning" | "midday" | "evening">;
  /** How the person will know that it worked. */
  measure?: string;
  /** `later`: the health question was not answered, so the plan is the gentler one. */
  health?: "nothing" | "told" | "later";
  /** What did not fit the fields above, as it was said. */
  inOwnWords?: { minutes?: string; hour?: string };
  // Asked by an earlier version; the coach still reads the answers it kept.
  startingPoint?: string;
  /** 0 = Sunday .. 6. */
  days?: number[];
  obstacles?: CoachIntakeObstacle[];
  obstacleNote?: string;
  style?: "supportive" | "balanced" | "direct";
  motivation?: string;
  completedAt?: number;
  updatedAt?: number;
}

export const INTAKE_MINUTES = [5, 10, 15, 20, 30, 45, 60] as const;

/** The first-time completion stamp used when the plan is requested. */
export const withCompletion = (intake: CoachIntake, at: number): CoachIntake =>
  intake.completedAt === undefined ? { ...intake, completedAt: at, updatedAt: at } : intake;

/** The plan request the intake sends to the coach (a server constant). */
export const COACH_PLAN_PROMPT = "Build my starting plan from my Coach intake answers. Follow the plan-building instruction. Reply in the language of my answers.";
