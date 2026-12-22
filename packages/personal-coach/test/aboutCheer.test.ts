import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCoachStore } from "../src/index.ts";
import { maybeCheer } from "../src/cheers.ts";
import { homePhrase } from "../src/factsLoad.ts";
import { phraseCatalogs } from "../src/phrasesCopy.ts";
import { bookRecords } from "../src/book.ts";
import { localDateAt, shiftLocalDate } from "../src/home.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "polyth-coach-cheer-")), "coach.db");

function setup(start = Date.parse("2030-01-10T10:00:00Z")) {
  const clock = { t: start };
  const store = createCoachStore(file(), { now: () => clock.t });
  store.updateProfile({ timeZone: "UTC", onboardingState: "complete" });
  store.setLocale("uk");
  return { store, clock };
}

test("a cheer is made right after a measure record, kept as said and shown as a book entry", () => {
  const h = setup(Date.parse("2030-01-10T10:00:00Z"));
  const dayStart = Date.parse("2030-01-10T00:00:00Z");
  h.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  const goalId = h.store.listGoals()[0]!.id;
  h.store.logMeasure(goalId, { value: 1 });
  h.clock.t += 60_000; h.store.logMeasure(goalId, { value: 2 });
  h.clock.t += 60_000; h.store.logMeasure(goalId, { value: 3 });
  const cheers = h.store.listCheers();
  assert.equal(cheers.length, 1, "the third entry is the first record condition");
  assert.equal(cheers[0]!.phraseId, "record");
  assert.equal(cheers[0]!.dateKey, "2030-01-10");
  assert.match(cheers[0]!.text, /Новий найкращий результат/);
  // Another qualifying measure the same day makes no second cheer.
  h.clock.t += 60_000; h.store.logMeasure(goalId, { value: 6.5 });
  assert.equal(h.store.listCheers().length, 1);

  // The ring keeps the phrase as it was said, even if the language changes later.
  assert.deepEqual(homePhrase(h.store, h.clock.t, { done: 0, total: 0 }), { id: "record", text: cheers[0]!.text });
  h.store.setLocale("en");
  assert.deepEqual(homePhrase(h.store, h.clock.t, { done: 0, total: 0 }), { id: "record", text: cheers[0]!.text });

  // And it is a cheer record of the book.
  const record = bookRecords(h.store, "UTC", dayStart, dayStart + 86_400_000).find((item) => item.kind === "cheer") as any;
  assert.deepEqual(record.data, { phrase: cheers[0]!.text, about: "2030-01-10" });
  h.store.close();
});

test("one cheer a day; at most two in seven days; the same phrase rests thirty days; no cheer on a health-fact day", () => {
  const h = setup();
  const goal = h.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  for (let i = 0; i < 3; i += 1) {
    h.clock.t += 60_000;
    h.store.logMeasure(goal.id, { value: i + 1 });
  }
  h.clock.t += 60_000;
  h.store.logMeasure(goal.id, { value: 10 });
  assert.equal(h.store.listCheers().length, 1);
  // Another qualifying measure the same day makes no second cheer.
  h.store.logMeasure(goal.id, { value: 11 });
  assert.equal(h.store.listCheers().length, 1);

  // Two cheers already in the last seven days block a third.
  const now = h.clock.t;
  const day = localDateAt(now, "UTC");
  const two = setup(now + 60_000);
  two.store.createCheer({ dateKey: shiftLocalDate(day, -2, "UTC").key, phraseId: "nth", text: "nth", aboutDay: shiftLocalDate(day, -2, "UTC").key });
  two.store.createCheer({ dateKey: shiftLocalDate(day, -1, "UTC").key, phraseId: "record", text: "record", aboutDay: shiftLocalDate(day, -1, "UTC").key });
  const twoGoal = two.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  for (let i = 0; i < 3; i += 1) two.store.logMeasure(twoGoal.id, { value: i + 1 });
  two.store.logMeasure(twoGoal.id, { value: 9 });
  assert.equal(two.store.listCheers().length, 2, "no third cheer within seven days");
  two.store.close();

  // The same phrase does not come back within thirty days.
  const phrase = setup(now + 60_000);
  phrase.store.createCheer({ dateKey: shiftLocalDate(day, -10, "UTC").key, phraseId: "record", text: "old record", aboutDay: shiftLocalDate(day, -10, "UTC").key });
  const phraseGoal = phrase.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  for (let i = 0; i < 3; i += 1) phrase.store.logMeasure(phraseGoal.id, { value: i + 1 });
  phrase.store.logMeasure(phraseGoal.id, { value: 12 });
  assert.equal(phrase.store.listCheers().filter((cheer) => cheer.phraseId === "record").length, 1, "record phrase is still resting");
  phrase.store.close();

  // A new pain, injury or illness fact today blocks the cheer.
  const health = setup(now + 60_000);
  health.store.rememberAbout({ topic: "injuries", text: "Болить коліно", source: "talk", sessionId: "s" });
  const healthGoal = health.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  for (let i = 0; i < 3; i += 1) health.store.logMeasure(healthGoal.id, { value: i + 1 });
  health.store.logMeasure(healthGoal.id, { value: 13 });
  assert.equal(health.store.listCheers().length, 0);
  health.store.close();
  h.store.close();
});

test("the day after a miss gets only a comeback cheer, never another one", () => {
  const h = setup(Date.parse("2030-01-10T10:00:00Z"));
  const day = localDateAt(h.clock.t, "UTC");
  const yesterday = shiftLocalDate(day, -1, "UTC");
  const goal = h.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  h.clock.t = Date.parse("2030-01-08T10:00:00Z");
  const routine = h.store.createRoutine({ title: "Ранкова пробіжка", cadence: { kind: "daily" }, minutes: 20 });
  h.clock.t = Date.parse("2030-01-10T10:00:00Z");
  // Yesterday was due and missed.
  h.store.setRoutineOccurrence({ routineId: routine.id, dateKey: yesterday.key, status: "skipped", reason: "test" });
  for (let i = 0; i < 3; i += 1) {
    h.clock.t -= 60_000;
    h.store.logMeasure(goal.id, { value: i + 1 });
  }
  h.clock.t = Date.parse("2030-01-10T10:00:00Z");
  h.store.logMeasure(goal.id, { value: 20 });
  assert.equal(h.store.listCheers().length, 0, "a record line alone is not a comeback ");
  // A practice done today makes it a comeback.
  h.store.setRoutineOccurrence({ routineId: routine.id, dateKey: day.key, status: "done" });
  h.store.savePracticeResult({ kind: "routine", itemId: routine.id, date: day.key, outcome: "done" });
  assert.equal(h.store.listCheers().length, 1);
  assert.equal(h.store.listCheers()[0]!.phraseId, "comeback");
  h.store.close();
});

test("monthAgo: a month-old limit below today's ordinary value, in all twelve languages", () => {
  const h = setup(Date.parse("2030-01-10T10:00:00Z"));
  const goal = h.store.createGoal({ title: "Біг", measure: { label: "Відстань", unit: "км", baseline: 0, target: 100 } });
  h.clock.t = Date.parse("2029-12-10T10:00:00Z");
  h.store.logMeasure(goal.id, { value: 5 });
  h.clock.t = Date.parse("2030-01-10T10:00:00Z");
  h.store.logMeasure(goal.id, { value: 7 });
  const cheers = h.store.listCheers();
  assert.equal(cheers.length, 1);
  assert.equal(cheers[0]!.phraseId, "monthAgo");
  assert.equal(cheers[0]!.text, "Місяць тому 7 км було межею. Сьогодні це звичайний день.");
  assert.equal(phraseCatalogs.uk!.monthAgo, "Місяць тому {value} було межею. Сьогодні це звичайний день.");
  for (const [locale, catalog] of Object.entries(phraseCatalogs)) {
    assert.ok(catalog.monthAgo.includes("{value}"), locale);
    assert.ok(catalog.monthAgo.length > 10, locale);
  }
  // Direct check of the rule: no condition, no cheer.
  const quiet = setup(Date.parse("2030-01-10T10:00:00Z"));
  assert.equal(maybeCheer(quiet.store, quiet.clock.t), undefined);
  quiet.store.close();
  h.store.close();
});
