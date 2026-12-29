import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentRuntime, CanonicalTurnRequest, ProjectService, RuntimeEvent } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createStore } from "@polyth/session";
import { createSessionService } from "../src/sessions.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const waitUntil = async (predicate: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> => {
  const started = Date.now();
  while (!(await predicate())) {
    if (Date.now() - started > timeoutMs) throw new Error("condition was not met");
    await sleep(10);
  }
};

function fixture() {
  const store = createStore(":memory:");
  const listeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  let turns = 0;
  const emit = (sessionId: string, event: RuntimeEvent) => { for (const listener of listeners) listener(sessionId, event); };
  const runtime: AgentRuntime = {
    harnessId: "fake",
    capabilities: async () => ({ streaming: true, permissions: false, questions: false, compaction: false, subagents: false }),
    commands: async () => [],
    models: async () => [],
    agents: async () => [],
    ensureSession: async ({ sessionId }) => `native-${sessionId}`,
    sessions: async () => [],
    history: async () => [],
    async startTurn(request: CanonicalTurnRequest) {
      emit(request.sessionId, { type: "turn/started", turnId: `turn-${++turns}` });
    },
    abort: async () => {},
    replyPermission: async () => {},
    replyQuestion: async () => {},
    onEvent(listener) {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    dispose: async () => {},
  };
  const projects = {
    get: async (id: string) => id === "p" ? { id: "p", name: "p", path: "/tmp", spaceId: "space", createdAt: 0 } : undefined,
    list: async () => [],
  } as unknown as ProjectService;
  const starts: string[] = [];
  const stops: string[] = [];
  const completions: string[] = [];
  const sessions = createSessionService({
    store,
    projects,
    runtimes: { forProject: async () => runtime },
    permissions: { evaluate: () => "allow" } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    queue: store,
    notify: { attention() {}, turnStarted(_sessionId, turnId) { starts.push(turnId); }, turnStopped(sessionId, reason) { stops.push(`${sessionId}:${reason}`); } },
    hooks: { onTurnCompleted(sessionId, text) { completions.push(`${sessionId}:${text}`); } },
  });
  const finish = async (sessionId: string, text: string) => {
    emit(sessionId, { type: "assistant/message", partId: `p-${turns}`, text });
    emit(sessionId, { type: "turn/stopped", turnId: `turn-${turns}`, reason: "completed" });
    await waitUntil(async () => (await store.projection(sessionId))?.status === "idle");
  };
  return { store, sessions, starts, stops, completions, finish, emit, turn: () => `turn-${turns}` };
}

const LIMIT_STOP = {
  reason: "error" as const,
  error: "You've hit your weekly limit · resets 11am (Europe/Kyiv)",
  retry: { scope: "rate" as const, provider: "anthropic", retryAfterSec: 3_600 },
};

test("a keep-alive turn is maintenance: hidden, silent and not the latest turn", async () => {
  const f = fixture();
  const session = await f.sessions.create({ projectId: "p" });
  await f.sessions.send(session.id, { text: "real work" });
  await f.finish(session.id, "done");
  await waitUntil(() => f.completions.length === 1);
  const lastTurnAt = (await f.store.projection(session.id))?.lastTurnAt;
  assert.ok(lastTurnAt);

  await sleep(5);
  await f.sessions.send(session.id, { text: "keep-alive", keepAlive: true });
  await f.finish(session.id, "OK");
  await sleep(30);
  const message = (await f.store.events(session.id)).findLast((event) => event.type === "user/message");
  assert.equal((message?.data as { keepAlive?: unknown }).keepAlive, true);
  assert.equal((message?.data as { hiddenUserMessage?: unknown }).hiddenUserMessage, true);
  assert.deepEqual(f.stops, [`${session.id}:completed`], "no notification for the keep-alive");
  assert.deepEqual(f.completions, [`${session.id}:done`], "no completion hooks for the keep-alive");
  assert.equal((await f.store.projection(session.id))?.lastTurnAt, lastTurnAt);

  // The next real turn notifies again.
  await f.sessions.send(session.id, { text: "more work" });
  await f.finish(session.id, "more");
  await waitUntil(() => f.completions.length === 2);
  assert.equal(f.stops.length, 2);
  assert.deepEqual(f.starts, ["turn-1", "turn-3"], "packages hear of every turn's start but the keep-alive's");
  await f.store.close();
});

test("a keep-alive that meets a provider limit plans no resend and leaves the finished chat idle", async () => {
  const f = fixture();
  const session = await f.sessions.create({ projectId: "p" });
  await f.sessions.send(session.id, { text: "real work" });
  await f.finish(session.id, "done");
  await waitUntil(() => f.completions.length === 1);
  await sleep(5);

  await f.sessions.send(session.id, { text: "keep-alive", keepAlive: true });
  await waitUntil(async () => (await f.store.projection(session.id))?.status === "working");
  f.emit(session.id, { type: "turn/stopped", turnId: f.turn(), ...LIMIT_STOP });
  await waitUntil(async () => (await f.store.events(session.id)).at(-1)?.type !== "turn/started");
  await sleep(30);

  const projection = await f.store.projection(session.id);
  assert.equal(projection?.status, "idle", "the keep-alive's limit is not the chat's failure");
  assert.equal(projection?.resume, undefined, "no resend of the keep-alive is planned");
  const stop = (await f.store.events(session.id)).findLast((event) => event.type === "turn/stopped");
  assert.equal((stop?.data as { reason?: unknown }).reason, "error");
  assert.equal((stop?.data as { retry?: unknown }).retry, undefined);
  assert.deepEqual(f.stops, [`${session.id}:completed`], "no notification for the keep-alive");
  await f.store.close();
});

test("a keep-alive is refused while a limit resend is pending", async () => {
  const f = fixture();
  const session = await f.sessions.create({ projectId: "p" });
  await f.sessions.send(session.id, { text: "real work" });
  await waitUntil(async () => (await f.store.projection(session.id))?.status === "working");
  // Answered, then cut by the limit: idle, with the resend still planned.
  f.emit(session.id, { type: "assistant/message", partId: "p-1", text: "halfway" });
  f.emit(session.id, { type: "turn/stopped", turnId: f.turn(), ...LIMIT_STOP });
  await waitUntil(async () => (await f.store.projection(session.id))?.resume !== undefined);
  assert.equal((await f.store.projection(session.id))?.status, "idle");

  await assert.rejects(f.sessions.send(session.id, { text: "keep-alive", keepAlive: true }), { code: "conflict" });
  assert.ok((await f.store.projection(session.id))?.resume, "the planned resend survives");
  assert.equal((await f.store.events(session.id)).filter((event) => event.type === "user/message").length, 1);
  await f.store.close();
});

test("a chat merged back after its last turn takes no keep-alive until a person writes again", async () => {
  const f = fixture();
  const session = await f.sessions.create({ projectId: "p" });
  await f.sessions.send(session.id, { text: "real work" });
  await f.finish(session.id, "done");
  await waitUntil(() => f.completions.length === 1);
  const done = (await f.store.projection(session.id))!;
  assert.ok(done.lastTurnAt);
  // De-isolated with a merge: the chat's work is finished.
  await f.store.upsertProjection({ ...done, isolationMerge: { targetBranch: "main", commit: "abc", at: done.lastTurnAt + 1 } });

  await assert.rejects(f.sessions.send(session.id, { text: "keep-alive", keepAlive: true }), { code: "conflict" });
  const userMessages = async () => (await f.store.events(session.id)).filter((event) => event.type === "user/message").length;
  assert.equal(await userMessages(), 1);
  assert.equal((await f.store.projection(session.id))?.status, "idle");

  // The person continues the chat: their turn opens it again.
  await sleep(5);
  await f.sessions.send(session.id, { text: "one more thing" });
  await f.finish(session.id, "more");
  await waitUntil(() => f.completions.length === 2);
  await f.sessions.send(session.id, { text: "keep-alive", keepAlive: true });
  await f.finish(session.id, "OK");
  assert.equal(await userMessages(), 3);
  await f.store.close();
});

test("a keep-alive is refused for a busy session instead of being queued", async () => {
  const f = fixture();
  const session = await f.sessions.create({ projectId: "p" });
  await f.sessions.send(session.id, { text: "long work" });
  await waitUntil(async () => (await f.store.projection(session.id))?.status === "working");
  await assert.rejects(f.sessions.send(session.id, { text: "keep-alive", keepAlive: true }), { code: "conflict" });
  assert.equal((await f.store.events(session.id)).filter((event) => event.type === "user/message").length, 1);
  await f.finish(session.id, "done");
  await f.store.close();
});
