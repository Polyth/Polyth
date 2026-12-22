import type { CoachHeldDto } from "../api.ts";
import { currentLocale, t } from "../strings.ts";

/** A sentence of its own, without its end: the words around bring one. */
const bare = (words: string): string => {
  const [first = "", ...rest] = words.trim().replace(/[.!…]+$/, "");
  return first.toLocaleUpperCase(currentLocale()) + rest.join("");
};

/** A date may end in a period of its own ("4 січня 2027 р."): the sentence needs one. */
export const oneEnd = (words: string): string => words.replace(/\.{2}$/, ".");

/** Why it rests, and the day to look again while that day is still ahead. */
export function waitsText({ reason, reviewOn, doctor }: CoachHeldDto, today: string, date: (day: string) => string): string {
  // "Waiting for a doctor's word" says it whole.
  if (doctor) return `${bare(reason)}.`;
  const waits = t("coach.path.practice.waits", { reason: bare(reason) });
  return reviewOn && reviewOn > today ? `${waits} ${oneEnd(t("coach.path.practice.lookAgain", { date: date(reviewOn) }))}` : waits;
}

/** The button that asks to have it back: feeling better does not lift what waits for a doctor. */
export const liftText = (held: Pick<CoachHeldDto, "doctor"> | undefined, better: "coach.stream.offer.better" | "coach.path.practice.better"): string =>
  t(held?.doctor ? "coach.stream.offer.doctorSaidYes" : better);
