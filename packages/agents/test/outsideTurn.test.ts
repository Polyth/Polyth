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
  createScheduleService, findOutsideTurn, settleScheduledRun, type ScheduleRunner, type ScheduleTaskInput,
} from "../src/index.ts";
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
  const log: SessionEvent[] = [];
  const add = (type: string, data: Record<string, unknown> = {}): SessionEvent => {
    const event = { id: `e${log.length + 1}`, seq: log.length + 1, type, data, sessionId: "s1", time: Date.now() } as unknown as SessionEvent;
    log.push(event);
    return event;
  };
  const after = (seq: number) => log.filter((event) => event.seq > seq);
  const runner: ScheduleRunner = {
    async run(_task, runId) {
      const marker = add("schedule/run-started", { runId });
      add("user/message", { text: "wake", displayText: "" });
      add("turn/started", { turnId: `t${marker.seq}` });
      return { sessionId: "s1", markerSeq: marker.seq, key: "k" };
    },
    settle: (_task, run, signal, onWaiting, onActivity) => settleScheduledRun(run, {
      signal, events: async (_id, seq) => after(seq), minPollMs: 2, maxPollMs: 5,
      ...(onWaiting ? { onWaiting } : {}), ...(onActivity ? { onActivity } : {}),
    }),
    outsideTurn: async (_task, _sessionId, seq, query) => findOutsideTurn(after(seq), query),
    lateReport: async () => ({ closed: false }),
  };
  const notified: string[] = [];
  const service = createScheduleService({ file: join(dir, "schedule.json"), runner, notify: (_task, run) => notified.push(run.headline ?? "") });
  t.after(() => { service.stop(); rmSync(dir, { recursive: true, force: true }); });
  const agent = service.create({
    projectId: "p", prompt: "x", kind: "every", everyMinutes: 60, manualOnly: true, title: "Release captain", notify: "updates",
    target: { mode: "dedicated-session" }, ...input,
  } as ScheduleTaskInput);
  const say = (turnId: string, data: Record<string, unknown>) => {
    add("user/message", data);
    add("turn/started", { turnId });
    return service.turnStarted("s1", turnId);
  };
  const end = (text: string) => {
    add("assistant/message", { text });
    add("turn/stopped", { reason: "completed" });
  };
  const runs = () => service.runsOf(agent.id);
  const settled = () => waitFor(() => runs().every((run) => run.status !== "running"));
  return { service, agent, add, say, end, runs, settled, notified };
}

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
