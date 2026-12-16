// Archive ends a chat's claim on its runtime: a pending provider-limit resume
// is cancelled with it, and a turn that was running when the chat was archived
// releases the runtime as soon as it stops.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createStore } from "@polyth/session";
import type { AgentRuntime, Project, ProjectService, RuntimeEvent } from "@polyth/contracts";
import { createSessionService, type Broadcaster } from "../src/sessions.ts";
import type { PermissionService } from "@polyth/permissions";

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

const LIMIT = { scope: "rate" as const, provider: "anthropic", retryAfterSec: 30 };

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-archive-resume-"));
  const store = createStore(join(dir, "s.db"));
  const listeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  const emit = (sessionId: string, event: RuntimeEvent) => {
    for (const listener of listeners) listener(sessionId, event);
  };
  const calls = { turns: 0, aborts: 0, retired: [] as string[] };
  const runtime: AgentRuntime = {
    capabilities: async () => ({
      streaming: true, permissions: true, questions: true, compaction: false, subagents: false,
    }),
    models: async () => [],
    agents: async () => [],
    ensureSession: async ({ sessionId }) => `be_${sessionId}`,
    sessions: async () => [],
    history: async () => [],
    startTurn: async ({ sessionId }) => {
      emit(sessionId, { type: "turn/started", turnId: `t${++calls.turns}` });
    },
    abort: async () => { calls.aborts += 1; },
    replyPermission: async () => {},
    replyQuestion: async () => {},
    onEvent(listener) {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    dispose: async () => {},
  };
  const project: Project = { id: "p1", path: dir, name: "p", createdAt: 1 };
  const projects: ProjectService = {
    list: async () => [project],
    get: async (id) => (id === "p1" ? project : undefined),
    add: async () => project,
    create: async () => project,
    remove: async () => {},
  };
  const permissions = { evaluate: () => "ask", addRule: () => {}, rules: () => [] } as unknown as PermissionService;
  const broadcast: Broadcaster = { event: () => {}, projection: () => {} };
  const sessions = createSessionService({
    store,
    projects,
    permissions,
    broadcast,
    queue: store,
    runtimes: {
      forProject: async () => runtime,
      isSessionScoped: () => true,
      retireSession: async (sessionId) => { calls.retired.push(sessionId); },
    },
    idleSessionRuntimes: { sweepMs: 0 },
  });
  t.after(() => {
    sessions.dispose();
    store.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A chat whose turn t1 hit a provider limit and waits to resume. */
  const waiting = async (): Promise<string> => {
    const { id } = await sessions.create({ projectId: "p1", title: "T" });
    await sessions.send(id, { text: "keep going" });
    await flush();
    emit(id, { type: "turn/stopped", turnId: "t1", reason: "error", error: "429 rate limit", retry: LIMIT });
    await flush();
    assert.ok((await sessions.snapshot(id)).resume, "fixture: a resume is pending");
    return id;
  };
  /** The same chat with the resumed turn t2 now running. */
  const resumed = async (): Promise<string> => {
    const id = await waiting();
    await sessions.resumeNow!(id, {});
    await flush();
    assert.equal((await sessions.snapshot(id)).status, "working", "fixture: the resumed turn runs");
    calls.retired.length = 0;
    return id;
  };
  const stop = async (id: string, extra: Partial<Extract<RuntimeEvent, { type: "turn/stopped" }>> = {}) => {
    emit(id, { type: "turn/stopped", turnId: "t2", reason: "completed", ...extra });
    await flush();
  };
  const attached = async (id: string) => (await sessions.debug!(id)).runtime.attached;
  const types = async (id: string) => (await store.events(id)).map((event) => event.type);
  return { sessions, store, emit, calls, waiting, resumed, stop, attached, types };
}

test("archiving a chat that waits out a limit cancels the pending resume", async (t) => {
  const h = harness(t);
  const id = await h.waiting();
  h.calls.retired.length = 0;

  await h.sessions.archive(id);

  assert.equal((await h.sessions.snapshot(id)).resume, undefined);
  assert.equal((await h.sessions.snapshot(id)).autoRetry, undefined);
  assert.ok((await h.types(id)).includes("turn/resume-cancelled"));
  assert.deepEqual(h.calls.retired, [id]);
});

test("a resumed turn that outlives the archive releases the runtime when it stops", async (t) => {
  const h = harness(t);
  const id = await h.resumed();

  await h.sessions.archive(id);
  assert.deepEqual(h.calls.retired, [], "the running turn keeps its runtime");
  await h.stop(id);

  assert.equal((await h.sessions.snapshot(id)).status, "archived");
  assert.deepEqual(h.calls.retired, [id]);
  assert.equal(await h.attached(id), false);
});

test("a resumed turn that hits the limit again in the archive plans no resume", async (t) => {
  const h = harness(t);
  const id = await h.resumed();

  await h.sessions.archive(id);
  await h.stop(id, { reason: "error", error: "429 rate limit", retry: LIMIT });

  const snapshot = await h.sessions.snapshot(id);
  assert.equal(snapshot.status, "archived");
  assert.equal(snapshot.resume, undefined);
  assert.equal(snapshot.autoRetry, undefined);
  assert.deepEqual(h.calls.retired, [id]);
});

test("restoring and archiving again during the resumed turn still releases at its stop", async (t) => {
  const h = harness(t);
  const id = await h.resumed();

  await h.sessions.archive(id);
  await h.sessions.restore(id);
  await h.sessions.archive(id);
  await h.stop(id);

  assert.deepEqual(h.calls.retired, [id]);
  assert.equal(await h.attached(id), false);
});

test("a restored chat keeps its runtime when the resumed turn stops", async (t) => {
  const h = harness(t);
  const id = await h.resumed();

  await h.sessions.archive(id);
  await h.sessions.restore(id);
  await h.stop(id);

  assert.deepEqual(h.calls.retired, []);
  assert.equal(await h.attached(id), true);
});

/** A permission request that policy leaves to a person. */
const ask = (id: string) => ({
  type: "permission/requested", requestId: `r_${id}`, permission: "bash", patterns: ["rm *"],
}) as RuntimeEvent;

test("archiving a turn that waits on a person stops it and releases the runtime", async (t) => {
  const h = harness(t);
  const id = await h.resumed();
  h.emit(id, ask(id));
  await flush();

  await h.sessions.archive(id);
  await flush();

  assert.equal(h.calls.aborts, 1);
  assert.equal((await h.sessions.snapshot(id)).status, "archived");
  assert.ok((await h.types(id)).includes("turn/abort-requested"));
  assert.equal((await h.types(id)).filter((type) => type === "turn/stopped").length, 2);
  assert.deepEqual(h.calls.retired, [id]);
});

test("a request raised after the archive stops that turn and releases the runtime", async (t) => {
  const h = harness(t);
  const id = await h.resumed();
  await h.sessions.archive(id);

  h.emit(id, ask(id));
  await flush();

  assert.equal(h.calls.aborts, 1);
  assert.equal((await h.sessions.snapshot(id)).status, "archived");
  assert.deepEqual(h.calls.retired, [id]);
});
