// A practice in words: its days, hour and length, its steps, and what a suggestion would change about it.
import type { CoachRoutineDto, CoachStepDto } from "./api.ts";
import { formatClock } from "./parts.tsx";
import { weekdayName } from "./pathModel.ts";
import { cadenceLabel, practiceView, stepAmount, type PracticeView } from "./planModel.ts";
import { currentLocale, t } from "./strings.ts";

/** "20 хв": a number never parts from its unit. */
export const minutesText = (n: number): string => t("coach.run.minutes", { n: Math.round(n * 10) / 10 }).replace(" ", "\u00a0");

/** "Вівторок, четвер, неділя": a few days are named in full; more of them read better short. */
function daysText(cadence: unknown): string | null {
  const { kind, days } = (cadence ?? {}) as { kind?: unknown; days?: unknown };
  if (kind !== "weekly" || !Array.isArray(days) || !days.length || days.length > 3) return cadenceLabel(cadence);
  const words = [...new Set(days as number[])].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((day) => weekdayName(day)).join(", ");
  return words.replace(/^./u, (first) => first.toLocaleUpperCase(currentLocale()));
}

/** "Щодня о 06:00, 20 хв", of a practice or of a suggested one. */
export function rhythmText(source: Record<string, unknown>): string {
  const view = practiceView(source);
  const time = formatClock(view.minuteOfDay);
  const days = daysText(source.cadence);
  const rhythm = days && time ? t("coach.path.practice.at", { rhythm: days, time }) : days ?? time;
  return [rhythm, view.minutes ? minutesText(view.minutes) : null].filter(Boolean).join(", ");
}

/** "3 × 10. Лікті вздовж тіла" */
export const stepText = (step: CoachStepDto): string =>
  [step.minutes && step.minutes < 1 ? t("coach.path.practice.seconds", { n: Math.round(step.minutes * 60) }) : stepAmount(step), step.cue].filter(Boolean).join(". ");

/** Several steps with a time of their own add up to its length: it is changed with them. */
export const lengthFromSteps = ({ steps = [] }: Pick<CoachRoutineDto, "steps">): boolean => steps.length > 1 && steps.some(({ minutes }) => minutes !== undefined);

/** What a `routine-change` suggestion would change, line by line: nobody agrees to what is not said. */
export function practiceChangeLines(payload: Record<string, unknown>): string[] {
  const { change = {}, was = {}, end, insteadOf = [] } = payload as {
    change?: Record<string, unknown>; was?: Record<string, unknown>; end?: boolean; insteadOf?: Array<{ title: string }>;
  };
  if (end) return [t("coach.change.end")];
  const [next, before] = [practiceView(change), practiceView(was)];
  const length = ({ minutes }: PracticeView): string => (minutes ? minutesText(minutes) : "");
  const lines: string[] = [];
  const say = (key: string, label: string, now: string | null | undefined, former?: string | null): void => {
    if (change[key] === undefined) return;
    const values = { label, now: now || t("coach.change.none") };
    lines.push(former ? t("coach.change.was", { ...values, was: former }) : t("coach.change.now", values));
  };
  say("title", t("coach.path.practice.form.title"), next.title);
  say("cadence", t("coach.path.practice.form.days"), daysText(change.cadence), daysText(was.cadence));
  say("preferredMinuteOfDay", t("coach.path.practice.form.time"), formatClock(next.minuteOfDay), formatClock(before.minuteOfDay));
  say("minutes", t("coach.change.length"), length(next), length(before));
  say("steps", t("coach.change.steps"), next.steps.map((step) => [step.title, stepAmount(step)].filter(Boolean).join(" ")).join(", "));
  say("easy", t("coach.change.easy"), next.easy && `${minutesText(next.easy.minutes)}. ${next.easy.summary}`);
  if (insteadOf.length) lines.push(t("coach.change.insteadOf", { titles: insteadOf.map(({ title }) => title).join("; ") }));
  return lines;
}
