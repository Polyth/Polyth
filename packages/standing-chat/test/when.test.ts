import assert from "node:assert/strict";
import test from "node:test";
import { namedTime } from "../src/when.ts";

const uk = { today: "сьогодні", yesterday: "вчора|учора", lastWeek: "минулого тижня|минулий тиждень", lastMonth: "минулого місяця|минулий місяць" };
const en = { today: "today", yesterday: "yesterday", lastWeek: "last week", lastMonth: "last month" };
const today = "2026-12-23";
const read = (query: string, locale = "uk", words = uk) => {
  const time = namedTime(query, today, locale, words);
  return time && [time.from, time.to, time.rest];
};

test("months in any Ukrainian form, with the newest one that has begun", () => {
  for (const word of ["листопад", "листопада", "листопаді", "Листопад"]) assert.deepEqual(read(`пробіжка ${word}`), ["2026-11-01", "2026-11-30", "пробіжка"], word);
  assert.deepEqual(read("січень"), ["2026-01-01", "2026-01-31", ""]);
  assert.deepEqual(read("у лютому 2025"), ["2025-02-01", "2025-02-28", "у"]);
  assert.deepEqual(read("грудень"), ["2026-12-01", "2026-12-31", ""]);
});

test("a day by words or numbers", () => {
  assert.deepEqual(read("що я казав 15 грудня"), ["2026-12-15", "2026-12-15", "що я казав"]);
  assert.deepEqual(read("25 грудня 2025"), ["2025-12-25", "2025-12-25", ""]);
  assert.deepEqual(read("03.11"), ["2026-11-03", "2026-11-03", ""]);
  assert.deepEqual(read("вага 03.11.2025"), ["2025-11-03", "2025-11-03", "вага"]);
  assert.equal(read("45.80"), null);
  assert.equal(read("82.4 кг"), null);
});

test("a day as other languages write it, and never one that has not come yet", () => {
  assert.deepEqual(read("March 6", "en", en), ["2026-03-06", "2026-03-06", ""]);
  assert.deepEqual(read("run on March 6, 2025", "en", en), ["2025-03-06", "2025-03-06", "run on"]);
  assert.deepEqual(read("march 2025", "en", en), ["2025-03-01", "2025-03-31", ""]);
  assert.deepEqual(read("6. März", "de", en), ["2026-03-06", "2026-03-06", ""]);
  assert.deepEqual(read("6 de marzo", "es", en), ["2026-03-06", "2026-03-06", ""]);
  assert.deepEqual(read("25 грудня"), ["2025-12-25", "2025-12-25", ""]);
  assert.deepEqual(read("25.12"), ["2025-12-25", "2025-12-25", ""]);
});

test("relative times", () => {
  assert.deepEqual(read("вчора"), ["2026-12-22", "2026-12-22", ""]);
  assert.deepEqual(read("сон минулого тижня"), ["2026-12-14", "2026-12-20", "сон"]);
  assert.deepEqual(read("running last month", "en", en), ["2026-11-01", "2026-11-30", "running"]);
});

test("a word that only resembles a month is not a time", () => {
  for (const words of ["груди болять", "грудну клітку", "березова каша", "вчорашній"]) assert.equal(read(words), null, words);
  assert.equal(namedTime("mayonnaise", today, "en", en), null);
});

test("months are known in every language of the product", () => {
  const spoken: Record<string, string> = {
    en: "running in march", de: "laufen im märz", fr: "course en mars", pl: "bieganie w marcu", "pt-BR": "corrida em março",
    it: "corsa a marzo", es: "correr en marzo", "zh-CN": "", bg: "бягане март", ar: "", pt: "corrida em março",
  };
  for (const [locale, query] of Object.entries(spoken)) {
    if (!query) continue;
    assert.deepEqual(namedTime(query, today, locale, en)?.from, "2026-03-01", locale);
  }
});

test("Chinese puts no spaces around a time", () => {
  const zh = { today: "今天", yesterday: "昨天", lastWeek: "上周|上星期", lastMonth: "上个月|上月" };
  assert.deepEqual(namedTime("昨天膝盖疼", "2026-12-22", "zh-CN", zh), { from: "2026-12-21", to: "2026-12-21", unit: "day", rest: "膝盖疼" });
  assert.equal(namedTime("上星期的跑步", "2026-12-22", "zh-CN", zh)?.from, "2026-12-14");
});
