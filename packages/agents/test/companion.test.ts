// The companion service: the watch's view of agents holds to the HTTP routes'
// access rules and says what the web page says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SettingsAsk, SpaceContext } from "@polyth/contracts";
import { composeAgentPrompt } from "../src/agentPrompt.ts";
import { createAgentsCompanion } from "../src/companion.ts";
import {
  createScheduleService, type AgentWaitingRequest, type AgentWake, type ScheduleRunner, type ScheduleRunSettlement,
  type ScheduleTask, type ScheduleTaskInput,
} from "../src/index.ts";
import { agentTaskAccess, scheduleRoutes } from "../src/serverEntry.ts";

const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;
const person = (userId: string, role = "member", spaceId = "sp") => ({ userId, role, spaceId }) as unknown as SpaceContext;
const noChange = async (): Promise<never> => assert.fail("no change of Polyth was asked for");
const me = person("me");
const change = (value: string): SettingsAsk => ({
  action: "set", path: "monitoring/logs", value, projectId: "p",
  card: { area: "monitoring", page: "Monitoring", why: "To see whether it helped", rows: [{ title: "Agents may read logs", before: false, after: value === "on" }] },
});

function setup(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-companion-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = 1_000_000;
  const wakes: AgentWake[] = [];
  const runs = new Map<string, { finish(result: ScheduleRunSettlement): void; wait(waiting: AgentWaitingRequest[]): void; act(text: string): void }>();
  let sessions = 0;
  const runner: ScheduleRunner = {
    async run(_task, _runId, wake) { wakes.push(wake); return { sessionId: `s${++sessions}`, markerSeq: 1 }; },
    settle: (task, _run, signal, onWaiting, onActivity) => new Promise((resolve, reject) => {
      runs.set(task.id, {
        finish: resolve,
        wait: (waiting) => onWaiting!(waiting),
        act: (text) => onActivity!({ kind: "text", at: clock, text }, 1),
      });
      signal.addEventListener("abort", () => reject(Object.assign(new Error("detached"), { name: "AbortError" })), { once: true });
    }),
  };
  const schedule = createScheduleService({ file: join(dir, "schedule.json"), runner, now: () => (clock += 1) });
  t.after(() => schedule.stop());
  const stopped: string[] = [];
  // Each Space sees its own projects; "hidden" is shown to nobody here.
  const visible = (space: SpaceContext) => space.spaceId === "sp" ? ["p"] : ["elsewhere"];
  const companion = createAgentsCompanion({
    schedule,
    projects: (space) => ({
      list: async () => visible(space).map((id) => ({ id })),
      get: async (id) => visible(space).includes(id) ? { id } : undefined,
    }),
    access: agentTaskAccess,
    stop: async (task) => { stopped.push(task.id); return schedule.requestStop(task.id).length; },
    now: () => clock,
  });
  const create = (title: string, extra: Partial<ScheduleTaskInput> = {}): ScheduleTask => schedule.create({
    projectId: "p", spaceId: "sp", ownerUserId: "me", title, prompt: "secret charter", kind: "every", everyMinutes: 60, ...extra,
  });
  const run = async (agent: ScheduleTask, result: ScheduleRunSettlement, input?: string) => {
    await schedule.runNow(agent.id, input ? { input } : {});
    await flush();
    runs.get(agent.id)!.finish(result);
    await flush();
  };
  const ok = (summary: string): ScheduleRunSettlement => ({ status: "ok", summary });
  return { schedule, companion, create, run, ok, runs, wakes, stopped };
}

test("only the caller's own agents of visible projects exist; scheduled messages are not agents", async (t) => {
  const { companion, create } = setup(t);
  const mine = create("Mine");
  const theirs = create("Theirs", { ownerUserId: "other" });
  const ownerless = create("Ownerless", { ownerUserId: undefined });
  const hidden = create("Hidden", { projectId: "hidden" });
  const message = create("Message", { target: { mode: "existing-session", sessionId: "chat" } });

  assert.deepEqual((await companion.list(me)).map((agent) => agent.id), [mine.id]);
  assert.deepEqual(await companion.list(person("me", "member", "other-space")), []);
  // An admin may govern someone else's agent in the web, never read it here.
  assert.deepEqual((await companion.list(person("boss", "admin"))).map((agent) => agent.name), ["Ownerless"]);

  const refused: Array<[SpaceContext, string]> = [
    [me, theirs.id], [person("boss", "admin"), mine.id], [me, ownerless.id], [me, hidden.id], [me, message.id],
    [me, "nope"], [person("me", "member", "other-space"), mine.id],
  ];
  for (const [space, id] of refused) {
    assert.equal(await companion.page(space, id), undefined);
    for (const call of [
      companion.say(space, id, { text: "hi", clientId: "c" }),
      companion.stop(space, id),
      companion.setEnabled(space, id, false),
      companion.settle(space, id, { runId: "r", index: 0, clientId: "c" }, noChange),
      companion.seen(space, id),
    ]) await assert.rejects(call, (error: Error) => code("not-found")(error) && error.message === "agent not found");
  }
});

test("the list says the navigator's word, most urgent first, with waiting requests and open needs", async (t) => {
  const { companion, create, run, ok, runs, schedule } = setup(t);
  const idle = create("Idle");
  const unread = create("Unread");
  const working = create("Working");
  const alert = create("Alert");
  const asking = create("Asking");
  await run(unread, ok("Two new mails.\n\nNeeds your OK: Send the reply\nReport: update — Two new mails"));
  await run(alert, ok("Report: alert — Disk is full"));
  await schedule.runNow(working.id);
  await schedule.runNow(asking.id);
  await flush();
  runs.get(working.id)!.act("first\nReading the logs");
  runs.get(asking.id)!.wait([{ requestId: "q1", kind: "permission", title: "Run\u0007 command", since: 5 }]);
  await flush();

  const list = await companion.list(me);
  assert.deepEqual(list.map((agent) => [agent.id, agent.phase]), [
    [asking.id, "needs-you"], [alert.id, "alert"], [working.id, "working"], [unread.id, "unread"], [idle.id, "idle"],
  ]);
  const [first, second, third, fourth, fifth] = list;
  assert.deepEqual(first!.waiting.map(({ kind, requestId, title, since }) => [kind, requestId, title, since]), [["permission", "q1", "Run command", 5]]);
  assert.ok(first!.waiting[0]!.sessionId);
  assert.equal(second!.headline, "Disk is full");
  assert.equal(second!.unread, 1);
  assert.equal(third!.activity, "Reading the logs");
  assert.ok(third!.since);
  assert.deepEqual(fourth!.needs.map(({ text, kind, index }) => [text, kind, index]), [["Send the reply", "decision", 0]]);
  assert.ok(fifth!.nextWake);
  assert.ok(!JSON.stringify(list).includes("secret charter"));
});

test("the page: the person's words, reports, cut text, quiet runs left out, paging and queued messages", async (t) => {
  const { companion, create, run, ok, schedule, runs } = setup(t);
  const agent = create("Writer");
  await run(agent, ok("Report: update — First"), "Start it");
  await run(agent, ok("Report: quiet — nothing"));
  await run(agent, ok("Report: quiet — nothing"), "Anything?");
  await run(agent, { status: "failed", error: `boom ${"x".repeat(400)}` });
  await run(agent, ok(`${"long ".repeat(2_000)}\nReport: update — Long one`));

  const page = (await companion.page(me, agent.id))!;
  assert.deepEqual(page.feed.map((item) => item.said), [[], [], ["Anything?"], ["Start it"]]);
  const [long, failed, , first] = page.feed;
  assert.equal(long!.headline, "Long one");
  assert.equal(long!.text!.length, 6_000);
  assert.equal(long!.cut, true);
  assert.equal(long!.unread, true);
  assert.equal(failed!.status, "failed");
  assert.equal(failed!.headline, "The run failed");
  assert.equal(failed!.problem!.length, 200);
  assert.equal(first!.headline, "First");
  assert.equal(page.older, false);

  const newest = (await companion.page(me, agent.id, { limit: 2 }))!;
  assert.equal(newest.older, true);
  const rest = (await companion.page(me, agent.id, { before: newest.feed[1]!.runId }))!;
  assert.deepEqual(rest.feed.map((item) => item.runId), page.feed.slice(2).map((item) => item.runId));
  assert.equal(rest.older, false);
  assert.deepEqual((await companion.page(me, agent.id, { before: "gone" }))!.feed, []);

  await schedule.runNow(agent.id);
  await flush();
  await companion.say(me, agent.id, { text: "Also this", clientId: "c1" });
  const busy = (await companion.page(me, agent.id))!;
  assert.equal(busy.feed[0]!.status, "running");
  assert.deepEqual(busy.queued, [{ id: "c1", text: "Also this" }]);
  runs.get(agent.id)!.finish(ok("Report: quiet — nothing"));
});

test("say sends the words once per clientId, or only wakes; bad input is refused", async (t) => {
  const { companion, create, runs, wakes, ok } = setup(t);
  const agent = create("Helper", { manualOnly: true });
  const finish = async () => { await flush(); runs.get(agent.id)!.finish(ok("Report: quiet — done")); await flush(); };

  await companion.say(me, agent.id, { text: "  Look again  ", clientId: "a" });
  await finish();
  await companion.say(me, agent.id, { text: "Look again", clientId: "a" });
  await flush();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0]!.input, "Look again");

  await companion.say(me, agent.id, { clientId: "b" });
  await finish();
  await companion.say(me, agent.id, { text: "", clientId: "b" });
  await flush();
  assert.equal(wakes.length, 2);
  assert.equal(wakes[1]!.input, undefined);

  for (const input of [{ text: "x" }, { text: "x", clientId: "no spaces" }, { text: 5, clientId: "c" }, { text: "x".repeat(100_000), clientId: "c" }]) {
    await assert.rejects(companion.say(me, agent.id, input as never), code("invalid-input"));
  }
  assert.equal(wakes.length, 2);
});

test("settle: a decision and a question reach the agent in the page's words; a plain need is only done", async (t) => {
  const { companion, create, run, ok, wakes, schedule, runs } = setup(t);
  const agent = create("Asker", { manualOnly: true });
  await run(agent, ok([
    "Needs your OK: Send the invoice",
    "Asks you (several): Which days? — Monday | Friday",
    "Needs you: Sign the paper",
    "Report: update — Three things",
  ].join("\n")));
  const runId = schedule.runsOf(agent.id)[0]!.runId;
  const needs = () => schedule.runsOf(agent.id).find((item) => item.runId === runId)!.needs!;
  const before = wakes.length;
  const settle = (index: number, rest: object) => companion.settle(me, agent.id, { runId, index, clientId: `n${index}`, ...rest }, noChange);
  const finish = async () => { await flush(); runs.get(agent.id)!.finish(ok("Report: quiet — ok")); await flush(); };

  for (const [index, rest] of [[0, {}], [1, {}], [2, { answer: "yes" }], [0, { answer: "maybe" }], [100, {}], [1.5, {}], [1, { options: Array(13).fill("a") }]] as const) {
    await assert.rejects(settle(index, rest), code("invalid-input"));
  }
  await assert.rejects(settle(9, {}), code("not-found"));
  assert.ok(needs().every((need) => !need.done));

  await settle(0, { answer: "no" });
  await finish();
  assert.equal(wakes.at(-1)!.input, "No, do not do this: Send the invoice. Close the request and find another way if there is one.");
  assert.equal(needs()[0]!.done!.answer, "no");
  await settle(0, { answer: "no" });

  await settle(1, { options: ["Friday", "Monday"] });
  await finish();
  assert.equal(wakes.at(-1)!.input, "My answer to “Which days?”: Monday, Friday");
  assert.deepEqual(schedule.runsOf(agent.id).flatMap((item) => item.messages ?? []).map((message) => message.shown).sort(), ["Decline", "Monday, Friday"]);

  await settle(2, {});
  await flush();
  assert.equal(wakes.length, before + 2);
  assert.ok(needs().every((need) => need.done));
  const page = (await companion.page(me, agent.id))!;
  assert.deepEqual(page.agent.needs, []);
  assert.ok(page.feed.at(-1)!.needs!.every((need) => need.done === true));
});

test("words of the person's own take a question off the glance while the agent reads them, and it says what came of them", async (t) => {
  const { companion, create, run, ok, runs } = setup(t);
  const agent = create("Asker", { manualOnly: true });
  await run(agent, ok("Asks you: Which days? — Monday | Friday\nNeeds you: Sign the paper\nReport: update — Two things"));
  const waits = async () => (await companion.page(me, agent.id))!.agent.needs.map(({ text }) => text);
  const say = async (text: string, clientId: string) => { await companion.say(me, agent.id, { text, clientId }); await flush(); };
  const reply = async (report: string) => { runs.get(agent.id)!.finish(ok(report)); await flush(); };
  assert.deepEqual(await waits(), ["Which days?", "Sign the paper"]);

  await say("What is it for?", "w1");
  assert.deepEqual(await waits(), ["Sign the paper"], "the next move is the agent's; what only the person can do stays theirs");
  await reply("For the visit.\n\nNot resolved: Which days?\nReport: update — For the visit");
  assert.deepEqual(await waits(), ["Which days?", "Sign the paper"]);

  await say("The day after Thursday", "w2");
  await reply("Booked.\n\nResolved: Which days? — Friday\nReport: update — Friday it is");
  assert.deepEqual(await waits(), ["Sign the paper"]);
});

test("what the package says itself is in the language asked for, English otherwise", async (t) => {
  const { companion, create, run, ok, wakes, schedule } = setup(t);
  const agent = create("Asker", { manualOnly: true });
  await run(agent, ok("Needs your OK: Send the invoice\nReport: update — One thing"));
  await run(agent, { status: "failed", cause: "approval", error: "Stopped: a request waited too long for an answer." });
  const said = async (language?: string) => {
    const [row] = await companion.list(me, { ...(language ? { language } : {}) });
    const page = (await companion.page(me, agent.id, { ...(language ? { language } : {}) }))!;
    return [row!.headline, page.feed[0]!.headline, page.feed[0]!.problem];
  };
  const english = ["Stopped on a request nobody answered", "Stopped on a request nobody answered", "The run stopped when the wait ran out. Settings decide what happens to requests that wait."];
  assert.deepEqual(await said(), english);
  assert.deepEqual(await said("constructor"), english);
  assert.equal((await said("uk"))[0], "Зупинено: на запит ніхто не відповів");
  const runId = schedule.runsOf(agent.id).at(-1)!.runId;
  await companion.settle(me, agent.id, { runId, index: 0, answer: "yes", clientId: "yes-1", language: "uk" }, noChange);
  await flush();
  assert.equal(wakes.at(-1)!.input, "Так, роби: Send the invoice");
});

test("an answer the agent never heard leaves the request open", async (t) => {
  const { companion, create, run, ok, schedule } = setup(t);
  const agent = create("Refuser", { manualOnly: true });
  await run(agent, ok("Needs your OK: Pay the bill\nReport: update — Bill"));
  const runId = schedule.runsOf(agent.id)[0]!.runId;
  schedule.runNow = async () => { throw Object.assign(new Error("not now"), { code: "unavailable" }); };
  await assert.rejects(companion.settle(me, agent.id, { runId, index: 0, answer: "yes", clientId: "y" }, noChange), code("unavailable"));
  assert.equal(schedule.runsOf(agent.id)[0]!.needs![0]!.done, undefined);
});

test("a change of Polyth waits on the report, is made by a yes, and only then is the agent told", async (t) => {
  const { companion, create, ok, runs, wakes, schedule } = setup(t);
  const agent = create("Monitor", { manualOnly: true });
  assert.equal(schedule.keepChange("s1", change("on")), undefined, "no agent works there");
  await schedule.runNow(agent.id);
  await flush();
  const { sessionId } = schedule.runsOf(agent.id)[0]!;
  const { why: _, ...unexplained } = change("on").card;
  assert.match(schedule.keepChange(sessionId!, { ...change("on"), card: unexplained })!, /^Not asked yet/, "nobody is there to guess what it is for");
  assert.match(schedule.keepChange(sessionId!, change("on"))!, /^Asked/);
  assert.match(schedule.keepChange(sessionId!, change("on"))!, /^Asked/, "asked twice, it waits once");
  runs.get(agent.id)!.finish(ok("Needs you: Sign the paper\nReport: quiet — nothing new"));
  await flush();

  const run = () => schedule.runsOf(agent.id)[0]!;
  assert.equal(run().signal, "update", "a request is never filed silently");
  assert.deepEqual(run().needs!.map(({ kind, text }) => [kind, text]), [
    ["decision", "To see whether it helped (Monitoring: Agents may read logs: off → on)"], [undefined, "Sign the paper"],
  ]);
  const answer = (allow: (asked: SettingsAsk) => Promise<unknown>) =>
    companion.settle(me, agent.id, { runId: run().runId, index: 0, answer: "yes", clientId: "y" }, allow);
  await assert.rejects(answer(async () => { throw Object.assign(new Error("not this sign-in"), { code: "forbidden" }); }), code("forbidden"));
  assert.equal(run().needs![0]!.done, undefined);
  assert.equal(wakes.length, 1, "the agent is not told of what was not made");

  const made: SettingsAsk[] = [];
  await answer(async (asked) => { made.push(asked); });
  await flush();
  assert.deepEqual(made, [change("on")]);
  const asked = schedule.runsOf(agent.id).flatMap(({ needs }) => needs ?? []).find((need) => need.change);
  assert.equal(asked!.done!.answer, "yes");
  assert.match(wakes.at(-1)!.input!, /^I allow it, and the change is already made: To see whether it helped/);
});

test("words make no change of Polyth: a yes in them has it asked again, and what is allowed then answers the first request", async (t) => {
  const { companion, create, ok, runs, run, wakes, schedule } = setup(t);
  const agent = create("Monitor", { manualOnly: true });
  const words = "To see whether it helped (Monitoring: Agents may read logs: off → on)";
  /** A run on its own asks for it and reports. */
  const asks = async (): Promise<{ runId: string; index: number }> => {
    await schedule.runNow(agent.id);
    await flush();
    const { runId, sessionId } = schedule.runsOf(agent.id)[0]!;
    assert.match(schedule.keepChange(sessionId!, change("on"))!, /^Asked/);
    runs.get(agent.id)!.finish(ok("Report: update — I need the logs"));
    await flush();
    return { runId, index: 0 };
  };
  const waits = async () => (await companion.page(me, agent.id))!.agent.needs.map(({ text }) => text);
  const done = ({ runId, index }: { runId: string; index: number }) => schedule.runsOf(agent.id).find((one) => one.runId === runId)!.needs![index]!.done;

  const first = await asks();
  await schedule.runNow(agent.id, { input: "yes, turn it on" });
  await flush();
  assert.deepEqual(await waits(), [], "the next move is the agent's");
  assert.match(composeAgentPrompt(schedule.get(agent.id)!, wakes.at(-1)!, { continuing: true }),
    /off → on\) \(since [\d-]+; what the user wrote now may answer it; a yes in words does not make this change/);
  runs.get(agent.id)!.finish({ ...ok("It is on now.\nReport: update — Done"), settled: [words] });
  await flush();
  assert.deepEqual(await waits(), [words], "nothing was made, whatever anybody takes the words for");

  await schedule.runNow(agent.id, { input: "go on then" });
  await flush();
  const { sessionId } = schedule.runsOf(agent.id)[0]!;
  assert.equal(schedule.keepChange(sessionId!, change("on")), undefined, "they are there to press it");
  schedule.changeMade("elsewhere", change("on"));
  assert.equal(done(first), undefined, "made in another chat, it says nothing of this agent's request");
  schedule.changeMade(sessionId!, change("on"));
  runs.get(agent.id)!.finish(ok("Report: update — Reading them"));
  await flush();
  assert.deepEqual(await waits(), []);
  assert.equal(done(first)!.answer, "yes");

  const second = await asks();
  assert.deepEqual(await waits(), [words], "turned off since, it is asked for anew");
  await run(agent, ok(`Fine.\nResolved: ${words} — you will send them yourself\nReport: update — Fine`), "no, I will send them");
  assert.deepEqual(await waits(), []);
  assert.equal(done(second)!.note, "you will send them yourself");

  await companion.settle(me, agent.id, { ...await asks(), answer: "no", clientId: "n" }, noChange);
  await flush();
  runs.get(agent.id)!.finish(ok("Report: quiet"));
  await flush();
  await asks();
  assert.deepEqual(await waits(), [], "a no stands");
});

test("on the agent's page the same yes makes the change, once, as whoever pressed it", async (t) => {
  const { create, ok, runs, schedule } = setup(t);
  const agent = create("Monitor", { manualOnly: true });
  await schedule.runNow(agent.id);
  await flush();
  const { sessionId, runId } = schedule.runsOf(agent.id)[0]!;
  schedule.keepChange(sessionId!, change("on"));
  runs.get(agent.id)!.finish(ok("Report: quiet"));
  await flush();

  const made: unknown[] = [];
  let refusal: Error | undefined = Object.assign(new Error("not this sign-in"), { code: "forbidden" });
  const routes = scheduleRoutes({
    schedule,
    forSpace: () => ({ projects: { list: async () => [{ id: "p" }], get: async () => ({ id: "p" }) } }) as never,
    allowChange: async (rc, asked) => { if (refusal) throw refusal; made.push([rc.space.userId, asked]); },
  });
  const path = `/api/schedule/${agent.id}/runs/${runId}/needs/0`;
  const answer = (body: object) => routes({
    path, method: "POST", url: new URL(`http://localhost${path}`), body: async () => body, json: () => {}, space: me,
  } as never);
  const need = () => schedule.runsOf(agent.id)[0]!.needs![0]!;
  await assert.rejects(answer({ done: true, answer: "yes" }), code("forbidden"));
  assert.equal(need().done, undefined, "what was not made stays open");
  refusal = undefined;
  await answer({ done: true, answer: "yes" });
  await answer({ done: true, answer: "yes" });
  assert.deepEqual(made, [["me", change("on")]]);
  assert.equal(need().done!.answer, "yes");
});

test("who just wrote to an agent answers in the chat, so nothing is kept", async (t) => {
  const { create, schedule } = setup(t);
  const agent = create("Helper", { manualOnly: true });
  await schedule.runNow(agent.id, { input: "make it dark" });
  await flush();
  assert.equal(schedule.keepChange(schedule.runsOf(agent.id)[0]!.sessionId!, {
    action: "set", path: "appearance/theme", value: "dark", projectId: "p", card: { area: "appearance", page: "Appearance", rows: [] },
  }), undefined);
});

test("stop, pause and resume, and mark as read", async (t) => {
  const { companion, create, run, ok, schedule, stopped } = setup(t);
  const agent = create("Worker");
  await run(agent, ok("Report: update — News"));
  assert.equal((await companion.list(me))[0]!.unread, 1);
  await companion.seen(me, agent.id);
  assert.equal((await companion.list(me))[0]!.unread, 0);

  await schedule.runNow(agent.id);
  await flush();
  assert.equal(await companion.stop(me, agent.id), 1);
  assert.deepEqual(stopped, [agent.id]);

  await companion.setEnabled(me, agent.id, false);
  assert.equal(schedule.get(agent.id)!.enabled, false);
  await companion.setEnabled(me, agent.id, true);
  assert.equal(schedule.get(agent.id)!.enabled, true);
  await assert.rejects(companion.setEnabled(me, agent.id, "no" as never), code("invalid-input"));
});
