import { test } from "node:test";
import assert from "node:assert/strict";
import { setCoachTranslator, tn } from "../widgets/strings.ts";
import { coachLocales } from "../src/i18n/index.ts";
import { en } from "../src/i18n/en.ts";

const lookup = (bundle: Record<string, string>) => (key: string, values?: Record<string, string | number>) =>
  (bundle[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) => values?.[name] === undefined ? whole : String(values[name]));

test("counted messages follow the plural category of the host locale", () => {
  setCoachTranslator(lookup(en), () => "en");
  assert.equal(tn("coach.run.repsOf", 1), "repetition");
  assert.equal(tn("coach.run.repsOf", 3), "repetitions");
  setCoachTranslator(lookup(coachLocales.uk as Record<string, string>), () => "uk");
  assert.deepEqual([1, 2, 5, 21].map((n) => tn("coach.run.repsOf", n)), ["повтор", "повтори", "повторів", "повтор"]);
  setCoachTranslator(lookup(en), () => "en");
});

const forms = ["one", "few", "many", "other"];
/** Every counted message the widgets ask for. */
const counted = ["coach.rhythm.silence", "coach.run.repsOf", "coach.stream.day.more", "coach.stream.task.count"];

test("every counted message has all four forms in every locale that carries it", () => {
  for (const [locale, bundle] of Object.entries(coachLocales) as [string, Record<string, string>][]) {
    const bases = new Set(Object.keys(bundle).filter((key) => /\.many$/.test(key)).map((key) => key.replace(/\.\w+$/, "")));
    assert.ok(bases.has("coach.outreach.silence.body"), locale);
    for (const base of bases) for (const form of forms) assert.ok(bundle[`${base}.${form}`], `${locale} ${base}.${form}`);
  }
});

test("English and Ukrainian carry every counted message the page asks for", () => {
  for (const bundle of [en, coachLocales.uk] as Record<string, string>[]) {
    for (const base of counted) for (const form of forms) assert.ok(bundle[`${base}.${form}`], `${base}.${form}`);
  }
});
