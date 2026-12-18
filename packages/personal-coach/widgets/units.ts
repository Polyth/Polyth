import { currentLocale } from "./strings.ts";

/**
 * A measure's unit with the plural rule of the UI language. The unit is text the
 * person typed, so it is never guessed: a unit written as forms (`page/pages`,
 * `сторінка/сторінки/сторінок`) picks the form by `Intl.PluralRules` (one, few,
 * many, other order, the last form standing in for any missing one), and a few
 * common words are known in both languages. Anything else stays as written.
 */
const KNOWN: ReadonlyArray<readonly string[]> = [
  ["сторінка", "сторінки", "сторінок"], ["хвилина", "хвилини", "хвилин"], ["раз", "рази", "разів"],
  ["день", "дні", "днів"], ["кілометр", "кілометри", "кілометрів"], ["слово", "слова", "слів"],
  ["крок", "кроки", "кроків"], ["підхід", "підходи", "підходів"], ["глава", "глави", "глав"],
  ["page", "pages"], ["minute", "minutes"], ["time", "times"], ["day", "days"], ["step", "steps"], ["word", "words"],
];

const ORDER = ["one", "few", "many", "other"] as const;

function pick(forms: readonly string[], n: number, locale: string): string {
  let category = "other";
  try { category = new Intl.PluralRules(locale).select(n); } catch { /* unknown locale: other */ }
  if (forms.length === 2) return category === "one" ? forms[0]! : forms[1]!;
  const index = ORDER.indexOf(category as (typeof ORDER)[number]);
  return forms[Math.min(index < 0 ? 3 : index, forms.length - 1)] ?? forms[forms.length - 1]!;
}

export function unitFor(unit: string | undefined, n: number, locale: string = currentLocale()): string | undefined {
  if (!unit) return unit;
  const trimmed = unit.trim();
  if (trimmed.includes("/")) {
    const forms = trimmed.split("/").map((f) => f.trim()).filter(Boolean);
    return forms.length > 1 ? pick(forms, Math.abs(n), locale) : trimmed;
  }
  const lower = trimmed.toLowerCase();
  const known = KNOWN.find((forms) => forms.includes(lower));
  return known ? pick(known, Math.abs(n), locale) : trimmed;
}

/** `14 сторінок`, `2 сторінки`: the number and its unit in the right form. */
export function measureText(value: number, unit?: string, locale?: string): string {
  const text = String(Number(value.toFixed(2)));
  const word = unitFor(unit, value, locale);
  return word ? `${text} ${word}` : text;
}
