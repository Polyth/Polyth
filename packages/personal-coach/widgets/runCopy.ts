// Words of the run and finish screens: amounts, the deterministic headline of
// the server's reply and the coach's offer. Pure; the server sends numbers and
// kinds, this turns them into the person's language.
import type { CoachRunAmount, CoachRunHeadline, CoachRunOffer } from "./api.ts";
import { formatNumber } from "./runModel.ts";
import { t } from "./strings.ts";

/** `7,5 год`, `85,5`. */
export const withUnit = (value: number, unit?: string): string => unit ? `${formatNumber(value)} ${unit}` : formatNumber(value);

/** `12 min`, `3 × 14 pages`, `22 pages`, `×12`. */
export function amountText(amount: CoachRunAmount): string {
  if ("minutes" in amount) return t("coach.run.minutes", { n: amount.minutes });
  const unit = amount.unit ? ` ${amount.unit}` : "";
  if (amount.sets && amount.sets > 1) return `${amount.sets} × ${amount.reps}${unit}`;
  return amount.unit ? `${amount.reps}${unit}` : `×${amount.reps}`;
}

export function headlineText(headline: CoachRunHeadline): string {
  switch (headline.kind) {
    case "comeback": return t("coach.run.headline.comeback");
    case "best": return t("coach.run.headline.best", { value: withUnit(headline.value, headline.unit), previous: withUnit(headline.previous, headline.unit) });
    case "better": return t("coach.run.headline.better", { value: withUnit(headline.value, headline.unit), previous: withUnit(headline.previous, headline.unit) });
    case "goalReached": return t("coach.run.headline.goalReached", { value: withUnit(headline.value, headline.unit) });
    case "milestone": return t("coach.run.headline.milestone", { pct: headline.pct, value: formatNumber(headline.value), target: withUnit(headline.target, headline.unit) });
    case "week": return t("coach.run.headline.week", { done: headline.done, due: headline.due });
    case "partial": return t("coach.run.headline.partial", { done: headline.stepsDone, total: headline.stepsTotal });
    case "easy": return t("coach.run.headline.easy");
    case "first": return t("coach.run.headline.first");
    case "logged": return headline.minutes !== undefined && headline.minutes >= 1
      ? t("coach.run.headline.loggedMinutes", { minutes: headline.minutes, title: headline.title })
      : t("coach.run.headline.logged", { title: headline.title });
  }
}

export const offerReason = (offer: CoachRunOffer): string =>
  t(offer.reason === "easyTwice" ? "coach.run.offer.easyTwice" : offer.reason === "okThrice" ? "coach.run.offer.okThrice" : "coach.run.offer.hardTwice");

export const offerProposal = (offer: CoachRunOffer): string => t(offer.direction === "up" ? "coach.run.offer.up" : "coach.run.offer.down", {
  title: offer.title, to: amountText(offer.to), from: amountText(offer.from),
});
