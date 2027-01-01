import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateSessionInput, JsonObject, SessionEvent, SessionService, UserTurnInput } from "@polyth/contracts";
import { createAgentReviews } from "../src/agentReviews.ts";
import type { ScheduleRunRecord, ScheduleTask } from "../src/index.ts";
import { runHarness } from "./fakeRuns.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/** Noon in UTC, where these agents live. */
const NOON = Date.UTC(2026, 9, 12, 12);

const answer = (...lines: string[]): string => `A quiet week.\n\n\`\`\`agent-changes\n${lines.join("\n")}\n\`\`\``;
const RARER = "{\"heartbeat\":{\"everyMinutes\":480},\"why\":\"Most checks found nothing.\"}";
const SILENT = "{\"notify\":\"off\",\"why\":\"Nobody reads them.\"}";

const agent = (extra: Partial<ScheduleTask> = {}): ScheduleTask => ({
  id: "watch", projectId: "p", spaceId: "home", ownerUserId: "olena", title: "Release watch", prompt: "Watch the release page.", enabled: true, manualOnly: true,
  cadence: { kind: "every", everyMinutes: 60 }, heartbeat: { everyMinutes: 180, timeZone: "UTC" }, history: [], ...extra,
} as unknown as ScheduleTask);

/** Every check of two weeks: most of them cost much and find nothing. */
const wasteful = (at: number): ScheduleRunRecord[] => Array.from({ length: 112 }, (_, index): ScheduleRunRecord => ({
  runId: `r${index}`, startedAt: at - index * 3 * HOUR - 1, status: "ok", trigger: "heartbeat", signal: index % 9 ? "quiet" : "alert",
  tokens: { input: 50_000, output: 1_000 },
} as ScheduleRunRecord));

function rig(t: { after(fn: () => void): void }, tasks: ScheduleTask[] = [agent()], opts: { said?: string; runs?: (at: number) => ScheduleRunRecord[]; sendFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-reviews-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { now: NOON };
  const said = { text: opts.said ?? answer(RARER), sendFails: opts.sendFails === true };
  const created: CreateSessionInput[] = [];
  const sent: Array<{ id: string; input: UserTurnInput }> = [];
  const logs = new Map<string, SessionEvent[]>();
  const status = new Map<string, string>();
  /** When a chat held by a provider's limit goes on, and when its last turn began. */
  const held = new Map<string, number>();
  const turnAt = new Map<string, number>();
  const levels: unknown[] = [];
  const archived: string[] = [];
  const aborted: string[] = [];
  const declined: unknown[] = [];
  const told: Array<{ account: { userId: string; spaceId: string }; notice: JsonObject }> = [];
  const write = (id: string, type: string, data: JsonObject): void => {
    const log = logs.get(id) ?? [];
    logs.set(id, [...log, { id: `${id}:${log.length + 1}`, sessionId: id, seq: log.length + 1, time: clock.now, type, data, v: 1 } as SessionEvent]);
  };
  const sessions = {
    create: async (input: CreateSessionInput) => { created.push(input); const id = `review-${created.length}`; status.set(id, "working"); return { id }; },
    snapshot: async (id: string) => {
      if (!status.has(id)) throw new Error("no such chat");
      return { id, status: status.get(id), lastTurnAt: turnAt.get(id), ...(held.has(id) ? { resume: { resumeAt: held.get(id) } } : {}) };
    },
    send: async (id: string, input: UserTurnInput) => { if (said.sendFails) throw new Error("no route"); sent.push({ id, input }); write(id, "user/message", { text: input.text }); return {}; },
    archive: async (id: string) => { archived.push(id); },
  } as unknown as SessionService;
  const make = () => createAgentReviews({
    documentOf: (task) => join(dir, task.spaceId!, "schedule.json"),
    task: (id) => tasks.find((task) => task.id === id), tasks: () => tasks,
    runs: (_task, from, to) => (opts.runs ?? wasteful)(clock.now).filter(({ startedAt }) => startedAt >= from && startedAt < to),
    wakes: () => "checks every 3 h",
    update: (id, { spaceId: _space, ...patch }) => Object.assign(tasks.find((task) => task.id === id)!, patch),
    abort: async (id) => { aborted.push(id); status.set(id, "idle"); },
    decline: async (_sessions, id, request) => { declined.push([id, request]); },
    sessionsOf: async () => ({ sessions, owned: true }),
    assertMayRun: async () => undefined,
    routes: () => [{}],
    onRoute: (_task, routes, attempt) => attempt(routes[0]!),
    applyPermissions: async (_sessions, id, level) => { levels.push([id, level]); },
    admission: () => undefined,
    log: { latestSeq: async (id) => logs.get(id)?.length ?? 0, events: async (id) => logs.get(id) ?? [] },
    notices: () => ({ deliver: async (account: { userId: string; spaceId: string }, notice: JsonObject) => { told.push({ account, notice }); } }) as never,
    now: () => clock.now,
  });
  const reviews = make();
  /** The reviewer answers and its turn ends. */
  const end = async (id: string, text = said.text, on = reviews) => {
    if (text) write(id, "assistant/message", { text });
    write(id, "turn/stopped", { reason: "completed" });
    status.set(id, "idle");
    await on.turnEnded(id, true);
  };
  /** The first look sets when the week is looked at; this goes there. */
  const due = async (on = reviews) => { await on.look(); clock.now += WEEK; await on.look(); };
  return { dir, tasks, clock, said, created, sent, logs, status, held, turnAt, levels, archived, aborted, declined, told, reviews, make, end, due, write };
}

test("a week with a reason is reviewed once, in a chat of its own, and what it proposes waits for the person", async (t) => {
  const { tasks: [task], created, sent, levels, told, reviews, end, due, clock } = rig(t);
  await reviews.look();
  assert.equal(created.length, 0, "nothing starts the moment this is switched on");
  clock.now += WEEK;
  await reviews.look();
  await reviews.look();
  assert.equal(created.length, 1);
  assert.deepEqual([created[0]!.purpose, created[0]!.origin], ["agents.review", { source: "agents", wake: "schedule", label: "Release watch", id: "watch" }]);
  assert.deepEqual(levels, [["review-1", "ask"]]);
  assert.match(sent[0]!.input.text, /56 runs, 56 of them its own wakes/);
  assert.match(sent[0]!.input.displayText!, /Runs: 56, found nothing: \d+, did not finish: 0/);
  assert.deepEqual(reviews.shown(task!), { lastReview: { at: clock.now, sessionId: "review-1", state: "running" } });
  assert.equal(await reviews.turnEnded("another-chat", true), false);

  await end("review-1");
  const { proposals, lastReview } = reviews.shown(task!);
  assert.equal(lastReview!.state, "done");
  assert.equal(lastReview!.proposed, 1);
  assert.deepEqual(proposals!.map(({ change, why, sessionId }) => ({ change, why, sessionId })), [
    { change: { kind: "beat", everyMinutes: 480, was: 180 }, why: "Most checks found nothing.", sessionId: "review-1" },
  ]);
  assert.equal(task!.heartbeat!.everyMinutes, 180, "nothing changes by itself");
  assert.equal(told.length, 1);
  assert.deepEqual(told[0]!.account, { userId: "olena", spaceId: "home" });
  assert.equal(told[0]!.notice.tap, "open");

  await due();
  assert.equal(created.length, 1, "the same reason, no worse, is not looked at again next week");
});

test("yes saves the change, no is remembered and told to the next review, and a no can be taken back", async (t) => {
  const { tasks: [task], clock, sent, reviews, end } = rig(t, [agent()], { said: answer(RARER, SILENT) });
  await reviews.start(task!, "manual");
  await end("review-1");
  const [rarer, silent] = reviews.shown(task!).proposals!;
  reviews.answer(task!, rarer!.id, true);
  assert.equal(task!.heartbeat!.everyMinutes, 480);
  assert.equal((task!.heartbeat as { timeZone?: string }).timeZone, "UTC", "what was not proposed stays");
  reviews.answer(task!, rarer!.id, true);
  assert.throws(() => reviews.answer(task!, rarer!.id, false), { code: "conflict" }, "a change that was made is undone in the settings");

  reviews.answer(task!, silent!.id, false);
  assert.equal(reviews.shown(task!).proposals, undefined);
  reviews.answer(task!, silent!.id, null);
  assert.equal(reviews.shown(task!).proposals!.length, 1);
  reviews.answer(task!, silent!.id, false);
  assert.notEqual(task!.notify, "off");

  clock.now += DAY;
  await reviews.start(task!, "manual");
  assert.match(sent[1]!.input.text, /declined these before\. Do not propose them again:\n- tells the person about off\n/);
  await end("review-2", answer(SILENT));
  assert.equal(reviews.shown(task!).proposals, undefined, "what was declined does not come back");
  assert.equal(reviews.shown(task!).lastReview!.proposed, 0);
});

test("an agent changed meanwhile is asked nothing that no longer fits", async (t) => {
  const { tasks: [task], reviews, end } = rig(t);
  await reviews.start(task!, "manual");
  await end("review-1");
  const [proposal] = reviews.shown(task!).proposals!;
  task!.heartbeat = { ...task!.heartbeat!, everyMinutes: 60 };
  assert.equal(reviews.shown(task!).proposals, undefined);
  assert.throws(() => reviews.answer(task!, proposal!.id, true), { code: "conflict" });
  assert.equal(task!.heartbeat.everyMinutes, 60);
  assert.throws(() => reviews.answer(task!, "no-such", true), { code: "not-found" });
});

test("no review without a reason, at night, past the day's limit, or of an agent that is paused, switched off or not the app's own", async (t) => {
  const silent = rig(t, [agent()], { runs: (at) => wasteful(at).slice(0, 5) });
  await silent.due();
  assert.equal(silent.created.length, 0, "an ordinary week costs nothing");

  for (const extra of [{ enabled: false }, { review: "off" }, { source: "loop-file" }, { sessionId: "chat" }, { target: { mode: "existing-session", sessionId: "chat" } }] as Partial<ScheduleTask>[]) {
    const one = rig(t, [agent(extra)]);
    await one.due();
    assert.equal(one.created.length, 0, JSON.stringify(extra));
  }

  const night = rig(t);
  await night.reviews.look();
  night.clock.now += WEEK + 12 * HOUR;
  await night.reviews.look();
  assert.equal(night.created.length, 0, "midnight");
  night.clock.now += 10 * HOUR;
  await night.reviews.look();
  assert.equal(night.created.length, 1, "ten in the morning");

  const spent = rig(t, [agent({ budget: { runsPerDay: 1 } })]);
  await spent.reviews.look();
  spent.clock.now += WEEK;
  spent.tasks[0]!.history = [{ runId: "x", startedAt: spent.clock.now - HOUR, status: "ok", trigger: "manual" } as ScheduleRunRecord];
  await spent.reviews.look();
  assert.equal(spent.created.length, 0, "its day is spent");
  spent.clock.now += DAY;
  await spent.reviews.look();
  assert.equal(spent.created.length, 1, "the next day it has one");
});

test("one review at a time, and what is wrong with one agent keeps no other from its own", async (t) => {
  const two = rig(t, [agent(), agent({ id: "other", title: "Other" })]);
  await two.due();
  assert.equal(two.created.length, 1);
  await two.reviews.look();
  assert.deepEqual(two.created.map(({ origin }) => origin!.id), ["watch", "other"], "the other follows a minute later");
  await assert.rejects(two.reviews.start(two.tasks[0]!, "manual"), { code: "conflict" });

  const broken = rig(t, [agent(), agent({ id: "other", title: "Other" })], { sendFails: true });
  t.mock.method(console, "error", () => undefined);
  await broken.due();
  assert.deepEqual(broken.archived, ["review-1", "review-2"], "both were tried in one look, and no empty chat stays");
});

test("a review that could not begin is tried again a day later, then a week later", async (t) => {
  const { clock, created, said, tasks: [task], reviews, due } = rig(t, [agent()], { sendFails: true });
  t.mock.method(console, "error", () => undefined);
  await due();
  assert.equal(created.length, 1);
  assert.equal(reviews.shown(task!).lastReview!.state, "failed");
  clock.now += DAY;
  await reviews.look();
  assert.equal(created.length, 2);
  clock.now += DAY;
  await reviews.look();
  assert.equal(created.length, 2, "not every day");
  clock.now += WEEK;
  said.sendFails = false;
  await reviews.look();
  assert.equal(created.length, 3);
  assert.equal(reviews.shown(task!).lastReview!.state, "running");
});

test("after a restart a review under way is found again: its answer is read, and one that never ends is stopped", async (t) => {
  const first = rig(t);
  await first.due();
  first.write("review-1", "assistant/message", { text: answer(RARER) });
  first.write("review-1", "turn/stopped", { reason: "completed" });
  first.status.set("review-1", "idle");
  const after = first.make();
  assert.equal(after.isReview("review-1"), false);
  after.load();
  assert.equal(after.isReview("review-1"), true);
  await after.look();
  assert.equal(after.shown(first.tasks[0]!).lastReview!.state, "running", "its turn may only be about to begin");
  first.clock.now += 3 * 60_000;
  await after.look();
  assert.equal(after.shown(first.tasks[0]!).proposals!.length, 1);
  assert.equal(first.told.length, 1);

  const endless = rig(t);
  await endless.due();
  endless.clock.now += 10 * 60_000;
  await endless.reviews.look();
  assert.deepEqual(endless.aborted, []);
  endless.clock.now += 30 * 60_000;
  await endless.reviews.look();
  assert.deepEqual(endless.aborted, ["review-1"]);
  assert.equal(endless.reviews.shown(endless.tasks[0]!).lastReview!.state, "failed");
});

test("a review that never got its question, or was cut before it had answered, did not take place: it comes again the next day", async (t) => {
  const again = async (one: ReturnType<typeof rig>, why: string) => {
    assert.equal(one.reviews.shown(one.tasks[0]!).lastReview!.state, "failed", why);
    one.clock.now += DAY;
    await one.reviews.look();
    assert.equal(one.created.length, 2, `${why}: its reason has not been looked at`);
  };
  // The server went down between the chat and its question.
  const unasked = rig(t);
  await unasked.due();
  unasked.logs.delete("review-1");
  unasked.status.set("review-1", "idle");
  unasked.clock.now += 3 * MINUTE;
  await unasked.reviews.look();
  await again(unasked, "nobody asked it");

  const cut = rig(t);
  await cut.due();
  cut.write("review-1", "assistant/message", { text: "It was a quiet" });
  cut.write("review-1", "turn/stopped", { reason: "aborted" });
  cut.status.set("review-1", "idle");
  cut.clock.now += 3 * MINUTE;
  await cut.reviews.look();
  await again(cut, "half an answer");

  const mute = rig(t);
  await mute.due();
  await mute.end("review-1", "");
  await again(mute, "it said nothing");
});

test("a review the server lost sight of is given its time before it is stopped", async (t) => {
  for (const state of ["unknown", "reconciling"]) {
    const { tasks: [task], clock, status, aborted, reviews, due } = rig(t);
    await due();
    status.set("review-1", state);
    clock.now += 10 * MINUTE;
    await reviews.look();
    assert.deepEqual([aborted, reviews.shown(task!).lastReview!.state], [[], "running"], state);
    clock.now += 30 * MINUTE;
    await reviews.look();
    assert.deepEqual([aborted, reviews.shown(task!).lastReview!.state], [["review-1"], "failed"], state);
  }
});

test("a review a provider's limit holds is still under way, and has its half an hour once it goes on", async (t) => {
  const { tasks: [task], clock, created, status, held, turnAt, aborted, told, reviews, end, due } = rig(t);
  await due();
  const limited = async () => { held.set("review-1", clock.now + 5 * HOUR); status.set("review-1", "failed"); await reviews.turnEnded("review-1", false); };
  await limited();
  assert.equal(reviews.shown(task!).lastReview!.state, "running");
  assert.equal(reviews.running(task!), "review-1", "a closed account stops it too");
  assert.equal(reviews.asks({ sessionId: "review-1", kind: "permission", requestId: "q1" }), "done", "still nobody sits beside it");
  clock.now += 5 * HOUR;
  await reviews.look();
  assert.deepEqual(aborted, []);
  held.delete("review-1");
  status.set("review-1", "working");
  turnAt.set("review-1", clock.now);
  clock.now += 10 * MINUTE;
  await reviews.look();
  assert.deepEqual(aborted, []);
  await end("review-1");
  assert.equal(reviews.shown(task!).lastReview!.state, "done");
  assert.deepEqual([created.length, told.length], [1, 1]);

  // One that would be held for days, or whose turn never comes, makes room for another.
  for (const [until, later] of [[3 * DAY, 3 * MINUTE], [HOUR, 25 * HOUR]] as const) {
    const long = rig(t);
    await long.due();
    long.held.set("review-1", long.clock.now + until);
    long.status.set("review-1", "failed");
    await long.reviews.turnEnded("review-1", false);
    long.clock.now += later;
    await long.reviews.look();
    assert.deepEqual([long.aborted, long.reviews.shown(long.tasks[0]!).lastReview!.state], [["review-1"], "failed"]);
  }
});

test("one that was cut and went on by itself still tells what it proposes", async (t) => {
  const { tasks: [task], reviews, told, end, due } = rig(t);
  await due();
  await reviews.turnEnded("review-1", false);
  assert.equal(reviews.shown(task!).lastReview!.state, "failed");
  await end("review-1");
  assert.equal(reviews.shown(task!).lastReview!.state, "done");
  assert.equal(told.length, 1);
});

test("the person may talk to the reviewer: a new set of changes takes the old one's place, plain talk leaves it", async (t) => {
  const { tasks: [task], reviews, told, end, write, declined } = rig(t);
  await reviews.start(task!, "manual");
  assert.equal(reviews.asks({ sessionId: "review-1", kind: "permission", requestId: "q1" }), "done", "nobody sits beside it: refused at once");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(declined, [["review-1", { kind: "permission", requestId: "q1" }]]);
  await end("review-1");
  assert.equal(reviews.asks({ sessionId: "review-1", kind: "permission", requestId: "q2" }), false, "now the person is there and is asked");
  assert.equal(reviews.asks({ sessionId: "another-chat", kind: "permission", requestId: "q3" }), false);

  write("review-1", "user/message", { text: "Why so rare?" });
  await end("review-1", "Because nothing came of them.");
  assert.equal(reviews.shown(task!).proposals!.length, 1);
  write("review-1", "user/message", { text: "Make it six hours." });
  await end("review-1", answer("{\"heartbeat\":{\"everyMinutes\":360},\"why\":\"As you said.\"}"));
  assert.deepEqual(reviews.shown(task!).proposals!.map(({ change }) => change), [{ kind: "beat", everyMinutes: 360, was: 180 }]);
  assert.equal(told.length, 1, "they are in the chat and need no notice");
});

test("an agent told to be silent sends no notice; a press on one opens the agent for its own person only", async (t) => {
  const quiet = rig(t, [agent({ notify: "off" })]);
  await quiet.reviews.start(quiet.tasks[0]!, "manual");
  await quiet.end("review-1");
  assert.equal(quiet.told.length, 0);
  assert.equal(quiet.reviews.shown(quiet.tasks[0]!).proposals!.length, 1);

  const { tasks: [task], reviews, told, end } = rig(t);
  await reviews.start(task!, "manual");
  await end("review-1");
  const notification = { key: told[0]!.notice.key as string };
  assert.deepEqual(reviews.pressed({ account: { userId: "olena", spaceId: "home" }, notification, actionId: "open" }), { status: "done", open: { projectId: "p", intent: "plan:watch" } });
  for (const account of [{ userId: "ivan", spaceId: "home" }, { userId: "olena", spaceId: "work" }]) {
    assert.deepEqual(reviews.pressed({ account, notification, actionId: "open" }), { status: "stale" });
  }
});

test("with the agent its reviews go: one at work is stopped, and the end of its chat stays nobody's news", async (t) => {
  const { dir, tasks, reviews, end, make, aborted } = rig(t);
  const [task] = tasks;
  const kept = join(dir, "home", "reviews", "watch.json");
  await reviews.start(task!, "manual");
  await end("review-1");
  await reviews.start(task!, "manual");
  assert.equal(existsSync(kept), true);
  tasks.length = 0;
  reviews.removed(task!);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(aborted, ["review-2"], "only the one at work");
  for (const id of ["review-1", "review-2"]) assert.equal(await reviews.turnEnded(id, false), true, id);
  assert.equal(existsSync(kept), false);
  assert.deepEqual(reviews.shown(task!), {});
  assert.deepEqual(make().shown(task!), {});
});

test("the chat of a review is no news for agents that watch chats, also when nobody knows its agent any more", async (t) => {
  const stopped: Array<(event: { sessionId: string; reason: string }) => void> = [];
  const { agents, rows } = await runHarness(t, {
    services: { "session.turn-stopped": { subscribe: (fn: (event: { sessionId: string; reason: string }) => void) => { stopped.push(fn); return { dispose() {} }; } } },
  });
  const watcher = agents.create({
    projectId: "prj", spaceId: "spc", ownerUserId: "u", title: "Watcher", prompt: "Look at what ended.", kind: "every", everyMinutes: 60, manualOnly: true,
    eventTriggers: [{ id: "chats", kind: "session", on: ["completed"], pace: { quietMs: 0, coalesce: "latest", maxPerHour: 60 } }],
  } as never);
  const ends = async (id: string, purpose?: string) => {
    rows.set(id, { id, projectId: "prj", title: "A chat", status: "idle", createdAt: 1, updatedAt: 1, ...(purpose ? { purpose } : {}) } as never);
    for (const fn of stopped) fn({ sessionId: id, reason: "completed" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await (agents as unknown as { flushEvents(): Promise<unknown> }).flushEvents();
    await new Promise((resolve) => setTimeout(resolve, 20));
    return agents.runsOf(watcher.id).length;
  };
  assert.equal(await ends("old-review", "agents.review"), 0);
  assert.equal(await ends("another-chat"), 1, "any other chat wakes it");
});

test("the page's routes: a review by hand, its changes, an answer, and nothing for anybody else", async (t) => {
  const stopped: Array<(event: { sessionId: string; reason: string }) => void> = [];
  const { agents, rows, settled, call, pkg, sent, created, append } = await runHarness(t, {
    services: { "session.turn-stopped": { subscribe: (fn: (event: { sessionId: string; reason: string }) => void) => { stopped.push(fn); return { dispose() {} }; } } },
    sessions: { autoAcceptSet: async () => undefined },
  });
  const made = agents.create({
    projectId: "prj", spaceId: "spc", ownerUserId: "u", title: "Release watch", prompt: "Watch.", kind: "every", everyMinutes: 60, manualOnly: true,
    target: { mode: "dedicated-session" }, heartbeat: { everyMinutes: 180, timeZone: "UTC" },
  } as never);
  const path = `/api/schedule/${made.id}`;
  assert.equal((await call(`${path}/review`, "POST")).status, 409, "it did nothing yet");
  await agents.runNow(made.id);
  await settled(made.id);
  const runs = agents.runsOf(made.id).length;
  const begun = await call(`${path}/review`, "POST");
  assert.equal(begun.status, 200, JSON.stringify(begun.payload));
  const sessionId = `ses${created.length}`;
  assert.equal(rows.get(sessionId)!.purpose, "agents.review");
  assert.match(sent.at(-1)!.text, /You review a week of work/);
  append(sessionId, "assistant/message", { text: answer(RARER) });
  for (const fn of stopped) fn({ sessionId, reason: "completed" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const task = ((await call("/api/schedule", "GET")).payload.tasks as Array<{ id: string; proposals?: Array<{ id: string }>; lastReview?: { state: string } }>).find(({ id }) => id === made.id)!;
  assert.equal(task.lastReview!.state, "done");
  assert.equal(task.proposals!.length, 1);
  assert.equal(agents.runsOf(made.id).length, runs, "a review is no run of the agent");

  const proposal = `${path}/proposals/${task.proposals![0]!.id}`;
  const status = async (to: string, userId: string, spaceId: string, role = "member") => {
    let code = 0;
    await pkg.routes!({ path: to, method: "POST", url: new URL(`http://x${to}`), body: async () => ({ accepted: true }), json: (value: number) => { code = value; }, space: { spaceId, userId, role } } as never);
    return code;
  };
  for (const to of [proposal, `${path}/review`]) {
    assert.equal(await status(to, "someone-else", "spc"), 404, "another member does not see it");
    assert.equal(await status(to, "someone-else", "spc", "admin"), 403, "who keeps the Space sees that it is there");
  }
  assert.equal(await status(proposal, "u", "another-space"), 404);
  assert.equal((await call(proposal, "POST", { accepted: "yes" })).status, 400);
  assert.equal(agents.get(made.id)!.heartbeat!.everyMinutes, 180);

  const accepted = await call(proposal, "POST", { accepted: true });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.payload));
  assert.equal(agents.get(made.id)!.heartbeat!.everyMinutes, 480);
  assert.equal((accepted.payload as { proposals?: unknown }).proposals, undefined);
  assert.equal((await call(`${path}/proposals/none`, "POST", { accepted: true })).status, 404);
});
