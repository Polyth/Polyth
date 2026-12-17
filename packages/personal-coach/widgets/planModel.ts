import type { CoachEasyVersionDto, CoachGoalMeasureDto, CoachStepDto } from "./api.ts";
import { t } from "./strings.ts";

const DAY_NAMES = [
  "coach.proposal.day.sun", "coach.proposal.day.mon", "coach.proposal.day.tue", "coach.proposal.day.wed",
  "coach.proposal.day.thu", "coach.proposal.day.fri", "coach.proposal.day.sat",
] as const;

/** "Mon, Wed, Fri", "Weekdays", "Every day", "Every 3 days"; `null` for an unreadable cadence. */
export function cadenceLabel(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const cadence = value as { kind?: unknown; days?: unknown; everyDays?: unknown };
  if (cadence.kind === "daily") return t("coach.proposal.cadence.daily");
  if (cadence.kind === "interval" && typeof cadence.everyDays === "number") {
    return cadence.everyDays === 1
      ? t("coach.proposal.cadence.daily")
      : t("coach.proposal.cadence.everyDays", { count: cadence.everyDays });
  }
  if (cadence.kind === "weekly" && Array.isArray(cadence.days)) {
    const days = [...new Set(cadence.days.filter((day): day is number => typeof day === "number" && day >= 0 && day <= 6))];
    if (days.length === 7) return t("coach.proposal.cadence.daily");
    if (days.length === 5 && [1, 2, 3, 4, 5].every((day) => days.includes(day))) return t("coach.proposal.cadence.weekdays");
    // Monday first, as a week is read.
    return [...days].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((day) => t(DAY_NAMES[day]!)).join(", ");
  }
  return null;
}

/** A number without float noise: 72.5, 8, 0.33. */
export function formatValue(value: number, unit?: string): string {
  const text = String(Number(value.toFixed(2)));
  return unit ? `${text} ${unit}` : text;
}

/** Share of the way from baseline to target (0..100); works for a target below the baseline (90 → 80). */
export function measureProgress(measure: Pick<CoachGoalMeasureDto, "baseline" | "target" | "current">): number {
  const span = measure.target - measure.baseline;
  if (!span || measure.current === undefined) return 0;
  return Math.round(Math.min(1, Math.max(0, (measure.current - measure.baseline) / span)) * 100);
}

/** `3 × 12 pages`, `20 pages`, `×20`, `10 min`; null when a step carries no amount. */
export function stepAmount(step: CoachStepDto): string | null {
  const unit = step.unit ? ` ${step.unit}` : "";
  if (step.sets && step.reps) return `${step.sets} × ${step.reps}${unit}`;
  if (step.reps) return step.unit ? `${step.reps}${unit}` : `×${step.reps}`;
  if (step.minutes) return t("coach.run.minutes", { n: step.minutes });
  return null;
}

/** What the Plan screens show of a practice, whether it is a routine or a proposal payload. */
export interface PracticeView {
  title: string;
  cadence: string | null;
  minuteOfDay?: number;
  minutes?: number;
  steps: CoachStepDto[];
  easy?: CoachEasyVersionDto;
}

const num = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) ? value : undefined;

const stepsOf = (value: unknown): CoachStepDto[] => Array.isArray(value)
  ? value.flatMap((raw): CoachStepDto[] => {
      if (!raw || typeof raw !== "object" || typeof (raw as { title?: unknown }).title !== "string") return [];
      const step = raw as Record<string, unknown>;
      return [{
        title: step.title as string,
        ...(num(step.minutes) !== undefined ? { minutes: num(step.minutes)! } : {}),
        ...(num(step.sets) !== undefined ? { sets: num(step.sets)! } : {}),
        ...(num(step.reps) !== undefined ? { reps: num(step.reps)! } : {}),
        ...(typeof step.unit === "string" && step.unit ? { unit: step.unit } : {}),
        ...(typeof step.cue === "string" && step.cue ? { cue: step.cue } : {}),
      }];
    })
  : [];

const easyOf = (value: unknown): CoachEasyVersionDto | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const easy = value as { minutes?: unknown; summary?: unknown };
  return num(easy.minutes) !== undefined && typeof easy.summary === "string"
    ? { minutes: easy.minutes as number, summary: easy.summary } : undefined;
};

/** Reads a routine or a routine-proposal payload defensively: an older server sends none of the new fields. */
export function practiceView(source: Record<string, unknown>): PracticeView {
  const minuteOfDay = num(source.preferredMinuteOfDay);
  const minutes = num(source.minutes);
  const easy = easyOf(source.easy);
  return {
    title: typeof source.title === "string" ? source.title : "",
    cadence: cadenceLabel(source.cadence),
    ...(minuteOfDay !== undefined ? { minuteOfDay } : {}),
    ...(minutes !== undefined ? { minutes } : {}),
    steps: stepsOf(source.steps),
    ...(easy ? { easy } : {}),
  };
}
