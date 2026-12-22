import assert from "node:assert/strict";
import test from "node:test";
import type { RouteRequest } from "@polyth/contracts";
import {
  standingContents, standingDay, standingRoutes, standingSearch, underAnswers, wordEntries, type StandingBook, type StandingRecord,
} from "../src/server.ts";
import { fakeSessions, message } from "./fakeSaid.ts";

const now = Date.parse("2026-12-21T20:00:00+02:00");
const measure = (iso: string, value: number): StandingRecord =>
  ({ id: `w-${iso}`, kind: "measure", at: Date.parse(iso), data: { value }, words: `Вага ${value} кг` });

const talk = [
  message("2026-08-03T09:00:00+03:00", "user", "Хочу почати бігати", { sessionId: "old" }),
  message("2026-08-03T09:01:00+03:00", "assistant", "Почнімо з десяти хвилин.", { sessionId: "old" }),
  message("2026-11-10T21:00:00+02:00", "user", "Після пробіжки болить коліно"),
  message("2026-11-10T21:01:00+02:00", "assistant", "Спершу подивлюся, що ми робили.", { aside: true }),
  message("2026-11-10T21:02:00+02:00", "assistant", "**Стоп** на два дні, потім коротка пробіжка."),
  message("2026-12-21T00:10:00+02:00", "user", "Не спиться"),
  message("2026-12-20T23:50:00+02:00", "user", "Пробіг три кілометри"),
];
const book = (extra: Partial<StandingBook> = {}): StandingBook => {
  const own = [measure("2026-09-15T08:00:00+03:00", 84), measure("2026-12-20T08:00:00+02:00", 82.4)];
  return {
    timeZone: "Europe/Kyiv", sessions: ["old", "s1"], recordsSince: own[0]!.at,
    records: ({ from, to }) => own.filter((record) => record.at >= from && record.at < to), ...extra,
  };
};

test("contents cover the talk and the owner's entries of every chat, cut at local midnight", async () => {
  const contents = await standingContents(book(), fakeSessions(talk), now);
  assert.equal(contents.today, "2026-12-21");
  assert.deepEqual(contents.days.map((day) => [day.day, day.kinds, day.gist]), [
    ["2026-08-03", { you: 1, them: 1 }, "Хочу почати бігати"],
    ["2026-09-15", { measure: 1 }, undefined],
    ["2026-11-10", { you: 1, them: 2 }, "Після пробіжки болить коліно"],
    ["2026-12-20", { you: 1, measure: 1 }, "Пробіг три кілометри"],
    ["2026-12-21", { you: 1 }, "Не спиться"],
  ]);
  assert.equal(contents.before, null);
});

test("contents page by whole months and meet without a gap or a repeat", async () => {
  const daily = Array.from({ length: 200 }, (_, index) => message(new Date(now - index * 86_400_000).toISOString(), "user", `День ${index}`));
  const sessions = fakeSessions(daily);
  const seen: string[] = [];
  let before: string | null | undefined;
  let pages = 0;
  do {
    const page = await standingContents({ timeZone: "Europe/Kyiv", sessions: ["s1"] }, sessions, now, before);
    assert.ok(page.days.length >= 45 || page.before === null);
    seen.unshift(...page.days.map((day) => day.day));
    before = page.before;
    pages += 1;
  } while (before);
  assert.equal(pages, 4);
  assert.equal(seen.length, 200);
  assert.deepEqual(seen, [...new Set(seen)].sort());
});

test("the owner adds facts to the lines and says how far the person has read", async () => {
  const contents = await standingContents(book({
    facts: ({ days }) => ({ days: { [days.at(-1)!]: { done: 3 } }, spans: { "week:2026-12-14": { phrase: "Рівний тиждень" } } }),
    seen: { at: () => 5, set: () => undefined },
  }), fakeSessions(talk), now);
  assert.deepEqual(contents.days.at(-1)!.facts, { done: 3 });
  assert.deepEqual(contents.spans, { "week:2026-12-14": { phrase: "Рівний тиждень" } });
  assert.equal(contents.seenAt, 5);
});

test("a day holds words and entries in order, with remarks behind the answer and search words left out", async () => {
  const day = await standingDay(book(), fakeSessions(talk), "2026-11-10");
  assert.deepEqual(day.entries.map((entry) => [entry.kind, entry.text, entry.asides]), [
    ["you", "Після пробіжки болить коліно", undefined],
    ["them", "**Стоп** на два дні, потім коротка пробіжка.", ["Спершу подивлюся, що ми робили."]],
  ]);
  const sunday = await standingDay(book(), fakeSessions(talk), "2026-12-20");
  assert.deepEqual(sunday.entries.map((entry) => entry.kind), ["measure", "you"]);
  assert.equal("words" in sunday.entries[0]!, false);
});

test("a remark whose answer came after midnight is still shown", () => {
  const [entry] = wordEntries([message("2026-12-20T23:59:00+02:00", "assistant", "Дивлюся", { aside: true })]);
  assert.equal(entry!.text, "Дивлюся");
});

test("search reads the whole history, counts every kind and marks the words", async () => {
  const found = await standingSearch(book(), fakeSessions(talk), now, { q: "пробіжку" });
  assert.deepEqual(found.hits.map((hit) => [hit.kind, hit.day]), [["you", "2026-12-20"], ["them", "2026-11-10"], ["you", "2026-11-10"]]);
  assert.deepEqual(found.kinds, { you: 2, them: 1 });
  const hit = found.hits[1];
  assert.equal(hit!.snippet.includes("**"), false);
  // Found by its root, lit as a whole word.
  assert.deepEqual(hit!.ranges.map((range) => hit!.snippet.slice(...range)), ["пробіжка"]);
  const weights = await standingSearch(book(), fakeSessions(talk), now, { q: "вага" });
  assert.deepEqual(weights.hits.map((item) => item.snippet), ["Вага 82.4 кг", "Вага 84 кг"]);
});

test("filters narrow the results but not the counts, and a kind alone lists its entries", async () => {
  const only = await standingSearch(book(), fakeSessions(talk), now, { q: "пробіжку", kinds: ["you"] });
  assert.deepEqual(only.hits.map((hit) => hit.kind), ["you", "you"]);
  assert.deepEqual(only.kinds, { you: 2, them: 1 });
  const listed = await standingSearch(book(), fakeSessions(talk), now, { q: "", kinds: ["measure"] });
  assert.equal(listed.hits.length, 2);
  const autumn = await standingSearch(book(), fakeSessions(talk), now, { q: "", kinds: ["measure"], from: "2026-09-01", to: "2026-09-30" });
  assert.deepEqual(autumn.hits.map((hit) => hit.day), ["2026-09-15"]);
});

test("words an owner keeps itself are listed and searched like the words of a chat", async () => {
  const asked: StandingRecord = { id: "r1:you", kind: "you", at: Date.parse("2026-12-20T10:00:00+02:00"), text: "Перевір залишки горнят" };
  const own = book({ sessions: [], records: ({ from, to }) => [asked, measure("2026-12-20T08:00:00+02:00", 82)].filter(({ at }) => at >= from && at < to) });
  const kindsOf = async (input: Parameters<typeof standingSearch>[3]) => (await standingSearch(own, fakeSessions([]), now, input)).hits.map((hit) => hit.id);
  assert.deepEqual(await kindsOf({ q: "", kinds: ["you"] }), ["r1:you"]);
  assert.deepEqual(await kindsOf({ q: "горнята" }), ["r1:you"]);
  assert.deepEqual(await kindsOf({ q: "" }), ["w-2026-12-20T08:00:00+02:00"], "without a filter only what is not talk");
});

test("without a word one side's words are listed whole, page after page", async () => {
  const many = Array.from({ length: 500 }, (_, index) => message(
    new Date(now - index * 600_000).toISOString(), index % 5 ? "assistant" : "user", `думка ${index}`, index === 5 ? { text: "  " } : {},
  ));
  const list = async (input: Parameters<typeof standingSearch>[3]) => {
    const seen: string[] = [];
    let before: string | undefined;
    do {
      const page = await standingSearch({ timeZone: "Europe/Kyiv", sessions: ["s1"] }, fakeSessions(many), now, { ...input, ...(before ? { before } : {}) });
      assert.deepEqual(page.kinds, {}, "nothing was looked for, so nothing is counted");
      seen.push(...page.hits.map((hit) => hit.snippet));
      before = page.before ?? undefined;
    } while (before);
    return seen;
  };
  const mine = await list({ q: "", kinds: ["you"], limit: 30 });
  assert.equal(mine.length, 99, "every one but the empty one");
  assert.equal(new Set(mine).size, 99);
  assert.deepEqual(mine.slice(0, 2), ["думка 0", "думка 10"]);
  assert.equal((await list({ q: "", kinds: ["you", "them"], limit: 90 })).length, 499);
  assert.deepEqual(await list({ q: "" }), [], "everything is the stream itself");
});

test("pages of hits merge three sources without a gap or a repeat", async () => {
  const many = Array.from({ length: 40 }, (_, index) => message(new Date(now - index * 3_600_000).toISOString(), index % 3 ? "assistant" : "user", `біг ${index}`));
  const own = Array.from({ length: 25 }, (_, index): StandingRecord => ({ id: `r${String(index).padStart(2, "0")}`, kind: "practice", at: now - index * 5_400_000, words: "біг" }));
  const mixed: StandingBook = { timeZone: "Europe/Kyiv", sessions: ["s1"], records: () => own };
  const seen: string[] = [];
  let before: string | undefined;
  let last = Number.POSITIVE_INFINITY;
  do {
    const page = await standingSearch(mixed, fakeSessions(many), now, { q: "біг", limit: 7, ...(before ? { before } : {}) });
    for (const hit of page.hits) { assert.ok(hit.at <= last); last = hit.at; seen.push(hit.id); }
    before = page.before ?? undefined;
  } while (before);
  assert.equal(seen.length, 65);
  assert.equal(new Set(seen).size, 65);
});

test("words no one entry holds together are found on the day that holds them all", async () => {
  const sessions = fakeSessions([
    message("2026-11-10T21:00:00+02:00", "user", "Болить коліно"),
    message("2026-11-10T21:05:00+02:00", "assistant", "Де саме, коли йдеш сходами?"),
    message("2026-11-12T09:00:00+02:00", "user", "Коліно вже краще"),
    message("2026-11-14T09:00:00+02:00", "user", "Купив нові сходи на дачу"),
  ]);
  const found = await standingSearch(book({ sessions: ["s1"] }), sessions, now, { q: "коліно сходи" });
  assert.equal(found.apart, true);
  assert.deepEqual(found.hits.map((hit) => [hit.kind, hit.snippet.slice(...hit.ranges[0]!)]), [["them", "сходами"], ["you", "коліно"]]);
  assert.deepEqual([found.total, found.kinds, found.before], [2, { you: 1, them: 1 }, null]);
  const mine = await standingSearch(book({ sessions: ["s1"] }), sessions, now, { q: "коліно сходи", kinds: ["you"] });
  assert.deepEqual(mine.hits.map((hit) => hit.kind), ["you"]);
  assert.equal(mine.total, 2, "the filter narrows the list, not the counts");
  assert.equal((await standingSearch(book({ sessions: ["s1"] }), sessions, now, { q: "коліно велосипед" })).total, 0);
});

test("an entry of the owner's and the talk of its day count as one day", async () => {
  const found = await standingSearch(book(), fakeSessions(talk), now, { q: "вага пробіг" });
  assert.equal(found.apart, true);
  assert.deepEqual(found.hits.map((hit) => hit.kind), ["you", "measure"]);
});

test("the nearest words are offered only when nothing matches as typed", async () => {
  const found = await standingSearch(book({ sessions: [] }), fakeSessions([]), now, { q: "вагп" });
  assert.equal(found.total, 0);
  assert.deepEqual(found.close?.words.map((word) => word.toLowerCase()), ["вага"]);
  assert.equal(found.hits.length, 2);
});

const call = async (path: string, options: { method?: string; body?: Record<string, unknown>; book?: StandingBook | null } = {}) => {
  let answer: { code: number; body: unknown } | undefined;
  const handler = standingRoutes({
    prefix: "/api/owner/standing", now: () => now,
    open: async () => (options.book === undefined ? book() : options.book), sessions: () => fakeSessions(talk),
  });
  const url = new URL(path, "http://test");
  const handled = await handler({
    url, path: url.pathname, method: options.method ?? "GET", body: async () => options.body ?? {},
    json: (code: number, body: unknown) => { answer = { code, body }; },
  } as unknown as RouteRequest);
  return { handled, ...answer };
};

test("routes answer inside the owner's prefix only and refuse what they cannot read", async () => {
  assert.equal((await call("/api/owner/other")).handled, false);
  assert.equal((await call("/api/owner/standing/contents", { method: "DELETE" })).handled, false);
  assert.equal((await call("/api/owner/standing/contents")).code, 200);
  assert.equal((await call("/api/owner/standing/contents", { book: null })).code, 404);
  const days = await call("/api/owner/standing/day?day=2026-11-10&day=2026-12-20");
  assert.equal((days.body as { days: unknown[] }).days.length, 2);
  for (const bad of ["contents?before=soon", "day", "day?day=2026-02-30", "search?q=a&from=yesterday", "search?q=a&before=%7B", `search?q=${"a".repeat(201)}`]) {
    await assert.rejects(call(`/api/owner/standing/${bad}`), (error: { code?: string }) => error.code === "invalid-input", bad);
  }
});

test("how far the person has read never lies in the future", async () => {
  let at = 0;
  const seen = { at: () => at, set: (next: number) => { at = next; } };
  await call("/api/owner/standing/seen", { method: "POST", body: { at: now + 60_000 }, book: book({ seen }) });
  assert.equal(at, now);
  await assert.rejects(call("/api/owner/standing/seen", { method: "POST", body: {}, book: book({ seen }) }), /time/);
});

test("what was taken from the person's words stands under the answer to them", () => {
  const entry = (id: string, kind: string, at: number, seq?: number) => ({ id, kind, at, ...(seq ? { said: { sessionId: "s1", seq } } : {}) });
  const ids = (entries: Parameters<typeof underAnswers>[0]) => underAnswers(entries).map((item) => item.id).join(" ");
  assert.equal(ids([
    entry("asked", "you", 1, 10), entry("fact", "fact", 2, 10), entry("reminder", "moment", 3), entry("first", "them", 4, 12), entry("last", "them", 5, 14),
    entry("next", "you", 6, 15), entry("later", "them", 7, 17),
  ]), "asked reminder first last fact next later");
  // Noted by hand afterwards, or never answered: it stays where time put it.
  assert.equal(ids([entry("asked", "you", 1, 10), entry("answer", "them", 2, 12), entry("fact", "fact", 9, 10)]), "asked answer fact");
  assert.equal(ids([entry("asked", "you", 1, 10), entry("fact", "fact", 2, 10), entry("next", "you", 3, 11), entry("answer", "them", 4, 12)]), "asked fact next answer");
});
