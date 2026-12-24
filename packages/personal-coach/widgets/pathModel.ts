import type { CoachAboutDto } from "./aboutApi.ts";
import type { CoachGoalDto, CoachHeldDto, CoachHomeDto, CoachMilestoneDto, CoachPathDto } from "./api.ts";
import { currentLocale } from "./strings.ts";

type Goal = NonNullable<CoachPathDto["goal"]>;

/** A `YYYY-MM-DD` key as a UTC timestamp (a calendar date has no zone; it is formatted back in UTC). */
export function keyToUtc(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1);
}

function format(utc: number, options: Intl.DateTimeFormatOptions): string {
  try { return new Intl.DateTimeFormat(currentLocale(), { timeZone: "UTC", ...options }).format(utc); } catch { return ""; }
}

/** "28 лютого" / "28 лют". */
export const dayMonth = (key: string, month: "long" | "short" = "long"): string => format(keyToUtc(key), { day: "numeric", month });
/** "вівторок" for a weekday number (0 = Sunday); 2021-01-03 was a Sunday. */
export const weekdayName = (weekday: number, width: "long" | "short" | "narrow" = "long"): string => format(Date.UTC(2021, 0, 3 + weekday), { weekday: width });
/** Monday-first weekday numbers (0 = Sunday). */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

// --- milestones -------------------------------------------------------------------------------

export interface MilestoneRow {
  pct: number;
  /** The value that crosses the mark, in the goal's own number. */
  value: number;
  reached: boolean;
  dateKey: string | null;
  next: boolean;
}

export function milestoneRows(goal: Goal): MilestoneRow[] {
  const span = goal.measure.target - goal.measure.baseline;
  let nextSeen = false;
  return goal.milestones.map((ms: CoachMilestoneDto) => {
    const reached = ms.reachedAt !== null;
    const next = !reached && !nextSeen;
    if (next) nextSeen = true;
    return { pct: ms.pct, value: Number((goal.measure.baseline + (span * ms.pct) / 100).toFixed(2)), reached, dateKey: ms.dateKey, next };
  });
}

// --- the page of the way ----------------------------------------------------------------------

/** The goal the page opens with: the one chosen as main, else one that can be drawn, else the first. */
export function mainGoal(goals: readonly CoachGoalDto[]): CoachGoalDto | undefined {
  const active = goals.filter(({ status }) => status === "active");
  return active.find(({ priority }) => priority === 3) ?? active.find(({ measure }) => measure) ?? active[0] ?? goals.find(({ status }) => status === "paused");
}

/** Practices and tasks that wait for the sake of health, by id. */
export const heldItems = (home: CoachHomeDto | undefined): Map<string, CoachHeldDto> =>
  new Map((home?.held ?? []).map(({ id, title: _, ...held }) => [id, held]));

/** Fewer results than this lead nowhere yet. */
export const RESULTS_FOR_A_DATE = 4;

export type Leads =
  | { kind: "reached" | "few" | "unclear" | "far" }
  /** Health first: no date is promised. */
  | { kind: "held"; reason: string; reviewOn?: string }
  | { kind: "date"; day: string }
  /** Something is being looked after that may touch this goal: nothing is said. */
  | { kind: "quiet" };

export function leadsTo(goal: Goal, goalId: string, held: ReadonlyMap<string, CoachHeldDto>, items: ReadonlyArray<{ id: string; goalId?: string }>, about: CoachAboutDto | null): Leads {
  if (goal.projection.reason === "reached") return { kind: "reached" };
  const waiting = items.find((item) => item.goalId === goalId && held.has(item.id));
  if (waiting) { const { reason, reviewOn } = held.get(waiting.id)!; return { kind: "held", reason, ...(reviewOn ? { reviewOn } : {}) }; }
  if (new Set(goal.series.map(({ dateKey }) => dateKey)).size < RESULTS_FOR_A_DATE) return { kind: "few" };
  const guarded = !about || about.topics.some(({ topic, facts }) => (topic === "injuries" || topic === "limits") && facts.some(({ state }) => state !== "past"));
  if (guarded) return { kind: "quiet" };
  if (goal.projection.dateKey) return { kind: "date", day: goal.projection.dateKey };
  return { kind: goal.projection.reason === "too-far" ? "far" : "unclear" };
}
