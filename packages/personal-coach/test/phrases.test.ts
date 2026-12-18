import { test } from "node:test";
import assert from "node:assert/strict";
import { PHRASE_PRIORITY, phraseAllowed, phraseCandidates, pickPhrase, type PhraseContext, type PhraseId } from "../src/phrases.ts";
import { PHRASE_IDS, phraseCatalogs } from "../src/phrasesCopy.ts";
import { coachLocales } from "../src/i18n/index.ts";
import { localDateAt } from "../src/home.ts";

const day = (iso: string) => localDateAt(Date.parse(`${iso}T12:00:00Z`), "UTC");

const base = (over: Partial<PhraseContext> = {}): PhraseContext => ({
  today: day("2026-12-18"), ring: { done: 0, due: 2 }, firstDay: false, comeback: false,
  week: { weeks: 0, practiceDays: 0, plannedDays: 0 }, lowEnergy: false, easyAvailable: false, ...over,
});

const never = () => undefined;

test("no phrase when no condition applies", () => {
  // Something is due, nothing is done, no other fact: silence beats filler.
  assert.equal(pickPhrase(base(), "uk", never), null);
  assert.deepEqual(phraseCandidates(base()), []);
});

test("a nothing-planned day, a finished day and a half-done day each get their line", () => {
  assert.equal(pickPhrase(base({ ring: { done: 0, due: 0 } }), "en", never)!.id, "nothingPlanned");
  assert.equal(pickPhrase(base({ ring: { done: 2, due: 2 } }), "en", never)!.id, "allDone");
  assert.equal(pickPhrase(base({ ring: { done: 1, due: 3 } }), "en", never)!.text, "1 of 3 done today.");
});

test("selection is by priority: milestone beats record beats everything else", () => {
  const ctx = base({
    ring: { done: 2, due: 2 }, firstDay: true, comeback: true,
    milestone: { pct: 50, goal: "Weight" }, record: { label: "Weight", value: "88 kg" },
    nth: { n: 12, title: "Book" }, week: { weeks: 3, practiceDays: 5, plannedDays: 6 },
  });
  assert.equal(pickPhrase(ctx, "en", never)!.id, "milestone");
  const rested = (id: PhraseId) => (id === "milestone" ? "2026-12-15" : undefined);
  assert.equal(pickPhrase(ctx, "en", rested)!.id, "record");
  assert.deepEqual(phraseCandidates(ctx).map((c) => c.id), PHRASE_PRIORITY.filter((id) => ["milestone", "record", "firstDay", "comeback", "weeksInRow", "nth", "allDone"].includes(id)));
});

test("every number in a phrase comes from the context", () => {
  const ctx = base({ ring: { done: 1, due: 2 }, nth: { n: 12, title: "Book" } });
  assert.equal(pickPhrase(ctx, "uk", never)!.text, "12-й раз: «Book». Так це й стає частиною тебе.");
  const weeks = pickPhrase(base({ week: { weeks: 3, practiceDays: 5, plannedDays: 6 } }), "uk", never)!;
  assert.equal(weeks.id, "weeksInRow");
  assert.match(weeks.text, /^3-й тиждень поспіль — не менше чотирьох днів/);
  const strong = pickPhrase(base({ week: { weeks: 1, practiceDays: 4, plannedDays: 5 } }), "en", never)!;
  assert.equal(strong.text, "4 of 5 days this week — that's already a rhythm.");
});

test("comeback needs something done today; easy-version lines need low energy and an easy version", () => {
  assert.equal(pickPhrase(base({ comeback: true }), "en", never), null);
  assert.equal(pickPhrase(base({ comeback: true, ring: { done: 1, due: 2 } }), "en", never)!.id, "comeback");
  assert.equal(pickPhrase(base({ lowEnergy: true }), "en", never), null, "no easy version, no offer");
  assert.equal(pickPhrase(base({ lowEnergy: true, easyAvailable: true }), "en", never)!.id, "easyOffer");
  assert.equal(pickPhrase(base({ lowEnergy: true, easyAvailable: true, ring: { done: 1, due: 2 } }), "en", never)!.id, "easyDone");
});

test("a phrase rests for seven days, but stays on the day it was first shown", () => {
  const last = new Map<string, string>();
  const ctxOn = (iso: string) => base({ today: day(iso), ring: { done: 0, due: 0 } });
  const shown: string[] = [];
  for (let i = 0; i < 16; i++) {
    const iso = new Date(Date.parse("2026-12-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
    const ctx = ctxOn(iso);
    const p = pickPhrase(ctx, "en", (id) => last.get(id));
    if (p) {
      // A refresh the same day keeps the line.
      assert.equal(pickPhrase(ctx, "en", (id) => last.get(id))!.id, p.id);
      if (last.get(p.id) !== iso) { last.set(p.id, iso); shown.push(iso); }
    }
  }
  assert.deepEqual(shown, ["2026-12-01", "2026-12-08", "2026-12-15"]);
  assert.equal(phraseAllowed("2026-12-12", day("2026-12-18")), false);
  assert.equal(phraseAllowed("2026-12-11", day("2026-12-18")), true);
  assert.equal(phraseAllowed("garbage", day("2026-12-18")), true);
});

test("when the top phrase rests, the next one in priority is used", () => {
  const ctx = base({ ring: { done: 2, due: 2 }, nth: { n: 5, title: "Run" } });
  assert.equal(pickPhrase(ctx, "en", never)!.id, "nth");
  assert.equal(pickPhrase(ctx, "en", (id) => (id === "nth" ? "2026-12-16" : undefined))!.id, "allDone");
  assert.equal(pickPhrase(ctx, "en", (id) => (id === "nth" || id === "allDone" ? "2026-12-16" : undefined)), null);
});

test("catalogs cover every phrase in every package locale, with matching placeholders", () => {
  assert.deepEqual(Object.keys(phraseCatalogs).sort(), Object.keys(coachLocales).sort());
  const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
  for (const [locale, catalog] of Object.entries(phraseCatalogs)) {
    for (const id of PHRASE_IDS) {
      assert.ok(catalog[id], `${locale}.${id}`);
      assert.deepEqual(holes(catalog[id]), holes(phraseCatalogs.en![id]), `${locale}.${id} placeholders`);
    }
  }
  assert.deepEqual([...PHRASE_PRIORITY].sort(), [...PHRASE_IDS].sort());
});

test("the locale falls back to English and the text never keeps a hole", () => {
  const p = pickPhrase(base({ ring: { done: 0, due: 0 } }), "xx-YY", never)!;
  assert.match(p.text, /Nothing planned/);
  for (const catalog of Object.values(phraseCatalogs)) for (const text of Object.values(catalog)) assert.doesNotMatch(text.replace(/\{\w+\}/g, ""), /[{}]/);
});
