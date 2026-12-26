import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { JsonObject, RouteRequest, SessionProjection, SessionService } from "@polyth/contracts";
import { laterAt, morningDue, morningWords, planReminder, type MorningTold, remindWords, type MatterTold, type QuietHours, type RemindMatter } from "../src/remind.ts";
import { openMatters, standingRoutes, takeReminder, type StandingMatters } from "../src/server.ts";
import { fakeSessions } from "./fakeSaid.ts";

const KYIV = "Europe/Kyiv";
const NIGHT: QuietHours = { from: 22 * 60, to: 8 * 60 };
const MINUTE = 60_000;
const at = (iso: string): number => Date.parse(iso);
const waiting = (id: string, since: string, extra: Partial<RemindMatter> = {}): RemindMatter =>
  ({ id, title: id, state: "result", move: `result:${since}`, since: at(since), ...extra });

/** The clock goes on by `step`; what is told is kept as the store keeps it. */
function live(from: string, to: string, matters: RemindMatter[], options: {
  timeZone?: string | ((now: number) => string); quiet?: QuietHours | null; step?: number; asleep?: [string, string];
  each?(now: number, matters: RemindMatter[]): void;
} = {}) {
  const told = new Map<string, MatterTold>();
  const sounds: number[] = [];
  const said: string[] = [];
  for (let now = at(from); now <= at(to); now += options.step ?? 5 * MINUTE) {
    if (options.asleep && now >= at(options.asleep[0]) && now < at(options.asleep[1])) continue;
    options.each?.(now, matters);
    const zone = typeof options.timeZone === "function" ? options.timeZone(now) : options.timeZone ?? KYIV;
    const known = matters.filter(({ since }) => since <= now).map((one) => ({ ...one, ...(told.has(one.id) ? { told: told.get(one.id)! } : {}) }));
    const plan = planReminder(known, sounds, { now, timeZone: zone, quiet: options.quiet === undefined ? NIGHT : options.quiet });
    for (const change of plan.told) { told.set(change.id, change.told); if (change.sound !== undefined) sounds.push(change.sound); }
    if (plan.notice) {
      const when = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(now).slice(5);
      said.push(`${when} ${plan.notice.lines.map(({ id, last }) => id + (last ? "!" : "")).join(" ")}`);
    }
    if (plan.next !== null) assert.ok(plan.next >= now, "it never looks back");
  }
  return said;
}

const six = () => ["a", "b", "c", "d", "e", "f"].map((id, index) => waiting(id, `2026-12-21T23:0${index}:00+02:00`));

const days: Array<[string, () => string[], string[]]> = [
  ["six matters of a night over a week: one in the morning, the last a day later, then silence",
    () => live("2026-12-21T22:55+02:00", "2026-12-29T00:00+02:00", six()),
    ["12-22 08:00 a b c d e f", "12-23 08:00 a! b! c! d! e! f!"]],
  ["by day at once, and what waits since yesterday stands in the morning's message with what is new",
    () => live("2026-12-21T12:00+02:00", "2026-12-27T00:00+02:00", [waiting("day", "2026-12-21T14:30+02:00"), waiting("night", "2026-12-22T03:00+02:00")]),
    ["12-21 14:30 day", "12-22 08:00 day! night", "12-23 08:00 night!"]],
  ["two sounds a day, the third waits for the morning",
    () => live("2026-12-21T09:00+02:00", "2026-12-24T00:00+02:00", ["10", "12", "14", "16"].map((hour) => waiting(`h${hour}`, `2026-12-21T${hour}:00+02:00`))),
    ["12-21 10:00 h10", "12-21 12:00 h12", "12-22 08:00 h10! h12! h14 h16", "12-23 08:00 h14! h16!"]],
  ["a deadline today: the last one two hours before it, over the two a day",
    () => live("2026-12-21T08:30+02:00", "2026-12-24T00:00+02:00", [
      waiting("x", "2026-12-21T09:00+02:00", { deadline: at("2026-12-21T19:00+02:00") }), waiting("y", "2026-12-21T10:00+02:00"),
    ]),
    ["12-21 09:00 x", "12-21 10:00 y", "12-21 17:00 x!", "12-22 08:00 y!"]],
  ["a deadline in the night is told of in the evening",
    () => live("2026-12-21T08:30+02:00", "2026-12-24T00:00+02:00", [waiting("x", "2026-12-21T12:00+02:00", { deadline: at("2026-12-22T01:00+02:00") })]),
    ["12-21 12:00 x", "12-21 21:00 x!"]],
  ["summer time begins and ends: still eight in the morning",
    () => [
      ...live("2026-03-28T20:00+02:00", "2026-03-31T00:00+03:00", [waiting("spring", "2026-03-28T23:00+02:00")]),
      ...live("2026-10-24T20:00+03:00", "2026-10-27T00:00+02:00", [waiting("autumn", "2026-10-24T23:00+03:00")]),
    ],
    ["03-29 08:00 spring", "03-30 08:00 spring!", "10-25 08:00 autumn", "10-26 08:00 autumn!"]],
  ["suspended for three days: one message, not a pile",
    () => live("2026-12-21T09:00+02:00", "2026-12-28T00:00+02:00", [waiting("before", "2026-12-21T10:00+02:00"), waiting("meanwhile", "2026-12-21T10:00+02:00", { since: at("2026-12-23T12:00+02:00") })],
      { asleep: ["2026-12-21T12:00+02:00", "2026-12-24T15:00+02:00"] }),
    ["12-21 10:00 before", "12-24 15:00 before! meanwhile", "12-25 08:00 meanwhile!"]],
  ["two time zones, each in its own morning",
    () => ["Europe/Kyiv", "America/New_York"].flatMap((timeZone) => live("2026-12-21T22:00Z", "2026-12-24T00:00Z", [waiting(timeZone.slice(-4), "2026-12-22T03:30Z")], { timeZone })),
    ["12-22 08:00 Kyiv", "12-23 08:00 Kyiv!", "12-22 08:00 York", "12-23 08:00 York!"]],
  ["the person flies west after the morning's message: it is not said again that day",
    () => live("2026-12-22T05:00Z", "2026-12-25T00:00Z", [waiting("x", "2026-12-22T03:00Z")], { timeZone: (now) => (now < at("2026-12-22T07:00Z") ? KYIV : "America/New_York") }),
    ["12-22 08:00 x", "12-23 08:00 x!"]],
  ["muted: never, and the others go on",
    () => live("2026-12-21T09:00+02:00", "2026-12-24T00:00+02:00", [waiting("x", "2026-12-21T10:00+02:00", { muted: true }), waiting("y", "2026-12-21T11:00+02:00")]),
    ["12-21 11:00 y", "12-22 08:00 y!"]],
  ["unmuted: not at once, only the last one that is left",
    () => live("2026-12-21T09:00+02:00", "2026-12-24T00:00+02:00", [waiting("x", "2026-12-21T10:00+02:00", { muted: true })],
      { each: (now, [x]) => { if (now === at("2026-12-21T15:00+02:00")) x!.muted = false; } }),
    ["12-22 08:00 x!"]],
  ["opened after it changed: silence; a new version starts anew",
    () => live("2026-12-21T09:00+02:00", "2026-12-26T00:00+02:00", [waiting("x", "2026-12-21T10:00+02:00")], {
      each: (now, [x]) => {
        if (now === at("2026-12-21T12:00+02:00")) x!.lookedAt = now;
        if (now === at("2026-12-23T12:00+02:00")) Object.assign(x!, { since: now, move: "result:2" });
      },
    }),
    ["12-21 10:00 x", "12-23 12:00 x", "12-24 08:00 x!"]],
  ["without quiet hours: a day later",
    () => live("2026-12-21T01:00+02:00", "2026-12-24T00:00+02:00", [waiting("x", "2026-12-21T02:00+02:00")], { quiet: null }),
    ["12-21 02:00 x", "12-22 02:00 x!"]],
  ["what does not wait for the person is never told",
    () => live("2026-12-21T09:00+02:00", "2026-12-23T00:00+02:00", (["working", "waiting", "paused", "closed", "done", "nothing", "resumes"] as const).map((state) => waiting(state, "2026-12-21T10:00+02:00", { state }))),
    []],
];
for (const [name, run, expected] of days) test(name, () => { assert.deepEqual(run(), expected); });

test("a clock that jumps ahead and back repeats nothing", () => {
  const x = waiting("x", "2026-12-21T10:00+02:00");
  const look = (now: string, told?: MatterTold, sounds: number[] = []) =>
    planReminder([{ ...x, ...(told ? { told } : {}) }], sounds, { now: at(now), timeZone: KYIV, quiet: NIGHT });
  const ahead = look("2027-06-01T12:00+03:00");
  assert.equal(ahead.notice?.lines.length, 1);
  assert.equal(look("2026-12-21T12:00+02:00", ahead.told[0]!.told, [ahead.notice!.at]).notice, null);
});

test("later is three hours, and not in the night", () => {
  const later = (now: string) => laterAt({ now: at(now), timeZone: KYIV, quiet: NIGHT });
  assert.equal(later("2026-12-21T12:00+02:00"), at("2026-12-21T15:00+02:00"));
  assert.equal(later("2026-12-21T20:00+02:00"), at("2026-12-22T08:00+02:00"));
});

test("its words", () => {
  const line = (title: string, last = false, state: "result" | "question" = "result") => ({ id: title, title, state, last });
  const body = (lines: ReturnType<typeof line>[], locale = "uk") => remindWords({ at: 1, lines }, locale).body;
  assert.equal(body([line("Лист майстерні")]), "Лист майстерні: готово, чекає на тебе");
  assert.equal(body([line("Лист майстерні", true, "question")]), "Лист майстерні: є запитання до тебе. Більше не нагадаю.");
  assert.equal(body(["а", "б", "в", "г", "ґ", "д"].map((name) => line(name))), "Чекає на тебе: а, б, в, г, ще 2");
  assert.equal(body([line("а", true), line("б")]), "Чекає на тебе: а, б. Востаннє нагадую: а.");
  assert.equal(body([line("Рух", false, "after" as never)]), "Рух: як пройшло?");
  assert.equal(body([line("Letter", true)], "de"), "Letter: ready, waiting for you. I won’t remind you again.");
  const { open, later } = remindWords({ at: 1, lines: [line("а")] }, "uk-UA");
  assert.deepEqual([open, later], ["Відкрити", "Пізніше"]);
});

// ---- with the store ----

function rig() {
  const file = join(mkdtempSync(join(tmpdir(), "remind-")), "matters.json");
  const chats = new Map<string, Partial<SessionProjection>>();
  let reads = 0;
  const sessions = {
    snapshot: async (id: string) => { reads += 1; return { id, projectId: "p", title: id, status: "idle", createdAt: 1, ...chats.get(id) }; },
  } as unknown as Pick<SessionService, "snapshot">;
  const matters = openMatters(file);
  const add = (id: string, when: string) => {
    chats.set(id, { lastTurnAt: at(when), updatedAt: at(when) });
    return matters.add({ sessionId: id, title: id, at: at(when) - MINUTE });
  };
  // Every look opens the file anew, as after a restart.
  const look = (now: string, extra: object = {}) => takeReminder({ matters: openMatters(file), sessions, now: at(now), timeZone: KYIV, quiet: NIGHT, ...extra });
  return { file, chats, matters, sessions, add, look, reads: () => { const n = reads; reads = 0; return n; } };
}

test("stopped between writing and sending: one is lost, none is sent twice", async () => {
  const { add, look } = rig();
  add("x", "2026-12-21T10:00+02:00");
  assert.equal((await look("2026-12-21T10:01+02:00")).notice?.lines.length, 1);
  // It never went out. The next start says nothing until the morning.
  const again = await look("2026-12-21T10:02+02:00");
  assert.deepEqual([again.notice, again.next], [null, at("2026-12-22T08:00+02:00")]);
  assert.equal((await look("2026-12-22T08:00+02:00")).notice?.lines[0]?.last, true);
  assert.deepEqual(await look("2026-12-23T08:00+02:00"), { notice: null, next: null });
});

test("an agreed moment: silence before it, one question an hour after its end, one more, never at night", async () => {
  const { add, look, matters } = rig();
  add("x", "2026-12-21T10:00+02:00");
  const lastTurn = at("2026-12-21T10:00+02:00");
  matters.say("x", { line: "Записано", said: "planned", until: at("2026-12-24T11:00+02:00"), turn: lastTurn });
  matters.results.add(matters.list()[0]!.id, { at: lastTurn, kind: "visit", value: { title: "Рух", at: "2026-12-24T11:00", minutes: 45, booked: true }, sentence: "Записано", by: "it" });
  assert.equal((await look("2026-12-24T10:59+02:00")).notice, null);
  const during = await look("2026-12-24T11:30+02:00");
  assert.deepEqual([during.notice, during.next], [null, at("2026-12-24T12:45+02:00")]);
  assert.equal((await look("2026-12-24T12:44+02:00")).notice, null);
  assert.deepEqual((await look("2026-12-24T12:45+02:00")).notice?.lines.map(({ state, last }) => [state, last]), [["after", false]]);
  assert.deepEqual((await look("2026-12-25T08:00+02:00")).notice?.lines.map(({ last }) => last), [true]);
  assert.equal((await look("2026-12-27T12:00+02:00")).notice, null);
});

test("an evening that ends late is asked about in the morning", async () => {
  const { add, look, matters } = rig();
  add("x", "2026-12-21T10:00+02:00");
  matters.say("x", { line: "Записано", said: "planned", until: at("2026-12-24T21:30+02:00"), turn: at("2026-12-21T10:00+02:00") });
  const night = await look("2026-12-24T22:45+02:00");
  assert.deepEqual([night.notice, night.next], [null, at("2026-12-25T08:00+02:00")]);
  assert.equal((await look("2026-12-25T08:00+02:00")).notice?.lines.length, 1);
});

test("two looks at once say it once", async () => {
  const { add, look } = rig();
  add("x", "2026-12-21T10:00+02:00");
  const both = await Promise.all([look("2026-12-21T10:01+02:00"), look("2026-12-21T10:01+02:00")]);
  assert.equal(both.filter(({ notice }) => notice).length, 1);
});

test("later uses nothing up: the same one comes again, and after it still the last", async () => {
  const { add, look, matters } = rig();
  add("x", "2026-12-21T10:00+02:00");
  const { notice } = await look("2026-12-21T10:01+02:00");
  const clock = { now: at("2026-12-21T10:05+02:00"), timeZone: KYIV, quiet: NIGHT };
  assert.equal(matters.later(notice!.at, clock), true);
  assert.equal(matters.later(notice!.at, clock), false, "a second press changes nothing");
  assert.equal((await look("2026-12-21T13:04+02:00")).notice, null);
  assert.deepEqual((await look("2026-12-21T13:05+02:00")).notice?.lines.map(({ last }) => last), [false]);
  const last = await look("2026-12-22T08:00+02:00");
  assert.deepEqual(last.notice?.lines.map((line) => line.last), [true]);
  matters.later(last.notice!.at, { ...clock, now: at("2026-12-22T08:10+02:00") });
  assert.deepEqual((await look("2026-12-22T11:10+02:00")).notice?.lines.map((line) => line.last), [true]);
  assert.equal((await look("2026-12-23T12:00+02:00")).notice, null);
});

test("a turn that ended this second is left to settle; a thousand that are over cost next to nothing", async () => {
  const { add, look, file, chats, reads } = rig();
  const written = Array.from({ length: 1_000 }, (_, index) => ({ id: `matter_${index}`, sessionId: `old${index}`, title: "Стара", at: 1, spokeAt: 1, closedAt: 2, rest: true }));
  writeFileSync(file, JSON.stringify({ version: 1, matters: written }));
  add("x", "2026-12-21T10:00:00+02:00");
  assert.equal((await look("2026-12-21T10:00:02+02:00")).notice, null);
  reads();
  assert.equal((await look("2026-12-21T10:01+02:00")).notice?.lines.length, 1);
  assert.ok(reads() <= 6);
  // One of the old ones woke: its chat's end says so.
  chats.set("old700", { lastTurnAt: at("2026-12-21T11:00+02:00"), updatedAt: at("2026-12-21T11:00+02:00") });
  assert.deepEqual((await look("2026-12-21T11:01+02:00", { woken: new Set(["old700"]) })).notice?.lines.map(({ id }) => id), ["matter_700"]);
});

test("mute and unmute by the route: in what the page reads, kept over a new state, and no marks of the server leave it", async () => {
  const { add, look, matters, chats, sessions } = rig();
  const { id } = add("x", "2026-12-21T10:00+02:00");
  await look("2026-12-21T10:01+02:00");
  const now = at("2026-12-21T12:00+02:00");
  const book = { timeZone: KYIV, sessions: [], matters: { ...matters, start: async () => { throw new Error("no"); } } as StandingMatters };
  const routes = standingRoutes({ prefix: "/s", open: async () => book, sessions: () => ({ ...fakeSessions([]), ...sessions }), now: () => now });
  const ask = async (method: string, path: string) => {
    let answer: { status: number; body: JsonObject } | undefined;
    await routes({ method, path: `/s/${path}`, url: new URL(`http://x/s/${path}`), body: async () => ({}), json: (status: number, body: JsonObject) => { answer = { status, body }; } } as unknown as RouteRequest);
    return answer!;
  };
  assert.equal((await ask("POST", `matters/${id}/mute`)).body.muted, true);
  chats.set("x", { lastTurnAt: now, updatedAt: now });
  assert.equal((await look("2026-12-22T08:00+02:00")).notice, null, "a new version does not end it");
  const [shown] = (await ask("GET", "matters")).body.matters as JsonObject[];
  assert.equal(shown!.muted, true);
  assert.deepEqual(["told", "sounds", "lookedAt", "move"].filter((key) => key in shown!), []);
  assert.equal("muted" in (await ask("POST", `matters/${id}/unmute`)).body, false);
  assert.equal((await ask("POST", "matters/none/mute")).status, 404);
});

test("good morning: once a day as the quiet hours end, also where the clock changes, and not in the afternoon", () => {
  const due = (iso: string, told?: MorningTold, timeZone = KYIV) => morningDue(told, { now: at(iso), timeZone, quiet: NIGHT });
  assert.deepEqual(["07:59", "08:00", "10:59", "11:00", "23:00"].map((time) => due(`2026-12-22T${time}+02:00`)), [false, true, true, false, false]);
  assert.equal(due("2026-12-22T08:30+02:00", { day: "2026-12-22" }), false);
  assert.equal(due("2026-12-22T08:30+02:00", { day: "2026-12-21" }), true);
  // Kyiv goes to summer time on 28 March 2027: eight is then an hour earlier in UTC.
  assert.deepEqual(["2027-03-27T06:00Z", "2027-03-28T04:59Z", "2027-03-28T05:00Z"].map((iso) => due(iso)), [true, false, true]);
  assert.equal(due("2026-12-22T13:00Z", undefined, "America/New_York"), true);
  const later = { day: "2026-12-22", later: at("2026-12-22T13:00+02:00") };
  assert.deepEqual(["12:59", "13:00", "23:00"].map((time) => due(`2026-12-22T${time}+02:00`, later)), [false, true, false]);
});

test("good morning in words: three things, a few words each, in one notice", () => {
  const body = (titles: string[], locale = "uk") => morningWords(titles.map((title) => ({ title })), locale).body;
  assert.equal(body(["Перевірити ключ npm"]), "Привіт! На сьогодні: Перевірити ключ npm");
  assert.equal(body(["Check the key", "Sign the letter", "Call Ida"], "de"), "Hi! For today: Check the key · Sign the letter · Call Ida");
  assert.equal(body(["а", "б", "в", "г", "ґ"]), "Привіт! На сьогодні: а · б · в · ще 2");
  assert.equal(body(["Order clay. — the shop closes on Friday"], "en"), "Hi! For today: Order clay");
  assert.equal(morningWords([{ title: "Лист", last: true }], "uk").body, "Привіт! На сьогодні: Лист. Більше не нагадаю.");
  const long = "Переглянути та погодити новий договір постачання з майстернею на весь наступний рік";
  const said = body([long, long, long, long]);
  assert.ok(said.length <= 200, String(said.length));
  assert.match(said, /^Привіт! На сьогодні: Переглянути та погодити новий договір… · /);
});
