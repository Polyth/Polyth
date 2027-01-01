// A turn that began in an agent's own session without a run (the person or
// another chat wrote straight into it, background work woke it) is a run of the
// agent: its page shows the work, what it waits for and what came of it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEvent } from "@polyth/contracts";
import {
  createScheduleService, findOutsideTurn, scanLateReport, settleScheduledRun, type ScheduleRunner, type ScheduleTaskInput,
} from "../src/index.ts";
import { waitingNeeds } from "../src/agentReport.ts";
import { agentLive } from "../widgets/agentLive.ts";

const ev = (seq: number, type: string, data: Record<string, unknown> = {}): SessionEvent =>
  ({ id: `e${seq}`, seq, type, data, sessionId: "s1", time: 1_000 + seq } as unknown as SessionEvent);

const ownRun = [
  ev(1, "schedule/run-started", { runId: "r" }),
  ev(2, "user/message", { text: "The composed wake", displayText: "" }),
  ev(3, "turn/started", { turnId: "t1" }),
  ev(4, "assistant/message", { text: "Shipped.\n\nReport: update — Shipped" }),
  ev(5, "turn/stopped", { reason: "completed" }),
];
const outside = [
  ev(6, "user/message", { text: "Renew the token", sentBySessionId: "coach" }),
  ev(7, "turn/started", { turnId: "t2" }),
];

test("a turn is outside when no run's marker stands before it", () => {
  assert.equal(findOutsideTurn([...ownRun, ...outside], { turnId: "t1" }), undefined, "the run's own turn");
  assert.deepEqual(findOutsideTurn([...ownRun, ...outside], { turnId: "t2" }), {
    startedSeq: 7, afterSeq: 5, at: 1_006, origin: "chat", text: "Renew the token", sentBySessionId: "coach",
  });
  assert.equal(findOutsideTurn([...ownRun, ...outside], { open: true })!.startedSeq, 7);
  assert.equal(findOutsideTurn([...ownRun, ...outside, ev(8, "turn/stopped")], { open: true }), undefined);
  assert.equal(findOutsideTurn([...ownRun, ...outside, ev(8, "turn/stopped")], { from: 5 })!.startedSeq, 7, "over already, still found");
});

test("who began the turn: the person, another chat or nobody", () => {
  const origin = (data: Record<string, unknown>) => findOutsideTurn([ev(6, "user/message", data), ev(7, "turn/started")], { open: true })?.origin;
  assert.equal(origin({ text: "hi" }), "person");
  assert.equal(origin({ text: "hi", sentBySessionId: "x" }), "chat");
  const woken = findOutsideTurn([ev(6, "user/message", { text: "CI has finished", hiddenUserMessage: true }), ev(7, "turn/started")], { open: true })!;
  assert.equal(woken.origin, "wake");
  assert.equal(woken.text, undefined, "the engine's words are not the person's");
  assert.equal(findOutsideTurn([ev(6, "user/message", { text: "ping" }), ev(7, "turn/started")], { open: true }, (text) => text === "ping"), undefined);
  assert.equal(findOutsideTurn([ev(7, "turn/started")], { open: true }), undefined, "a turn without a message is a compaction");
  assert.equal(origin({ text: "keep warm", hiddenUserMessage: true, keepAlive: true }), undefined, "nothing of the agent's work");
});

test("words sent while the turn before still ran do not bring in its end", () => {
  const turn = findOutsideTurn([
    ev(1, "user/message", { text: "one" }), ev(2, "turn/started"), ev(3, "user/message", { text: "two" }), ev(4, "turn/stopped", { reason: "completed" }), ev(5, "turn/started"),
  ], { from: 4 })!;
  assert.equal(turn.text, "two");
  assert.equal(turn.afterSeq, 4);
});

const waitFor = async (met: () => boolean): Promise<void> => {
  for (let tries = 0; !met(); tries += 1) {
    if (tries > 400) throw new Error("condition was not met");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A service over one session's log, followed by the real settlement. */
function rig(t: { after(fn: () => void): void }, input: Partial<ScheduleTaskInput> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-agents-outside-"));
  // `waits`: something Polyth keeps (a timer, a CI watch) will wake it.
  const session = { id: "s1", waits: false };
  const log: SessionEvent[] = [];
  const add = (type: string, data: Record<string, unknown> = {}): SessionEvent => {
    const event = { id: `e${log.length + 1}`, seq: log.length + 1, type, data, sessionId: session.id, time: Date.now() } as unknown as SessionEvent;
    log.push(event);
    return event;
  };
  const after = (sessionId: string, seq: number) => log.filter((event) => event.sessionId === sessionId && event.seq > seq);
  const runner: ScheduleRunner = {
    async run(_task, runId) {
      const marker = add("schedule/run-started", { runId });
      add("user/message", { text: "wake", displayText: "" });
      add("turn/started", { turnId: `t${marker.seq}` });
      return { sessionId: session.id, markerSeq: marker.seq, key: "k" };
    },
    settle: (_task, run, signal, onWaiting, onActivity) => settleScheduledRun(run, {
      signal, events: async (id, seq) => after(id, seq), minPollMs: 2, maxPollMs: 5,
      ...(onWaiting ? { onWaiting } : {}), ...(onActivity ? { onActivity } : {}),
    }),
    outsideTurn: async (_task, sessionId, seq, query) => findOutsideTurn(after(sessionId, seq), query),
    lateReport: async (_task, run) => scanLateReport(after(run.sessionId!, run.markerSeq!)),
    goesOn: async () => session.waits,
  };
  const notified: string[] = [];
  const clock = { ahead: 0 };
  const service = createScheduleService({
    file: join(dir, "schedule.json"), runner, now: () => Date.now() + clock.ahead, untoldCheckMs: 5,
    notify: (_task, run, reason) => notified.push(reason === "report" ? run.headline ?? "" : `${reason}: ${run.error}`),
  });
  t.after(() => { service.stop(); rmSync(dir, { recursive: true, force: true }); });
  const agent = service.create({
    projectId: "p", prompt: "x", kind: "every", everyMinutes: 60, manualOnly: true, title: "Release captain", notify: "updates",
    target: { mode: "dedicated-session" }, ...input,
  } as ScheduleTaskInput);
  const say = (turnId: string, data: Record<string, unknown>) => {
    add("user/message", data);
    add("turn/started", { turnId });
    return service.turnStarted(session.id, turnId);
  };
  const end = (text: string) => {
    add("assistant/message", { text });
    add("turn/stopped", { reason: "completed" });
  };
  const runs = () => service.runsOf(agent.id);
  const settled = () => waitFor(() => runs().every((run) => run.status !== "running"));
  /** Time passes until the agent looks at its unfinished work again. */
  const later = async (ms: number) => {
    clock.ahead += ms;
    await service.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  return { service, agent, session, add, say, end, runs, settled, notified, later };
}

test("an answer written straight into the chat takes the question off the page, with what the agent made of it", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("Two payments are due.\n\nAsks you: Create the January drafts? — Both clients | Only the first | I will do it\nReport: update — Create the January drafts?");
  await f.settled();
  const waits = () => waitingNeeds(f.service.get(f.agent.id)!, Date.now()).map(({ text }) => text);
  assert.deepEqual(waits(), ["Create the January drafts?"]);

  await f.say("t-words", { text: "Remind me about the invoices on Monday" });
  assert.deepEqual(waits(), [], "the next move is the agent's");
  f.end("I will.\n\nResolved: Create the January drafts? — both are made, I remind you on Monday\nReport: update — Monday it is");
  await f.settled();
  const [answer, asked] = f.runs();
  assert.equal(answer!.summary, "I will.");
  assert.equal(asked!.needs![0]!.done?.by, "agent");
  assert.equal(asked!.needs![0]!.done?.note, "both are made, I remind you on Monday");
  assert.deepEqual(waits(), []);
});

test("another chat's message into the session shows as work, its key request waits on the page, and it reports", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("Nightly is out.\n\nReport: update — Nightly is out");
  await f.settled();
  assert.equal(f.runs().length, 1);

  await f.say("t-out", { text: "Renew the npm token", sentBySessionId: "coach" });
  assert.equal(f.runs().length, 2);
  const live = () => agentLive(f.service.get(f.agent.id)! as unknown as Parameters<typeof agentLive>[0]);
  assert.equal(live().phase, "working");
  assert.equal(live().running!.input, "Renew the npm token");
  assert.equal(live().running!.sessionId, "s1");
  assert.match(f.service.keepChange("s1", {
    action: "set", path: "appearance/theme", value: "dark", projectId: "p", card: { area: "appearance", page: "Appearance", rows: [] },
  })!, /nobody is here/, "no person is there to press Allow");

  f.add("secret/requested", { requestId: "v1", label: "npm token", handle: "NPM_TOKEN" });
  await waitFor(() => live().phase === "needs-you");
  assert.deepEqual(live().waiting.map(({ request }) => [request.requestId, request.kind, request.title]), [["v1", "secret", "npm token"]]);

  f.add("secret/resolved", { requestId: "v1", action: "saved" });
  await waitFor(() => live().phase === "working");
  f.end("Done.\n\nNext wake: check the token again\nReport: update — Token renewed");
  await f.settled();
  const [run] = f.runs();
  assert.equal(run!.headline, "Token renewed");
  assert.equal(run!.outside, "chat");
  assert.equal(run!.key, "k", "the conversation keeps the instructions it began with");
  assert.equal(f.service.get(f.agent.id)!.nextWake, undefined, "another chat's words are not the person's wish");
  assert.deepEqual(f.notified, ["Nightly is out", "Token renewed"]);
  assert.equal(f.runs().length, 2);
});

test("a message queued behind a run is followed once that run ends, even when its turn is short", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("One.\n\nReport: update — One");
  // Its turn starts, and ends, before the run is seen to have ended.
  const told = f.say("t-next", { text: "and two?" });
  f.end("Two.\n\nReport: update — Two");
  await told;
  await waitFor(() => f.runs().length === 2);
  await f.settled();
  assert.deepEqual(f.runs().map((run) => [run.headline, run.outside, run.input]), [["Two", "person", "and two?"], ["One", undefined, undefined]]);
});

test("a run's own turn, a steered turn and a foreign session add nothing", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  await f.service.turnStarted("s1", "t1");
  await f.service.turnStarted("somewhere-else", "t1");
  assert.equal(f.runs().length, 1);
  f.end("Report: quiet");
  await f.settled();
  await f.service.turnStarted("s1", "t1");
  assert.equal(f.runs().length, 1);
});

test("background work that wakes the agent after its run is its own run, and takes over the late report", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("I will report once CI finishes.");
  await f.settled();
  assert.equal(f.runs()[0]!.lateReport, "watch");
  await f.say("t-wake", { text: "CI has finished", hiddenUserMessage: true });
  const [woken, before] = f.runs();
  assert.equal(woken!.status, "running");
  assert.equal(woken!.trigger, "event");
  assert.equal(woken!.input, undefined);
  assert.equal(before!.lateReport, undefined, "one report, not two");
  f.end("CI passed.\n\nReport: update — CI passed");
  await f.settled();
  assert.equal(f.runs()[0]!.headline, "CI passed");
});

test("what an interim message was taken to settle, the report of the work it waits for has the last word on", async (t) => {
  for (const [report, waits, note] of [
    ["It is booked.\n\nResolved: Which day? — Friday at noon\nReport: update — Booked", [], "Friday at noon"],
    ["No place is free.\n\nNot resolved: Which day?\nReport: update — No place is free", ["Which day?"], undefined],
    ["Friday is full.\n\nAsks you: Which day? — Monday | Tuesday\nReport: update — Friday is full", ["Which day?"], undefined],
  ] as const) {
    const f = rig(t);
    const waiting = () => waitingNeeds(f.service.get(f.agent.id)!, Date.now()).map(({ text }) => text);
    await f.service.runNow(f.agent.id);
    f.end("Asks you: Which day? — Monday | Friday\nReport: update — Which day?");
    await f.settled();

    f.session.waits = true;
    await f.say("t-words", { text: "The one after Thursday" });
    f.end("I am asking them, one moment.");
    await f.settled();
    assert.deepEqual(waiting(), [], "the person has answered");

    await f.say("t-wake", { text: "They have replied", hiddenUserMessage: true });
    f.session.waits = false;
    f.end(report);
    await f.settled();
    assert.deepEqual(waiting(), waits, report);
    assert.doesNotMatch(f.runs()[0]!.summary!, /resolved/i);
    assert.equal(f.runs().at(-1)!.needs![0]!.done?.note, note);
  }
});

test("a turn already open when the agents start is followed", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("Report: quiet");
  await f.settled();
  f.add("user/message", { text: "hello?" });
  f.add("turn/started", { turnId: "t-open" });
  f.service.start();
  await waitFor(() => f.runs()[0]!.input === "hello?");
  assert.equal(f.runs()[0]!.status, "running");
  await f.service.turnStarted("s1", "t-open");
  assert.equal(f.runs().length, 2, "never twice");
});

test("a chat an agent only posts into stays the person's", async (t) => {
  const f = rig(t, { target: { mode: "existing-session" }, sessionId: "s1" });
  await f.service.runNow(f.agent.id);
  f.end("Report: quiet");
  await f.settled();
  await f.say("t-own", { text: "my own chat" });
  assert.equal(f.runs().length, 1);
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const wake = (text: string) => ({ text, hiddenUserMessage: true });

test("a run that only stopped to wait tells nobody; the run its wait wakes tells once", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("The build has started. I will report once CI finishes.");
  await f.settled();
  await f.later(10 * MINUTE);
  assert.deepEqual(f.notified, [], "nothing is finished yet");

  await f.say("t-wake", wake("CI has finished"));
  f.end("CI is green, now the packages build.");
  await f.settled();
  await f.later(10 * MINUTE);
  assert.deepEqual(f.notified, [], "it waits for the next thing");

  await f.say("t-wake2", wake("The packages are built"));
  f.session.waits = false;
  f.end("Released.\n\nReport: update — 1.4 is out");
  await f.settled();
  await f.later(10 * MINUTE);
  assert.deepEqual(f.notified, ["1.4 is out"]);
  assert.equal(f.runs().length, 3);
  assert.ok(f.runs().every((run) => run.untold === undefined), "nothing is left to tell");
});

test("a run without a Report line and with nothing ahead is told at once, once", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("The disk is almost full.");
  await waitFor(() => f.notified.length > 0);
  await f.later(2 * MINUTE);
  assert.deepEqual(f.notified, ["The disk is almost full."]);
});

test("a run that waits but asks the person something is told at once", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("CI is running.\nAsks you: Keep the old key? — Yes | No");
  await f.settled();
  assert.deepEqual(f.notified, ["CI is running."]);
});

test("a wait that ends without waking the agent leaves its last words to tell", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("Pushed. I will report once CI finishes.");
  await f.settled();
  await f.later(2 * MINUTE);
  assert.deepEqual(f.notified, []);
  f.session.waits = false;
  await f.later(2 * MINUTE);
  assert.deepEqual(f.notified, ["Pushed. I will report once CI finishes."]);
  await f.later(2 * MINUTE);
  assert.equal(f.notified.length, 1);
});

test("work that goes on for hours without a report is told now and then", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("Checking every hour.");
  await f.settled();
  for (let hour = 1; hour <= 7; hour += 1) {
    await f.later(HOUR);
    await f.say(`t-${hour}`, wake("The timer elapsed"));
    f.end(`Hour ${hour}: no change.`);
    await f.settled();
    await f.later(MINUTE);
  }
  assert.deepEqual(f.notified, ["Hour 5: no change."]);
});

test("a person who writes into a chat that waits is not told what it said before", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("I will report once CI finishes.");
  await f.settled();
  await f.say("t-person", { text: "How long will it take?" });
  f.end("About ten minutes.\n\nReport: quiet");
  await f.settled();
  await f.later(10 * MINUTE);
  assert.deepEqual(f.notified, []);
});

test("work that breaks down after a wait is told: nothing else would say that it ended", async (t) => {
  const f = rig(t);
  f.session.waits = true;
  await f.service.runNow(f.agent.id);
  f.end("I will report once CI finishes.");
  await f.settled();
  await f.say("t-wake", wake("CI has finished"));
  f.add("turn/stopped", { reason: "error", error: "connection lost" });
  await f.settled();
  assert.deepEqual(f.notified, ["failed: connection lost"]);
});

test("a conversation whose runs left the agent's document is still the agent's", async (t) => {
  const f = rig(t);
  await f.service.runNow(f.agent.id);
  f.end("Report: quiet");
  await f.settled();
  // Newer conversations push its run out of the document into the archive.
  f.session.id = "s2";
  for (let run = 0; run < 51; run += 1) {
    await f.service.runNow(f.agent.id);
    f.end("Report: quiet");
    await f.settled();
  }
  assert.ok(f.service.get(f.agent.id)!.history!.every((run) => run.sessionId === "s2"));
  assert.equal(f.service.agentForSession("s1")?.agentId, f.agent.id);
  assert.equal(f.service.agentForSession("someone-elses"), undefined);

  f.session.id = "s1";
  await f.say("t-old", wake("The timer elapsed"));
  const [run] = f.runs();
  assert.equal(run!.sessionId, "s1");
  assert.equal(run!.outside, "wake");
  assert.equal(run!.key, "k", "with the instructions that conversation began with");
  f.end("Found it.\n\nReport: update — The release is out");
  await f.settled();
  assert.deepEqual(f.notified, ["The release is out"]);
});
