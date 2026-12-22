// What stands in today and what its status says: rules without a page.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import type { StandingEntryDto } from "@polyth/contracts/standing";
import type { DayFeed, FeedRow } from "../widgets/dayFeed.ts";
import { leadOf } from "../widgets/stream/wording.ts";
register("../../../apps/web/test/tsxHooks.mjs", import.meta.url);

const { AGENDA_ID, agendaOf, arrangeToday, dayHolds, keepFacts, OFFER_ID, offerOf, mayStart } = await import("../widgets/stream/today.ts");
const { blankStatus, coachStatus, fellSilent, nextOwnHour, whenWords } = await import("../widgets/stream/status.ts");

const at = (hhmm: string, day = "2026-12-21"): number => Date.parse(`${day}T${hhmm}:00Z`);
const row = (id: string, over: Partial<FeedRow> = {}): FeedRow => ({ key: `r:${id}`, id, kind: "routine", title: id, done: false, ...over }) as FeedRow;
const feed = (over: Partial<DayFeed> = {}): DayFeed => ({ earlier: [], timed: [], anytime: [], done: [], declined: [], ...over }) as DayFeed;
const nothing = { ticked: new Set<string>(), declined: null };
const entry = (id: string, kind: string, hhmm: string, data: Record<string, unknown> = {}): StandingEntryDto => ({ id, kind, at: at(hhmm), data }) as StandingEntryDto;

test("one offer: what was left half-way, then the next one, then what was declined", () => {
  const day = feed({ timed: [row("a"), row("b")] });
  assert.deepEqual([offerOf(day, null, nothing)?.row.id, offerOf(day, null, nothing)?.state], ["a", "waiting"]);
  assert.deepEqual([offerOf(day, { itemId: "b" }, nothing)?.row.id, offerOf(day, { itemId: "b" }, nothing)?.state], ["b", "halfway"]);
  const after = feed({ timed: [row("b")], declined: [row("a")] });
  assert.equal(offerOf(after, null, { ...nothing, declined: "a" })?.state, "declined", "it keeps its place where it was answered");
  assert.equal(offerOf(after, null, nothing)?.row.id, "b", "and gives way once the page is opened anew");
  assert.equal(offerOf(feed({ anytime: [row("t", { kind: "task" })] }), null, nothing), null, "a plain task is never an offer");
});

test("a practice on hold for health gives way, unless its easier version is all right", () => {
  const held = { reason: "the knee" } as never;
  assert.equal(offerOf(feed({ timed: [row("a", { health: held }), row("b")] }), null, nothing)?.row.id, "b");
  const easier = offerOf(feed({ timed: [row("a", { health: held, easy: { minutes: 5, summary: "" } }), row("b")] }), null, nothing);
  assert.deepEqual([easier?.row.id, easier?.state], ["a", "held"]);
  assert.equal(offerOf(feed({ timed: [row("a", { health: held })] }), null, nothing)?.state, "held");
  const hurtToday = { reason: "it hurt", scope: "today" } as never;
  assert.equal(offerOf(feed({ timed: [row("a", { health: hurtToday, easy: { minutes: 5, summary: "" } }), row("b")] }), null, nothing)?.row.id, "b", "what hurt today is over for today");
  const doctor = row("a", { health: { reason: "a doctor's word", scope: "until_better", doctor: true } as never, easy: { minutes: 5, summary: "" } });
  assert.equal(offerOf(feed({ timed: [doctor, row("b")] }), null, nothing)?.row.id, "b", "nothing easier either");
  assert.deepEqual([mayStart(doctor, "full"), mayStart(doctor, "easy")], [false, false]);
  const mild = row("a", { health: held, easy: { minutes: 5, summary: "" } });
  assert.deepEqual([mayStart(mild, "full"), mayStart(mild, "easy"), mayStart(row("b"), "full")], [false, true, true]);
});

test("the day is told by its parts: what is near stands open, the rest later; overdue comes first", () => {
  const day = feed({
    earlier: [row("late", { kind: "task" })],
    timed: [row("noonish", { startMs: at("12:30") }), row("tea", { startMs: at("16:00") }), row("stretch", { startMs: at("21:30") })],
    anytime: [row("any", { kind: "task" })],
  });
  const parts = (hhmm: string) => agendaOf({ feed: day, offer: null, recorded: new Set(), here: nothing, now: at(hhmm), timeZone: "UTC" }).map(({ name, rows }) => [name, rows.map(({ id }) => id)]);
  assert.deepEqual(parts("09:00"), [["now.noon", ["late", "noonish", "any"]], ["afternoonOn", ["tea", "stretch"]]]);
  assert.deepEqual(parts("14:00"), [["now.evening", ["late", "noonish", "tea", "any"]], ["night", ["stretch"]]]);
  assert.deepEqual(parts("19:00"), [["now.night", ["late", "noonish", "tea", "stretch", "any"]]]);
});

test("nothing stands twice: not the offer, not what has a record; what was ticked here stays in its row instead", () => {
  const done = row("t", { kind: "task", done: true });
  const day = feed({ timed: [row("a")], done: [done] });
  const offer = offerOf(day, null, nothing);
  const ids = (recorded: string[], ticked: string[] = []) => agendaOf({ feed: day, offer, recorded: new Set(recorded), here: { ...nothing, ticked: new Set(ticked) }, now: at("09:00"), timeZone: "UTC" }).flatMap(({ rows }) => rows.map(({ id }) => id));
  assert.deepEqual(ids(["t"]), []);
  assert.deepEqual(ids(["t"], ["t"]), ["t"]);
  const said = [entry("m", "moment", "08:00", { moment: "morning" }), entry("task:t", "task", "10:00", { itemId: "t" })];
  const shown = (ticked: string[]) => arrangeToday(said, { offer: true, agenda: true, ticked: new Set(ticked), start: at("00:00") }).map(({ id }) => id);
  assert.deepEqual(shown([]), ["m", OFFER_ID, AGENDA_ID, "task:t"]);
  assert.deepEqual(shown(["t"]), ["m", OFFER_ID, AGENDA_ID]);
  const twice = [entry("practice:1", "practice", "10:00", { itemId: "p" }), entry("task:p", "task", "10:00", { itemId: "p" })];
  assert.deepEqual(arrangeToday(twice, { offer: false, agenda: false, ticked: new Set(), start: 0 }).map(({ id }) => id), ["practice:1"], "a practice that was a task has one record");
});

test("the day comes after the greeting, or before the first words of the person", () => {
  const place = (...entries: StandingEntryDto[]) => arrangeToday(entries, { offer: true, agenda: false, ticked: new Set(), start: at("00:00") }).findIndex(({ id }) => id === OFFER_ID);
  assert.equal(place(entry("m", "moment", "08:00", { moment: "morning" }), entry("y", "you", "09:00")), 1);
  assert.equal(place(entry("y", "you", "07:00"), entry("m", "moment", "08:00", { moment: "morning" })), 0);
  assert.equal(place(), 0);
  assert.equal(dayHolds(feed()), false);
  assert.equal(dayHolds(feed({ declined: [row("a")] })), true);
});

test("on the day to look again its question stands first, before the greeting and the day; answered it stays there", () => {
  const asked = (time: string, data: object) => ({ ...entry("q", "them", time), data: { line: "q", step: "release", ...data } }) as unknown as StandingEntryDto;
  const shown = (...entries: StandingEntryDto[]) => arrangeToday(entries, { offer: true, agenda: true, ticked: new Set(), start: at("00:00") }).map(({ id }) => id);
  const hello = entry("m", "moment", "08:00", { moment: "morning" });
  for (const data of [{ review: true, replies: [{ id: "fine", label: "x" }] }, { review: true }]) {
    assert.deepEqual(shown(hello, asked("08:00", data)), ["q", "m", OFFER_ID, AGENDA_ID]);
    assert.deepEqual(shown(entry("y", "you", "07:00"), asked("08:00", data), entry("t", "them", "08:05")), ["y", "q", OFFER_ID, AGENDA_ID, "t"]);
  }
  assert.deepEqual(shown(hello, entry("y", "you", "09:00"), asked("09:01", {})), ["m", OFFER_ID, AGENDA_ID, "y", "q"], "the person's own wish to go on moves nothing");
});

test("a forgotten fact stays where it was said, and is not told again at the hour it was forgotten", () => {
  const said = { ...entry("fact:1", "fact", "10:00"), data: { facts: [{ id: "1", topic: "sleep", text: "x" }] } } as unknown as StandingEntryDto;
  const again = { ...said, at: at("12:00"), data: { facts: [{ id: "1", topic: "sleep", text: "x" }], forgotten: true } } as unknown as StandingEntryDto;
  const words = entry("y", "you", "11:00");
  const shown = keepFacts([words, again], { entries: new Map([[said.id, said]]), fates: new Map([["1", "forgotten"]]) });
  assert.deepEqual(shown.map(({ id, at: when }) => [id, when]), [["fact:1", at("10:00")], ["y", at("11:00")]]);
});

test("the status says what to expect: an answer, a reminder, its own hour, or nothing it would break", () => {
  const settings = { timeZone: "UTC", dailyCheckIn: { enabled: true, minuteOfDay: 480 }, weeklyReview: { enabled: false, day: 0, minuteOfDay: 0 }, eveningWrapUp: { enabled: true, minuteOfDay: 1230 } };
  const reminders = { settings, prefs: { enabled: true } } as never;
  const base = { asks: false, reminder: null, reminders, silent: false, now: at("12:00"), timeZone: "UTC" };
  // Before the hours are read: the same words with every letter blank, and room to break the line.
  const blank = blankStatus(at("17:20"), base.timeZone);
  assert.equal(blank.length, "Will remind you today at 5:20 PM".length);
  assert.match(blank, /^[\u2007\s]+$/);
  assert.match(blank, / /);
  assert.equal(coachStatus({ ...base, asks: true, reminder: at("17:20") }), "Waiting for your answer");
  assert.equal(coachStatus({ ...base, reminder: at("17:20") }), "Will remind you today at 5:20 PM");
  assert.equal(coachStatus(base), "Will write today at 8:30 PM");
  assert.equal(coachStatus({ ...base, now: at("21:00") }), "Will write tomorrow at 8:00 AM");
  assert.equal(coachStatus({ ...base, silent: true }), "Will write when you do");
  assert.equal(coachStatus({ ...base, reminder: at("17:20"), reminders: { settings, prefs: { enabled: false } } as never }), "Will write when you do");
  assert.equal(coachStatus({ ...base, reminders: null }), undefined, "nothing is promised before it is known");
  assert.equal(nextOwnHour(reminders, at("07:00"), "UTC"), at("08:00"));
  assert.match(whenWords(at("08:00", "2026-12-25"), at("12:00"), "UTC"), /December 25 at 8:00 AM/);
});

test("it is silent after its letter until the person is back", () => {
  const letter = entry("s", "moment", "10:00", { moment: "silence" });
  assert.equal(fellSilent([letter]), true);
  assert.equal(fellSilent([letter, entry("y", "you", "11:00")]), false);
  assert.equal(fellSilent([]), false);
});

test("a day opens with the first sentence set larger; one with marks in it stays ordinary text, which draws them", () => {
  assert.deepEqual(leadOf("All practices wait. **See a doctor.** Where does it hurt?"), { lead: "All practices wait.", rest: "**See a doctor.** Where does it hurt?" });
  for (const text of ["**Call emergency services now.** Don’t stay alone. Your practices wait.", "**See a doctor. Today.** Practices wait.", "**Rest**"]) {
    assert.deepEqual(leadOf(text), { lead: "", rest: text });
  }
});
