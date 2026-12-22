// Words of a practice: amounts and the coach's offer. Pure; the server sends
// numbers and kinds, this turns them into the person's language.
import type { CoachRunAmount, CoachRunOffer } from "./api.ts";
import { activeElapsedMs, formatNumber, repsOf, type RunPlan, type RunState } from "./runModel.ts";
import { currentLocale, t, tn } from "./strings.ts";
import { unitFor } from "./units.ts";

/** `7,5 год`, `85,5`. */
export const withUnit = (value: number, unit?: string): string => unit ? `${formatNumber(value)} ${unit}` : formatNumber(value);

/** `12 min`, `3 × 14 pages`, `22 pages`, `×12`. */
export function amountText(amount: CoachRunAmount): string {
  if ("minutes" in amount) return t("coach.run.minutes", { n: amount.minutes });
  const unit = amount.unit ? ` ${amount.unit}` : "";
  if (amount.sets && amount.sets > 1) return `${amount.sets} × ${amount.reps}${unit}`;
  return amount.unit ? `${amount.reps}${unit}` : `×${amount.reps}`;
}

export const offerReason = (offer: CoachRunOffer): string =>
  t(offer.reason === "easyTwice" ? "coach.run.offer.easyTwice" : offer.reason === "okThrice" ? "coach.run.offer.okThrice" : "coach.run.offer.hardTwice");

export const offerProposal = (offer: CoachRunOffer): string => t(offer.direction === "up" ? "coach.run.offer.up" : "coach.run.offer.down", {
  title: offer.title, to: amountText(offer.to), from: amountText(offer.from),
});

// ---- the practice under way -------------------------------------------------

/** «30 секунд», «2 хвилини»: in full, because it is also said aloud. */
export function lengthText(seconds: number): string {
  const minutes = seconds >= 120 && seconds % 60 === 0;
  const value = minutes ? seconds / 60 : seconds;
  const unit = minutes ? "minute" : "second";
  try { return new Intl.NumberFormat(currentLocale(), { style: "unit", unit, unitDisplay: "long" }).format(value); } catch { return `${value} ${unit}`; }
}

/** What stands under the number of a counted step: «повторів», or the step's own unit. */
export const repsWord = (reps: number, unit?: string): string => unitFor(unit, reps, currentLocale()) ?? tn("coach.run.repsOf", reps);

/** «30 секунд», «10 повторів»; nothing for a step that is simply done. */
export function amountOf(plan: RunPlan, state: RunState): string {
  const step = plan.steps[state.index];
  if (step?.kind === "timed") return lengthText((step.seconds ?? 0) + state.bonusMs / 1000);
  if (step?.kind !== "counted") return "";
  const reps = repsOf(plan, state);
  return `${formatNumber(reps, currentLocale())}\u00a0${repsWord(reps, step.unit)}`;
}

const inWords = (n: number): n is 1 | 2 | 3 | 4 | 5 => Number.isInteger(n) && n >= 1 && n <= 5;

/** «другий раз із трьох»; nothing when once is all. */
export function setText(round: number, rounds: number): string {
  if (rounds < 2) return "";
  const nth = round + 1;
  return inWords(nth) && inWords(rounds) && rounds !== 1
    ? t("coach.run.set", { nth: t(`coach.run.nth.${nth}`), of: t(`coach.run.outOf.${rounds}`) })
    : t("coach.run.setNumber", { n: nth, total: rounds });
}

/** «Сходинки й баланс, 2 з 12 хв». Past the plan's length, or without one, only the time that has gone by. */
export function runTitle(plan: RunPlan, state: RunState, now: number): string {
  const gone = Math.floor(activeElapsedMs(state, now) / 60_000);
  const { title, minutes } = plan;
  if (!gone) return minutes ? t("coach.run.title", { title, minutes: t("coach.run.minutes", { n: minutes }) }) : title;
  return minutes && gone <= minutes ? t("coach.run.titleOf", { title, n: gone, total: minutes }) : t("coach.run.title", { title, minutes: t("coach.run.minutes", { n: gone }) });
}

/** The step in one breath: for the live region and for the voice. */
export function stepText(plan: RunPlan, state: RunState): string {
  const step = plan.steps[state.index];
  const what = [step?.title, amountOf(plan, state)].filter(Boolean).join(", ");
  return plan.steps.length > 1 ? t("coach.run.now", { n: state.index + 1, total: plan.steps.length, step: what }) : what;
}

export function spokenStep(plan: RunPlan, state: RunState, first: boolean): string {
  const step = plan.steps[state.index];
  const what = [step?.title, amountOf(plan, state)].filter(Boolean).join(", ");
  return [first ? t("coach.run.ready") : "", what, step?.cue ?? ""].filter(Boolean).map((part) => part.replace(/[.\s]+$/, "")).join(". ");
}
