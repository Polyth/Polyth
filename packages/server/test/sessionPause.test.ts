import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentRuntime, RuntimeEvent, SessionEvent } from "@polyth/contracts";
import { createStore } from "@polyth/session";
import type { PermissionService } from "@polyth/permissions";
import { PAUSE_CONTINUE_PROMPT, createSessionService } from "../src/sessions.ts";

import { after } from "node:test";

const tempDirs: string[] = [];
const tempDir = (prefix: string): string => {
  const dir = mkdtempSync(prefix);
  tempDirs.push(dir);
  return dir;
};
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness(t: TestContext) {
  const dir = tempDir(join(tmpdir(), "polyth-session-pause-"));
  const store = createStore(join(dir, "sessions.db"));
  const listeners = new Set<(id: string, event: RuntimeEvent) => void>();
  const emit = (id: string, event: RuntimeEvent) => {
    for (const listener of listeners) listener(id, event);
  };
  const prompts: string[] = [];
  let turns = 0;
  const runtime: AgentRuntime = {
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: false }),
    models: async () => [], agents: async () => [],
    ensureSession: async (input) => `backend-${input.sessionId}`,
    sessions: async () => [], history: async () => [],
    startTurn: async (input) => {
      prompts.push(input.text);
      emit(input.sessionId, { type: "turn/started", turnId: `turn-${++turns}` });
    },
    // The runtime never reports the stop: Stop's local fallback records it.
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    dispose: async () => {},
  };
  const project = { id: "project-pause", name: "Pause", path: dir, spaceId: "space-pause", createdAt: 1 };
  const ended: Array<{ sessionId: string; outcome: string }> = [];
  const sessions = createSessionService({
    store, queue: store,
    projects: {
      get: async (id) => id === project.id ? project : undefined,
      list: async () => [project], add: async () => project,
      create: async () => project, remove: async () => {},
    },
    permissions: { evaluate: () => "allow", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => runtime },
    notify: {
      attention() {},
      turnStopped() {},
      pauseEnded(sessionId, outcome) { ended.push({ sessionId, outcome }); },
    },
  });
  t.after(async () => {
    sessions.dispose();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { store, sessions, emit, prompts, ended, project };
}

const ofType = (events: readonly SessionEvent[], type: string) => events.filter((event) => event.type === type);

/** The runtime's events reach the service asynchronously. */
async function until(check: () => Promise<boolean>, what: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${what}`);
}

async function running(h: ReturnType<typeof harness>, text = "do the delegated work", id?: string) {
  const sessionId = id ?? (await h.sessions.create({ projectId: h.project.id, title: "child" })).id;
  await h.sessions.send(sessionId, { text });
  await until(async () => (await h.store.projection(sessionId))?.status === "working", "the turn to start");
  return sessionId;
}

test("Pause records a paused stop and Continue picks the work up on the same history", async (t) => {
  const h = harness(t);
  const id = await running(h);

  await h.sessions.pause!(id, { source: "subagent-dock" });
  const events = await h.store.events(id);
  const request = ofType(events, "turn/abort-requested").at(-1);
  assert.deepEqual(request?.data, { reason: "user", source: "subagent-dock", pause: true });
  const stop = ofType(events, "turn/stopped").at(-1);
  assert.equal(stop?.data.reason, "aborted", "old readers still read an interrupted turn");
  assert.equal(stop?.data.paused, true);
  const paused = await h.store.projection(id);
  assert.equal(paused?.status, "idle");
  assert.deepEqual(paused?.paused, { at: stop!.time, stopSeq: stop!.seq });

  // Pausing again changes nothing; a keep-alive would lift the held queue.
  await h.sessions.pause!(id);
  assert.equal(ofType(await h.store.events(id), "turn/abort-requested").length, 1);
  await assert.rejects(h.sessions.send(id, { text: "ok", keepAlive: true }), /paused session/);

  await h.sessions.continuePaused!(id);
  await until(async () => (await h.store.projection(id))?.status === "working", "the continued turn");
  const after = await h.store.events(id);
  const ended = ofType(after, "session/pause-ended");
  assert.equal(ended.length, 1);
  assert.deepEqual(ended[0]!.data, { outcome: "continued", stopSeq: stop!.seq });
  const resumed = ofType(after, "user/message").at(-1);
  assert.equal(resumed?.data.text, PAUSE_CONTINUE_PROMPT);
  assert.equal(resumed?.data.autoResume, true, "the continuation is hidden from chat bubbles");
  assert.equal(h.prompts.at(-1), PAUSE_CONTINUE_PROMPT);
  const continued = await h.store.projection(id);
  assert.equal(continued?.paused, undefined);
  assert.equal(continued?.status, "working");
  assert.deepEqual(h.ended, [{ sessionId: id, outcome: "continued" }]);

  await assert.rejects(h.sessions.continuePaused!(id), /not paused/);
});

test("Stop on a paused session ends the pause for good", async (t) => {
  const h = harness(t);
  const id = await running(h);
  await h.sessions.pause!(id);

  await h.sessions.abort(id, { source: "subagent-dock" });
  const events = await h.store.events(id);
  assert.equal(ofType(events, "turn/stopped").length, 1, "the paused stop stays the only stop");
  assert.deepEqual(ofType(events, "session/pause-ended").map((event) => event.data.outcome), ["stopped"]);
  assert.equal((await h.store.projection(id))?.paused, undefined);
  assert.deepEqual(h.ended, [{ sessionId: id, outcome: "stopped" }]);
});

test("a plain Stop after Pause wins, and nothing idle can be paused", async (t) => {
  const h = harness(t);
  const idle = await h.sessions.create({ projectId: h.project.id, title: "idle" });
  await assert.rejects(h.sessions.pause!(idle.id), /nothing is running/);

  const id = await running(h);
  await h.sessions.abort(id);
  const stop = ofType(await h.store.events(id), "turn/stopped").at(-1);
  assert.equal(stop?.data.paused, undefined);
  assert.equal((await h.store.projection(id))?.paused, undefined);
});

test("an agent chat's cancel is recorded on the stop as its own", async (t) => {
  const h = harness(t);
  const id = await running(h);
  await h.sessions.abort(id, { source: "agent", bySessionId: "delegator" });
  const stop = ofType(await h.store.events(id), "turn/stopped").at(-1);
  assert.equal(stop?.data.reason, "aborted");
  assert.equal(stop?.data.abortedBySessionId, "delegator");

  // The next turn's stop does not inherit it.
  await running(h, "again", id);
  await h.sessions.abort(id);
  assert.equal(ofType(await h.store.events(id), "turn/stopped").at(-1)?.data.abortedBySessionId, undefined);

  // Stopping a paused chat ends its pause in the caller's name.
  const paused = await running(h, "third");
  await h.sessions.pause!(paused);
  await h.sessions.abort(paused, { source: "agent", bySessionId: "delegator" });
  assert.equal(ofType(await h.store.events(paused), "session/pause-ended").at(-1)?.data.bySessionId, "delegator");
});

test("a command cut by another chat's cancel does not blame the person", async (t) => {
  const h = harness(t);
  const cut = async (options?: { source: string; bySessionId: string }) => {
    const id = await running(h);
    h.emit(id, { type: "tool/started", callId: "suite", tool: "bash", input: { command: "npm test" } });
    await until(async () => ofType(await h.store.events(id), "tool/started").length === 1, "the running command");
    await h.sessions.abort(id, options);
    return ofType(await h.store.events(id), "tool/error").at(-1)?.data.error;
  };
  assert.equal(await cut({ source: "agent", bySessionId: "delegator" }), "Command stopped by another chat.");
  assert.equal(await cut(), "Command stopped by user.");
});

test("an agent chat's interrupting send is recorded on the stop as its own", async (t) => {
  const h = harness(t);
  const id = await running(h);
  const result = await h.sessions.send(id, { text: "amended contract", delivery: "interrupt" }, { bySessionId: "delegator" });
  assert.equal(result.interrupting, true);
  const request = ofType(await h.store.events(id), "turn/abort-requested").at(-1);
  assert.deepEqual(request?.data, { reason: "interrupt", queueId: result.queueId, bySessionId: "delegator" });

  h.emit(id, { type: "turn/stopped", turnId: "turn-1", reason: "aborted" });
  await until(async () => ofType(await h.store.events(id), "turn/stopped").length === 1, "the interrupted stop");
  const stop = ofType(await h.store.events(id), "turn/stopped")[0];
  assert.equal(stop?.data.abortedBySessionId, "delegator");
  assert.equal(stop?.data.interruptQueueId, result.queueId);
  // The message it sent runs next.
  await until(async () => h.prompts.at(-1) === "amended contract", "the interrupting message to run");

  // A person's interrupt carries no agent chat.
  const other = await running(h, "second");
  const plain = await h.sessions.send(other, { text: "stop that", delivery: "interrupt" });
  h.emit(other, { type: "turn/stopped", turnId: "turn-3", reason: "aborted" });
  await until(async () => ofType(await h.store.events(other), "turn/stopped").length === 1, "the plain stop");
  const plainStop = ofType(await h.store.events(other), "turn/stopped")[0];
  assert.equal(plainStop?.data.abortedBySessionId, undefined);
  assert.equal(plainStop?.data.interruptQueueId, undefined);
  assert.ok(plain.queueId);
});

test("a person writing to a paused chat continues it", async (t) => {
  const h = harness(t);
  const id = await running(h);
  await h.sessions.pause!(id);

  await running(h, "carry on, but skip the tests", id);
  assert.deepEqual(ofType(await h.store.events(id), "session/pause-ended").map((event) => event.data.outcome), ["continued"]);
  assert.equal((await h.store.projection(id))?.paused, undefined);
  assert.equal(h.prompts.at(-1), "carry on, but skip the tests");
});

test("a paused session holds its queue until Continue, which runs ahead of it", async (t) => {
  const h = harness(t);
  const id = await running(h);
  const queued = await h.sessions.send(id, { text: "the next step" });
  assert.equal(queued.queued, true, "a message sent while it works waits in the queue");

  await h.sessions.pause!(id);
  // Like a Stop, the pause holds what was queued before it.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok((await h.store.projection(id))?.paused, "the queue does not lift the pause");
  assert.equal(ofType(await h.store.events(id), "user/message").length, 1, "the queued message waits");

  await h.sessions.continuePaused!(id);
  await until(async () => (await h.store.projection(id))?.status === "working", "the continued turn");
  assert.equal(h.prompts.at(-1), PAUSE_CONTINUE_PROMPT, "Continue picks the paused work up first");
  assert.equal((await h.store.projection(id))?.paused, undefined);
  assert.deepEqual((await h.store.queueList(id)).map((item) => item.text), ["the next step"],
    "the follow-up waits for the continued work");
  assert.deepEqual((await h.store.queueList(id)).map((item) => item.text), ["the next step"],
    "the follow-up waits for the continued work");
});

test("automatic hidden work waits behind a pause instead of continuing it", async (t) => {
  const h = harness(t);
  const id = await running(h);
  await h.sessions.pause!(id);

  // A harness's background wake or a delegated request is hidden work.
  const wake = await h.sessions.send(id, { text: "[polyth] background task finished", hiddenUserMessage: true });
  assert.equal(wake.queued, true);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok((await h.store.projection(id))?.paused, "the person's pause stands");
  assert.equal(h.prompts.length, 1, "nothing reached the runtime");

  // Stop ends the pause; the held wake is then as after any Stop.
  await h.sessions.abort(id);
  await until(async () => h.prompts.length === 2, "the held wake after Stop");
  assert.equal(h.prompts.at(-1), "[polyth] background task finished");
});
