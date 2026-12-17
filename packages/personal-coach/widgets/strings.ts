/**
 * Locale-aware lookup for the Personal Coach package.
 *
 * Messages live in `src/i18n/`, which the shell's i18n loader merges through
 * the package manifest's `./i18n` exports. `main.tsx` points the helper at
 * `host.ui.locale.translate`; direct component mounts (tests) fall back to the
 * bundled English catalog. Call sites keep the flat `t(key, values)` helper.
 */
import { en, type CoachMessageKey } from "../src/i18n/en.ts";

type CoachStringKey = CoachMessageKey;

type Translator = (key: CoachMessageKey, values?: Record<string, string | number>) => string;

const interpolate = (message: string, values?: Record<string, string | number>): string => {
  if (!values) return message;
  return message.replace(/\{(\w+)\}/g, (whole, name: string) =>
    values[name] === undefined ? whole : String(values[name]));
};

const english: Translator = (key, values) => interpolate(en[key] ?? key, values);

let translate: Translator = english;
let localeOf: () => string = () => "en";

/** Point the package helper at the host's locale translator (and, for plural
 *  categories, the host's locale id). */
export function setCoachTranslator(next: Translator, locale?: () => string): void {
  translate = next;
  if (locale) localeOf = locale;
}

/** The host's locale id (`uk`, `en`, `pt-BR`…). */
export const currentLocale = (): string => localeOf();

/** Resolve one Coach string, substituting `{name}` placeholders. Missing values
 *  leave the placeholder visible rather than printing "undefined", so a broken
 *  call site is obvious in review instead of shipping silently. */
export function t(key: CoachStringKey, values?: Record<string, string | number>): string {
  return translate(key, values);
}

/** The base of a counted message: a key that exists as `<base>.other`. */
export type CoachPluralBase = CoachStringKey extends infer K ? K extends `${infer B}.other` ? B : never : never;

/** Resolve a counted message: `<base>.<plural category of n>` in the host
 *  locale, falling back to `<base>.other`. `{n}` is filled in unless the
 *  caller passes its own value. */
export function tn(base: CoachPluralBase, n: number, values?: Record<string, string | number>): string {
  let category = "other";
  try { category = new Intl.PluralRules(localeOf()).select(n); } catch { /* unknown locale id: other */ }
  const all = { n, ...values };
  const specific = `${base}.${category}` as CoachStringKey;
  const found = translate(specific, all);
  return found === specific ? translate(`${base}.other` as CoachStringKey, all) : found;
}
