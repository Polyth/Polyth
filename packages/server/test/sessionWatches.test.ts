import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type {
  AgentRuntime,
  ProjectService,
  RuntimeEvent,
  SessionProjection,
  SessionService,
  SpaceContext,
  UserTurnInput,
} from "@polyth/contracts";
import { createStore } from "@polyth/session";
import type { PermissionService } from "@polyth/permissions";
import { createSessionWatchCoordinator } from "../src/sessionWatches.ts";
import { createSessionService, runArchivesTogether, runAsArchiveCleanup, runWithSessionArchiveActor } from "../src/sessions.ts";

const space: SpaceContext = {
  spaceId: "space-watch",
  spaceSlug: "space-watch",
  userId: "user-watch",
  role: "owner",
  deployment: "local-trusted",
  storageDir: "/tmp/space-watch",
};

const projection = (id: string): SessionProjection => ({
  id,
  projectId: "project-watch",
  spaceId: space.spaceId,
  title: id,
  status: "idle",
  createdAt: 1,
  updatedAt: 1,
});

function harness(options: { nextTurnWithinMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-session-watch-"));
  const dbPath = join(dir, "sessions.db");
  const store = createStore(dbPath);
  const sends: Array<{ sessionId: string; input: UserTurnInput }> = [];
  const sessions = {
    async send(sessionId: string, input: UserTurnInput) {
      sends.push({ sessionId, input });
      return { turnId: `turn-${sessionId}-${sends.length}` };
    },
  } as unknown as SessionService;
  const coordinator = createSessionWatchCoordinator({
    store,
    sessions: () => sessions,
    broadcast: { event() {} },
    ...options,
  });
  return { dir, dbPath, store, sessions, sends, coordinator };
}

async function seed(
  store: ReturnType<typeof createStore>,
  ...ids: string[]
): Promise<void> {
  for (const id of ids) await store.upsertProjection(projection(id));
}

test("v18 upgrades a v17 sessions database and reopens idempotently", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-session-watch-migration-"));
  const dbPath = join(dir, "sessions.db");
  const initial = createStore(dbPath);
  await initial.close();

  const legacy = new DatabaseSync(dbPath);
  legacy.exec("DROP TABLE session_watches");
  legacy.prepare("UPDATE schema_meta SET value = '17' WHERE key = 'version'").run();
  legacy.close();

  const upgraded = createStore(dbPath);
  await seed(upgraded, "source", "target");
  const inserted = await upgraded.createSessionWatch({
    id: "watch-upgrade",
    spaceId: space.spaceId,
    sourceSessionId: "source",
    targetSessionId: "target",
    events: ["completed"],
    delivery: "wake",
    once: false,
    cursorSeq: await upgraded.latestSeq("source"),
    createdAt: 1,
  });
  assert.equal(inserted.created, true);
  await upgraded.close();

  const reopened = createStore(dbPath);
  assert.equal((await reopened.sessionWatch("watch-upgrade"))?.sourceSessionId, "source");
  await reopened.close();
});

test("one terminal event wakes every subscribed target without polling", async () => {
  const h = harness();
  await seed(h.store, "source", "target-a", "target-b");

  await h.coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target-a",
  });
  await h.coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target-b",
  });

  await h.store.append("source", "turn/stopped", { reason: "error", turnId: "turn-source" });
  await h.coordinator.kick("source");

  assert.deepEqual(h.sends.map((send) => send.sessionId).sort(), ["target-a", "target-b"]);
  for (const send of h.sends) {
    assert.equal(send.input.delivery, "notice");
    assert.equal(send.input.hiddenUserMessage, true);
    assert.match(send.input.text, /failed/);
    assert.match(send.input.clientOperationId ?? "", /^[0-9a-f-]{36}$/);
  }
  assert.equal((await h.coordinator.list(space)).length, 0, "one-shot watches are removed after delivery");

  await h.coordinator.close();
  await h.store.close();
});

test("wake retry reuses the same operation id and deterministic payload", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-session-watch-retry-"));
  const dbPath = join(dir, "sessions.db");
  const store = createStore(dbPath);
  await seed(store, "source", "target");
  const sends: Array<{ sessionId: string; input: UserTurnInput }> = [];
  let loseResponse = true;
  const sessions = {
    async send(sessionId: string, input: UserTurnInput) {
      sends.push({ sessionId, input });
      if (loseResponse) {
        loseResponse = false;
        throw new Error("response lost after admission");
      }
      return { turnId: "wake-turn" };
    },
  } as unknown as SessionService;
  const coordinator = createSessionWatchCoordinator({
    store,
    sessions: () => sessions,
    broadcast: { event() {} },
  });
  await coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target",
    once: false,
  });
  await store.append("source", "turn/stopped", { reason: "completed" });
  await coordinator.kick("source");
  assert.equal(sends.length, 1);

  await coordinator.close();
  await store.close();
  const reopened = createStore(dbPath);
  const recovered = createSessionWatchCoordinator({
    store: reopened,
    sessions: () => sessions,
    broadcast: { event() {} },
  });
  await reopened.patchProjection?.("source", (current) => ({
    ...current,
    title: "A title that changed after the lost response",
  }));
  await recovered.recover();
  assert.equal(sends.length, 2);
  assert.equal(sends[1]!.input.clientOperationId, sends[0]!.input.clientOperationId);
  assert.equal(sends[1]!.input.text, sends[0]!.input.text);

  await recovered.close();
  await reopened.close();
});

test("restart recovery drains only matching terminal events and is idempotent", async () => {
  const h = harness();
  await seed(h.store, "source", "target");

  const watch = await h.coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target",
    events: ["error"],
    once: false,
  });
  await h.store.append("source", "turn/stopped", { reason: "completed" });
  await h.store.append("source", "turn/stopped", { reason: "error" });
  await h.coordinator.close();
  await h.store.close();

  const reopened = createStore(h.dbPath);
  const recovered = createSessionWatchCoordinator({
    store: reopened,
    sessions: () => h.sessions,
    broadcast: { event() {} },
  });
  await recovered.recover();
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0]!.input.text, /failed/);
  assert.deepEqual((await recovered.list(space)).map((item) => item.id), [watch.id]);

  await recovered.recover();
  assert.equal(h.sends.length, 1, "recovery cursor prevents duplicate wake delivery");

  await reopened.append("source", "turn/stopped", { reason: "error" });
  await recovered.kick("source");
  assert.equal(h.sends.length, 2);

  await recovered.close();
  await reopened.close();
});

test("retriable provider stops do not wake a watcher before the final outcome", async () => {
  const h = harness();
  await seed(h.store, "source", "target");

  await h.coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target",
    once: false,
  });
  await h.store.append("source", "turn/stopped", {
    reason: "error",
    retry: { scope: "rate", resumeAt: Date.now() + 1_000 },
  });
  await h.coordinator.kick("source");
  assert.equal(h.sends.length, 0);

  await h.store.append("source", "turn/stopped", { reason: "completed" });
  await h.coordinator.kick("source");
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0]!.input.text, /completed successfully/);

  await h.coordinator.close();
  await h.store.close();
});

test("watch creation closes the latestSeq-to-insert terminal race", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-session-watch-race-"));
  const dbPath = join(dir, "sessions.db");
  const store = createStore(dbPath);
  await seed(store, "source", "target");
  const sends: Array<{ sessionId: string; input: UserTurnInput }> = [];
  const sessions = {
    async send(sessionId: string, input: UserTurnInput) {
      sends.push({ sessionId, input });
      return { turnId: "wake-turn" };
    },
  } as unknown as SessionService;
  let inject = true;
  const racingStore = new Proxy(store, {
    get(target, property, receiver) {
      if (property === "latestSeq") {
        return async (sessionId: string) => {
          const seq = await store.latestSeq(sessionId);
          if (inject && sessionId === "source") {
            inject = false;
            await store.append("source", "turn/stopped", { reason: "completed" });
          }
          return seq;
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as typeof store;
  const coordinator = createSessionWatchCoordinator({
    store: racingStore,
    sessions: () => sessions,
    broadcast: { event() {} },
  });

  await coordinator.create(space, {
    sourceSessionId: "source",
    targetSessionId: "target",
  });
  assert.equal(sends.length, 1);
  assert.match(sends[0]!.input.text, /completed successfully/);

  await coordinator.close();
  await store.close();
});

test("dropping a deleted session removes incoming and outgoing watch edges", async () => {
  const h = harness();
  await seed(h.store, "a", "b", "c");

  await h.coordinator.create(space, {
    sourceSessionId: "a",
    targetSessionId: "b",
    delivery: "observe",
    once: false,
  });
  await h.coordinator.create(space, {
    sourceSessionId: "c",
    targetSessionId: "a",
    delivery: "observe",
    once: false,
  });
  await h.coordinator.create(space, {
    sourceSessionId: "b",
    targetSessionId: "c",
    delivery: "observe",
    once: false,
  });

  await h.store.deleteSession("a");
  const remaining = await h.coordinator.list(space);
  assert.deepEqual(
    remaining.map((watch) => [watch.sourceSessionId, watch.targetSessionId]),
    [["b", "c"]],
  );

  await h.coordinator.close();
  await h.store.close();
});

test("concurrent subscriptions dedupe identical edges and cannot race a wake cycle", async () => {
  const h = harness();
  await seed(h.store, "a", "b", "target");

  const duplicates = await Promise.all([
    h.coordinator.create(space, { sourceSessionId: "a", targetSessionId: "target", once: false }),
    h.coordinator.create(space, { sourceSessionId: "a", targetSessionId: "target", once: false }),
  ]);
  assert.equal(duplicates[0]!.id, duplicates[1]!.id);
  assert.equal((await h.coordinator.list(space, {
    sourceSessionId: "a",
    targetSessionId: "target",
  })).length, 1);

  const cycle = await Promise.allSettled([
    h.coordinator.create(space, { sourceSessionId: "a", targetSessionId: "b", once: false }),
    h.coordinator.create(space, { sourceSessionId: "b", targetSessionId: "a", once: false }),
  ]);
  assert.equal(cycle.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(cycle.filter((result) => result.status === "rejected").length, 1);

  await h.coordinator.close();
  await h.store.close();
});

test("wake graph rejects cycles while observe links remain safe", async () => {
  const h = harness();
  await seed(h.store, "a", "b");

  await h.coordinator.create(space, {
    sourceSessionId: "a",
    targetSessionId: "b",
    once: false,
  });
  await assert.rejects(
    () => h.coordinator.create(space, {
      sourceSessionId: "b",
      targetSessionId: "a",
      once: false,
    }),
    /create a session cycle/,
  );
  await assert.rejects(
    () => h.coordinator.create(space, {
      sourceSessionId: "a",
      targetSessionId: "a",
    }),
    /cannot watch itself/,
  );

  await h.coordinator.create(space, {
    sourceSessionId: "b",
    targetSessionId: "a",
    delivery: "observe",
    once: false,
  });
  await h.store.append("b", "turn/stopped", { reason: "aborted" });
  await h.coordinator.kick("b");
  assert.equal(h.sends.length, 0);
  assert.equal(
    (await h.store.events("a")).filter((event) => event.type === "session/watch-fired").length,
    1,
  );

  await h.coordinator.close();
  await h.store.close();
});

test("lost wake acknowledgement behind an executing operation admits one queue item", async (t) => {
  const h = harness();
  await seed(h.store, "source", "target");
  const sessions = createSessionService({
    store: h.store,
    queue: h.store,
    projects: {
      get: async () => ({ id: "project-watch", name: "Watch", path: tmpdir(), createdAt: 1 }),
    } as ProjectService,
    permissions: { evaluate: () => "ask", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => { throw new Error("a blocked wake must not launch a runtime"); } },
  });
  const operation = await h.store.prepareOperation({
    sessionId: "target",
    mutationKind: "turn-submit",
    intentEvent: { type: "user/message", data: { text: "already executing" } },
  });
  await h.store.claimOperation(operation.operation.operationId);
  let loseResponse = true;
  const coordinator = createSessionWatchCoordinator({
    store: h.store,
    sessions: () => ({
      async send(sessionId, input) {
        const result = await sessions.send(sessionId, input);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("lost response after durable queue admission");
        }
        return result;
      },
    }) as SessionService,
    broadcast: { event() {} },
  });
  t.after(async () => {
    await coordinator.close();
    await h.coordinator.close();
    sessions.dispose();
    await h.store.close();
  });
  const watch = await coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });
  await h.store.append("source", "turn/stopped", { reason: "completed" });
  await coordinator.kick("source");
  const pending = await h.store.sessionWatch(watch.id);
  assert.ok(pending?.pendingOperationId);
  await coordinator.kick("source");
  const queue = await h.store.queueList("target");
  assert.equal(queue.length, 1, "lost acknowledgement must not duplicate a hidden wake");
  assert.equal(queue[0]?.id, pending.pendingOperationId);
  assert.equal(queue[0]?.hiddenUserMessage, true);
  assert.equal(await h.store.sessionWatch(watch.id), undefined);
});

test("valid foreign-Space sessions cannot be watched, listed, removed or delivered to", async () => {
  const h = harness();
  await seed(h.store, "source", "target");
  const foreignSpace = { ...space, spaceId: "space-foreign" };
  await h.store.upsertProjection({ ...projection("foreign"), spaceId: foreignSpace.spaceId });
  for (const input of [
    { sourceSessionId: "foreign", targetSessionId: "target" },
    { sourceSessionId: "source", targetSessionId: "foreign" },
  ]) {
    await assert.rejects(() => h.coordinator.create(space, input), { code: "not-found" });
  }
  const watch = await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });
  assert.deepEqual(await h.coordinator.list(foreignSpace), []);
  assert.equal(await h.coordinator.remove(foreignSpace, watch.id), false);
  assert.equal(await h.coordinator.remove(space, watch.id, "source"), false);
  await h.store.upsertProjection({ ...projection("target"), spaceId: foreignSpace.spaceId });
  await h.store.append("source", "turn/stopped", { reason: "completed" });
  await h.coordinator.kick("source");
  assert.equal(h.sends.length, 0, "Space ownership is checked again at delivery");
  assert.equal(await h.store.sessionWatch(watch.id), undefined);
  await h.coordinator.close();
  await h.store.close();
});

test("canonical runtime completion wakes the caller through the real queue path", async (t) => {
  const h = harness();
  await seed(h.store, "target");
  const listeners = new Set<(id: string, event: RuntimeEvent) => void>();
  const emit = (id: string, event: RuntimeEvent) => {
    for (const listener of listeners) listener(id, event);
  };
  const runtime: AgentRuntime = {
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: false }),
    models: async () => [], agents: async () => [],
    ensureSession: async (input) => `backend-${input.sessionId}`,
    sessions: async () => [], history: async () => [],
    startTurn: async (input) => { emit(input.sessionId, { type: "turn/started", turnId: "source-turn" }); },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    dispose: async () => {},
  };
  let notified: Promise<void> | undefined;
  const project = { id: "project-watch", name: "Watch", path: h.dir, spaceId: space.spaceId, createdAt: 1 };
  const sessions = createSessionService({
    store: h.store, queue: h.store,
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
      turnStopped(id) { notified = coordinator.kick(id); },
    },
  });
  const coordinator = createSessionWatchCoordinator({
    store: h.store, sessions: () => sessions, broadcast: { event() {} },
  });
  t.after(async () => {
    await coordinator.close();
    await h.coordinator.close();
    sessions.dispose();
    await h.store.close();
  });
  const blocking = await h.store.prepareOperation({
    sessionId: "target", mutationKind: "turn-submit",
    intentEvent: { type: "user/message", data: { text: "caller is still executing" } },
  });
  await h.store.claimOperation(blocking.operation.operationId);
  const source = await sessions.create({ projectId: project.id, title: "source" });
  const watch = await coordinator.create(space, { sourceSessionId: source.id, targetSessionId: "target" });
  await sessions.send(source.id, { text: "finish the delegated work" });
  emit(source.id, { type: "turn/stopped", reason: "completed", turnId: "source-turn" });
  for (let attempt = 0; !notified && attempt < 100; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(notified, "canonical completion must kick the watcher without an explicit test kick");
  await notified;
  const queued = await h.store.queueList("target");
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.hiddenUserMessage, true);
  assert.match(queued[0]?.text ?? "", /completed successfully/);
  assert.equal((await h.store.sessionWatchStopsAfter(source.id, 0)).length, 1);
  assert.equal(await h.store.sessionWatch(watch.id), undefined);
});

/** Chats of one project on a scripted runtime, watched as on the server. */
function workingChats(t: TestContext, options: { nextTurnWithinMs?: number } = {}) {
  const h = harness();
  const listeners = new Set<(id: string, event: RuntimeEvent) => void>();
  const emit = (id: string, event: RuntimeEvent) => { for (const listener of listeners) listener(id, event); };
  const prompts: string[] = [];
  const runtime: AgentRuntime = {
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: false, turnNotices: true }),
    models: async () => [], agents: async () => [],
    ensureSession: async (input) => `backend-${input.sessionId}`,
    sessions: async () => [], history: async () => [],
    startTurn: async (input) => {
      prompts.push(input.text);
      emit(input.sessionId, { type: "turn/started", turnId: `turn-${prompts.length}` });
    },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    dispose: async () => {},
  };
  const project = { id: "project-watch", name: "Watch", path: h.dir, spaceId: space.spaceId, createdAt: 1 };
  const sessions = createSessionService({
    store: h.store, queue: h.store,
    projects: {
      get: async (id) => id === project.id ? project : undefined,
      list: async () => [project], add: async () => project,
      create: async () => project, remove: async () => {},
    },
    permissions: { evaluate: () => "allow", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => runtime },
    notify: { attention() {}, turnStopped(id) { void coordinator.kick(id); } },
  });
  const coordinator = createSessionWatchCoordinator({ store: h.store, sessions: () => sessions, broadcast: { event() {} }, ...options });
  t.after(async () => {
    await coordinator.close();
    await h.coordinator.close();
    sessions.dispose();
    await h.store.close();
  });
  const until = async (done: () => Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 200 && !(await done()); attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(await done());
  };
  const start = async (title: string, text: string): Promise<string> => {
    const { id } = await sessions.create({ projectId: project.id, title });
    await sessions.send(id, { text });
    return id;
  };
  const finish = (id: string): void => {
    emit(id, { type: "assistant/message", partId: "answer", text: "done" });
    emit(id, { type: "turn/stopped", reason: "completed", turnId: id });
  };
  const settled = async (id: string): Promise<void> => {
    await until(async () => (await h.store.projection(id))?.status === "idle");
    await new Promise((resolve) => setTimeout(resolve, 100));
  };
  return { store: h.store, sessions, coordinator, prompts, start, finish, settled, until };
}

test("a delegator that is working hears of its tasks in that turn, and no turn of its own follows", async (t) => {
  const { store, sessions, coordinator, prompts, start, finish, settled, until } = workingChats(t);
  const delegator = await start("delegator", "delegate four tasks and review them");
  const tasks: string[] = [];
  for (const title of ["one", "two", "three", "four"]) {
    const id = await start(title, title);
    tasks.push(id);
    await coordinator.create(space, { sourceSessionId: id, targetSessionId: delegator });
  }
  tasks.forEach(finish);
  await until(async () => (await sessions.queueList(delegator)).length === 4);

  // It has reviewed the first two itself; its next step hears of the others.
  for (const id of tasks.slice(0, 2)) await coordinator.handled(space, { sourceSessionId: id, targetSessionId: delegator });
  const joined = await sessions.takeNotices!(delegator, "harness") ?? "";
  assert.deepEqual(tasks.map((id) => joined.includes(`Session: ${id}`)), [false, false, true, true]);

  finish(delegator);
  await settled(delegator);
  assert.equal(prompts.length, 5, "one turn for the delegator and one for each task");
  assert.deepEqual(await sessions.queueList(delegator), []);
  assert.deepEqual(await store.sessionWatches(), []);
});

test("a delegator hears of a task once, after the last message it queued there", async (t) => {
  const { sessions, coordinator, prompts, start, finish, settled, until } = workingChats(t);
  const delegator = await start("delegator", "delegate a task");
  const task = await start("task", "the first part");
  await coordinator.create(space, { sourceSessionId: task, targetSessionId: delegator });
  await sessions.send(task, { text: "the second part", delivery: "queue" });
  finish(delegator);
  await settled(delegator);

  finish(task);
  await until(async () => prompts.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(prompts, ["delegate a task", "the first part", "the second part"], "the first part is not the end");
  finish(task);
  await until(async () => prompts.length === 4);
  assert.match(prompts[3]!, /^A watched Polyth session has terminated\./);
});

test("a delegator hears of a task whose next message someone took back", async (t) => {
  const { sessions, coordinator, prompts, start, finish, settled, until } = workingChats(t, { nextTurnWithinMs: 300 });
  const delegator = await start("delegator", "delegate a task");
  const task = await start("task", "the task");
  await coordinator.create(space, { sourceSessionId: task, targetSessionId: delegator });
  finish(delegator);
  await settled(delegator);
  await sessions.send(task, { text: "one more thing", delivery: "queue" });
  const [waiting] = await sessions.queueList(task);
  await sessions.queueEditStart!(task, waiting!.id);
  finish(task);
  await settled(task);
  await sessions.queueRemove(task, waiting!.id);
  await until(async () => prompts.length === 3);
  assert.match(prompts[2]!, new RegExp(`^A watched Polyth session has terminated\\.\nSession: ${task}\n`));
});

test("a delegated child's wake tells its delegator how isolated work comes back", async () => {
  const h = harness();
  await seed(h.store, "orchestrator", "observer");
  await h.store.upsertProjection({ ...projection("delegate"), parentId: "orchestrator" });
  await h.coordinator.create(space, { sourceSessionId: "delegate", targetSessionId: "orchestrator" });
  await h.coordinator.create(space, { sourceSessionId: "delegate", targetSessionId: "observer" });

  await h.store.append("delegate", "turn/stopped", { reason: "completed", turnId: "turn-delegate" });
  await h.coordinator.kick("delegate");

  const text = new Map(h.sends.map((send) => [send.sessionId, send.input.text]));
  assert.match(text.get("orchestrator") ?? "", /agent\.merge/);
  assert.doesNotMatch(text.get("observer") ?? "", /agent\.merge/, "only the delegator owns the merge");

  await h.coordinator.close();
  await h.store.close();
});

test("a pause wakes the watcher as paused and keeps even a one-shot watch armed", async () => {
  const h = harness();
  await seed(h.store, "source", "target", "completions-only");
  const watch = await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });
  // A watch for completions alone does not hear of a pause.
  await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "completions-only", events: ["completed"] });

  await h.store.append("source", "turn/stopped", { reason: "aborted", paused: true, turnId: "turn-source" });
  await h.coordinator.kick("source");
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["target"]);
  assert.match(h.sends[0]!.input.text, /paused by a person/);
  assert.match(h.sends[0]!.input.text, /Result: paused/);
  assert.ok(await h.store.sessionWatch(watch.id), "a pause is not the end: the watch stays armed");

  // Continuing is not a stop; the continued turn's end is.
  await h.store.append("source", "session/pause-ended", { outcome: "continued" });
  await h.store.append("source", "turn/stopped", { reason: "completed", turnId: "turn-source-2" });
  await h.coordinator.kick("source");
  // Watches deliver concurrently: compare what each target got.
  const later = h.sends.slice(1);
  assert.deepEqual(later.map((send) => send.sessionId).sort(), ["completions-only", "target"]);
  for (const send of later) assert.match(send.input.text, /completed successfully/);
  assert.equal(await h.store.sessionWatch(watch.id), undefined);

  await h.coordinator.close();
  await h.store.close();
});

test("a pause the person ends with Stop reaches the watcher as aborted", async () => {
  const h = harness();
  await seed(h.store, "source", "target");
  const watch = await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });

  await h.store.append("source", "turn/stopped", { reason: "aborted", paused: true, turnId: "turn-source" });
  await h.coordinator.kick("source");
  await h.store.append("source", "session/pause-ended", { outcome: "stopped" });
  await h.coordinator.kick("source");

  assert.equal(h.sends.length, 2);
  assert.match(h.sends[1]!.input.text, /Result: was aborted/);
  assert.equal(await h.store.sessionWatch(watch.id), undefined);

  await h.coordinator.close();
  await h.store.close();
});

test("a watcher that cancelled the chat itself is not woken to hear of it", async () => {
  const h = harness();
  await seed(h.store, "child", "parent", "other");
  const own = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "parent" });
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "other" });

  await h.store.append("child", "turn/stopped", { reason: "aborted", abortedBySessionId: "parent", turnId: "t1" });
  await h.coordinator.kick("child");
  // Only a watcher that did not stop it hears of the abort.
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["other"]);
  assert.match(h.sends[0]!.input.text, /Result: was aborted/);
  // The one-shot watch ended as if it had fired; the chat no longer waits on it.
  assert.equal(await h.store.sessionWatch(own.id), undefined);

  // A paused chat the watcher stops: the same.
  const again = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "parent" });
  await h.store.append("child", "turn/stopped", { reason: "aborted", paused: true, turnId: "t2" });
  await h.coordinator.kick("child");
  await h.store.append("child", "session/pause-ended", { outcome: "stopped", bySessionId: "parent" });
  await h.coordinator.kick("child");
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["other", "parent"]);
  assert.match(h.sends[1]!.input.text, /Result: paused/);
  assert.equal(await h.store.sessionWatch(again.id), undefined);

  // Another chat's cancel is news to this watcher.
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "parent" });
  await h.store.append("child", "turn/stopped", { reason: "aborted", abortedBySessionId: "other", turnId: "t3" });
  await h.coordinator.kick("child");
  assert.equal(h.sends.at(-1)!.sessionId, "parent");
  assert.match(h.sends.at(-1)!.input.text, /Result: was aborted/);

  await h.coordinator.close();
  await h.store.close();
});

test("a watcher's own interrupt does not wake it, and the watch waits for the turn it started", async () => {
  const h = harness();
  await seed(h.store, "child", "parent", "other");
  const own = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "parent" });
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "other" });

  await h.store.append("child", "turn/stopped", {
    reason: "aborted", abortedBySessionId: "parent", interruptQueueId: "q1", turnId: "t1",
  });
  await h.coordinator.kick("child");
  // Another watcher still hears of it; the interrupting one does not.
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["other"]);
  // Its one-shot watch is still armed, past that stop.
  const armed = await h.store.sessionWatch(own.id);
  assert.ok(armed);

  // The turn its message started ends: now it is woken, once.
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "t2" });
  await h.coordinator.kick("child");
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["other", "parent"]);
  assert.match(h.sends[1]!.input.text, /Result: completed successfully/);
  assert.equal(await h.store.sessionWatch(own.id), undefined);

  // Someone else's interrupt is news to it.
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "parent" });
  await h.store.append("child", "turn/stopped", {
    reason: "aborted", abortedBySessionId: "other", interruptQueueId: "q2", turnId: "t3",
  });
  await h.coordinator.kick("child");
  assert.equal(h.sends.at(-1)!.sessionId, "parent");
  assert.match(h.sends.at(-1)!.input.text, /Result: was aborted/);

  await h.coordinator.close();
  await h.store.close();
});

test("a wake into a paused session waits until its pause ends", async () => {
  const h = harness();
  await seed(h.store, "source");
  const paused = { ...projection("target"), paused: { at: 1, stopSeq: 1 } };
  await h.store.upsertProjection(paused);
  await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });

  await h.store.append("source", "turn/stopped", { reason: "completed", turnId: "turn-source" });
  await h.coordinator.kick("source");
  assert.equal(h.sends.length, 0, "the wake would continue a session a person paused");

  const { paused: _paused, ...continued } = paused;
  await h.store.upsertProjection(continued);
  await h.coordinator.kickTarget("target");
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0]!.input.text, /completed successfully/);

  await h.coordinator.close();
  await h.store.close();
});

test("a failed start wakes the watcher as a failure: no turn will ever stop", async () => {
  const h = harness();
  await seed(h.store, "source", "target");
  await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });

  await h.store.append("source", "session/start-failed", { code: "runtime-unavailable", message: "no runtime" });
  await h.coordinator.kick("source");

  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0]!.sessionId, "target");
  assert.match(h.sends[0]!.input.text, /failed/);
  await h.coordinator.close();
  await h.store.close();
});

test("a completed child that still has background work says so in the wake, frozen at the terminal event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-session-watch-bg-"));
  const dbPath = join(dir, "sessions.db");
  const store = createStore(dbPath);
  await seed(store, "busy", "quiet", "target");
  const sends: Array<{ sessionId: string; input: UserTurnInput }> = [];
  let loseResponse = true;
  const sessions = {
    async send(sessionId: string, input: UserTurnInput) {
      sends.push({ sessionId, input });
      if (loseResponse && input.text.includes("Background work")) {
        loseResponse = false;
        throw new Error("response lost after admission");
      }
      return { turnId: "wake-turn" };
    },
  } as unknown as SessionService;
  const coordinator = createSessionWatchCoordinator({ store, sessions: () => sessions, broadcast: { event() {} } });
  await coordinator.create(space, { sourceSessionId: "busy", targetSessionId: "target", once: false });
  await coordinator.create(space, { sourceSessionId: "quiet", targetSessionId: "target", once: false });

  // The producer freezes the note into the terminal fact (see sessions.ts).
  await store.append("busy", "turn/stopped", {
    reason: "completed",
    background: { count: 2, names: ["npm run build", "workflow"] },
  });
  await store.append("quiet", "turn/stopped", { reason: "completed" });
  await coordinator.kick("quiet");
  assert.doesNotMatch(sends[0]!.input.text, /Background work/);
  await coordinator.kick("busy");
  assert.match(sends[1]!.input.text, /Background work: idle, but 2 background tasks still running: npm run build, workflow/);

  // The child's later state must not leak into the retry: the text is replayed.
  await store.patchProjection?.("busy", (current) => ({ ...current, backgroundWork: { workflow: 5 } }));
  await coordinator.recover();
  assert.equal(sends.length, 3);
  assert.equal(sends[2]!.input.clientOperationId, sends[1]!.input.clientOperationId);
  assert.equal(sends[2]!.input.text, sends[1]!.input.text);

  await coordinator.close();
  await store.close();
});

test("a turn that ends with live background work is not reported as the end, and the one-shot watch stays armed", async () => {
  const h = harness();
  await seed(h.store, "target");
  await h.store.upsertProjection({ ...projection("child"), parentId: "target" });
  const watch = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });

  await h.store.append("child", "turn/stopped", {
    reason: "completed", turnId: "one", background: { count: 1, names: ["npm test"] },
  });
  await h.coordinator.kick("child");
  assert.equal(h.sends.length, 1);
  const running = h.sends[0]!.input.text;
  assert.doesNotMatch(running, /terminated|completed successfully/);
  assert.match(running, /^A watched Polyth session ended its turn, but its background work is still running\.\nSession: child\n/);
  assert.match(running, /Background work: idle, but 1 background task still running: npm test/);
  assert.match(running, /Read that session's last message now: if what you asked for is there, continue without waiting\./);
  assert.match(running, /may take another turn when the work ends, and this watch, which stays armed, then reports again\./);
  assert.match(running, /left running on purpose \(a dev server, a watcher\) gives no further report/,
    "a parent must not wait for a report that never comes");
  assert.doesNotMatch(running, /agent\.merge/, "unfinished work is not offered for merging");
  assert.ok(await h.store.sessionWatch(watch.id), "the watch stays armed");

  // A process that never ends wakes nobody again by itself.
  await h.coordinator.kick("child");
  await h.coordinator.recover();
  assert.equal(h.sends.length, 1, "each wake needs a new stop");

  const stop = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "two" });
  await h.coordinator.kick("child");
  assert.equal(h.sends.length, 2);
  assert.equal(h.sends[1]!.input.text, [
    "A watched Polyth session has terminated.",
    "Session: child",
    "Project: project-watch",
    "Result: completed successfully",
    `Terminal event seq: ${stop.seq}`,
    "",
    "Inspect that session with the Polyth session tools if its result matters, then continue your orchestration task.",
    "If you spawned it with isolation=isolated, its changes reach your checkout only through agent.merge (or agent.discard); agent.list shows what is still unmerged.",
  ].join("\n"));
  assert.equal(await h.store.sessionWatch(watch.id), undefined);

  await h.coordinator.close();
  await h.store.close();
});

test("watching a child again while its first watch is still armed gives one wake per stop", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  const first = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.append("child", "turn/stopped", {
    reason: "completed", turnId: "one", background: { count: 1, names: ["npm test"] },
  });
  await h.coordinator.kick("child");
  // watchCaller asks for the same watch; session.watch may name other events.
  const same = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  assert.equal(same.id, first.id);
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target", events: ["completed"] });
  assert.equal((await h.store.queueList("target")).length, 1);

  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "two" });
  await h.coordinator.kick("child");
  const wakes = (await h.store.queueList("target")).map((item) => item.text.split("\n")[0]);
  assert.deepEqual(wakes, [
    "A watched Polyth session ended its turn, but its background work is still running.",
    "A watched Polyth session has terminated.",
  ]);
  assert.equal((await h.coordinator.list(space)).length, 0, "both watches ended with the child");
});

test("the terminal event freezes live background work and only for a completed turn", async (t) => {
  const h = harness();
  const listeners = new Set<(id: string, event: RuntimeEvent) => void>();
  const emit = (id: string, event: RuntimeEvent) => { for (const listener of listeners) listener(id, event); };
  const runtime: AgentRuntime = {
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: false }),
    models: async () => [], agents: async () => [],
    ensureSession: async (input) => `backend-${input.sessionId}`,
    sessions: async () => [], history: async () => [],
    startTurn: async (input) => { emit(input.sessionId, { type: "turn/started", turnId: "t" }); },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent(listener) { listeners.add(listener); return { dispose: () => listeners.delete(listener) }; },
    dispose: async () => {},
  };
  const project = { id: "project-watch", name: "Watch", path: h.dir, spaceId: space.spaceId, createdAt: 1 };
  const sessions = createSessionService({
    store: h.store, queue: h.store,
    projects: {
      get: async (id) => id === project.id ? project : undefined,
      list: async () => [project], add: async () => project,
      create: async () => project, remove: async () => {},
    },
    permissions: { evaluate: () => "allow", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => runtime },
  });
  t.after(async () => { sessions.dispose(); await h.coordinator.close(); await h.store.close(); });
  const child = await sessions.create({ projectId: project.id, title: "child" });
  await sessions.send(child.id, { text: "work" });
  await h.store.patchProjection?.(child.id, (current) => ({ ...current, backgroundWork: { workflow: 2 } }));
  emit(child.id, { type: "turn/stopped", reason: "completed", turnId: "t" });
  for (let attempt = 0; attempt < 100 && !(await h.store.sessionWatchStopsAfter(child.id, 0)).length; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const [stop] = await h.store.sessionWatchStopsAfter(child.id, 0);
  assert.deepEqual(stop?.data.background, { count: 2, names: ["workflow ×2"] });

  await sessions.send(child.id, { text: "again" });
  emit(child.id, { type: "turn/stopped", reason: "aborted", turnId: "t" });
  for (let attempt = 0; attempt < 100 && (await h.store.sessionWatchStopsAfter(child.id, 0)).length < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const stops = await h.store.sessionWatchStopsAfter(child.id, 0);
  assert.equal(stops[1]?.data.background, undefined);
});

function waitsRig(t: { after(fn: () => Promise<void> | void): void }) {
  const h = harness();
  const published: SessionProjection[] = [];
  const real = createSessionService({
    store: h.store,
    queue: h.store,
    projects: {
      get: async () => ({ id: "project-watch", name: "Watch", path: tmpdir(), createdAt: 1 }),
    } as ProjectService,
    permissions: { evaluate: () => "ask", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection(p) { published.push(p); } },
    runtimes: { forProject: async () => { throw new Error("showing a wait must not launch a runtime"); } },
  });
  const coordinator = createSessionWatchCoordinator({
    store: h.store,
    sessions: () => ({
      recordWait: real.recordWait,
      async send(sessionId: string, input: UserTurnInput) {
        h.sends.push({ sessionId, input });
        return { turnId: `turn-${sessionId}-${h.sends.length}` };
      },
    }) as unknown as SessionService,
    broadcast: { event() {} },
  });
  t.after(async () => {
    await coordinator.close();
    await h.coordinator.close();
    real.dispose();
    await h.store.close();
  });
  return { ...h, coordinator, published };
}

test("the chat a wake watch will wake lists it until it fires or is removed", async (t) => {
  const h = waitsRig(t);
  await seed(h.store, "source", "target", "observed");
  const watch = await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target" });
  // An observe link wakes nothing, so it is not a wait.
  await h.coordinator.create(space, { sourceSessionId: "observed", targetSessionId: "target", delivery: "observe" });
  const armed = (await h.store.projection("target"))?.waits;
  assert.deepEqual(armed?.map((wait) => [wait.id, wait.kind, wait.sourceSessionId, wait.sourceProjectId, wait.label]),
    [[watch.id, "session", "source", "project-watch", undefined]]);
  assert.ok(h.published.some((p) => p.id === "target" && p.waits?.length === 1), "the navigator hears of it");
  const armedEvent = (await h.store.events("target")).find((event) => event.type === "session/wait-armed");
  assert.equal(armedEvent?.ignorable, true);
  assert.equal(armedEvent?.data.id, watch.id);

  await h.store.append("source", "turn/stopped", { reason: "completed" });
  await h.coordinator.kick("source");
  assert.equal(h.sends.length, 1);
  assert.equal((await h.store.projection("target"))?.waits, undefined, "a fired one-shot watch is no longer listed");
  assert.ok((await h.store.events("target")).some((event) => event.type === "session/wait-ended" && event.data.id === watch.id));

  const repeating = await h.coordinator.create(space, { sourceSessionId: "source", targetSessionId: "target", once: false });
  assert.equal((await h.store.projection("target"))?.waits?.length, 1);
  assert.equal(await h.coordinator.remove(space, repeating.id), true);
  assert.equal((await h.store.projection("target"))?.waits, undefined, "an unwatched watch is no longer listed");
});

test("boot recovery lists a watch armed before chats listed waits, and a later change clears a stale one", async (t) => {
  const h = waitsRig(t);
  await seed(h.store, "source", "target", "other");
  await h.store.createSessionWatch({
    id: "watch-legacy",
    spaceId: space.spaceId,
    sourceSessionId: "source",
    targetSessionId: "target",
    events: ["completed", "error", "aborted"],
    delivery: "wake",
    once: true,
    cursorSeq: await h.store.latestSeq("source"),
    createdAt: 5,
  });
  await h.coordinator.recover();
  assert.deepEqual((await h.store.projection("target"))?.waits?.map((wait) => [wait.id, wait.since]), [["watch-legacy", 5]]);
  await h.coordinator.recover();
  assert.equal((await h.store.events("target")).filter((event) => event.type === "session/wait-armed").length, 1, "recovery is idempotent");

  // Deleted behind the coordinator's back: the target's next change clears it.
  await h.store.deleteSessionWatch("watch-legacy");
  const next = await h.coordinator.create(space, { sourceSessionId: "other", targetSessionId: "target" });
  assert.deepEqual((await h.store.projection("target"))?.waits?.map((wait) => wait.id), [next.id]);
});

// A wake queued behind the target's running turn, as delivered in production:
// the target holds a claimed turn operation, so the real send path queues it.
function busyTargetHarness(loseFirstResponse = false) {
  const h = harness();
  const sessions = createSessionService({
    store: h.store,
    queue: h.store,
    projects: {
      get: async () => ({ id: "project-watch", name: "Watch", path: tmpdir(), createdAt: 1 }),
    } as ProjectService,
    permissions: { evaluate: () => "ask", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => { throw new Error("a queued wake must not launch a runtime"); } },
  });
  let loseResponse = loseFirstResponse;
  const coordinator = createSessionWatchCoordinator({
    store: h.store,
    sessions: () => ({
      queueList: (sessionId: string) => sessions.queueList(sessionId),
      queueRemove: (sessionId: string, queueId: string) => sessions.queueRemove(sessionId, queueId),
      async send(sessionId: string, input: UserTurnInput) {
        const result = await sessions.send(sessionId, input);
        if (loseResponse) {
          loseResponse = false;
          throw new Error("lost response after durable queue admission");
        }
        return result;
      },
    }) as unknown as SessionService,
    broadcast: { event() {} },
  });
  const occupy = async (sessionId: string): Promise<void> => {
    const operation = await h.store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "the target's own turn is running" } },
    });
    await h.store.claimOperation(operation.operation.operationId);
  };
  const dispose = async (): Promise<void> => {
    await coordinator.close();
    await h.coordinator.close();
    sessions.dispose();
    await h.store.close();
  };
  return { ...h, coordinator, occupy, dispose };
}

test("a completion wake the busy target already read is withdrawn from its queue", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "other", "failing", "target");
  await h.occupy("target");
  for (const source of ["child", "other", "failing"]) {
    await h.coordinator.create(space, { sourceSessionId: source, targetSessionId: "target" });
  }
  const stop = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "turn-child" });
  await h.store.append("other", "turn/stopped", { reason: "completed", turnId: "turn-other" });
  await h.store.append("failing", "turn/stopped", { reason: "error", turnId: "turn-failing" });
  for (const source of ["child", "other", "failing"]) await h.coordinator.kick(source);
  assert.equal((await h.store.queueList("target")).length, 3, "every wake waits behind the running turn");

  // A read that ended before the stop has not seen the result.
  assert.equal(await h.coordinator.withdrawObserved(space, {
    sourceSessionId: "child", targetSessionId: "target", throughSeq: stop.seq - 1,
  }), 0);
  assert.equal((await h.store.queueList("target")).length, 3);

  assert.equal(await h.coordinator.withdrawObserved(space, {
    sourceSessionId: "child", targetSessionId: "target", throughSeq: await h.store.latestSeq("child"),
  }), 1);
  const left = await h.store.queueList("target");
  assert.deepEqual(left.map((item) => item.text.split("\n")[1]).sort(), ["Session: failing", "Session: other"],
    "only the read source's completion wake is withdrawn");
  assert.ok((await h.store.events("target")).some((event) => event.type === "queue/removed"));

  // A failure is news its messages need not show: that wake stays.
  assert.equal(await h.coordinator.withdrawObserved(space, {
    sourceSessionId: "failing", targetSessionId: "target", throughSeq: await h.store.latestSeq("failing"),
  }), 0);
  assert.equal((await h.store.queueList("target")).length, 2);
});

test("a completion wake that reports live background work is not withdrawn by a read", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.append("child", "turn/stopped", {
    reason: "completed",
    turnId: "turn-child",
    background: { count: 1, names: ["npm test"] },
  });
  await h.coordinator.kick("child");
  const [queued] = await h.store.queueList("target");
  assert.match(queued?.text ?? "", /Background work: /);

  assert.equal(await h.coordinator.withdrawObserved(space, {
    sourceSessionId: "child", targetSessionId: "target", throughSeq: await h.store.latestSeq("child"),
  }), 0);
  assert.equal((await h.store.queueList("target")).length, 1);
});

test("a withdrawn wake whose delivery is retried stays withdrawn", async (t) => {
  const h = busyTargetHarness(true);
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  const watch = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "turn-child" });
  await h.coordinator.kick("child").catch(() => {});
  assert.ok((await h.store.sessionWatch(watch.id))?.pendingOperationId, "the lost acknowledgement leaves the wake pending");
  assert.equal((await h.store.queueList("target")).length, 1);

  assert.equal(await h.coordinator.withdrawObserved(space, {
    sourceSessionId: "child", targetSessionId: "target", throughSeq: await h.store.latestSeq("child"),
  }), 1);
  await h.coordinator.kick("child");
  assert.equal((await h.store.queueList("target")).length, 0, "the retry replays the withdrawn operation");
  assert.equal(await h.store.sessionWatch(watch.id), undefined);
});

test("a read cannot withdraw wakes across Spaces", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.store.upsertProjection({ ...projection("foreign"), spaceId: "space-other" });
  await h.occupy("target");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "turn-child" });
  await h.coordinator.kick("child");
  const foreign: SpaceContext = { ...space, spaceId: "space-other", spaceSlug: "space-other" };

  await assert.rejects(h.coordinator.withdrawObserved(space, {
    sourceSessionId: "child", targetSessionId: "foreign", throughSeq: 99,
  }), { code: "not-found" });
  await assert.rejects(h.coordinator.withdrawObserved(foreign, {
    sourceSessionId: "child", targetSessionId: "target", throughSeq: 99,
  }), { code: "not-found" });
  assert.equal((await h.store.queueList("target")).length, 1);
});

const queuedStops = async (h: ReturnType<typeof busyTargetHarness>, id = "target"): Promise<string[]> =>
  (await h.store.queueList(id)).map((item) => item.text.split("\n").find((line) => line.startsWith("Terminal event seq: ")) ?? "");

test("a chat that dealt with a delegated chat itself hears nothing more about it", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  const ends = {
    finished: { reason: "completed" },
    failing: { reason: "error" },
    stopped: { reason: "aborted" },
    held: { reason: "aborted", paused: true },
    building: { reason: "completed", background: { count: 1, names: ["npm test"] } },
  };
  const sources = Object.keys(ends) as Array<keyof typeof ends>;
  await seed(h.store, "target", "other", ...sources);
  await h.occupy("target");
  for (const source of [...sources, "other"]) {
    await h.coordinator.create(space, { sourceSessionId: source, targetSessionId: "target" });
  }
  for (const source of sources) {
    await h.store.append(source, "turn/stopped", { ...ends[source], turnId: source });
    await h.coordinator.kick(source);
  }
  await h.store.append("other", "turn/stopped", { reason: "completed", turnId: "other" });
  await h.coordinator.kick("other");
  assert.equal((await h.store.queueList("target")).length, 6, "every wake waits behind the running turn");

  for (const source of sources) {
    assert.deepEqual(
      await h.coordinator.handled(space, { sourceSessionId: source, targetSessionId: "target" }),
      { withdrawn: 1, watching: false },
      source,
    );
  }
  const left = await h.store.queueList("target");
  assert.deepEqual(left.map((item) => item.text.split("\n")[1]), ["Session: other"]);
  assert.deepEqual(await h.coordinator.list(space), [], "no one-shot watch outlives the work it waited for");

  await h.store.append("held", "turn/stopped", { reason: "completed", turnId: "later" });
  await h.coordinator.kick("held");
  assert.equal((await h.store.queueList("target")).length, 1);
});

test("a stop whose wake is still on its way is withdrawn with the rest, and a repeating watch goes on", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  const repeating = await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target", once: false });
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "one" });
  assert.deepEqual(
    await h.coordinator.handled(space, { sourceSessionId: "child", targetSessionId: "target" }),
    { withdrawn: 1, watching: true },
  );
  await h.coordinator.kick("child");
  assert.deepEqual(await h.store.queueList("target"), []);
  assert.deepEqual((await h.coordinator.list(space)).map((watch) => watch.id), [repeating.id]);
});

test("a follow-up takes back the wake of the turn before it, and the next end still wakes", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  const pair = { sourceSessionId: "child", targetSessionId: "target" };
  await h.coordinator.create(space, pair);
  const first = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "one" });
  await h.coordinator.kick("child");
  assert.deepEqual(await h.coordinator.list(space), [], "the one-shot watch has fired");

  assert.deepEqual(await h.coordinator.handled(space, { ...pair, continuedAfter: first.seq }), { withdrawn: 1, watching: true });
  assert.deepEqual(await h.store.queueList("target"), []);

  const second = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "two" });
  await h.coordinator.kick("child");
  assert.deepEqual(await queuedStops(h), [`Terminal event seq: ${second.seq}`]);

  // The follow-up's own end is news, however quickly it came.
  assert.deepEqual(await h.coordinator.handled(space, { ...pair, continuedAfter: first.seq }), { withdrawn: 0, watching: false });
  assert.deepEqual(await queuedStops(h), [`Terminal event seq: ${second.seq}`]);
});

test("a follow-up answered before its wake was taken back is still reported", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.occupy("target");
  const pair = { sourceSessionId: "child", targetSessionId: "target" };
  await h.coordinator.create(space, pair);
  const first = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "one" });
  await h.coordinator.kick("child");
  const second = await h.store.append("child", "turn/stopped", { reason: "error", turnId: "two" });
  await h.coordinator.kick("child");
  await h.coordinator.handled(space, { ...pair, continuedAfter: first.seq });
  assert.deepEqual(await queuedStops(h), [`Terminal event seq: ${second.seq}`]);
});

test("a turn that ends with a message waiting behind it is not the end", async (t) => {
  const h = harness();
  t.after(async () => { await h.coordinator.close(); await h.store.close(); });
  await seed(h.store, "child", "target", "log");
  const pair = { sourceSessionId: "child", targetSessionId: "target" };
  const watch = await h.coordinator.create(space, pair);
  await h.coordinator.create(space, { ...pair, targetSessionId: "log", once: false });
  const { item } = await h.store.enqueue("child", "one more thing", "queue");
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "one" });
  await h.coordinator.kick("child");
  assert.deepEqual(h.sends.map((send) => send.sessionId), ["log"], "only a repeating watch reports every turn");

  // The message has left the queue, and its turn has not begun yet.
  await h.store.append("child", "user/message", { text: "one more thing" });
  await h.store.queueRemove("child", item.id);
  await h.coordinator.kick("child");
  assert.equal(h.sends.length, 1);
  assert.ok(await h.store.sessionWatch(watch.id), "it waits for the turn that message starts");

  const second = await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "two" });
  await h.coordinator.kick("child");
  const wakes = h.sends.filter((send) => send.sessionId === "target");
  assert.equal(wakes.length, 1);
  assert.match(wakes[0]!.input.text, new RegExp(`completed successfully\nTerminal event seq: ${second.seq}\n`));
  assert.equal(await h.store.sessionWatch(watch.id), undefined);
});

test("a message that never starts a turn hides the end of the one before it for a short while only", async (t) => {
  const h = harness({ nextTurnWithinMs: 100 });
  t.after(async () => { await h.coordinator.close(); await h.store.close(); });
  await seed(h.store, "stuck", "taken back", "target");
  for (const id of ["stuck", "taken back"]) {
    h.sends.length = 0;
    const watch = await h.coordinator.create(space, { sourceSessionId: id, targetSessionId: "target" });
    const { item } = await h.store.enqueue(id, "one more thing", "queue");
    const stop = await h.store.append(id, "turn/stopped", { reason: "completed" });
    await h.coordinator.kick(id);
    assert.equal(h.sends.length, 0);
    if (id === "taken back") await h.store.queueRemove(id, item.id);

    for (let attempt = 0; attempt < 200 && !h.sends.length; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    await h.coordinator.kick(id);
    assert.equal(h.sends.length, 1, id);
    assert.match(h.sends[0]!.input.text, new RegExp(`completed successfully\nTerminal event seq: ${stop.seq}\n`));
    assert.equal(await h.store.sessionWatch(watch.id), undefined);
  }
});

test("a failed turn is reported even with a message waiting behind it", async (t) => {
  const h = harness();
  t.after(async () => { await h.coordinator.close(); await h.store.close(); });
  await seed(h.store, "child", "target");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.enqueue("child", "one more thing", "queue");
  await h.store.append("child", "turn/stopped", { reason: "error", error: "boom" });
  await h.coordinator.kick("child");
  assert.equal(h.sends.length, 1);
  assert.match(h.sends[0]!.input.text, /Result: failed/);
});

test("a stop reported late is not the end of a chat that works again", async (t) => {
  const h = harness();
  t.after(async () => { await h.coordinator.close(); await h.store.close(); });
  await seed(h.store, "child", "target");
  const stopLate = async (next: { text: string; keepAlive?: true }): Promise<number> => {
    await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
    await h.store.append("child", "turn/stopped", { reason: "completed" });
    await h.store.append("child", "user/message", next);
    await h.store.upsertProjection({ ...projection("child"), status: "working" });
    h.sends.length = 0;
    await h.coordinator.kick("child");
    return h.sends.length;
  };
  assert.equal(await stopLate({ text: "now the second part" }), 0);
  await h.store.append("child", "turn/stopped", { reason: "completed" });
  await h.store.upsertProjection(projection("child"));
  await h.coordinator.kick("child");
  assert.equal(h.sends.length, 1, "the turn it was in reports instead");

  // Nobody is told when such a turn ends, so the stop before it is the last.
  assert.equal(await stopLate({ text: "keep the prompt cache warm", keepAlive: true }), 1);
});

test("a chat cannot deal with one of another Space", async (t) => {
  const h = busyTargetHarness();
  t.after(h.dispose);
  await seed(h.store, "child", "target");
  await h.store.upsertProjection({ ...projection("foreign"), spaceId: "space-other" });
  await h.occupy("target");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  await h.store.append("child", "turn/stopped", { reason: "completed", turnId: "one" });
  await h.coordinator.kick("child");
  await h.coordinator.create(space, { sourceSessionId: "child", targetSessionId: "target" });
  const foreign: SpaceContext = { ...space, spaceId: "space-other", spaceSlug: "space-other" };
  for (const [scope, source, target] of [[space, "child", "foreign"], [foreign, "child", "target"], [foreign, "child", "foreign"]] as const) {
    for (const continuedAfter of [undefined, 99]) {
      await assert.rejects(
        h.coordinator.handled(scope, { sourceSessionId: source, targetSessionId: target, continuedAfter }),
        { code: "not-found" },
      );
    }
  }
  assert.equal((await h.store.queueList("target")).length, 1);
  assert.equal((await h.coordinator.list(space)).length, 1);
});

/** The real `archive` behind a coordinator it tells, as the server wires them. */
function archiveRig(t: { after(fn: () => Promise<void>): void }) {
  const h = harness();
  const told: Array<Promise<void>> = [];
  let coordinator: ReturnType<typeof createSessionWatchCoordinator>;
  const real = createSessionService({
    store: h.store,
    queue: h.store,
    projects: {
      get: async () => ({ id: "project-watch", name: "Watch", path: h.dir, spaceId: space.spaceId, createdAt: 1 }),
    } as ProjectService,
    permissions: { evaluate: () => "ask", addRule() {}, rules: () => [] } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    runtimes: { forProject: async () => { throw new Error("archive test must not launch a runtime"); } },
    notify: { attention() {}, turnStopped() {}, archived(sessionId) { told.push(coordinator.kick(sessionId)); } },
  });
  const boot = () => createSessionWatchCoordinator({
    store: h.store,
    sessions: () => ({ recordWait: real.recordWait, send: h.sessions.send }) as unknown as SessionService,
    broadcast: { event() {} },
  });
  coordinator = boot();
  t.after(async () => {
    await coordinator.close();
    await h.coordinator.close();
    real.dispose();
    await h.store.close();
  });
  const patch = (id: string, change: Partial<SessionProjection>) => h.store.patchProjection!(id, (current) => ({ ...current, ...change }));
  return {
    ...h,
    real,
    patch,
    working: (id: string) => patch(id, { status: "working" }),
    watch: (sourceSessionId: string, targetSessionId: string, more: { once?: boolean; delivery?: "wake" | "observe" } = {}) =>
      coordinator.create(space, { sourceSessionId, targetSessionId, ...more }),
    kickTarget: (id: string) => coordinator.kickTarget(id),
    restart: async () => { await coordinator.close(); coordinator = boot(); await coordinator.recover(); },
    settled: async () => { await Promise.all(told); },
    armed: async (sourceSessionId: string) => (await h.store.sessionWatches({ sourceSessionId })).length,
    woken: () => h.sends.map((send) => send.sessionId),
  };
}

const ARCHIVED = /was archived and will not report/;

test("archiving a watched chat ends every watch on it and wakes those still waiting, once", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target", "repeating", "observed");
  await h.working("source");
  await h.watch("source", "target");
  await h.watch("source", "repeating", { once: false });
  await h.watch("source", "observed", { delivery: "observe" });
  assert.equal((await h.store.projection("target"))?.waits?.length, 1);

  await h.real.archive("source");
  await h.settled();
  assert.deepEqual(h.woken().sort(), ["repeating", "target"]);
  for (const { input } of h.sends) {
    assert.match(input.text, ARCHIVED);
    assert.match(input.text, /Session: source/);
    assert.equal(input.hiddenUserMessage, true);
  }
  assert.equal(await h.armed("source"), 0);
  assert.equal((await h.store.projection("target"))?.waits, undefined);

  await h.real.restore("source");
  assert.equal(await h.armed("source"), 0, "a restored chat does not bring its watches back");
});

test("an archive and a stop give one wake between them, whichever came first", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "stopped", "one", "many", "midturn", "late");
  await h.watch("stopped", "one");
  await h.watch("stopped", "many", { once: false });
  await h.store.append("stopped", "turn/stopped", { reason: "completed", turnId: "t1" });
  await h.real.archive("stopped");
  await h.settled();
  assert.deepEqual(h.woken().sort(), ["many", "one"]);
  for (const { input } of h.sends) assert.match(input.text, /completed successfully/);
  assert.equal(await h.armed("stopped"), 0);

  await h.working("midturn");
  await h.watch("midturn", "late");
  await h.real.archive("midturn");
  await h.store.append("midturn", "turn/stopped", { reason: "completed", turnId: "t2" });
  await h.settled();
  assert.equal(h.sends.length, 3);
  assert.match(h.sends[2]!.input.text, ARCHIVED);
});

test("a repeating watch that heard the end is not woken again by the archive", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target");
  await h.watch("source", "target", { once: false });
  await h.real.archive("source");
  await h.settled();
  assert.deepEqual(h.woken(), []);
  assert.equal(await h.armed("source"), 0);
});

test("a pause is not the end: an archive after it is still told", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target");
  await h.watch("source", "target");
  await h.store.append("source", "turn/stopped", { reason: "paused", turnId: "t1" });
  await h.patch("source", { paused: { at: 1, stopSeq: 1 } });
  await h.real.archive("source");
  await h.settled();
  assert.match(h.sends.at(-1)!.input.text, ARCHIVED);
  assert.equal(await h.armed("source"), 0);
});

test("neither the chat that archived it, nor a cleanup, nor a parent going with it wakes anyone", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "child", "parent", "sibling", "old", "old-watcher", "kid", "grown");
  await h.watch("child", "parent");
  await h.watch("child", "sibling");
  await runWithSessionArchiveActor("parent", () => h.real.archive("child"));
  await h.settled();
  assert.deepEqual(h.woken(), ["sibling"], "the chat that archived it knows");

  await h.watch("old", "old-watcher");
  await runAsArchiveCleanup(() => h.real.archive("old"));
  await h.working("kid");
  await h.watch("kid", "grown");
  await runArchivesTogether(async () => { for (const id of ["kid", "grown"]) await h.real.archive(id); });
  await h.settled();
  assert.deepEqual(h.woken(), ["sibling"]);
  for (const id of ["child", "old", "kid"]) assert.equal(await h.armed(id), 0, id);
});

test("a paused watcher hears of the archive when its pause ends, also after a restart", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target");
  await h.patch("target", { paused: { at: 1, stopSeq: 1 } });
  await h.watch("source", "target");
  await h.real.archive("source");
  await h.settled();
  await h.restart();
  assert.deepEqual(h.woken(), [], "the wake would continue a paused chat");
  assert.equal(await h.armed("source"), 1);
  await h.store.patchProjection!("target", ({ paused: _paused, ...rest }) => rest);
  await h.kickTarget("target");
  await h.kickTarget("target");
  assert.deepEqual(h.woken(), ["target"]);
  assert.match(h.sends[0]!.input.text, ARCHIVED);
  assert.equal(await h.armed("source"), 0);
});

test("the archive is found behind long output written after it", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target");
  await h.patch("target", { paused: { at: 1, stopSeq: 1 } });
  await h.watch("source", "target");
  await h.real.archive("source");
  await h.settled();
  for (let i = 0; i < 4; i += 1) await h.store.append("source", "assistant/message", { text: "x".repeat(300_000) });
  await h.store.patchProjection!("target", ({ paused: _paused, ...rest }) => rest);
  await h.kickTarget("target");
  assert.deepEqual(h.woken(), ["target"]);
});

test("an archived chat cannot be watched, and boot drops watches left by older archives silently", async (t) => {
  const h = archiveRig(t);
  await seed(h.store, "source", "target");
  await h.watch("source", "target");
  // Before the log named who archived a chat, and before an archive ended its watches.
  await h.store.append("source", "session/archived", {});
  await h.patch("source", { status: "archived" });
  await h.restart();
  assert.deepEqual(h.woken(), []);
  assert.equal(await h.armed("source"), 0);
  assert.equal((await h.store.projection("target"))?.waits, undefined);
  await assert.rejects(h.watch("source", "target"), { code: "invalid-input", message: /archived/ });
});
