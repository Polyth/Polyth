import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type {
  AgentRuntime,
  Project,
  ProjectService,
  RuntimeEndpoint,
  RuntimeEvent,
  RuntimeSessionBinding,
  RuntimeSnapshot,
  SessionProjection,
} from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import { createStore } from "@polyth/session";
import {
  createSessionService,
  isRuntimeOperationBlocking,
  type Broadcaster,
} from "../src/sessions.ts";

const waitFor = async (condition: () => boolean | Promise<boolean>): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition was not reached");
};

const runtimeFor = (
  endpoint: RuntimeEndpoint,
  onEnsure: () => void = () => undefined,
): AgentRuntime => ({
  capabilities: async () => ({
    streaming: true,
    permissions: true,
    questions: true,
    compaction: false,
    subagents: false,
  }),
  models: async () => [],
  agents: async () => [],
  ensureSession: async (input) => {
    onEnsure();
    return input.backendSessionId ?? `backend-${input.sessionId}`;
  },
  sessions: async () => [],
  history: async () => [],
  startTurn: async () => undefined,
  abort: async () => undefined,
  replyPermission: async () => undefined,
  replyQuestion: async () => undefined,
  endpoint: async () => endpoint,
  protocol: async () => "legacy",
  onEvent: (_callback: (sessionId: string, event: RuntimeEvent) => void) => ({
    dispose: () => undefined,
  }),
  dispose: async () => undefined,
});

const harness = (
  runtime: AgentRuntime,
  prefix: string,
  extra: Partial<Parameters<typeof createSessionService>[0]> = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const store = createStore(join(dir, "sessions.db"));
  const project: Project = {
    id: "project-1",
    name: "Project",
    path: dir,
    createdAt: 1,
  };
  const projects: ProjectService = {
    list: async () => [project],
    get: async (id) => id === project.id ? project : undefined,
    add: async () => project,
    create: async () => project,
    remove: async () => undefined,
  };
  const permissions = {
    evaluate: () => "ask",
    addRule: () => undefined,
    rules: () => [],
  } as unknown as PermissionService;
  const broadcast: Broadcaster = {
    event: () => undefined,
    projection: () => undefined,
  };
  return {
    dir,
    store,
    project,
    sessions: createSessionService({
      store,
      projects,
      permissions,
      broadcast,
      queue: store,
      runtimes: { forProject: async () => runtime },
      ...extra,
    }),
  };
};

const projectionFor = (
  project: Project,
  endpoint: RuntimeEndpoint,
  sessionId: string,
  backendSessionId: string,
  authorityId = endpoint.authorityId,
): SessionProjection => ({
  id: sessionId,
  projectId: project.id,
  title: "Epoch test",
  status: "epoch-pending",
  backendSessionId,
  runtimeBinding: {
    backendSessionId,
    authorityId,
    generation: 4,
    epoch: 0,
    continuity: "verified",
    protocol: "legacy",
    location: endpoint.location,
  },
  createdAt: 1,
  updatedAt: 1,
});

const confirmReset = async (
  store: ReturnType<typeof createStore>,
  sessionId: string,
  backendSessionId: string,
): Promise<string> => {
  const reset = await store.prepareOperation({
    sessionId,
    mutationKind: "session-reset",
    intentEvent: {
      type: "session/reset-intended",
      data: { reason: "runtime-epoch" },
      ignorable: true,
    },
  });
  assert.equal((await store.claimOperation(reset.operation.operationId)).kind, "claimed");
  await store.settleOperation(reset.operation.operationId, {
    kind: "confirmed",
    receipt: backendSessionId,
  });
  return reset.operation.operationId;
};

test("owned epoch transition atomically records the break and fences prior unknowns", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:new-authority",
    continuity: "verified",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "new-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = runtimeFor(endpoint);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-");
  const sessionId = "session-owned";
  try {
    await store.upsertProjection(projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed-authority",
    ));
    const uncertain = await store.prepareOperation({
      sessionId,
      mutationKind: "permission-reply",
      replay: { kind: "same-operation-id", contract: "permission-reply-v1" },
      intentEvent: {
        type: "permission/response-intended",
        data: { requestId: "permission-1", reply: "once" },
        ignorable: true,
      },
    });
    await store.claimOperation(uncertain.operation.operationId);
    await store.settleOperation(uncertain.operation.operationId, {
      kind: "unknown",
      message: "reply outcome was lost",
    });
    await store.enqueue(sessionId, "queued draft", "queue");
    const reserved = await store.reserveQueueHead({ sessionId });
    assert.equal(reserved.kind, "reserved");
    await store.claimOperation(reserved.reservation.operation.operationId);
    await store.settleOperation(reserved.reservation.operation.operationId, {
      kind: "unknown",
      message: "turn admission outcome was lost",
    });
    await store.append(sessionId, "permission/requested", {
      requestId: "permission-open",
      permission: "edit",
      patterns: ["src/*"],
    });
    await store.append(sessionId, "question/asked", {
      requestId: "question-open",
      questions: [{ id: "continue", question: "Continue?" }],
    });
    await store.append(sessionId, "secret/requested", {
      requestId: "secret-open",
      handle: "TOKEN",
      label: "Token",
    });
    await store.append(sessionId, "task/snapshot", {
      listId: "todo",
      revision: 7,
      items: [{ id: "task-1", text: "Keep working", status: "active" }],
    });
    await store.append(sessionId, "subagent/snapshot", {
      revision: 3,
      agents: [
        { sessionId: "child-running", label: "Running", status: "running" },
        { sessionId: "child-done", label: "Done", status: "done" },
      ],
    });
    const resetOperationId = await confirmReset(store, sessionId, "backend-new");

    const result = await sessions.transitionRuntimeEpoch(sessionId, runtime, {
      resetOperationId,
      reason: "isolated runtime DB was quarantined after an engine digest change",
      authorityDisposition: {
        kind: "owned-authority-destroyed",
        authorityId: "owned:destroyed-authority",
        generation: 4,
      },
    });

    assert.equal(result.marker.type, "runtime/epoch-replaced");
    assert.equal(result.marker.ignorable, true);
    assert.deepEqual(result.marker.data, {
      old: {
        authorityId: "owned:destroyed-authority",
        generation: 4,
        epoch: 0,
      },
      new: {
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
        epoch: 1,
      },
      reason: "isolated runtime DB was quarantined after an engine digest change",
      resetOperationId,
    });
    assert.equal(result.projection.runtimeBinding?.epoch, 1);
    assert.equal(result.projection.backendSessionId, "backend-new");
    assert.equal(result.projection.runtimeBinding?.backendSessionId, "backend-new");
    assert.equal(result.projection.status, "epoch-pending");
    assert.equal(result.fencedOperations.length, 2);

    const recoveredReconciliation = await store.startReconciliation(sessionId);
    await assert.rejects(
      () => store.ingestObservation({
        sessionId,
        identity: {
          authorityId: "owned:destroyed-authority",
          generation: 4,
          location: endpoint.location,
          backendSessionId: "backend-old",
          artifactKind: "message",
          entityId: "late-old-runtime-message",
          revision: "1",
        },
        reconciliationOrdinal: recoveredReconciliation.ordinal,
        events: [{
          type: "assistant/message",
          data: { partId: "old", text: "must be fenced" },
        }],
      }),
      (error: Error & { code?: string }) => error.code === "stale-evidence",
    );
    const recoveredObservation = await store.ingestObservation({
      sessionId,
      identity: {
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
        location: endpoint.location,
        backendSessionId: "backend-new",
        artifactKind: "message",
        entityId: "new-runtime-message",
        revision: "1",
      },
      reconciliationOrdinal: recoveredReconciliation.ordinal,
      events: [{
        type: "assistant/message",
        data: { partId: "new", text: "accepted once" },
      }],
    });
    assert.equal(recoveredObservation.kind, "applied");
    assert.equal((await store.events(sessionId)).filter((event) =>
      event.type === "assistant/message"
      && (event.data as { text?: string }).text === "accepted once").length, 1);
    assert.equal((await store.events(sessionId)).some((event) =>
      (event.data as { text?: string }).text === "must be fenced"), false);

    for (const operation of result.fencedOperations) {
      assert.equal(operation.state, "fenced");
      assert.equal(isRuntimeOperationBlocking(operation), false);
      assert.equal((await store.claimOperation(operation.operationId)).kind, "not-claimed");
      assert.equal(
        (await store.replayUnknownOperation(operation.operationId, "permission-reply-v1")).kind,
        "not-claimed",
      );
    }
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "fenced");
    assert.equal(
      (await store.events(sessionId)).some((event) =>
        event.type === "mutation/rejected"
        && (event.data as { operationId?: string }).operationId === uncertain.operation.operationId),
      false,
    );
    assert.deepEqual(
      result.heldQueueItems.map((item) => ({ text: item.text, held: item.heldForReview })),
      [{ text: "queued draft", held: true }],
    );
    const held = await store.reserveQueueHead({ sessionId });
    assert.equal(held.kind, "held");
    assert.equal(held.queueItem.heldForReview, true);
    const events = await store.events(sessionId);
    assert.deepEqual(
      events
        .filter((event) => event.type.endsWith("/expired"))
        .map((event) => ({
          type: event.type,
          requestId: (event.data as { requestId?: string }).requestId,
          epoch: (event.data as { epoch?: number }).epoch,
          ignorable: event.ignorable,
        })),
      [
        { type: "permission/expired", requestId: "permission-open", epoch: 0, ignorable: true },
        { type: "question/expired", requestId: "question-open", epoch: 0, ignorable: true },
        { type: "secret/expired", requestId: "secret-open", epoch: 0, ignorable: true },
      ],
    );
    assert.deepEqual(
      events.findLast((event) => event.type === "task/snapshot")?.data,
      {
        listId: "todo",
        revision: 8,
        items: [{ id: "task-1", text: "Keep working", status: "active" }],
      },
    );
    assert.deepEqual(
      events.findLast((event) => event.type === "subagent/snapshot")?.data,
      {
        revision: 4,
        agents: [
          { sessionId: "child-running", label: "Running", status: "unknown" },
          { sessionId: "child-done", label: "Done", status: "done" },
        ],
      },
    );
    const reviewed = await store.queueEdit(
      sessionId,
      held.queueItem.id,
      "queued draft reviewed by the user",
    );
    assert.equal(reviewed?.heldForReview, undefined);
    assert.equal((await store.reserveQueueHead({ sessionId })).kind, "reserved");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owned epoch fences an executing turn and refuses a late confirm", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:new-authority",
    continuity: "verified",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "new-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = runtimeFor(endpoint);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-executing-");
  const sessionId = "session-executing";
  try {
    await store.upsertProjection(projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed-authority",
    ));
    const inFlight = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "still executing" } },
    });
    assert.equal((await store.claimOperation(inFlight.operation.operationId)).kind, "claimed");
    const resetOperationId = await confirmReset(store, sessionId, "backend-new");

    const result = await sessions.transitionRuntimeEpoch(sessionId, runtime, {
      resetOperationId,
      reason: "owned runtime authority changed during an in-flight turn",
      authorityDisposition: {
        kind: "owned-authority-destroyed",
        authorityId: "owned:destroyed-authority",
        generation: 4,
      },
    });

    assert.equal(result.fencedOperations.length, 1);
    assert.equal(result.fencedOperations[0]?.operationId, inFlight.operation.operationId);
    assert.equal((await store.operation(inFlight.operation.operationId))?.state, "fenced");
    assert.equal(result.heldQueueItems[0]?.text, "still executing");
    await assert.rejects(
      () => store.settleOperation(inFlight.operation.operationId, {
        kind: "confirmed",
        receipt: "late-backend-ack",
      }),
      (error: Error & { code?: string }) => error.code === "invalid-transition",
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("borrowed epoch requires confirmation and never auto-fences unknowns", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:shared",
    continuity: "generation-only",
    generation: 2,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = runtimeFor(endpoint);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-");
  const sessionId = "session-borrowed";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old");
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
      continuity: endpoint.continuity,
    };
    await store.upsertProjection(projection);
    const uncertain = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "uncertain prompt" } },
    });
    await store.claimOperation(uncertain.operation.operationId);
    await store.settleOperation(uncertain.operation.operationId, {
      kind: "unknown",
      message: "submission outcome was lost",
    });
    const resetOperationId = await confirmReset(store, sessionId, "backend-new");

    await assert.rejects(
      () => sessions.transitionRuntimeEpoch(sessionId, runtime, {
        resetOperationId,
        reason: "user requested replacement",
        authorityDisposition: {
          kind: "owned-authority-destroyed",
          authorityId: endpoint.authorityId,
          generation: endpoint.generation,
        },
      }),
      (error: Error & { code?: string }) => error.code === "confirmation-required",
    );
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "unknown");

    const result = await sessions.transitionRuntimeEpoch(sessionId, runtime, {
      resetOperationId,
      reason: "user confirmed replacement of an external runtime",
      authorityDisposition: { kind: "borrowed-runtime-confirmed" },
    });
    assert.equal(result.projection.runtimeBinding?.epoch, 1);
    assert.deepEqual(result.fencedOperations, []);
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "unknown");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("borrowed binding mismatch becomes epoch-pending without auto-replacement", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:replacement",
    continuity: "generation-only",
    generation: 8,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  let ensureCalls = 0;
  const runtime = runtimeFor(endpoint, () => { ensureCalls += 1; });
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-pending-");
  const sessionId = "session-borrowed-mismatch";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "external:destroyed",
    );
    projection.status = "idle";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);

    await assert.rejects(sessions.activate!(sessionId), { code: "epoch-pending" });

    assert.equal(ensureCalls, 0);
    const pending = await store.projection(sessionId);
    assert.equal(pending?.status, "epoch-pending");
    assert.equal(pending?.runtimeControl, "borrowed");
    assert.equal((await store.reconciliation(sessionId))?.state, "blocked");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
      "borrowed mismatch marks pending but never auto-completes the durable epoch",
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owned binding mismatch becomes epoch-pending without auto-replacement", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  let ensureCalls = 0;
  const runtime = runtimeFor(endpoint, () => { ensureCalls += 1; });
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-pending-");
  const sessionId = "session-mismatch";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed",
    );
    projection.status = "idle";
    await store.upsertProjection(projection);

    // Materialization detects the mismatch and records the durable pending
    // barrier. Phase 4 recovery is owned by send, not by ensureWired itself.
    await assert.rejects(sessions.activate!(sessionId), { code: "epoch-pending" });

    assert.equal(ensureCalls, 0);
    const pending = await store.projection(sessionId);
    assert.equal(pending?.status, "epoch-pending");
    assert.equal(pending?.runtimeControl, "owned");
    assert.equal((await store.reconciliation(sessionId))?.state, "blocked");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
      "mismatch detection marks pending but never auto-completes the durable epoch",
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fresh epoch recovery is isolated to the project whose runtime authority changed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-epoch-project-isolation-"));
  const store = createStore(join(dir, "sessions.db"));
  const projectA: Project = {
    id: "project-a",
    name: "A",
    path: join(dir, "a"),
    createdAt: 1,
  };
  const projectB: Project = {
    id: "project-b",
    name: "B",
    path: join(dir, "b"),
    createdAt: 1,
  };
  const endpointA: RuntimeEndpoint = {
    authorityId: "owned:a-new",
    continuity: "verified",
    generation: 1,
    url: "http://runtime-a.invalid",
    location: { directory: projectA.path },
    control: { kind: "owned", instanceToken: "a-new" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const endpointB: RuntimeEndpoint = {
    authorityId: "owned:b-stable",
    continuity: "verified",
    generation: 3,
    url: "http://runtime-b.invalid",
    location: { directory: projectB.path },
    control: { kind: "owned", instanceToken: "b-stable" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const resetCounts = new Map<string, number>();
  const submitted = new Map<string, string[]>();
  const runtime = (project: Project, endpoint: RuntimeEndpoint): AgentRuntime => {
    let resetOperationId: string | undefined;
    return {
      capabilities: async () => ({
        streaming: true,
        permissions: true,
        questions: true,
        compaction: false,
        subagents: false,
      }),
      models: async () => [],
      agents: async () => [],
      ensureSession: async (input) => input.backendSessionId ?? `backend-${project.id}`,
      resetSessionOperation: async (_input, operationId) => {
        resetOperationId = operationId;
        resetCounts.set(project.id, (resetCounts.get(project.id) ?? 0) + 1);
        return {
          kind: "confirmed",
          value: { backendSessionId: "backend-a-new" },
          receipt: "backend-a-new",
        };
      },
      sessions: async () => [],
      history: async () => [],
      startTurnOperation: async (request) => {
        const turns = submitted.get(project.id) ?? [];
        turns.push(request.text);
        submitted.set(project.id, turns);
        return { kind: "confirmed", value: {} };
      },
      startTurn: async () => undefined,
      abort: async () => undefined,
      replyPermission: async () => undefined,
      replyQuestion: async () => undefined,
      endpoint: async () => endpoint,
      protocol: async () => "legacy",
      reconcile: async (
        binding: RuntimeSessionBinding & { reconciliationOrdinal?: number },
      ): Promise<RuntimeSnapshot> => ({
        authorityId: binding.authorityId,
        generation: binding.generation,
        location: binding.location,
        backendSessionId: binding.backendSessionId!,
        reconciliationOrdinal: binding.reconciliationOrdinal ?? 1,
        state: resetOperationId
          ? { value: "idle", causalOperationId: resetOperationId }
          : {
              value: "idle",
              comparison: { domain: `stable-${project.id}`, order: 1 },
            },
        completeness: {
          events: "partial",
          permissions: "partial",
          questions: "partial",
        },
        permissions: [],
        questions: [],
        events: [],
      }),
      onEvent: () => ({ dispose: () => undefined }),
      dispose: async () => undefined,
    };
  };
  const runtimeA = runtime(projectA, endpointA);
  const runtimeB = runtime(projectB, endpointB);
  const sessions = createSessionService({
    store,
    projects: {
      list: async () => [projectA, projectB],
      get: async (id) => id === projectA.id ? projectA : id === projectB.id ? projectB : undefined,
      add: async () => projectA,
      create: async () => projectA,
      remove: async () => undefined,
    },
    permissions: {
      evaluate: () => "allow",
      addRule: () => undefined,
      rules: () => [],
    } as unknown as PermissionService,
    broadcast: { event: () => undefined, projection: () => undefined },
    queue: store,
    runtimes: {
      forProject: async (projectId) => projectId === projectA.id ? runtimeA : runtimeB,
    },
  });
  await store.upsertProjection({
    id: "session-a",
    projectId: projectA.id,
    title: "A",
    status: "epoch-pending",
    backendSessionId: "backend-a-old",
    runtimeBinding: {
      backendSessionId: "backend-a-old",
      authorityId: "owned:a-destroyed",
      generation: 4,
      epoch: 0,
      continuity: "verified",
      protocol: "legacy",
      location: endpointA.location,
    },
    createdAt: 1,
    updatedAt: 1,
  });
  await store.upsertProjection({
    id: "session-b",
    projectId: projectB.id,
    title: "B",
    status: "idle",
    backendSessionId: "backend-b",
    runtimeBinding: {
      backendSessionId: "backend-b",
      authorityId: endpointB.authorityId,
      generation: endpointB.generation,
      epoch: 0,
      continuity: endpointB.continuity,
      protocol: "legacy",
      location: endpointB.location,
    },
    createdAt: 1,
    updatedAt: 1,
  });

  try {
    await sessions.send("session-a", { text: "recover only A" });
    const recoveredA = (await store.events("session-a"))
      .filter((event) => event.type === "user/message")
      .at(-1)!;
    assert.equal((recoveredA.data as { text?: string }).text, "recover only A");
    assert.match(
      (recoveredA.data as { recoveryContext?: string }).recoveryContext ?? "",
      /The execution runtime was replaced/,
    );
    await sessions.send("session-b", { text: "B stays continuous" });
    assert.equal(resetCounts.get(projectA.id), 1);
    assert.equal(resetCounts.get(projectB.id) ?? 0, 0);
    assert.equal((await store.projection("session-a"))?.runtimeBinding?.epoch, 1);
    assert.equal((await store.projection("session-b"))?.runtimeBinding?.epoch, 0);
    assert.equal((await store.projection("session-b"))?.backendSessionId, "backend-b");
    assert.equal(
      (await store.events("session-a")).filter((event) =>
        event.type === "runtime/epoch-replaced").length,
      1,
    );
    assert.equal(
      (await store.events("session-b")).some((event) =>
        event.type === "runtime/epoch-replaced"),
      false,
    );
    assert.deepEqual(submitted.get(projectB.id), ["B stays continuous"]);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const borrowedConfirmRuntime = (
  endpoint: RuntimeEndpoint,
  submitted: string[],
): AgentRuntime => {
  let resetOperationId: string | undefined;
  return {
    capabilities: async () => ({
      streaming: true,
      permissions: true,
      questions: true,
      compaction: false,
      subagents: false,
    }),
    models: async () => [],
    agents: async () => [],
    ensureSession: async (input) => input.backendSessionId ?? "backend-borrowed-new",
    resetSessionOperation: async (_input, operationId) => {
      resetOperationId = operationId;
      return {
        kind: "confirmed",
        value: { backendSessionId: "backend-borrowed-new" },
        receipt: "backend-borrowed-new",
      };
    },
    sessions: async () => [],
    history: async () => [],
    startTurnOperation: async (request) => {
      submitted.push(request.text);
      return { kind: "confirmed", value: {} };
    },
    startTurn: async () => undefined,
    abort: async () => undefined,
    replyPermission: async () => undefined,
    replyQuestion: async () => undefined,
    endpoint: async () => endpoint,
    protocol: async () => "legacy",
    reconcile: async (
      binding: RuntimeSessionBinding & { reconciliationOrdinal?: number },
    ): Promise<RuntimeSnapshot> => ({
      authorityId: binding.authorityId,
      generation: binding.generation,
      location: binding.location,
      backendSessionId: binding.backendSessionId!,
      reconciliationOrdinal: binding.reconciliationOrdinal ?? 1,
      state: resetOperationId
        ? { value: "idle", causalOperationId: resetOperationId }
        : {
            value: "idle",
            comparison: { domain: "borrowed-stable", order: 1 },
          },
      completeness: {
        events: "partial",
        permissions: "partial",
        questions: "partial",
      },
      permissions: [],
      questions: [],
      events: [],
    }),
    onEvent: () => ({ dispose: () => undefined }),
    dispose: async () => undefined,
  };
};

test("activating an owned epoch mismatch joins the automatic recovery without a user send", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-auto-");
  const sessionId = "session-owned-auto";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed",
    );
    projection.status = "idle";
    await store.upsertProjection(projection);

    // Opening a dormant session after a restart is recover-on-use: activation
    // settles once the replacement epoch is usable instead of reporting the
    // transient pending state as a conflict.
    await sessions.activate!(sessionId);

    const recovered = await store.projection(sessionId);
    assert.equal(recovered?.status, "idle");
    assert.equal(recovered?.runtimeBinding?.epoch, 1);
    assert.equal(recovered?.backendSessionId, "backend-borrowed-new");
    assert.equal(
      (await store.events(sessionId)).filter((event) => event.type === "runtime/epoch-replaced").length,
      1,
    );
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "user/message"),
      false,
    );
    assert.equal(submitted.length, 0);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent activations of an owned epoch mismatch replace the epoch once", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-concurrent-");
  const sessionId = "session-owned-concurrent";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "idle";
    await store.upsertProjection(projection);

    await Promise.all([sessions.activate!(sessionId), sessions.activate!(sessionId)]);
    await sessions.activate!(sessionId);

    assert.equal((await store.projection(sessionId))?.status, "idle");
    assert.equal(
      (await store.events(sessionId)).filter((event) => event.type === "runtime/epoch-replaced").length,
      1,
    );
    assert.equal(submitted.length, 0);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("activation still reports epoch-pending when the automatic recovery cannot complete", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, submitted),
    resetSessionOperation: async () => ({
      kind: "rejected",
      code: "runtime-rejected",
      message: "reset refused",
    }),
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-refused-");
  const sessionId = "session-owned-refused";
  const logged = console.error;
  console.error = () => undefined;
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "idle";
    await store.upsertProjection(projection);

    await assert.rejects(sessions.activate!(sessionId), { code: "epoch-pending" });

    const pending = await store.projection(sessionId);
    assert.equal(pending?.status, "epoch-pending");
    assert.equal(pending?.runtimeBinding?.authorityId, "owned:destroyed");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
    assert.equal(submitted.length, 0);
  } finally {
    console.error = logged;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("epoch recovery refuses a deleted execution checkout before recording a reset", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  let resets = 0;
  const base = borrowedConfirmRuntime(endpoint, submitted);
  const runtime: AgentRuntime = {
    ...base,
    resetSessionOperation: async (input, operationId) => {
      resets += 1;
      return base.resetSessionOperation!(input, operationId);
    },
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-missing-cwd-");
  const sessionId = "session-missing-cwd";
  const logged = console.error;
  console.error = () => undefined;
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "idle";
    // The session's isolated worktree was removed while its record remained.
    const worktreePath = join(dir, "removed-worktree");
    projection.isolation = {
      kind: "git-worktree",
      state: "active",
      createdAt: new Date(0).toISOString(),
      worktreePath,
      worktreeBranch: "polyth/isolate/removed",
      targetPath: project.path,
      targetBranch: "main",
      originPath: project.path,
      baseCommit: "0".repeat(40),
    };
    projection.worktreePath = worktreePath;
    projection.workspace = {
      mode: "all",
      revision: 1,
      executionRepositoryId: "primary",
      repositories: [{ repositoryId: "primary", alias: project.id, path: worktreePath, state: "ready" }],
    };
    await store.upsertProjection(projection);

    await assert.rejects(sessions.activate!(sessionId), { code: "epoch-pending" });

    // Nothing durable was attempted, so no unknown reset fences later recovery.
    assert.equal(resets, 0);
    assert.equal((await store.operations(sessionId)).some((op) => op.mutationKind === "session-reset"), false);
    assert.equal((await store.events(sessionId)).some((event) => event.type === "session/reset-intended"), false);
    assert.equal((await store.projection(sessionId))?.status, "epoch-pending");
  } finally {
    console.error = logged;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owned epoch recovery auto-continues an interrupted turn without waiting for the user", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-continue-");
  const sessionId = "session-owned-continue";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed",
    );
    projection.status = "working";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "finish the git fix" });
    await store.append(sessionId, "turn/started", { turnId: "turn-cut" }, { ignorable: true });

    await sessions.activate!(sessionId);
    await waitFor(async () => {
      const events = await store.events(sessionId);
      return events.some((event) =>
        event.type === "user/message"
        && (event.data as { autoResume?: unknown }).autoResume === true
        && (event.data as { runtimeEpochRecovery?: unknown }).runtimeEpochRecovery !== undefined);
    });

    const events = await store.events(sessionId);
    const stopped = events.find((event) =>
      event.type === "turn/stopped"
      && (event.data as { turnId?: unknown }).turnId === "turn-cut");
    assert.ok(stopped);
    assert.equal((stopped.data as { reason?: string }).reason, "aborted");
    const epochMarker = events.find((event) => event.type === "runtime/epoch-replaced");
    assert.ok(epochMarker);
    assert.ok(stopped.seq < epochMarker.seq);

    const continueMessage = events.findLast((event) =>
      event.type === "user/message"
      && (event.data as { autoResume?: unknown }).autoResume === true)!;
    assert.ok(epochMarker.seq < continueMessage.seq);
    assert.equal((continueMessage.data as { text?: string }).text, "finish the git fix");
    assert.equal(
      (continueMessage.data as { hiddenUserMessage?: boolean }).hiddenUserMessage,
      true,
    );
    const recovery = (continueMessage.data as {
      runtimeEpochRecovery?: { epoch?: number; markerSeq?: number };
    }).runtimeEpochRecovery;
    assert.equal(recovery?.epoch, 1);
    assert.equal(recovery?.markerSeq, epochMarker.seq);
    assert.equal(submitted.length, 1);
    assert.match(submitted[0]!, /finish the git fix$/);
    assert.match(submitted[0]!, /polyth-runtime-epoch-recovery/);

    // A later attach must not admit a second hidden continuation for the same marker.
    await sessions.activate!(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(
      (await store.events(sessionId)).filter((event) =>
        event.type === "user/message"
        && (event.data as { autoResume?: unknown }).autoResume === true).length,
      1,
    );
    assert.equal(submitted.length, 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owned epoch recovery auto-continues when only an active tool was cut", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-tool-continue-");
  const sessionId = "session-owned-tool-continue";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed",
    );
    projection.status = "working";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "keep editing the test" });
    await store.append(sessionId, "tool/started", {
      callId: "tool-cut",
      tool: "shell",
      input: { command: "sleep 30" },
    }, { ignorable: true });

    await sessions.activate!(sessionId);
    await waitFor(async () => {
      const events = await store.events(sessionId);
      return events.some((event) =>
        event.type === "user/message"
        && (event.data as { autoResume?: unknown }).autoResume === true);
    });

    const events = await store.events(sessionId);
    assert.ok(events.some((event) =>
      event.type === "tool/error"
      && (event.data as { callId?: unknown }).callId === "tool-cut"));
    assert.equal(submitted.length, 1);
    assert.match(submitted[0]!, /keep editing the test$/);
    assert.match(submitted[0]!, /polyth-runtime-epoch-recovery/);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const replacementEndpoint = (): RuntimeEndpoint => ({
  authorityId: "owned:replacement",
  continuity: "verified",
  generation: 3,
  url: "http://runtime.invalid",
  location: { directory: "/project" },
  control: { kind: "owned", instanceToken: "replacement-instance" },
  config: { kind: "read-only" },
  authentication: { kind: "none" },
});

const cutContinuation = (events: Awaited<ReturnType<ReturnType<typeof createStore>["events"]>>) =>
  events.find((event) =>
    event.type === "user/message"
    && (event.data as { autoResume?: unknown }).autoResume === true
    && (event.data as { runtimeEpochRecovery?: unknown }).runtimeEpochRecovery !== undefined);

test("boot recovery continues a turn a Polyth restart cut, without anyone opening the chat", async () => {
  const endpoint = replacementEndpoint();
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-boot-continue-");
  const sessionId = "session-boot-continue";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    // What boot status repair leaves for a turn that was open at shutdown.
    projection.status = "unknown";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "wait for the stable build" });
    await store.append(sessionId, "turn/started", { turnId: "turn-cut" }, { ignorable: true });
    await store.append(sessionId, "tool/started", {
      callId: "tool-cut",
      tool: "bash",
      input: { command: "sleep 275; gh run list" },
    }, { ignorable: true });

    await sessions.recoverPendingWork!();
    await waitFor(async () => Boolean(cutContinuation(await store.events(sessionId))));

    const events = await store.events(sessionId);
    const abort = events.find((event) => event.type === "turn/abort-requested");
    const stopped = events.find((event) => event.type === "turn/stopped");
    assert.deepEqual(abort?.data, { reason: "runtime-replaced", source: "runtime-epoch" });
    assert.ok(abort && stopped && abort.seq < stopped.seq, "the cut is named before the turn closes");
    assert.ok(events.some((event) => event.type === "tool/error"
      && (event.data as { callId?: unknown }).callId === "tool-cut"));
    assert.equal(submitted.length, 1);
    assert.match(submitted[0]!, /wait for the stable build$/);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boot recovery leaves a dormant session with a closed turn to recover on use", async () => {
  const endpoint = replacementEndpoint();
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-boot-dormant-");
  const sessionId = "session-boot-dormant";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "idle";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "done earlier" });
    await store.append(sessionId, "turn/started", { turnId: "turn-done" }, { ignorable: true });
    await store.append(sessionId, "turn/stopped", { turnId: "turn-done", reason: "completed" }, { ignorable: true });

    await sessions.recoverPendingWork!();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const events = await store.events(sessionId);
    assert.ok(!events.some((event) => event.type === "runtime/epoch-replaced"));
    assert.equal(submitted.length, 0);
    assert.equal((await store.projection(sessionId))?.status, "idle");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool watchdog that finds the runtime replaced hands the cut turn to epoch recovery", async () => {
  const endpoint = replacementEndpoint();
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-watchdog-continue-");
  const sessionId = "session-watchdog-continue";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "unknown";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "ship the release" });
    await store.append(sessionId, "turn/started", { turnId: "turn-cut" }, { ignorable: true });
    await store.append(sessionId, "tool/started", {
      callId: "tool-cut",
      tool: "bash",
      input: { command: "sleep 275" },
    }, { ignorable: true });
    // A second process on the same data: nothing recovers at boot here, only
    // its rehydrated watchdog fires.
    sessions.dispose();
    const rehydrated = createSessionService({
      store,
      projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined } as unknown as ProjectService,
      permissions: { evaluate: () => "ask", addRule: () => undefined, rules: () => [] } as unknown as PermissionService,
      broadcast: { event: () => undefined, projection: () => undefined },
      queue: store,
      runtimes: { forProject: async () => runtime },
      toolExecutionTimeoutMs: 30,
      toolRehydrateGraceMs: 0,
    });
    await waitFor(async () => Boolean(cutContinuation(await store.events(sessionId))));

    const events = await store.events(sessionId);
    const aborts = events.filter((event) => event.type === "turn/abort-requested");
    assert.deepEqual(aborts.map((event) => (event.data as { source?: unknown }).source), ["runtime-epoch"]);
    assert.equal(events.filter((event) => event.type === "turn/stopped").length, 1);
    assert.equal(submitted.length, 1);
    assert.match(submitted[0]!, /ship the release$/);
    rehydrated.dispose();
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config-restart safety never reconciles a session bound to another runtime", async () => {
  // 2026-10-06: an OpenCode config restart assessed every session in the
  // workspace against the OpenCode facade. Claude/Codex/Pi sessions read as a
  // binding mismatch, went epoch-pending and were reset all at once.
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:opencode",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "opencode-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  let resets = 0;
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, []),
    resetSessionOperation: async () => {
      resets += 1;
      return { kind: "confirmed", value: { backendSessionId: "backend-new" }, receipt: "backend-new" };
    },
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-foreign-restart-");
  const sessionId = "session-claude";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-claude", "owned:claude-authority");
    projection.status = "idle";
    await store.upsertProjection(projection);

    const safety = await sessions.reconcileForRuntimeRestart!(sessionId, runtime, {
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(safety, { safe: true });
    const after = await store.projection(sessionId);
    assert.equal(after?.status, "idle");
    assert.equal(after?.backendSessionId, "backend-claude");
    assert.equal(await store.reconciliation(sessionId), undefined);
    assert.equal(resets, 0);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config-restart safety refuses an unbound session with an in-flight executing operation", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:opencode",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "opencode-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, []),
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-unbound-executing-");
  const unboundSessionId = "session-unbound-executing";
  try {
    const unboundProjection = projectionFor(project, endpoint, unboundSessionId, "backend-unbound", "owned:opencode");
    delete unboundProjection.runtimeBinding;
    unboundProjection.status = "idle";
    await store.upsertProjection(unboundProjection);
    const unboundOp = await store.prepareOperation({
      sessionId: unboundSessionId,
      mutationKind: "session-create",
      intentEvent: { type: "session/create", data: { title: "in-flight create" } },
    });
    await store.claimOperation(unboundOp.operation.operationId);

    const safety = await sessions.reconcileForRuntimeRestart!(unboundSessionId, runtime, {
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
    });
    assert.equal(safety.safe, false);
    assert.match(safety.reason, /has executing operation/);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an owned identity break recovers only sessions with work eagerly; dormant ones recover on use", async () => {
  let endpoint: RuntimeEndpoint = {
    authorityId: "owned:first",
    continuity: "verified",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "first-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const lifecycle = new Set<Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0]>();
  const resets: string[] = [];
  const base = borrowedConfirmRuntime(endpoint, []);
  const runtime: AgentRuntime = {
    ...base,
    endpoint: async () => endpoint,
    resetSessionOperation: async (input, operationId) => {
      resets.push(input.sessionId);
      return base.resetSessionOperation!(input, operationId);
    },
    onLifecycle: (callback) => {
      lifecycle.add(callback);
      return { dispose: () => { lifecycle.delete(callback); } };
    },
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-lazy-");
  const logged = console.error;
  console.error = () => undefined;
  try {
    for (const id of ["session-dormant", "session-queued"]) {
      const projection = projectionFor(project, endpoint, id, `backend-${id}`);
      projection.status = "idle";
      projection.runtimeBinding!.generation = endpoint.generation;
      await store.upsertProjection(projection);
      await sessions.activate!(id);
      assert.equal((await store.projection(id))?.status, "idle");
    }
    await store.enqueue("session-queued", "waiting for the runtime", "queue");

    endpoint = {
      ...endpoint,
      authorityId: "owned:second",
      control: { kind: "owned", instanceToken: "second-instance" },
    };
    for (const callback of lifecycle) {
      callback({ type: "endpoint-replaced", authorityId: endpoint.authorityId, generation: 1, reason: "crash" });
    }

    await waitFor(() => resets.includes("session-queued"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(resets, ["session-queued"]);
    assert.equal((await store.projection("session-dormant"))?.status, "epoch-pending");

    // Opening the dormant session is what starts its replacement.
    await sessions.activate!("session-dormant");
    assert.deepEqual(resets.sort(), ["session-dormant", "session-queued"]);
    const recovered = await store.projection("session-dormant");
    assert.equal(recovered?.status, "idle");
    assert.equal(recovered?.runtimeBinding?.authorityId, "owned:second");
  } finally {
    console.error = logged;
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const sessionScopedHarness = (
  runtime: AgentRuntime,
  prefix: string,
  idleSessionRuntimes?: Parameters<typeof createSessionService>[0]["idleSessionRuntimes"],
) => {
  const base = harness(runtime, prefix);
  const retired: string[] = [];
  const sessions = createSessionService({
    store: base.store,
    projects: {
      list: async () => [base.project],
      get: async (id) => id === base.project.id ? base.project : undefined,
      add: async () => base.project,
      create: async () => base.project,
      remove: async () => undefined,
    },
    permissions: { evaluate: () => "ask", addRule: () => undefined, rules: () => [] } as unknown as PermissionService,
    broadcast: { event: () => undefined, projection: () => undefined },
    queue: base.store,
    runtimes: {
      forProject: async () => runtime,
      isSessionScoped: () => true,
      retireSession: async (sessionId) => {
        retired.push(sessionId);
        await runtime.dispose();
      },
    },
    ...(idleSessionRuntimes ? { idleSessionRuntimes } : {}),
  });
  base.sessions.dispose?.();
  return { ...base, sessions, retired };
};

test("idle per-session runtimes are released only when safe-idle", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:claude",
    continuity: "generation-only",
    generation: 1,
    url: "sdk:",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "claude" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = borrowedConfirmRuntime(endpoint, []);
  const { dir, store, project, sessions, retired } = sessionScopedHarness(
    runtime,
    "polyth-idle-runtime-",
    { sweepMs: 10, minIdleMs: 0, ttlMs: 0, maxIdle: 0 },
  );
  try {
    for (const id of ["session-idle", "session-queued", "session-superseded", "session-uncertain", "session-archived"]) {
      const projection = projectionFor(project, endpoint, id, `backend-${id}`);
      projection.status = "idle";
      projection.runtimeBinding!.generation = endpoint.generation;
      await store.upsertProjection(projection);
    }
    // Queued work keeps its runtime: dispatch needs it the moment the
    // session is admissible again.
    await store.enqueue("session-queued", "next step", "queue");
    const strand = async (sessionId: string) => {
      const uncertain = await store.prepareOperation({
        sessionId,
        mutationKind: "turn-submit",
        intentEvent: { type: "turn/intended", data: { text: "lost" }, ignorable: true },
      });
      await store.claimOperation(uncertain.operation.operationId);
      await store.settleOperation(uncertain.operation.operationId, { kind: "unknown", message: "outcome lost" });
    };
    // An `unknown` outcome older than a later confirmed epoch reset is audit
    // history: the process that owned it is gone, so it must not pin a new one.
    await strand("session-superseded");
    const supersedingReset = await confirmReset(store, "session-superseded", "backend-session-superseded");
    await store.append("session-superseded", "runtime/epoch-replaced", { resetOperationId: supersedingReset }, { ignorable: true });
    // A fresh `unknown` still protects its runtime.
    await strand("session-uncertain");
    for (const id of ["session-idle", "session-queued", "session-superseded", "session-uncertain", "session-archived"]) {
      await sessions.activate!(id);
    }
    // Archiving releases immediately, even with a queued prompt that would
    // otherwise keep an idle session's runtime: no further turn can run.
    await store.enqueue("session-archived", "never dispatched", "queue");
    await sessions.archive("session-archived");
    assert.ok(retired.includes("session-archived"), "archive retires the session-scoped runtime");

    await waitFor(() => retired.includes("session-idle") && retired.includes("session-superseded"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual([...retired].sort(), ["session-archived", "session-idle", "session-superseded"]);
    assert.equal((await store.projection("session-idle"))?.status, "idle");
    assert.equal((await store.projection("session-idle"))?.backendSessionId, "backend-session-idle");
    assert.equal((await store.projection("session-superseded"))?.status, "idle");
  } finally {
    sessions.dispose?.();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("re-provisioning releases a safe-idle runtime at any idle age and names what keeps a busy one", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:claude",
    continuity: "generation-only",
    generation: 1,
    url: "sdk:",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "claude" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = borrowedConfirmRuntime(endpoint, []);
  // No sweep, and an idle age no runtime here reaches.
  const { dir, store, project, sessions, retired } = sessionScopedHarness(
    runtime,
    "polyth-reprovision-release-",
    { sweepMs: 0, minIdleMs: 3_600_000 },
  );
  try {
    for (const id of ["session-fresh", "session-queued"]) {
      const projection = projectionFor(project, endpoint, id, `backend-${id}`);
      projection.status = "idle";
      projection.runtimeBinding!.generation = endpoint.generation;
      await store.upsertProjection(projection);
      await sessions.activate!(id);
    }
    await store.enqueue("session-queued", "next step", "queue");

    // The read-only check an automatic harness update waits on agrees with
    // the release gate and releases nothing.
    assert.equal(await sessions.runtimeReleasable!("session-queued"), false);
    assert.equal(await sessions.runtimeReleasable!("session-fresh"), true);
    assert.deepEqual(retired, []);
    assert.deepEqual(await sessions.releaseRuntimeIfIdle!("session-queued"), { released: false, blocker: "queue" });
    assert.deepEqual(await sessions.releaseRuntimeIfIdle!("session-fresh"), { released: true });
    assert.deepEqual(retired, ["session-fresh"]);
    assert.equal((await store.projection("session-fresh"))?.backendSessionId, "backend-session-fresh", "native continuity is kept");
  } finally {
    sessions.dispose?.();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a failed automatic epoch recovery releases the per-session runtime it started", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, []),
    resetSessionOperation: async () => ({
      kind: "rejected",
      code: "runtime-timeout",
      message: "reset exceeded its deadline",
    }),
  };
  const { dir, store, project, sessions, retired } = sessionScopedHarness(runtime, "polyth-epoch-release-");
  const logged = console.error;
  console.error = () => undefined;
  try {
    const projection = projectionFor(project, endpoint, "session-timeout", "backend-old", "owned:destroyed");
    projection.status = "idle";
    await store.upsertProjection(projection);

    await assert.rejects(sessions.activate!("session-timeout"), { code: "epoch-pending" });

    assert.deepEqual(retired, ["session-timeout"]);
    assert.equal((await store.projection("session-timeout"))?.status, "epoch-pending");
  } finally {
    console.error = logged;
    sessions.dispose?.();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stable owned authority recovers after a generation bump without killing the live successor", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:stable",
    continuity: "generation-only",
    generation: 2,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "stable-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  let releaseCalls = 0;
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, submitted),
    // A non-destructive read must never be needed, and a destructive release
    // would fence the still-live successor Polyth is trying to reconnect to.
    releaseExecution: async () => {
      releaseCalls += 1;
      return { kind: "rejected", code: "unsupported", message: "must not be called" };
    },
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-stable-restart-");
  const sessionId = "session-stable-restart";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:stable");
    projection.status = "epoch-pending";
    projection.runtimeControl = "owned";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      generation: 1,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);

    await sessions.send(sessionId, { text: "continue after stable restart" });

    assert.equal(releaseCalls, 0);
    const after = await store.projection(sessionId);
    assert.equal(after?.status, "idle");
    assert.equal(after?.runtimeBinding?.epoch, 1);
    assert.equal(after?.runtimeBinding?.generation, 2);
    assert.equal(after?.backendSessionId, "backend-borrowed-new");
    const marker = (await store.events(sessionId))
      .findLast((event) => event.type === "runtime/epoch-replaced");
    assert.ok(marker);
    assert.equal(
      (marker.data as { old?: { generation?: number } }).old?.generation,
      1,
    );
    assert.equal(
      (marker.data as { new?: { generation?: number } }).new?.generation,
      2,
    );
    assert.equal(submitted.length, 1);
    assert.match(submitted[0] ?? "", /continue after stable restart/);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a runtime recovery uses the harness's own limits, bounded by the model's window, and says why and where the rest is", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:stable",
    continuity: "generation-only",
    generation: 2,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "stable-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const recover = async (options: { limits?: boolean; window?: number; reachable?: boolean; private?: boolean; kept?: boolean }) => {
    const { dir, store, project, sessions } = harness(borrowedConfirmRuntime(endpoint, []), "polyth-epoch-limits-", {
      harnesses: {
        staticFeatures: () => undefined,
        recoveryLimits: (id) => options.limits && id === "roomy" ? { maxMessages: 200, maxChars: 80_000 } : undefined,
      },
      modelContextLimit: async (model, id) => model.modelID === "m" && id === "roomy" ? options.window : undefined,
      ownHistoryReachable: async () => options.reachable === true,
    });
    const sessionId = "session-limits";
    try {
      const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:stable");
      projection.runtimeControl = "owned";
      projection.resolvedHarnessId = "roomy";
      projection.model = { providerID: "p", modelID: "m" };
      if (options.private) projection.privateSession = true;
      projection.runtimeBinding = { ...projection.runtimeBinding!, generation: 1, continuity: options.kept ? "verified" : "generation-only" };
      await store.upsertProjection(projection);
      for (let i = 0; i < 60; i += 1) {
        await store.append(sessionId, "user/message", { text: i === 2 ? "OLD-DECISION: two languages" : `ask ${i}` });
        await store.append(sessionId, "assistant/message", { text: `report ${i} ${"r".repeat(2_500)}` });
      }
      await sessions.send(sessionId, { text: "go on" });
      const sent = (await store.events(sessionId)).findLast((event) => event.type === "user/message")!;
      return (sent.data as { recoveryContext?: string }).recoveryContext ?? "";
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };

  const [roomy, unknownWindow, plain, hidden, kept] = await Promise.all([
    recover({ limits: true, window: 200_000, reachable: true }),
    recover({ limits: true }),
    recover({ window: 200_000, reachable: true }),
    recover({ private: true }),
    recover({ private: true, kept: true }),
  ]);
  assert.match(roomy, /OLD-DECISION/);
  assert.ok(roomy.length > 60_000 && roomy.length <= 80_000, `${roomy.length}`);
  assert.match(roomy, /native history could not be verified/);
  assert.match(roomy, /session\.messages.*"session-limits"/);
  for (const text of [unknownWindow, plain, hidden]) {
    assert.ok(text.length > 0 && text.length <= 16_000, `${text.length}`);
    assert.doesNotMatch(text, /OLD-DECISION/);
  }
  assert.match(plain, /session\.messages/);
  assert.doesNotMatch(unknownWindow, /session\.messages/);
  assert.match(hidden, /private native session is not kept/);
  assert.match(kept, /native history could not be verified/, "Polyth kept its file, and the check failed");
  assert.doesNotMatch(kept, /is not kept/);
});

/** An epoch-pending owned session whose fresh leg's first turn is confirmed
 *  only when the test says so. Mocked timers start inside that call, so the
 *  admission bound is the only timer the test moves. */
const coldStartEpochHarness = (
  t: { mock: { timers: { enable: (options: { apis: Array<"setTimeout"> }) => void } } },
  prefix: string,
  extra: Partial<Parameters<typeof createSessionService>[0]> = {},
) => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:stable",
    continuity: "generation-only",
    generation: 2,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "stable-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  let confirmStart!: () => void;
  let startCalled!: () => void;
  const started = new Promise<void>((resolve) => { startCalled = resolve; });
  const runtime: AgentRuntime = {
    ...borrowedConfirmRuntime(endpoint, []),
    startTurnOperation: (request, operationId) => {
      submitted.push(request.text);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      startCalled();
      // The fresh native process is still starting: the prompt is admitted
      // only once it streams, which a cold start delays well past a minute.
      return new Promise((resolve) => {
        confirmStart = () => resolve({ kind: "confirmed", value: { admissionId: operationId }, receipt: operationId });
      });
    },
  };
  const built = harness(runtime, prefix, extra);
  const sessionId = "session-cold-start";
  const seed = async () => {
    const projection = projectionFor(built.project, endpoint, sessionId, "backend-old", "owned:stable");
    projection.status = "epoch-pending";
    projection.runtimeControl = "owned";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      generation: 1,
      continuity: "generation-only",
    };
    await built.store.upsertProjection(projection);
  };
  return { ...built, sessionId, seed, submitted, started, confirm: () => confirmStart() };
};

test("a fresh epoch leg's cold first turn past the ambiguity window is delivered, not held unknown", async (t) => {
  const { dir, store, sessions, sessionId, seed, submitted, started, confirm } = coldStartEpochHarness(
    t,
    "polyth-epoch-cold-start-",
  );
  try {
    await seed();
    const sending = sessions.send(sessionId, { text: "continue after the runtime was replaced" });
    await started;
    // Two minutes of native startup: past the sixty-second ambiguity window
    // for an ordinary admission, inside the startup budget of a fresh leg.
    t.mock.timers.tick(120_000);
    confirm();
    await sending;

    const after = await store.projection(sessionId);
    assert.notEqual(after?.status, "unknown");
    assert.equal(after?.runtimeBinding?.epoch, 1);
    assert.equal(submitted.length, 1);
    assert.match(submitted[0] ?? "", /continue after the runtime was replaced/);
    const submit = (await store.operations(sessionId))
      .findLast((operation) => operation.mutationKind === "turn-submit");
    assert.equal(submit?.state, "confirmed");
  } finally {
    t.mock.timers.reset();
    sessions.dispose?.();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh epoch leg that outlasts its startup budget stays unknown and is never replayed", async (t) => {
  const logged = console.error;
  console.error = () => undefined;
  const { dir, store, sessions, sessionId, seed, submitted, started } = coldStartEpochHarness(
    t,
    "polyth-epoch-cold-start-budget-",
    { runtimeStartupAwaitMs: 90_000 },
  );
  try {
    await seed();
    const sending = sessions.send(sessionId, { text: "continue after the runtime was replaced" });
    await started;
    t.mock.timers.tick(90_000);
    await assert.rejects(sending);

    // Whether the prompt reached the native leg is unproven: it must not be
    // sent again on its own.
    assert.equal(submitted.length, 1);
    const submit = (await store.operations(sessionId))
      .findLast((operation) => operation.mutationKind === "turn-submit");
    assert.equal(submit?.state, "unknown");
  } finally {
    t.mock.timers.reset();
    sessions.dispose?.();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
    // The unknown's reconciliation may still be reaching the closed store.
    await new Promise((resolve) => setTimeout(resolve, 50));
    console.error = logged;
  }
});

test("a leg that failed its native continuity check records verified continuity for the fresh session it starts", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:stable",
    continuity: "generation-only",
    generation: 2,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "stable-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const base = borrowedConfirmRuntime(endpoint, submitted);
  // Like Claude Code and Pi with HarnessContext.nativeContinuity
  // `{ verified: false }`: no promise for the old native session, a promise
  // for the one the reset starts.
  let resetDone = false;
  const runtime: AgentRuntime = {
    ...base,
    endpoint: async () => ({ ...endpoint, continuity: resetDone ? "verified" : "generation-only" }),
    resetSessionOperation: async (input, operationId) => {
      const outcome = await base.resetSessionOperation!(input, operationId);
      resetDone = true;
      return outcome;
    },
  };
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-continuity-");
  const sessionId = "session-continuity-refused";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:stable");
    projection.status = "epoch-pending";
    projection.runtimeControl = "owned";
    projection.runtimeBinding = { ...projection.runtimeBinding!, generation: 1, continuity: "verified" };
    await store.upsertProjection(projection);

    await sessions.send(sessionId, { text: "continue after a failed check" });

    const after = await store.projection(sessionId);
    assert.equal(after?.backendSessionId, "backend-borrowed-new");
    assert.equal(after?.runtimeBinding?.generation, 2);
    assert.equal(after?.runtimeBinding?.continuity, "verified", "the next process may continue the fresh session");
    assert.equal(submitted.length, 1);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stable owned authority refuses a non-successor generation", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:stable",
    continuity: "generation-only",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "stable-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-stable-nonsuccessor-");
  const sessionId = "session-stable-nonsuccessor";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:stable");
    projection.status = "epoch-pending";
    projection.runtimeControl = "owned";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      generation: 2,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);

    await assert.rejects(
      () => sessions.send(sessionId, { text: "must not guess" }),
      (error: Error & { code?: string }) => error.code === "epoch-proof-required",
    );
    assert.equal((await store.projection(sessionId))?.status, "epoch-pending");
    assert.equal(submitted.length, 0);
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("borrowed confirm starts a fresh epoch without fencing unknowns", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:replacement",
    continuity: "generation-only",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-confirm-");
  const sessionId = "session-borrowed-confirm";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "external:destroyed",
    );
    projection.status = "epoch-pending";
    projection.runtimeControl = "borrowed";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);
    const uncertain = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "uncertain prompt" } },
    });
    await store.claimOperation(uncertain.operation.operationId);
    await store.settleOperation(uncertain.operation.operationId, {
      kind: "unknown",
      message: "submission outcome was lost",
    });

    const ready = await sessions.confirmBorrowedRuntimeEpoch(sessionId);
    assert.equal(ready.status, "idle");
    assert.equal(ready.runtimeBinding?.epoch, 1);
    assert.equal(ready.backendSessionId, "backend-borrowed-new");
    assert.equal((await store.reconciliation(sessionId))?.state, "ready");
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "unknown");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "mutation/fenced"),
      false,
    );
    assert.equal(isRuntimeOperationBlocking((await store.operation(uncertain.operation.operationId))!), true);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("new send after borrowed confirm proceeds with a lingering prior-epoch unknown", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:replacement",
    continuity: "generation-only",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-send-");
  const sessionId = "session-borrowed-send";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "external:destroyed",
    );
    projection.status = "epoch-pending";
    projection.runtimeControl = "borrowed";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);
    const uncertain = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "uncertain prompt" } },
    });
    await store.claimOperation(uncertain.operation.operationId);
    await store.settleOperation(uncertain.operation.operationId, {
      kind: "unknown",
      message: "submission outcome was lost",
    });

    await sessions.confirmBorrowedRuntimeEpoch(sessionId);
    await sessions.send(sessionId, { text: "fresh prompt after confirm" });
    assert.equal(submitted.length, 1);
    assert.match(submitted[0] ?? "", /fresh prompt after confirm/);
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "unknown");
    const sent = (await store.events(sessionId))
      .filter((event) => event.type === "user/message")
      .at(-1)!;
    assert.equal((sent.data as { text?: string }).text, "fresh prompt after confirm");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("borrowed epoch-pending send refuses to auto-recover", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:replacement",
    continuity: "generation-only",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = borrowedConfirmRuntime(endpoint, []);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-refuse-send-");
  const sessionId = "session-borrowed-refuse-send";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "external:destroyed",
    );
    projection.status = "epoch-pending";
    projection.runtimeControl = "borrowed";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);

    await assert.rejects(
      () => sessions.send(sessionId, { text: "should stay blocked" }),
      (error: Error & { code?: string }) =>
        error.code === "confirmation-required" || error.code === "epoch-pending",
    );
    assert.equal((await store.projection(sessionId))?.status, "epoch-pending");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owned sessions refuse borrowed epoch confirmation", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "owned:replacement",
    continuity: "verified",
    generation: 1,
    url: "http://runtime.invalid",
    location: { directory: "/project" },
    control: { kind: "owned", instanceToken: "replacement-instance" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = runtimeFor(endpoint);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-owned-refuse-");
  const sessionId = "session-owned-refuse";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "owned:destroyed",
    );
    projection.status = "epoch-pending";
    projection.runtimeControl = "owned";
    await store.upsertProjection(projection);

    await assert.rejects(
      () => sessions.confirmBorrowedRuntimeEpoch(sessionId),
      (error: Error & { code?: string }) => error.code === "epoch-proof-required",
    );
    assert.equal((await store.projection(sessionId))?.status, "epoch-pending");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("healthy borrowed confirm refuses to manufacture an identity break", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:healthy",
    continuity: "verified",
    generation: 4,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const runtime = borrowedConfirmRuntime(endpoint, []);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-borrowed-healthy-");
  const sessionId = "session-borrowed-healthy";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-healthy");
    projection.status = "idle";
    projection.runtimeControl = "borrowed";
    await store.upsertProjection(projection);

    await assert.rejects(
      () => sessions.confirmBorrowedRuntimeEpoch(sessionId),
      (error: Error & { code?: string }) =>
        error.code === "confirmation-not-required" || error.code === "conflict",
    );
    const after = await store.projection(sessionId);
    assert.equal(after?.status, "idle");
    assert.equal(after?.backendSessionId, "backend-healthy");
    assert.equal(after?.runtimeBinding?.epoch ?? 0, 0);
    assert.equal(after?.runtimeBinding?.backendSessionId, "backend-healthy");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
    assert.equal(
      (await store.operations(sessionId)).some((operation) => operation.mutationKind === "session-reset"),
      false,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unrelated session-reset without epoch-replaced does not lift a prior unknown", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:healthy",
    continuity: "verified",
    generation: 4,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-unrelated-reset-");
  const sessionId = "session-unrelated-reset";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-healthy");
    projection.status = "idle";
    projection.runtimeControl = "borrowed";
    await store.upsertProjection(projection);
    const uncertain = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "uncertain prompt" } },
    });
    await store.claimOperation(uncertain.operation.operationId);
    await store.settleOperation(uncertain.operation.operationId, {
      kind: "unknown",
      message: "submission outcome was lost",
    });
    await confirmReset(store, sessionId, "backend-unrelated");

    // Blocked admission queues the message instead of losing it; nothing is
    // submitted and the unrelated reset still does not lift the barrier.
    assert.equal((await sessions.send(sessionId, { text: "should stay blocked" })).queued, true);
    assert.equal(submitted.length, 0);
    assert.equal((await store.operation(uncertain.operation.operationId))?.state, "unknown");
    assert.equal(
      (await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"),
      false,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("later unrelated session-reset does not become the epoch send barrier", async () => {
  const endpoint: RuntimeEndpoint = {
    authorityId: "external:replacement",
    continuity: "generation-only",
    generation: 3,
    url: "http://runtime.invalid",
    location: { directory: "/external/project" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-later-reset-");
  const sessionId = "session-later-reset";
  try {
    const projection = projectionFor(
      project,
      endpoint,
      sessionId,
      "backend-old",
      "external:destroyed",
    );
    projection.status = "epoch-pending";
    projection.runtimeControl = "borrowed";
    projection.runtimeBinding = {
      ...projection.runtimeBinding!,
      continuity: "generation-only",
    };
    await store.upsertProjection(projection);
    const prior = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "prior unknown" } },
    });
    await store.claimOperation(prior.operation.operationId);
    await store.settleOperation(prior.operation.operationId, {
      kind: "unknown",
      message: "submission outcome was lost",
    });

    await sessions.confirmBorrowedRuntimeEpoch(sessionId);
    const post = await store.prepareOperation({
      sessionId,
      mutationKind: "turn-submit",
      intentEvent: { type: "user/message", data: { text: "post-epoch unknown" } },
    });
    await store.claimOperation(post.operation.operationId);
    await store.settleOperation(post.operation.operationId, {
      kind: "unknown",
      message: "new turn outcome was lost",
    });
    await confirmReset(store, sessionId, "backend-unrelated-later");

    assert.equal(
      (await sessions.send(sessionId, { text: "post-epoch unknown must still block" })).queued,
      true,
    );
    assert.equal(submitted.length, 0);
    assert.equal((await store.operation(prior.operation.operationId))?.state, "unknown");
    assert.equal((await store.operation(post.operation.operationId))?.state, "unknown");
    const marker = (await store.events(sessionId))
      .findLast((event) => event.type === "runtime/epoch-replaced");
    assert.ok(marker);
    assert.equal(
      typeof (marker.data as { resetOperationId?: unknown }).resetOperationId,
      "string",
    );
    assert.notEqual(
      (marker.data as { resetOperationId?: string }).resetOperationId,
      post.operation.operationId,
    );
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a message sent to a dormant session behind a replaced runtime is delivered without anyone opening the chat", async () => {
  const endpoint = replacementEndpoint();
  const submitted: string[] = [];
  const runtime = borrowedConfirmRuntime(endpoint, submitted);
  const { dir, store, project, sessions } = harness(runtime, "polyth-epoch-send-dormant-");
  const sessionId = "session-send-dormant";
  try {
    const projection = projectionFor(project, endpoint, sessionId, "backend-old", "owned:destroyed");
    projection.status = "working";
    await store.upsertProjection(projection);
    await store.append(sessionId, "user/message", { text: "wait for the stable build" });
    await store.append(sessionId, "turn/started", { turnId: "turn-cut" }, { ignorable: true });
    // What a stop that found the runtime gone leaves behind: the turn is
    // closed locally, the epoch break is on record, and with no work pending
    // nothing replaced the runtime.
    await sessions.abort(sessionId).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await store.projection(sessionId))?.status, "idle");
    assert.equal((await store.reconciliation(sessionId))?.state, "blocked");
    assert.equal(submitted.length, 0);

    // Polyth restarts in between: the next process knows the break only
    // from what was persisted.
    sessions.dispose();
    const rehydrated = createSessionService({
      store,
      projects: { list: async () => [project], get: async (id: string) => id === project.id ? project : undefined } as unknown as ProjectService,
      permissions: { evaluate: () => "ask", addRule: () => undefined, rules: () => [] } as unknown as PermissionService,
      broadcast: { event: () => undefined, projection: () => undefined },
      queue: store,
      runtimes: { forProject: async () => runtime },
    });
    await rehydrated.recoverPendingWork!();
    assert.equal(submitted.length, 0, "a dormant session is not recovered eagerly");

    // A scheduled agent wakes into that session hours later.
    await rehydrated.send(sessionId, { text: "nightly wake" });
    await waitFor(async () => submitted.length === 1);
    rehydrated.dispose();

    assert.match(submitted[0]!, /nightly wake$/);
    const events = await store.events(sessionId);
    assert.ok(events.some((event) => event.type === "runtime/epoch-replaced"));
    assert.equal(deliveredQueue(events), queuedCount(events), "nothing is left waiting in the queue");
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function queuedCount(events: Awaited<ReturnType<ReturnType<typeof createStore>["events"]>>): number {
  return events.filter((event) => event.type === "queue/enqueued").length;
}
function deliveredQueue(events: Awaited<ReturnType<ReturnType<typeof createStore>["events"]>>): number {
  return events.filter((event) => event.type === "queue/dispatched").length;
}

/** An owned harness whose native session can be continued by a new process:
 *  each runtime is one generation, and the check decides what it promises. */
const resumable = (attempt: (n: number, end: () => void) => void) => {
  const state = { proven: true, generation: 1, resumes: 0, retired: 0, submitted: [] as Array<{ text: string; retold: boolean }> };
  let current: AgentRuntime | undefined;
  const create = (): AgentRuntime => {
    const submitted: string[] = [];
    const old = !state.proven;
    let fresh = false;
    const generation = ++state.generation;
    const endpoint = (): RuntimeEndpoint => ({
      authorityId: "owned:stable", continuity: old && !fresh ? "generation-only" : "verified", generation,
      url: "http://runtime.invalid", location: { directory: "/project" },
      control: { kind: "owned", instanceToken: "i" }, config: { kind: "read-only" }, authentication: { kind: "none" },
    });
    const base = borrowedConfirmRuntime(endpoint(), submitted);
    return {
      ...base,
      endpoint: async () => endpoint(),
      ensureSession: async (input) => {
        if (input.backendSessionId === "backend-old") attempt(++state.resumes, () => { state.proven = false; });
        return input.backendSessionId!;
      },
      resetSessionOperation: async (input, operationId) => { fresh = true; state.proven = true; return base.resetSessionOperation!(input, operationId); },
      startTurnOperation: async (request) => {
        state.submitted.push({ text: request.text, retold: /REMEMBER-ME/.test(JSON.stringify(request)) });
        return { kind: "confirmed", value: {} };
      },
    };
  };
  return { state, pool: { forProject: async () => current ??= create(), retireSession: async () => { state.retired += 1; current = undefined; } } };
};
const resumeFailure = (nativeResume: "refused" | "not-started") => Object.assign(new Error("claude exited with code 1"), { nativeResume });

const withResumable = async (
  attempt: Parameters<typeof resumable>[0],
  run: (f: ReturnType<typeof harness> & { state: ReturnType<typeof resumable>["state"]; sessionId: string }) => Promise<void>,
) => {
  const fake = resumable(attempt);
  const f = harness(await fake.pool.forProject(), "polyth-resume-", { runtimes: fake.pool as never });
  const sessionId = "session-resume";
  try {
    const endpoint = (await (await fake.pool.forProject()).endpoint!())!;
    const projection = projectionFor(f.project, endpoint, sessionId, "backend-old");
    projection.status = "idle";
    projection.runtimeControl = "owned";
    projection.privateSession = true;
    projection.runtimeBinding = { ...projection.runtimeBinding!, generation: 1 };
    await f.store.upsertProjection(projection);
    await f.store.append(sessionId, "user/message", { text: "REMEMBER-ME" });
    await f.store.append(sessionId, "assistant/message", { text: "ok" });
    await run({ ...f, state: fake.state, sessionId });
  } finally {
    await f.store.close();
    rmSync(f.dir, { recursive: true, force: true });
  }
};

test("a refused resume goes on from one retelling in the same send, and the next message is an ordinary one", async () => {
  await withResumable((_n, end) => { end(); throw resumeFailure("refused"); }, async ({ sessions, store, state, sessionId }) => {
    await sessions.send(sessionId, { text: "go on" });
    await waitFor(() => state.submitted.length === 1);
    assert.deepEqual(state.submitted, [{ text: state.submitted[0]!.text, retold: true }]);
    assert.equal(state.resumes, 1, "the refused file is not tried again");
    const epochs = async () => (await store.events(sessionId)).filter((event) => event.type === "runtime/epoch-replaced").length;
    assert.equal(await epochs(), 1);
    await store.append(sessionId, "turn/stopped", { reason: "completed" });
    await sessions.send(sessionId, { text: "and again" });
    await waitFor(async () => state.submitted.length === 2 || (await store.queueList(sessionId)).length > 0);
    assert.equal(await epochs(), 1);
    assert.equal(state.resumes, 1);
  });
});

test("a resume that failed for another reason keeps the native session: the next message continues it", async () => {
  await withResumable((n) => { if (n === 1) throw resumeFailure("not-started"); }, async ({ sessions, store, state, sessionId }) => {
    await assert.rejects(sessions.send(sessionId, { text: "go on" }), /exited with code 1/);
    assert.equal(state.submitted.length, 0);
    assert.equal(state.retired, 1, "the dead runtime is not reused");
    assert.equal((await store.projection(sessionId))?.status, "idle", "nothing was started, so nothing is unknown");
    await sessions.send(sessionId, { text: "go on" });
    await waitFor(() => state.submitted.length === 1);
    assert.equal(state.submitted[0]!.retold, false);
    assert.equal(state.resumes, 2);
    assert.equal((await store.projection(sessionId))?.backendSessionId, "backend-old");
    assert.ok(!(await store.events(sessionId)).some((event) => event.type === "runtime/epoch-replaced"));
  });
});

test("a refusal whose proof could not be ended is tried once more, never forever", async () => {
  await withResumable(() => { throw resumeFailure("refused"); }, async ({ sessions, state, sessionId }) => {
    await assert.rejects(sessions.send(sessionId, { text: "go on" }));
    assert.equal(state.resumes, 2);
    assert.equal(state.submitted.length, 0);
  });
});
