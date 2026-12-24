// The planner's days: what wakes an agent, told shortly, and what its own
// wakes brought. Days are the reader's calendar days, so times here are local.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ScheduleRunDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { dayPast, dayWakes, firstSentence, planDays, planTask, waited } from "../widgets/agentPlan.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
const NOW = at(24, 10);
const [today, tomorrow] = planDays(NOW) as [ReturnType<typeof planDays>[number], ReturnType<typeof planDays>[number]];

const agent = (over: Partial<ScheduleTaskDto> = {}): ScheduleTaskDto => ({
  id: "a", projectId: "p", prompt: "Check the prices.", kind: "cron", cadence: { kind: "cron", expression: "0 1 * * *", timeZone: zone },
  enabled: true, createdAt: 0, updatedAt: 0, runs: 1, nextRunAt: at(25, 1), ...over,
});
const run = (over: Partial<ScheduleRunDto>): ScheduleRunDto => ({ runId: "r", startedAt: at(24, 1), finishedAt: at(24, 1, 5), status: "ok", trigger: "schedule", ...over });

test("a week is seven calendar days that meet", () => {
  const days = planDays(NOW);
  assert.equal(days.length, 7);
  assert.equal(days[0]!.start, at(24, 0));
  days.slice(1).forEach((day, index) => assert.equal(day.start, days[index]!.end));
});

test("the server's next wake stands before the week is known, and once after", () => {
  assert.deepEqual(dayWakes(agent(), today, NOW, null), []);
  assert.deepEqual(dayWakes(agent(), tomorrow, NOW, null).map((wake) => wake.at), [at(25, 1)]);
  assert.deepEqual(dayWakes(agent(), tomorrow, NOW, [at(25, 1), at(26, 1)]).map((wake) => wake.at), [at(25, 1)]);
});

test("many wakes in a day are one line, few stand apart, and what has passed is left out", () => {
  const runs = Array.from({ length: 24 }, (_, hour) => at(24, hour));
  const [line, ...rest] = dayWakes(agent({ nextRunAt: at(24, 11) }), today, NOW, runs);
  assert.equal(rest.length, 0);
  assert.deepEqual([line!.at, line!.until, line!.count], [at(24, 10), at(24, 23), 14]);
  const every = agent({ kind: "every", cadence: { kind: "every", everyMinutes: 360 }, nextRunAt: at(24, 12) });
  assert.deepEqual(dayWakes(every, today, NOW, null).map((wake) => wake.at), [at(24, 12), at(24, 18)]);
  assert.deepEqual(dayWakes(every, tomorrow, NOW, null).map((wake) => wake.at), [at(25, 0), at(25, 6), at(25, 12), at(25, 18)]);
});

test("light checks are told by their active hours, over midnight as well", () => {
  const heartbeat = { everyMinutes: 30, activeFrom: 8 * 60, activeTo: 22 * 60, timeZone: zone, checklist: "" };
  const beats = agent({ manualOnly: true, nextRunAt: null, heartbeat, nextBeatAt: at(24, 10, 15) });
  assert.deepEqual(dayWakes(beats, today, NOW, null).map(({ kind, at: from, until }) => [kind, from, until]), [["heartbeat", at(24, 10, 15), at(24, 22)]]);
  assert.deepEqual(dayWakes(beats, tomorrow, NOW, null).map(({ at: from, until, count }) => [from, until, count]), [[at(25, 8), at(25, 22), 28]]);
  const night = agent({ manualOnly: true, nextRunAt: null, heartbeat: { ...heartbeat, activeFrom: 22 * 60, activeTo: 6 * 60 }, nextBeatAt: at(24, 22) });
  assert.deepEqual(dayWakes(night, tomorrow, NOW, null).map(({ at: from, until }) => [from, until]), [[at(25, 0), at(25, 6)], [at(25, 22), at(26, 0)]]);
});

test("an agent that will not wake by itself has nothing planned", () => {
  assert.deepEqual(dayWakes(agent({ enabled: false }), tomorrow, NOW, [at(25, 1)]), []);
  assert.deepEqual(dayWakes(agent({ manualOnly: true, nextRunAt: null }), tomorrow, NOW, [at(25, 1)]), []);
});

test("the day's past holds reports and failures, one line of quiet checks, and no conversation", () => {
  const history = [
    run({ runId: "talk", trigger: "manual", input: "How are you?", signal: "update", headline: "Fine" }),
    run({ runId: "quiet2", finishedAt: at(24, 9), signal: "quiet" }),
    run({ runId: "quiet1", finishedAt: at(24, 8), signal: "quiet" }),
    run({ runId: "failed", finishedAt: at(24, 7), status: "failed" }),
    run({ runId: "report", signal: "update", headline: "Prices fell" }),
    run({ runId: "yesterday", startedAt: at(23, 1), finishedAt: at(23, 1, 5), signal: "update" }),
  ];
  assert.deepEqual(dayPast(agent({ history }), today).map((item) => item.kind === "quiet" ? `quiet ${item.count}` : item.run.runId), ["report", "failed", "quiet 2"]);
});

test("the ring fills from the last wake to the next", () => {
  assert.equal(waited(agent({ lastRunAt: NOW - HOUR }), NOW + 3 * HOUR, NOW), .25);
  assert.equal(waited(agent({ lastRunAt: NOW - HOUR }), NOW, NOW), 1);
});

test("a task is named by one sentence", () => {
  assert.equal(planTask(agent({ description: "Watches prices. Reports weekly." })), "Watches prices");
  assert.equal(planTask(agent()), "Check the prices");
  assert.equal(firstSentence("\n- Version 1.2 is out! More"), "- Version 1.2 is out!");
});
