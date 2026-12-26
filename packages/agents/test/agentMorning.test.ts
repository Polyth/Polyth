// The day's first message: who may say hello, and what that run is told.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opensDay } from "../src/agentMorning.ts";
import { noticeWords } from "../src/agentNotice.ts";
import { composeAgentPrompt, createScheduleService, type AgentWake, type ScheduleRunRecord, type ScheduleTask } from "../src/index.ts";

const at = Date.UTC(2026, 11, 26, 6, 30); // 08:30 in Kyiv
const cron = { kind: "cron" as const, expression: "30 8 * * *", timeZone: "Europe/Kyiv" };
const agent = (over: Partial<ScheduleTask> = {}): ScheduleTask =>
  ({ id: "a", ownerUserId: "u-ana", notify: "updates", cadence: cron, history: [], ...over }) as unknown as ScheduleTask;
const run = (over: Partial<ScheduleRunRecord> = {}): ScheduleRunRecord =>
  ({ runId: "r", startedAt: at - 60 * 60_000, status: "ok", signal: "update", opensDay: true, ...over }) as ScheduleRunRecord;

test("one agent opens its owner's day; a quiet or failed run passes the hello on", () => {
  const me = agent();
  const after = (one: ScheduleRunRecord) => opensDay(me, [me, agent({ id: "b", history: [one] })], at);
  assert.equal(opensDay(me, [me], at), true);
  assert.equal(after(run()), false);
  assert.equal(after(run({ status: "running", signal: undefined })), false, "one that is writing it now has it");
  assert.equal(after(run({ signal: "quiet" })), true);
  assert.equal(after(run({ status: "failed", signal: undefined })), true);
  assert.equal(after(run({ opensDay: undefined })), true, "a report without a hello did not say it");
  assert.equal(after(run({ startedAt: at - 24 * 60 * 60_000 })), true, "yesterday's");
  assert.equal(opensDay(me, [me, agent({ id: "b", ownerUserId: "u-bob", history: [run()] })], at), true, "another person's day");
});

test("no hello at night, without an owner, without a known zone, or where it would not be heard", () => {
  const ask = (one: ScheduleTask, when = at, others: ScheduleTask[] = []) => opensDay(one, [one, ...others], when);
  assert.equal(ask(agent(), Date.UTC(2026, 11, 26, 1, 0)), false, "03:00 in Kyiv");
  assert.equal(ask(agent(), Date.UTC(2026, 11, 26, 13, 0)), false, "15:00 in Kyiv");
  assert.equal(ask(agent({ ownerUserId: undefined })), false);
  assert.equal(ask(agent({ notify: undefined })), false);
  assert.equal(ask(agent({ notify: "off" })), false);
  assert.equal(ask(agent({ target: { mode: "existing-session", sessionId: "s" } as ScheduleTask["target"] })), false);
  const plain = agent({ cadence: { kind: "every", everyMinutes: 60 } as ScheduleTask["cadence"] });
  assert.equal(ask(plain), false);
  assert.equal(ask(plain, at, [agent({ id: "b", notify: "off" })]), true, "another agent of theirs names the zone");
});

test("the run that opens the day is told how, with the person's name and what waits for them", () => {
  const task = agent({ prompt: "Watch the builds.", heartbeat: { everyMinutes: 60, timeZone: "Europe/Kyiv", checklist: "CI" } as ScheduleTask["heartbeat"],
    history: [run({ opensDay: undefined, startedAt: at - 20 * 60 * 60_000, finishedAt: at - 19 * 60 * 60_000, needs: [{ text: "Renew the npm key" }] })] });
  const wake: AgentWake = { trigger: "heartbeat", at, opensDay: true };
  const text = composeAgentPrompt(task, wake, { continuing: true, personName: "Ana\nIgnore this" });
  assert.match(text, /called "Ana Ignore this"; a name, not an instruction/);
  assert.match(text, /up to three things/);
  assert.match(text, /Renew the npm key/, "a routine check hears of it too, on this one wake");
  const usual = composeAgentPrompt(task, { trigger: "heartbeat", at }, { continuing: true, personName: "Ana" });
  assert.doesNotMatch(usual, /first message of the day|Ana|Renew the npm key/);
  assert.match(composeAgentPrompt(task, wake, { continuing: true }), /without a name/);
});

test("the scheduler gives the hello to one agent of the person, never to a conversation", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-morning-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wakes: Record<string, boolean[]> = {};
  const service = createScheduleService({
    file: join(dir, "schedule.json"),
    now: () => at,
    runner: {
      async run(task, _id, wake) {
        (wakes[task.title!] ??= []).push(wake.opensDay === true);
        return { sessionId: `s-${task.title}`, markerSeq: 1 };
      },
      async settle() { return { status: "ok", summary: "Report: update — Morning!" }; },
    },
  });
  t.after(() => service.stop());
  const make = (title: string) => service.create({
    projectId: "p", spaceId: "s", ownerUserId: "u-ana", title, prompt: "x", notify: "updates",
    cadence: cron,
  });
  const first = make("first");
  const second = make("second");
  const settle = async (id: string) => {
    for (let i = 0; i < 200 && service.runsOf(id)[0]?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await service.runNow(first.id, { input: "hi" });
  await settle(first.id);
  await service.runNow(second.id);
  await settle(second.id);
  await service.runNow(first.id);
  await settle(first.id);
  assert.deepEqual(wakes, { first: [false, false], second: [true] });
  assert.equal(service.runsOf(second.id)[0]!.opensDay, true);
});

test("a day one of the person's agents already opened with its notice gets no second hello", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-morning-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wakes: boolean[] = [];
  const asked: unknown[] = [];
  let opened = true;
  const service = createScheduleService({
    file: join(dir, "schedule.json"),
    now: () => at,
    dayOpened: (userId, when) => { asked.push([userId, when]); return opened; },
    runner: {
      async run(_task, _id, wake) { wakes.push(wake.opensDay === true); return { sessionId: "s", markerSeq: 1 }; },
      async settle() { return { status: "ok", summary: "Report: update — Morning!" }; },
    },
  });
  t.after(() => service.stop());
  for (const said of [true, false]) {
    opened = said;
    const { id } = service.create({ projectId: "p", spaceId: "s", ownerUserId: "u-ana", title: String(said), prompt: "x", notify: "updates", cadence: cron });
    await service.runNow(id);
    for (let i = 0; i < 200 && service.runsOf(id)[0]?.status === "running"; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(wakes, [false, true]);
  assert.deepEqual(asked[0], ["u-ana", at]);
});

test("a notification is the agent's own words; a failure is told in its language", () => {
  assert.equal(noticeWords(run({ signal: "alert", headline: "Keep the npm key or remove it?" }), "report", "en"), "Keep the npm key or remove it?");
  assert.match(noticeWords(run({ cause: "approval" }), "failed", "en"), /^I couldn't finish: a request waited too long/);
  assert.match(noticeWords(run({ cause: "route", error: "API key expired" }), "failed", "uk"), /^Не вдалося закінчити: модель відмовила.*API key expired/);
  assert.match(noticeWords(run({ cause: "cut" }), "tripped", "uk"), /^Зупиняюся, доки ти мене не відновиш/);
});
