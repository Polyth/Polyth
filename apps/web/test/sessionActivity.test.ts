import test from "node:test";
import assert from "node:assert/strict";
import {
  projectedTurn,
  resolveSessionActivity,
  turnBeforeWindow,
  type SessionActivitySession,
  type SessionActivityTurn,
} from "../src/sessionActivity.ts";
import { buildModel } from "../src/reduce.ts";
import type { JsonObject, SessionEvent } from "@polyth/contracts";

const oldModel = { providerID: "openai", modelID: "old" };
const newModel = { providerID: "anthropic", modelID: "new" };

function session(overrides: Partial<SessionActivitySession> = {}): SessionActivitySession {
  return { status: "idle", ...overrides };
}

function turn(overrides: Partial<SessionActivityTurn> = {}): SessionActivityTurn {
  return { status: "stopped", ...overrides };
}

const leg = (id: string, harnessId: string) => ({
  id,
  harnessId,
  nativeSessionId: `${id}-native`,
  startedAt: 1,
  canonicalThroughSeq: 0,
  bootstrap: "empty" as const,
});

test("harness epoch handoff fences the old turn and keeps the target startup dock", () => {
  const activity = resolveSessionActivity(
    session({
      status: "epoch-pending",
      resolvedHarnessId: "anthropic",
      runtimeLeg: leg("leg-new", "anthropic"),
      harnessTransition: {
        id: "switch-1",
        selection: { mode: "pinned", harnessId: "anthropic" },
        targetHarnessId: "anthropic",
        timing: "stop-now",
        phase: "requested",
      },
      model: oldModel,
    }),
    turn({
      status: "working",
      model: oldModel,
      harnessId: "openai",
      runtimeLegId: "leg-old",
    }),
    [{ model: newModel, harness: { mode: "pinned", harnessId: "anthropic" }, delivery: "interrupt" }],
  );

  assert.equal(activity.working, false);
  assert.equal(activity.awaitingTurn, true);
  assert.deepEqual(activity.model, newModel);
  assert.equal(activity.harnessId, "anthropic");
});

test("a target projection replaces a stale old-runtime turn in the live dock", () => {
  const activity = resolveSessionActivity(
    session({
      status: "working",
      resolvedHarnessId: "anthropic",
      runtimeLeg: leg("leg-new", "anthropic"),
      model: newModel,
    }),
    turn({ status: "working", model: oldModel, harnessId: "openai", runtimeLegId: "leg-old" }),
    [],
  );

  assert.equal(activity.working, true);
  assert.deepEqual(activity.model, newModel);
  assert.equal(activity.harnessId, "anthropic");
});

test("Auto turn activity never falls back to the previous projection model", () => {
  const activity = resolveSessionActivity(
    session({
      status: "working",
      resolvedHarnessId: "openai",
      runtimeLeg: leg("leg-openai", "openai"),
      model: oldModel,
    }),
    turn({ status: "working", harnessId: "openai", runtimeLegId: "leg-openai" }),
    [],
  );

  assert.equal(activity.working, true);
  assert.equal(activity.model, undefined);
  assert.equal(activity.harnessId, "openai");
});

test("after-turn switches keep the currently running harness until it finishes", () => {
  const activity = resolveSessionActivity(
    session({
      status: "working",
      resolvedHarnessId: "openai",
      runtimeLeg: leg("leg-openai", "openai"),
      harnessTransition: {
        id: "switch-2",
        selection: { mode: "pinned", harnessId: "anthropic" },
        targetHarnessId: "anthropic",
        timing: "after-turn",
        phase: "requested",
      },
      model: oldModel,
    }),
    turn({ status: "working", model: oldModel, harnessId: "openai", runtimeLegId: "leg-openai" }),
    [],
  );

  assert.equal(activity.working, true);
  assert.deepEqual(activity.model, oldModel);
  assert.equal(activity.harnessId, "openai");
});

test("an admitted prompt keeps the startup dock until its turn starts or ends", async () => {
  const { admittedPromptAwaitingTurn } = await import("../src/sessionActivity.ts");
  const prompt = { kind: "user", time: 100 };
  // The echo retired on user/message; the cold runtime has not started yet.
  const waiting = admittedPromptAwaitingTurn(prompt, { startedAt: 10, stoppedAt: 50 }, "idle");
  assert.equal(waiting, true);
  const activity = resolveSessionActivity(session(), turn(), [], waiting);
  assert.equal(activity.awaitingTurn, true, "the dock stays, with no local echo left");
  assert.equal(activity.working, false);
  assert.equal(admittedPromptAwaitingTurn(prompt, undefined, "reconciling"), true, "a new chat's first prompt");
  // The turn started, or ended (a failure before work), or the chat cannot run one.
  assert.equal(admittedPromptAwaitingTurn(prompt, { startedAt: 100 }, "idle"), false);
  assert.equal(admittedPromptAwaitingTurn(prompt, { stoppedAt: 120 }, "idle"), false);
  for (const status of ["failed", "unknown", "epoch-pending", "archived", "waiting"] as const) {
    assert.equal(admittedPromptAwaitingTurn(prompt, undefined, status), false, status);
  }
  // The newest exchange is the answer: nothing is owed.
  assert.equal(admittedPromptAwaitingTurn({ kind: "assistant", time: 200 }, undefined, "idle"), false);
  assert.equal(resolveSessionActivity(session(), turn(), [], false).awaitingTurn, false);
});

test("the startup dock names the stage a waiting prompt is in", async () => {
  const { startupStageOf } = await import("../src/sessionActivity.ts");
  const transition = {
    id: "switch-1",
    selection: { mode: "pinned" as const, harnessId: "anthropic" },
    targetHarnessId: "anthropic",
    timing: "after-turn" as const,
    phase: "requested" as const,
  };
  const stage = (input: Partial<Parameters<typeof startupStageOf>[0]>) =>
    startupStageOf({ spawning: false, session: session(), pendingSend: false, rewindPending: false, ...input });
  assert.equal(stage({ spawning: true, session: session({ harnessTransition: transition }) }), "spawning");
  // The send after a rewind replaces the native process before it is admitted.
  assert.equal(stage({ session: session({ harnessTransition: transition }), pendingSend: true, rewindPending: true }), "rewinding");
  assert.equal(stage({ session: session({ harnessTransition: transition }), pendingSend: true }), "restarting");
  assert.equal(stage({ session: session({ status: "epoch-pending" }) }), "restarting");
  // A prepared rewind left nothing to replace: the prompt is only being admitted.
  assert.equal(stage({ pendingSend: true, rewindPending: true }), "preparing");
  assert.equal(stage({}), "starting", "admitted, waiting for turn/started");
});

test("a turn older than the loaded events runs while the projection says so", () => {
  const log = (firstSeq: number, ...entries: Array<[string, JsonObject]>): SessionEvent[] =>
    entries.map(([type, data], index) => ({
      id: `e${firstSeq + index}`, sessionId: "s", seq: firstSeq + index, time: 5_000 + index, type, data, v: 1,
    }));
  const work: Array<[string, JsonObject]> = [
    ["assistant/message", { partId: "a", text: "Still at it." }],
    ["tool/call", { callId: "c", tool: "bash", input: { command: "ls" } }],
  ];
  const running = (events: SessionEvent[] | undefined, projection: Partial<SessionActivitySession>, startedAt?: number) =>
    turnBeforeWindow(buildModel(events ?? []), events, projectedTurn(session(projection)), startedAt);

  const tail = log(2_101, ...work);
  assert.deepEqual(running(tail, { status: "working" }, 1_000),
    { turnId: "", status: "working", beforeWindow: true, startedAt: 1_000 });
  assert.equal(running(tail, { status: "waiting" })?.status, "working", "a request the running turn waits on keeps it open");
  assert.equal(running(undefined, { status: "working" })?.status, "working", "nothing is loaded yet to say otherwise");

  for (const status of ["idle", "failed", "reconciling", "unknown", "epoch-pending"] as const) {
    assert.equal(running(tail, { status }), undefined, `${status} runs nothing`);
  }
  assert.equal(running(tail, {
    status: "working",
    harnessTransition: {
      id: "switch", selection: { mode: "pinned", harnessId: "anthropic" }, targetHarnessId: "anthropic",
      timing: "stop-now", phase: "released",
      released: { authorityId: "a", generation: 1, backendSessionId: "b" },
    },
  }), undefined, "a released runtime runs nothing");

  // The log outranks a projection that lags it.
  assert.equal(running(log(2_101, ...work, ["turn/stopped", { turnId: "t", reason: "completed" }]), { status: "working" }), undefined);
  assert.equal(running(log(1, ...work), { status: "working" }), undefined, "the whole log is loaded and names no turn");
  assert.equal(running([], { status: "working" }), undefined, "an empty log is a whole one");
  // A chat waits on a subagent's request without running a turn of its own.
  assert.equal(running(log(2_101, ["subagent/snapshot", { agents: [] }]), { status: "waiting" }), undefined);
  assert.equal(running(log(2_101, ["user/message", { text: "", keepAlive: true }]), { status: "working" }), undefined,
    "a keep-alive never shows as the chat's turn");
});

test("a turn older than the loaded events is named by the projection", () => {
  const activity = resolveSessionActivity(
    session({ status: "waiting", resolvedHarnessId: "anthropic", model: newModel }),
    turn({ status: "working", beforeWindow: true }),
    [],
  );
  assert.equal(activity.working, true);
  assert.deepEqual(activity.model, newModel);
  assert.equal(activity.harnessId, "anthropic");
});
