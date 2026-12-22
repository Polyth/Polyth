// Sentences the stream makes out of numbers and names. Pure.
import { currentLocale, t } from "../strings.ts";
import { unitFor } from "../units.ts";

const NB = "\u00a0";

/** "6,5 км": the reader's own separator, and never a line break inside. */
export function amount(value: number, unit?: string): string {
  const number = new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 2 }).format(value);
  const word = unitFor(unit, value);
  return word ? `${number}${NB}${word}` : number;
}

export const minutesText = (minutes: number): string => t("coach.stream.minutes", { count: minutes }).replace(" ", NB);

/** "Сходинки й баланс, 12 хв" */
export const withMinutes = (title: string, minutes?: number): string => (minutes ? `${title}, ${minutesText(minutes)}` : title);

export const capital = (text: string): string => {
  const [first = ""] = text;
  return first.toLocaleUpperCase(currentLocale()) + text.slice(first.length);
};

/** What the drawn points say, and nothing they do not: from the first to the last of them. */
export function chartTitle(label: string, points: readonly (readonly [string, number])[], unit?: string): string {
  const name = capital(label);
  const first = points[0]?.[1];
  const last = points.at(-1)?.[1];
  if (first === undefined || last === undefined) return name;
  if (first === last) return t("coach.stream.chart.same", { name, value: amount(last, unit) });
  const from = new Intl.NumberFormat(currentLocale(), { maximumFractionDigits: 2 }).format(first);
  return t("coach.stream.chart.changed", { name, from, to: amount(last, unit) });
}

/** Never a percentage: how much of the way it is, in words. */
export function milestoneText(goal: string, pct?: number): string {
  if (pct === 25) return t("coach.stream.milestone.quarter", { goal });
  if (pct === 50) return t("coach.stream.milestone.half", { goal });
  if (pct === 75) return t("coach.stream.milestone.most", { goal });
  return t("coach.stream.milestone.reached", { goal });
}

/** Emphasis, a link, code: only the ordinary text of a line draws them. */
const MARKED = /\*\*|`|\]\(/;

/** The first sentence and the rest. A text of one sentence is all lead; a first
 *  sentence with marks in it is no lead, since a lead is drawn as it is written. */
export function leadOf(text: string): { lead: string; rest: string } {
  const [paragraph = "", ...more] = text.trim().split(/\n\s*\n/);
  const cut = /^[\s\S]*?[.!?…]+(?=\s+\S)/u.exec(paragraph)?.[0] ?? paragraph;
  if (MARKED.test(cut)) return { lead: "", rest: text.trim() };
  return { lead: cut.trim(), rest: [paragraph.slice(cut.length).trim(), ...more].filter(Boolean).join("\n\n") };
}

/** What was, and what is: the last sentence is the news. */
export function cheerParts(phrase: string): { was: string; is: string } {
  const sentences = phrase.trim().split(/(?<=[.!?…])\s+/u);
  return { was: sentences.slice(0, -1).join(" "), is: sentences.at(-1)! };
}
