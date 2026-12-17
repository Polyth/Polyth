import { test } from "node:test";
import assert from "node:assert/strict";
import { setCoachTranslator, tn } from "../widgets/strings.ts";
import { coachLocales } from "../src/i18n/index.ts";
import { en } from "../src/i18n/en.ts";

const lookup = (bundle: Record<string, string>) => (key: string, values?: Record<string, string | number>) =>
  (bundle[key] ?? key).replace(/\{(\w+)\}/g, (whole, name: string) => values?.[name] === undefined ? whole : String(values[name]));

test("counted messages follow the plural category of the host locale", () => {
  setCoachTranslator(lookup(en), () => "en");
  assert.equal(tn("coach.next.metaSteps", 1), "1 step");
  assert.equal(tn("coach.next.metaSteps", 3), "3 steps");
  setCoachTranslator(lookup(coachLocales.uk as Record<string, string>), () => "uk");
  assert.deepEqual([1, 2, 5, 21].map((n) => tn("coach.plan.stepCount", n)), ["1 крок", "2 кроки", "5 кроків", "21 крок"]);
  assert.equal(tn("coach.run.stopBody", 1, { done: 0, minutes: 0, total: 1 }), "Пройдено 0 з 1 кроку · 0 хв");
  setCoachTranslator(lookup(en), () => "en");
});

test("every locale carries all four forms of each counted message", () => {
  for (const base of ["coach.plan.stepCount", "coach.next.meta", "coach.next.metaSteps", "coach.run.stopBody"]) {
    for (const [locale, bundle] of Object.entries(coachLocales)) {
      for (const form of ["one", "few", "many", "other"]) assert.ok((bundle as Record<string, string>)[`${base}.${form}`], `${locale} ${base}.${form}`);
    }
  }
});
