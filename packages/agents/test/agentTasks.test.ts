// The model of an agent's task page: what waits for the person and in what
// order, how the cards of one visit keep their places, and which wake does
// what was added for the next time.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import type { OpenNeed } from "../src/agentReport.ts";
import type { AttentionItem } from "../widgets/agentFailure.ts";
import { dayHeading, dayLabel } from "../widgets/agentDates.ts";
import { asksOf, keepDeck, nextAsk, nextTimeWords, sameAsk, taskWake, wakeWords, type Ask } from "../widgets/agentTasks.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(24, 10);

const agent = (over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id: "a", projectId: "p", prompt: "Check the prices.", kind: "cron", cadence: { kind: "cron", expression: "0 23 * * *", timeZone: zone },
  enabled: true, createdAt: 0, updatedAt: 0, runs: 1, nextRunAt: at(24, 23), ...over,
});
const need = (runId: string, index: number, text: string): OpenNeed => ({ runId, index, text, since: NOW }) as OpenNeed;
const run = (runId: string): ScheduleRunDto => ({ runId, startedAt: NOW - HOUR, status: "failed" });
const waits = (requestId: string) => ({ run: run("live"), request: { kind: "permission", requestId, title: requestId, since: NOW } }) as Extract<Ask, { kind: "request" }>["waits"];
const about = { nameOf: () => "Night watch", sources: [] };

test("what holds a run comes first, then what stopped the newest one, then what the reports asked", () => {
  const attention = [
    { kind: "tripped", key: "tripped" },
    { kind: "route", key: "route-r2", run: run("r2") },
  ] as unknown as AttentionItem[];
  const asks = asksOf({ live: { waiting: [waits("q1"), waits("q2")] }, attention, needs: [need("r1", 0, "Pay for the domain"), need("r1", 1, "Pick a day")], answered: new Map([["q1", "Allow"]]) });
  assert.deepEqual(asks.map(({ key }) => key), ["request-q2", "route-r2", "need-r1-0", "need-r1-1"], "an answered request is gone at once, and an agent that stopped is said by the heading");
});

test("any hour of today is today, and the last of yesterday is yesterday", () => {
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute).getTime();
  for (const hour of [0, 9, 12, 13, 23]) assert.equal(dayLabel(at(12, hour), at(12, 23, 30)), "Today", `${hour}:00`);
  assert.equal(dayLabel(at(11, 0), at(12, 0, 5)), "Yesterday");
  assert.equal(dayLabel(at(11, 23, 59), at(12, 23, 30)), "Yesterday");
  assert.match(dayLabel(at(10, 23, 59), at(12, 0, 5)), /10/);
  assert.match(dayHeading(at(11, 20), at(12, 8)), /^Yesterday, /);
});

test("what a review proposes waits for nobody, so it comes after everything else", () => {
  const proposals = [{ id: "p1", at: NOW, sessionId: "s", change: { kind: "pause" as const }, why: "Nothing came of it." }];
  const asks = asksOf({ live: { waiting: [waits("q1")] }, attention: [], needs: [need("r1", 0, "Pay for the domain")], answered: new Map(), proposals });
  assert.deepEqual(asks.map(({ key }) => key), ["request-q1", "need-r1-0", "proposal-p1"]);
});

test("the cards of one visit keep their places: answered ones stay, new ones come last", () => {
  const asks = (...needs: OpenNeed[]) => asksOf({ live: { waiting: [] }, attention: [], needs, answered: new Map() });
  const [first, second] = [need("r1", 0, "Pay for the domain"), need("r1", 1, "Pick a day")];
  const deck = keepDeck([], asks(first, second));
  // The first is answered, and a newer report asks one more thing.
  const later = keepDeck(deck, asks(need("r2", 0, "Renew the key"), second));
  assert.deepEqual(later.map(({ key }) => key), ["need-r1-0", "need-r1-1", "need-r2-0"]);
  // The newer report asked the same again: it is still that card.
  const again = asks(need("r2", 0, "Pay for the domain"));
  assert.ok(sameAsk(again[0]!, deck[0]!));
  assert.deepEqual(keepDeck(deck, again).map(({ key }) => key), ["need-r2-0", "need-r1-1"]);
});

test("after an answer comes the next card that waits, from the start again if need be, and none when all are answered", () => {
  const deck = asksOf({ live: { waiting: [] }, attention: [], needs: [0, 1, 2].map((index) => need("r", index, `Ask ${index}`)), answered: new Map() });
  const open = (...keys: number[]) => (ask: Ask) => keys.includes(deck.indexOf(ask));
  assert.equal(nextAsk(deck, 0, open(2)), 2);
  assert.equal(nextAsk(deck, 2, open(0, 1)), 0);
  assert.equal(nextAsk(deck, 1, open()), null);
});

test("a task for the next time waits for the scheduled wake, not for a light check before it", () => {
  const checks: Partial<ScheduleTaskDto> = { heartbeat: { everyMinutes: 30, timeZone: zone, checklist: "" }, nextBeatAt: NOW + 20 * MIN };
  assert.equal(taskWake(agent(checks))?.at, at(24, 23), "a light check leaves the tasks to the schedule");
  assert.match(nextTimeWords(agent(checks), NOW), /11:00 PM|23:00/);
  assert.equal(taskWake(agent({ ...checks, manualOnly: true, nextRunAt: null }))?.at, NOW + 20 * MIN, "an agent that only checks does them at its check");
  assert.equal(nextTimeWords(agent({ manualOnly: true, nextRunAt: null }), NOW), "Next time");
  assert.equal(nextTimeWords(agent({ enabled: false }), NOW), "Next time", "nothing wakes a paused one");
});

test("the heading says the hour and how often, or why the agent will not wake by itself", () => {
  const words = (over: Partial<ScheduleTaskDto>) => wakeWords(agent(over), NOW, about);
  const daily = words({});
  assert.match(daily.title, /^Today/);
  assert.equal(daily.how, "every day");
  assert.equal(daily.hint, null);
  assert.deepEqual([words({ enabled: false }).title, words({ enabled: false }).how], ["Paused", null]);
  assert.match(words({ enabled: false }).hint!, /until you resume it/);
  const manual = { manualOnly: true, nextRunAt: null };
  assert.equal(words(manual).title, "No schedule");
  assert.match(words(manual).hint!, /when you write to it/);
  assert.match(words({ ...manual, duties: [{ id: "d", text: "Backups run", at: 1, by: "user" }] }).hint!, /does not wake by itself/, "what it always looks after wakes nobody");
  const working = words({ history: [{ runId: "r", startedAt: NOW - 5 * MIN, status: "running" }] });
  assert.equal(working.title, "Working now");
  assert.match(working.how!, /since/);
});
