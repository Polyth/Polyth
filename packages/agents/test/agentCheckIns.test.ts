// Self-paced check-ins: a random heartbeat draws its moments, slows down while
// its beats stay quiet and rests once nothing is left to look after.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonObject, SpaceContext } from "@polyth/contracts";
import type { ScheduleTaskDto } from "@polyth/session/web-api";
import {
  beatGapMinutes, beatNeedKey, beatNeedText, beatsRest, computeNextBeat, DEFAULT_CHECK_INS, defaultCheckIns, HEARTBEAT_MAX_MINUTES, inActiveHours, minuteOfDay,
  QUIET_REST_AFTER, QUIET_STRETCH, validateHeartbeat, type AgentHeartbeat, type BeatNeed,
} from "../src/agentHeartbeat.ts";
import { untoldLightReports } from "../src/agentPrompt.ts";
import { needFromAnswers } from "../src/agentNeed.ts";
import { createAgentsTool } from "../src/agentTool.ts";
import { createScheduleService, paceOf, type ScheduleRunner, type ScheduleRunSettlement, type ScheduleServiceOptions } from "../src/index.ts";
import { applyModelDraft, draftFromTask, draftToInput, emptyDraft, heartbeatRests } from "../widgets/agentModel.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.UTC(2026, 0, 5, 10);
const beat = (over: Partial<AgentHeartbeat> = {}): AgentHeartbeat => ({ everyMinutes: 60, random: true, timeZone: "UTC", checklist: "", ...over });
const flush = async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const middle = () => 0.5;
const need = (over: Partial<BeatNeed> = {}): BeatNeed => ({ key: "k", watches: true, urgency: "normal", ...over });
const IDLE = need({ watches: false });

test("a random gap stays around the interval and stretches with the quiet streak; a fixed one never moves", () => {
  const fixed = validateHeartbeat({ everyMinutes: 60, timeZone: "UTC" });
  for (const draw of [0, 0.5, 0.999]) assert.equal(beatGapMinutes(fixed, 9, () => draw), 60);

  assert.equal(beatGapMinutes(beat(), 0, () => 0), 30);
  assert.equal(beatGapMinutes(beat(), 0, middle), 60);
  for (let i = 0; i < 100; i += 1) {
    const gap = beatGapMinutes(beat(), 0, () => i / 100);
    assert.ok(gap >= 30 && gap <= 90, `${gap}`);
  }
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6].map((quiet) => beatGapMinutes(beat(), quiet, middle, need({ urgency: "relaxed" }))), [60, 60, 120, 120, 180, 180, 240]);
  assert.equal(beatGapMinutes(beat(), 100, middle, need({ urgency: "relaxed" })), 60 * QUIET_STRETCH.relaxed);
  assert.equal(beatGapMinutes(beat(), 100, middle, need({ urgency: "normal" })), 120);
  assert.equal(beatGapMinutes(beat(), 100, middle, need({ urgency: "urgent" })), 60, "what is urgent is never checked less often");
  assert.equal(beatGapMinutes(beat(), 100, middle), 120, "without a judged need the stretch is short");
  assert.equal(beatGapMinutes(beat({ everyMinutes: 1_000 }), 100, middle), HEARTBEAT_MAX_MINUTES);
});

test("a random beat outside the active hours lands inside the next window, not always on its first minute", () => {
  const window = beat({ activeFrom: 8 * 60, activeTo: 22 * 60 });
  const evening = Date.UTC(2026, 0, 5, 21, 50);
  const minutes = [0, 0.25, 0.5, 0.75, 0.99].map((draw) => {
    const at = computeNextBeat({ heartbeat: window, enabled: true, lastBeatAt: evening }, evening, () => draw)!;
    assert.ok(at > evening && at < Date.UTC(2026, 0, 6, 22));
    const minute = minuteOfDay(at, "UTC");
    assert.ok(inActiveHours(minute, window), `${minute}`);
    return minute;
  });
  assert.ok(new Set(minutes).size > 1);
  assert.ok(minutes.some((minute) => minute !== 8 * 60));
});

test("a random beat whose gap already passed is drawn from now; a fixed one is due at once", () => {
  const task = { enabled: true, lastBeatAt: T0 - 48 * HOUR };
  assert.equal(computeNextBeat({ ...task, heartbeat: beat() }, T0, middle), T0 + HOUR);
  assert.equal(computeNextBeat({ ...task, heartbeat: validateHeartbeat({ everyMinutes: 60, timeZone: "UTC" }) }, T0, middle), T0);
});

test("only a random heartbeat with a long quiet streak and nothing to look after rests", () => {
  const quietBeats = QUIET_REST_AFTER;
  assert.equal(beatsRest({ heartbeat: beat(), quietBeats, need: IDLE }), true);
  assert.equal(computeNextBeat({ heartbeat: beat(), quietBeats, enabled: true, need: IDLE }, T0, middle), null);
  assert.equal(beatsRest({ heartbeat: beat(), quietBeats: quietBeats - 1, need: IDLE }), false);
  assert.equal(beatsRest({ heartbeat: beat(), quietBeats, duties: [{}], need: IDLE }), false);
  assert.equal(beatsRest({ heartbeat: beat({ checklist: "CI" }), quietBeats, need: IDLE }), false);
  assert.equal(beatsRest({ heartbeat: validateHeartbeat({ everyMinutes: 60, timeZone: "UTC" }), quietBeats, need: IDLE }), false);
  assert.equal(beatsRest({ quietBeats, need: IDLE }), false);
  assert.equal(beatsRest({ heartbeat: beat(), quietBeats: 100 }), false, "nobody judged that it watches nothing");
  assert.equal(beatsRest({ heartbeat: beat(), quietBeats: 100, need: need({ urgency: "relaxed" }) }), false);
});

test("validateHeartbeat keeps random and nothing else in its place", () => {
  const checkIns = defaultCheckIns("Europe/Kyiv");
  assert.deepEqual(validateHeartbeat(checkIns), checkIns);
  assert.equal(checkIns.everyMinutes, DEFAULT_CHECK_INS.everyMinutes);
  assert.equal("random" in validateHeartbeat({ everyMinutes: 60, timeZone: "UTC", random: false }), false);
});

const QUIET: ScheduleRunSettlement = { status: "ok", summary: "Report: quiet" };
const NEWS: ScheduleRunSettlement = { status: "ok", summary: "Report: update — the build broke" };

/** What the judge says of an agent with nothing to look after. */
const nothing: ScheduleServiceOptions["assessNeed"] = async () => ({ watches: false, urgency: "normal" });

function fixture(t: TestContext, heartbeat: AgentHeartbeat, over: Partial<ScheduleRunner> = {}, assessNeed?: ScheduleServiceOptions["assessNeed"], more: Partial<ScheduleServiceOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-checkins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let at = T0;
  let next: ScheduleRunSettlement = QUIET;
  const options: ScheduleServiceOptions = {
    file: join(dir, "schedule.json"),
    now: () => at,
    random: middle,
    ...(assessNeed ? { assessNeed } : {}),
    ...more,
    runner: {
      async run() { return { sessionId: "s-rolling", markerSeq: 1 }; },
      async settle() { return next; },
      ...over,
    },
  };
  const service = createScheduleService(options);
  const { id } = service.create({
    projectId: "p", prompt: "Watch.", kind: "every", everyMinutes: 60, manualOnly: true, heartbeat, target: { mode: "dedicated-session" },
  });
  const task = () => service.get(id)!;
  /** Jump to the beat that is due and let its run settle. */
  const runBeat = async (result: ScheduleRunSettlement) => {
    next = result;
    at = task().nextBeatAt!;
    assert.equal(await service.tick(), 1);
    await flush();
    assert.equal(task().history![0]!.status, result.status);
  };
  const rest = async () => { for (let i = 0; i < QUIET_REST_AFTER; i += 1) await runBeat(QUIET); };
  return {
    service, id, task, runBeat, rest, reopen: () => createScheduleService(options),
    now: () => at, pass: (ms: number) => { at += ms; }, answer: (result: ScheduleRunSettlement) => { next = result; },
    gap: () => (task().nextBeatAt! - task().lastBeatAt!) / MINUTE,
  };
}

test("quiet beats lengthen the next gap, and news or a failure brings the pace back", async (t) => {
  const agent = fixture(t, beat());
  assert.equal(agent.task().nextBeatAt, T0 + HOUR);
  await agent.runBeat(QUIET);
  assert.deepEqual([agent.task().quietBeats, agent.gap()], [1, 60]);
  await agent.runBeat(QUIET);
  assert.deepEqual([agent.task().quietBeats, agent.gap()], [2, 120]);
  assert.equal(agent.reopen().get(agent.id)?.quietBeats, 2, "the streak is saved");
  await agent.runBeat(NEWS);
  assert.deepEqual([agent.task().quietBeats, agent.gap()], [undefined, 60]);
  await agent.runBeat(QUIET);
  await agent.runBeat({ status: "failed", error: "no route" });
  assert.equal(agent.task().quietBeats, undefined);
});

test("with nothing to look after the beats rest until the person writes", async (t) => {
  const agent = fixture(t, beat(), {}, nothing);
  await agent.rest();
  assert.equal(agent.task().quietBeats, QUIET_REST_AFTER);
  assert.equal(agent.task().nextBeatAt, null);
  agent.pass(72 * HOUR);
  assert.equal(await agent.service.tick(), 0);

  agent.answer(QUIET);
  await agent.service.runNow(agent.id, { input: "Anything new?" });
  await flush();
  assert.equal(agent.task().quietBeats, undefined, "a quiet answer to the person is not a quiet beat");
  assert.equal(agent.task().nextBeatAt, agent.now() + HOUR, "the next check does not follow at once");
});

test("a duty ends the rest and its removal lets the agent rest again", async (t) => {
  const agent = fixture(t, beat(), {}, nothing);
  await agent.rest();
  const added = agent.service.addDuty(agent.id, "Keep the build green");
  assert.equal(typeof added.nextBeatAt, "number");
  assert.equal(agent.service.dropDuty(agent.id, added.duties![0]!.id).nextBeatAt, null);
  assert.equal(typeof agent.service.update(agent.id, { duties: ["Keep the build green"] }).nextBeatAt, "number");
});

test("a request for the next wake ends the rest, and the beat that carried it lets the agent rest again", async (t) => {
  const agent = fixture(t, beat(), {}, nothing);
  await agent.rest();
  const asked = agent.service.setAsideForNextWake(agent.id, "Check the release notes");
  assert.equal(typeof asked.nextBeatAt, "number", "nothing else would ever carry the request");
  await agent.runBeat(QUIET);
  assert.equal(agent.task().nextWake, undefined, "the beat took it");
  assert.equal(agent.task().nextBeatAt, null);

  const again = agent.service.setAsideForNextWake(agent.id, "And the changelog");
  assert.equal(agent.service.dropWakeNote(agent.id, again.nextWake![0]!.id).nextBeatAt, null, "taken back, it rests again");
});

test("a duty that is already there does not move a beat that is already drawn", async (t) => {
  const agent = fixture(t, beat());
  const first = agent.service.addDuty(agent.id, "Keep the build green");
  const drawn = first.nextBeatAt;
  agent.pass(10 * MINUTE);
  assert.equal(agent.service.addDuty(agent.id, "Watch the release branch").nextBeatAt, drawn);
});

test("a checklist ends the rest; removing the heartbeat or changing its kind forgets the streak", async (t) => {
  const agent = fixture(t, beat(), {}, nothing);
  await agent.rest();
  assert.equal(agent.service.update(agent.id, { title: "Renamed" }).nextBeatAt, null);
  assert.equal(typeof agent.service.update(agent.id, { heartbeat: beat({ checklist: "CI" }) }).nextBeatAt, "number");
  assert.equal(agent.task().quietBeats, QUIET_REST_AFTER);
  const { random: _random, ...fixed } = beat();
  assert.equal(agent.service.update(agent.id, { heartbeat: fixed }).quietBeats, undefined);
  await agent.runBeat(QUIET);
  assert.equal(agent.task().quietBeats, 1);
  const off = agent.service.update(agent.id, { heartbeat: null });
  assert.deepEqual([off.quietBeats, off.nextBeatAt], [undefined, undefined]);
});

test("a fixed heartbeat keeps its interval whatever its beats find", async (t) => {
  const { random: _random, ...fixed } = beat();
  const agent = fixture(t, fixed);
  for (let i = 1; i <= QUIET_REST_AFTER + 2; i += 1) {
    await agent.runBeat(QUIET);
    assert.equal(agent.task().nextBeatAt, T0 + (i + 1) * HOUR);
  }
});

test("a beat whose report comes later is counted once the report is known", async (t) => {
  let closed = false;
  const agent = fixture(t, beat(), {
    async lateReport() { return closed ? { closed: true, report: { text: "Report: quiet" } } : { closed: false }; },
  });
  await agent.runBeat(QUIET);
  await agent.runBeat({ status: "ok", summary: "Still waiting for the build." });
  assert.equal(agent.task().quietBeats, 1, "not known yet");
  closed = true;
  agent.pass(10 * MINUTE);
  await agent.service.tick();
  await flush();
  assert.equal(agent.task().quietBeats, 2);
});

test("the tool gives a new rolling agent random check-ins unless told otherwise", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-checkins-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = createScheduleService({ file: join(dir, "schedule.json"), runner: { async run() {} }, now: () => T0 });
  const space = { userId: "usr_ada", spaceId: "spc_a", role: "owner" } as SpaceContext;
  const tool = createAgentsTool({
    service, personSpace: () => space, project: async (_space, id) => ({ id, name: "Food", spaceId: "spc_a" }), access: () => "own",
  });
  const create = async (over: JsonObject) => {
    const made = await tool.execute!({ action: "create", name: "Otto", charter: "Look after things.", ...over }, {
      sessionId: "s", projectId: "p", cwd: "/", spaceId: "spc_a", actorUserId: "usr_ada",
    });
    return service.get(String(made.metadata?.agentId))!;
  };
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const plain = await create({});
  assert.deepEqual(plain.heartbeat, defaultCheckIns(zone));
  assert.equal(typeof plain.nextBeatAt, "number");
  assert.equal((await create({ schedule: { cron: "0 9 * * *", timeZone: "Europe/Kyiv" } })).heartbeat?.timeZone, "Europe/Kyiv");
  const asked = await create({ heartbeat: null });
  assert.equal(asked.heartbeat, undefined);
  assert.equal((await create({ memory: "fresh" })).heartbeat, undefined);

  await tool.execute!({ action: "update", agentId: asked.id, description: "Only when asked" }, {
    sessionId: "s", projectId: "p", cwd: "/", spaceId: "spc_a", actorUserId: "usr_ada",
  });
  assert.equal(service.get(asked.id)?.heartbeat, undefined, "an update never adds check-ins");
});

test("the editor starts a new agent with random check-ins and keeps a stored heartbeat as it is", () => {
  const input = draftToInput({ ...emptyDraft("p"), name: "Otto", charter: "Watch." }, true);
  assert.deepEqual(input.heartbeat, defaultCheckIns(Intl.DateTimeFormat().resolvedOptions().timeZone));
  assert.deepEqual([input.heartbeat?.light, input.beatModel], [true, null]);

  const stored = (heartbeat: AgentHeartbeat | undefined, nextBeatAt?: number | null) => ({
    id: "a", projectId: "p", prompt: "Watch.", kind: "every", everyMinutes: 60, cadence: { kind: "every", everyMinutes: 60 }, enabled: true,
    createdAt: 1, updatedAt: 1, nextRunAt: null, runs: 1, target: { mode: "dedicated-session" }, heartbeat, nextBeatAt,
  }) as unknown as ScheduleTaskDto;
  const { random: _random, ...fixed } = beat({ checklist: "CI" });
  assert.deepEqual(draftToInput(draftFromTask(stored(fixed), "en"), true).heartbeat, fixed);
  assert.deepEqual(draftToInput(draftFromTask(stored(beat()), "en"), true).heartbeat, beat());
  assert.equal(draftToInput(draftFromTask(stored(undefined), "en"), true).heartbeat, null);

  assert.equal(heartbeatRests(stored(beat(), null)), true);
  assert.equal(heartbeatRests(stored(beat(), T0)), false);
  assert.equal(heartbeatRests({ ...stored(beat(), null), enabled: false }), false);
});

test("a drafted agent with fresh memory keeps it: check-ins need the ongoing conversation", () => {
  const drafted = (context: "fresh" | "rolling") => draftToInput(applyModelDraft(emptyDraft("p"), {
    name: "Otto", description: "", icon: "bot", charter: "Watch.", schedule: null, context,
  } as unknown as Parameters<typeof applyModelDraft>[1], "en"), true);
  assert.deepEqual([drafted("fresh").heartbeat, drafted("fresh").target?.mode], [null, "new-session-per-run"]);
  assert.equal(drafted("rolling").heartbeat?.everyMinutes, 240);
});

test("what a need is judged from is the charter, the checklist and the duties, and nothing else", () => {
  const task = { prompt: "Watch the mail.", heartbeat: beat({ checklist: "Inbox" }), duties: [{ text: "Remind of bills" }] };
  const text = beatNeedText(task);
  assert.match(text, /Watch the mail\.[\s\S]*Inbox[\s\S]*Remind of bills/);
  assert.ok(beatNeedText({ prompt: "x".repeat(10_000) }).length < 4_100);

  const key = beatNeedKey(task);
  assert.notEqual(beatNeedKey({ ...task, prompt: "Watch the post." }), key);
  assert.notEqual(beatNeedKey({ ...task, heartbeat: beat({ checklist: "Outbox" }) }), key);
  assert.notEqual(beatNeedKey({ ...task, duties: [] }), key);
  assert.equal(beatNeedKey({ ...task, heartbeat: beat({ checklist: "Inbox", everyMinutes: 15, light: true }), title: "Renamed", notebook: "n" } as typeof task), key);
});

test("only confident answers move the pace", () => {
  const answers = (probability: number, confidence: number, value: BeatNeed["urgency"] = "normal", sure = 1) =>
    needFromAnswers({ watches: { probability, confidence }, urgency: { value, confidence: sure } });
  assert.equal(answers(0.25, 0.7).watches, false);
  assert.equal(answers(0.26, 1).watches, true);
  assert.equal(answers(0, 0.69).watches, true);
  assert.deepEqual((["urgent", "normal", "relaxed"] as const).map((value) => answers(1, 1, value, 0.6).urgency), ["urgent", "normal", "relaxed"]);
  assert.deepEqual((["urgent", "relaxed"] as const).map((value) => answers(1, 1, value, 0.59).urgency), ["normal", "normal"]);
});

test("a need judged from an earlier charter is ignored", () => {
  const task = { prompt: "Watch.", heartbeat: beat(), quietBeats: 100, enabled: true };
  const judged = { ...IDLE, key: beatNeedKey(task) };
  assert.equal(beatsRest(paceOf({ ...task, beatNeed: judged })), true);
  assert.equal(beatsRest(paceOf({ ...task, prompt: "Watch the mail.", beatNeed: judged })), false);
  assert.equal(computeNextBeat(paceOf({ ...task, prompt: "Watch the mail.", beatNeed: { ...judged, urgency: "relaxed" } }), T0, middle), T0 + 2 * HOUR);
});

test("a need is asked for once per charter beside the beat, and its answer sets the pace", async (t) => {
  const asked: Array<{ key: string; answer: (need: Omit<BeatNeed, "key"> | undefined) => void }> = [];
  const agent = fixture(t, beat(), {}, (task) => new Promise((answer) => { asked.push({ key: beatNeedKey(task), answer }); }));
  await agent.runBeat(QUIET);
  await agent.runBeat(QUIET);
  await agent.runBeat(QUIET);
  await agent.runBeat(QUIET);
  assert.equal(asked.length, 1, "one question at a time, and no beat waited for it");
  assert.equal(agent.gap(), 120);
  asked[0]!.answer({ watches: true, urgency: "relaxed" });
  await flush();
  assert.deepEqual(agent.task().beatNeed, { key: asked[0]!.key, watches: true, urgency: "relaxed" });
  assert.equal(agent.gap(), 180, "the beat already drawn follows the answer");
  assert.equal(agent.reopen().get(agent.id)?.beatNeed?.urgency, "relaxed", "it is saved");
  await agent.runBeat(QUIET);
  assert.equal(asked.length, 1);

  agent.service.update(agent.id, { prompt: "Watch the mail." });
  await agent.runBeat(QUIET);
  assert.equal(asked.length, 2, "another charter is another question");
  agent.service.update(agent.id, { prompt: "Watch the post." });
  asked[1]!.answer({ watches: false, urgency: "urgent" });
  await flush();
  assert.equal(agent.task().beatNeed?.urgency, "relaxed", "an answer about an earlier charter is dropped");
  assert.equal(agent.service.update(agent.id, { heartbeat: null }).beatNeed, undefined);
});

test("a need that cannot be judged changes nothing and is asked for again only after a day", async (t) => {
  let calls = 0;
  const agent = fixture(t, beat(), {}, async () => { calls += 1; throw new Error("no model"); });
  for (let i = 0; i < 4; i += 1) await agent.runBeat(QUIET);
  assert.equal(calls, 1);
  assert.deepEqual([agent.task().beatNeed, agent.gap()], [undefined, 120]);
  agent.pass(24 * HOUR);
  assert.equal(await agent.service.tick(), 1);
  await flush();
  assert.equal(calls, 2);
});

test("a need nobody was there to judge is asked for again after an hour, not at once", async (t) => {
  let calls = 0;
  const agent = fixture(t, beat({ everyMinutes: 15 }), {}, async () => { calls += 1; return undefined; });
  await agent.runBeat(QUIET);
  const asked = agent.now();
  const seen: Array<[number, number]> = [];
  while (agent.now() - asked < 90 * MINUTE) {
    await agent.runBeat(QUIET);
    seen.push([agent.now() - asked, calls]);
  }
  assert.ok(seen.some(([after]) => after < HOUR) && seen.some(([after]) => after >= HOUR));
  for (const [after, count] of seen) assert.equal(count, after < HOUR ? 1 : 2, `${after / MINUTE} minutes`);
});

test("a need that comes after the agent was switched off is dropped", async (t) => {
  const answers: Array<(need: Omit<BeatNeed, "key">) => void> = [];
  const agent = fixture(t, beat(), {}, () => new Promise((answer) => { answers.push(answer); }));
  await agent.runBeat(QUIET);
  agent.service.update(agent.id, { enabled: false });
  answers[0]!({ watches: true, urgency: "relaxed" });
  await flush();
  assert.equal(agent.task().beatNeed, undefined);
  assert.ok(!agent.task().nextBeatAt, "no beat is drawn for it");
  agent.service.update(agent.id, { enabled: true });
  await agent.runBeat(QUIET);
  assert.equal(answers.length, 2, "switched on again, it is asked for anew");
});

test("a light check that does not finish gives back the requests it carried", async (t) => {
  const agent = fixture(t, beat({ light: true }));
  agent.service.setAsideForNextWake(agent.id, "Check the release notes");
  await agent.runBeat({ status: "failed", error: "cut" });
  assert.deepEqual(agent.task().nextWake?.map((note) => note.text), ["Check the release notes"]);
  assert.equal(agent.task().history![0]!.carried, undefined, "it did not carry them after all");
  assert.equal(typeof agent.task().nextBeatAt, "number");
  await agent.runBeat(QUIET);
  assert.equal(agent.task().nextWake, undefined);
  assert.equal(agent.task().history![0]!.carried?.length, 1);
});

test("a light check's late report is told by the rolling wake after it, once", async (t) => {
  let closed = false;
  const told: Array<Array<string | undefined>> = [];
  const agent = fixture(t, beat({ light: true }), {
    async run(task) {
      told.push(untoldLightReports(task.history).map((run) => run.headline));
      return { sessionId: `s${told.length}`, markerSeq: 1 };
    },
    async lateReport() { return closed ? { closed: true, report: { text: "Report: update — the build broke" } } : { closed: false }; },
  });
  const wake = async () => {
    agent.answer(QUIET);
    await agent.service.runNow(agent.id);
    await flush();
    return told.at(-1)!;
  };
  await agent.runBeat({ status: "ok", summary: "Still waiting for the build." });
  await wake();
  closed = true;
  agent.pass(10 * MINUTE);
  await agent.service.tick();
  await flush();
  assert.deepEqual(await wake(), ["the build broke"], "the wake in between could not tell it");
  assert.deepEqual(await wake(), []);
});

test("a run whose session was deleted is no work for a restart or the late reports", async (t) => {
  const read: string[] = [];
  const agent = fixture(t, beat({ light: true }), {
    async lateReport(_task, run) { read.push(run.sessionId!); return { closed: false }; },
  }, undefined, { lightSettled: async (_task, run) => run.signal === "quiet" });
  await agent.runBeat(QUIET);
  await flush();
  const { runId } = agent.task().history![0]!;
  assert.equal(agent.task().history![0]!.sessionId, undefined);
  const restarted = agent.reopen();
  t.after(() => restarted.stop());
  restarted.start();
  agent.pass(10 * MINUTE);
  await restarted.tick();
  await flush();
  const run = restarted.runsOf(agent.id).find((one) => one.runId === runId)!;
  assert.deepEqual([run.status, run.signal, run.sessionId, run.error], ["ok", "quiet", undefined, undefined]);
  assert.deepEqual(read, []);
});

test("a light check's session goes only once its late report is known", async (t) => {
  let closed = false;
  const settled: Array<string | undefined> = [];
  const agent = fixture(t, beat({ light: true }), {
    async lateReport() { return closed ? { closed: true, report: { text: "Report: quiet" } } : { closed: false }; },
  }, undefined, { lightSettled: async (_task, run) => { settled.push(run.sessionId); return true; } });
  await agent.runBeat({ status: "ok", summary: "Still waiting for the build." });
  await flush();
  assert.deepEqual([settled, agent.task().history![0]!.sessionId], [[], "s-rolling"]);
  closed = true;
  agent.pass(10 * MINUTE);
  await agent.service.tick();
  await flush();
  assert.deepEqual([settled, agent.task().history![0]!.sessionId], [["s-rolling"], undefined]);
});

test("what a quiet light check remembers does not lead to its session", async (t) => {
  const saved: Array<string | undefined> = [];
  const memory = {
    serves: () => true,
    save: async (_task: unknown, records: Array<{ sessionId?: string }>) => { saved.push(...records.map((record) => record.sessionId)); return { refused: [], failed: [] }; },
  } as unknown as NonNullable<ScheduleServiceOptions["memory"]>;
  const agent = fixture(t, beat({ light: true }), {}, undefined, { memory });
  await agent.runBeat({ status: "ok", summary: "Remember: the bank writes on Mondays\nReport: quiet" });
  await agent.runBeat({ status: "ok", summary: "Remember: it writes on Fridays too\nReport: update — a letter" });
  assert.deepEqual(saved, [undefined, "s-rolling"]);
});

test("a fixed heartbeat asks for no need", async (t) => {
  let calls = 0;
  const { random: _random, ...fixed } = beat();
  const agent = fixture(t, fixed, {}, async () => { calls += 1; return undefined; });
  await agent.runBeat(QUIET);
  assert.equal(calls, 0);
});
