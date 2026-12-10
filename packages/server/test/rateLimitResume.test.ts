// Provider rate-limit auto-resume: a turn/stopped carrying a retry hint plans
// a resume on the projection + persists it on the terminal event; cancelResume
// clears it; resumeNow re-sends the last user message (optionally on a new
// model, which sticks as the session model).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createStore } from "@polyth/session";
import type {
  AgentRuntime, Project, ProjectService, RuntimeEndpoint, RuntimeEvent,
  RuntimeObservation, RuntimeSessionBinding, RuntimeSnapshot,
} from "@polyth/contracts";
import { createSessionService, type Broadcaster } from "../src/sessions.ts";
import { REQUEST_RETRY_MAX_ATTEMPTS } from "../src/resume.ts";
import type { PermissionService } from "@polyth/permissions";

// Captured so `flush` keeps real time while a test mocks the resume timer.
const realSetTimeout = setTimeout;
const flush = () => new Promise((r) => realSetTimeout(r, 20));

function harness(existingDbPath?: string, options: { compaction?: boolean } = {}) {
  const calls: string[] = [];
  const listeners = new Set<(sessionId: string, ev: RuntimeEvent) => void>();
  const observers = new Set<(sessionId: string, observation: RuntimeObservation) => void>();
  const startedTexts: string[] = [];
  const emit = (sessionId: string, ev: RuntimeEvent) => {
    for (const l of listeners) l(sessionId, ev);
  };
  const endpoint: RuntimeEndpoint = {
    authorityId: "fake-runtime",
    continuity: "verified",
    generation: 1,
    url: "http://fake.invalid",
    location: { directory: "/fake" },
    control: { kind: "borrowed", source: "external" },
    config: { kind: "read-only" },
    authentication: { kind: "none" },
  };
  const rt: AgentRuntime & {
    endpoint(): Promise<RuntimeEndpoint>;
    reconcile(b: RuntimeSessionBinding & { reconciliationOrdinal?: number }): Promise<RuntimeSnapshot>;
  } = {
    capabilities: async () => ({
      streaming: true, permissions: true, questions: true, compaction: options.compaction === true, subagents: false,
    }),
    ...(options.compaction ? { compact: async () => { calls.push("compact"); } } : {}),
    models: async () => [],
    agents: async () => [],
    ensureSession: async (c) => `be_${c.sessionId}`,
    sessions: async () => [],
    history: async () => [],
    startTurn: async (req) => {
      startedTexts.push(req.text);
      calls.push(`start:${req.text}`);
      emit(req.sessionId, { type: "turn/started", turnId: `t${startedTexts.length}` });
    },
    abort: async (sessionId) => emit(sessionId, { type: "turn/stopped", reason: "aborted" }),
    replyPermission: async () => {},
    replyQuestion: async () => {},
    endpoint: async () => endpoint,
    reconcile: async (binding) => ({
      authorityId: binding.authorityId,
      generation: binding.generation,
      location: binding.location,
      backendSessionId: binding.backendSessionId!,
      reconciliationOrdinal: binding.reconciliationOrdinal ?? 1,
      state: { value: "idle", watermark: "1", comparison: { domain: "test", order: 1 } },
      completeness: { events: "partial", permissions: "partial", questions: "partial" },
      permissions: [],
      questions: [],
      events: [],
    }),
    onEvent(cb) { listeners.add(cb); return { dispose: () => listeners.delete(cb) }; },
    onObservation(cb) { observers.add(cb); return { dispose: () => observers.delete(cb) }; },
    dispose: async () => {},
  };

  const dir = existingDbPath ? dirname(existingDbPath) : mkdtempSync(join(tmpdir(), "polyth-ratelimit-"));
  const dbPath = existingDbPath ?? join(dir, "s.db");
  const store = createStore(dbPath);
  const project: Project = { id: "p1", path: dir, name: "p", createdAt: 1 };
  const projects: ProjectService = {
    list: async () => [project],
    get: async (id) => (id === "p1" ? project : undefined),
    add: async () => project,
    create: async () => project,
    remove: async () => {},
  };
  const permissions = {
    evaluate: () => "ask", addRule: () => {}, rules: () => [],
  } as unknown as PermissionService;
  const projections: Record<string, unknown>[] = [];
  const broadcast: Broadcaster = {
    event: () => {},
    projection: (p) => { projections.push(p as Record<string, unknown>); },
  };
  const sessions = createSessionService({
    store, projects, permissions, broadcast, queue: store,
    runtimes: { forProject: async () => rt },
  });
  const observe = (sessionId: string, event: RuntimeEvent, ordinal: number) => {
    const observation: RuntimeObservation = {
      channel: "sse",
      entityKey: `${event.type}:${"turnId" in event ? event.turnId : "x"}`,
      identity: {
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
        location: endpoint.location,
        backendSessionId: `be_${sessionId}`,
        artifactKind: "turn",
        entityId: "turnId" in event && event.turnId ? String(event.turnId) : event.type,
        revision: `retry-${Date.now()}-${Math.random()}`,
      },
      reconciliationOrdinal: ordinal,
      events: [event],
    };
    for (const cb of observers) cb(sessionId, observation);
  };
  return { sessions, store, emit, observe, startedTexts, calls, dbPath, endpoint };
}

const LIMIT_STOP: Extract<RuntimeEvent, { type: "turn/stopped" }> = {
  type: "turn/stopped",
  turnId: "t1",
  reason: "error",
  error: "429 rate limit exceeded",
  retry: { scope: "rate", provider: "anthropic", retryAfterSec: 30 },
};

test("a rate-limit stop plans a resume on the projection and the terminal event", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();

  h.emit(id, LIMIT_STOP);
  await flush();

  const proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.ok(proj?.resume, "projection.resume should be set");
  assert.equal(proj!.resume!.scope, "rate");
  assert.equal(proj!.resume!.attempt, 1);
  assert.ok(proj!.resume!.resumeAt > Date.now());

  const stop = (await h.store.events(id)).findLast((e) => e.type === "turn/stopped");
  const retry = (stop!.data as { retry?: { resumeAt?: number; attempt?: number } }).retry;
  assert.equal(retry?.attempt, 1);
  assert.ok((retry?.resumeAt ?? 0) > Date.now());
  await h.store.close();
});

test("a limit stop without a parsed wait honours the reset its error text states", async () => {
  // Pi relays OpenCode Go's 429 with only a classification; the reset lives in
  // the message. Without reading it the session hammered the provider every
  // 15 min for hours.
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();

  const before = Date.now();
  h.emit(id, {
    type: "turn/stopped",
    turnId: "t1",
    reason: "error",
    code: "rate-limited",
    error: '429: {"type":"GoUsageLimitError","message":"OpenCode Go usage limit reached (5-hour, resets in 1h 51m)."}',
    retry: { scope: "rate", provider: "opencode-go", retryable: true },
  });
  await flush();

  const proj = await h.store.projection(id);
  assert.equal(proj!.resume!.retryAfterSec, 6660);
  assert.ok(proj!.resume!.resumeAt >= before + 6660_000);
  const stop = (await h.store.events(id)).findLast((e) => e.type === "turn/stopped");
  const retry = (stop!.data as { retry?: { resumeAt?: number; retryAfterSec?: number } }).retry;
  assert.equal(retry?.retryAfterSec, 6660);
  assert.equal(retry?.resumeAt, proj!.resume!.resumeAt);
  await h.store.close();
});

test("a repeated identical limit stop with no stated reset backs off instead of resending every 30 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  const waitFor = async (done: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100 && !await done(); i += 1) await flush();
    assert.ok(await done(), "timed out");
  };

  for (const [index, waitSec] of [30, 60, 120, 300, 600, 900, 900].entries()) {
    const reconciliation = await h.store.reconciliation(id);
    h.observe(id, {
      type: "turn/stopped",
      turnId: `t${index + 1}`,
      reason: "error",
      error: "You've hit your usage limit.",
      retry: { scope: "quota", provider: "openai" },
    }, reconciliation!.ordinal);
    await waitFor(async () => (await h.store.projection(id))?.resume?.attempt === index + 1);
    assert.equal((await h.store.projection(id))!.resume!.resumeAt, Date.now() + waitSec * 1000);

    t.mock.timers.tick(waitSec * 1000 - 1);
    await flush();
    assert.equal(h.startedTexts.length, index + 1, "no resend before the wait elapses");
    t.mock.timers.tick(1);
    await waitFor(async () => h.startedTexts.length === index + 2
      && (await h.store.projection(id))?.resume === undefined);
  }
  await h.store.close();
});

test("observation-path rate-limit stop still plans a durable resume", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  const reconciliation = await h.store.reconciliation(id);
  assert.ok(reconciliation, "wired session should have a reconciliation ordinal");
  h.observe(id, LIMIT_STOP, reconciliation.ordinal);
  const started = Date.now();
  while (!(await h.store.projection(id))?.resume) {
    if (Date.now() - started > 2000) throw new Error("timed out waiting for observation resume");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.equal(proj!.resume!.scope, "rate");
  const stop = (await h.store.events(id)).findLast((event) => event.type === "turn/stopped");
  const retry = (stop!.data as { retry?: { resumeAt?: number; attempt?: number } }).retry;
  assert.equal(retry?.attempt, 1);
  assert.ok((retry?.resumeAt ?? 0) > Date.now() - 1000);
  await h.store.close();
});

test("cancelResume clears the plan and records turn/resume-cancelled", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();

  await h.sessions.cancelResume!(id);

  const proj = await h.store.projection(id);
  assert.equal(proj?.resume, undefined);
  assert.equal(proj?.status, "failed");
  const cancelled = (await h.store.events(id)).find((e) => e.type === "turn/resume-cancelled");
  assert.equal((cancelled!.data as { reason?: string }).reason, "user");
  await h.store.close();
});

test("Stop on a session waiting out a limit cancels the resume timer", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();
  assert.ok((await h.store.projection(id))?.resume, "the limit stop should plan a resume");

  await h.sessions.abort(id, { source: "subagent-dock" });
  await flush();

  const proj = await h.store.projection(id);
  assert.equal(proj?.resume, undefined);
  assert.equal(proj?.autoRetry, undefined);
  const cancelled = (await h.store.events(id)).find((e) => e.type === "turn/resume-cancelled");
  assert.equal((cancelled!.data as { reason?: string }).reason, "user");
  // Nothing was resent: the only started turn is the original send.
  assert.equal(h.startedTexts.length, 1);
  await h.store.close();
});

test("resumeNow re-sends the last user message and switches the session model", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();

  await h.sessions.resumeNow!(id, { providerID: "openai", modelID: "gpt-5" });
  await flush();

  assert.deepEqual(h.startedTexts, ["keep going", "keep going"]);
  const proj = await h.store.projection(id);
  assert.equal(proj?.resume, undefined);
  assert.deepEqual(proj?.model, { providerID: "openai", modelID: "gpt-5" });
  const um = (await h.store.events(id)).filter((e) => e.type === "user/message");
  assert.equal(um.length, 2);
  assert.equal((um[1]!.data as { autoResume?: boolean }).autoResume, true);
  await h.store.close();
});

test("a new user send clears the pending resume before admitting the superseding turn", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "original" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();
  assert.ok((await h.store.projection(id))?.resume);

  await h.sessions.send(id, { text: "superseding turn" });
  await flush();
  assert.deepEqual(h.startedTexts, ["original", "superseding turn"]);
  assert.equal((await h.store.projection(id))?.resume, undefined);
  await assert.rejects(() => h.sessions.resumeNow!(id), /no pending resume|no-resume/);
  await h.store.close();
});

test("a background-task wake waits out the limit instead of cancelling it, then reaches the agent", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();
  const wake = "A background task you started has finished while no turn was running.\nTask: b1";
  h.emit(id, { type: "runtime/wake-requested", wakeId: "note-1", reason: "background-task", text: wake });
  await flush();

  assert.deepEqual(h.startedTexts, ["keep going"], "the wake does not run into the limit");
  assert.ok((await h.store.projection(id))?.resume, "the countdown survives");
  assert.equal((await h.store.events(id)).some((e) => e.type === "turn/resume-cancelled"), false);

  await h.sessions.resumeNow!(id);
  await flush();
  h.emit(id, { type: "turn/stopped", turnId: "t2", reason: "completed" });
  await flush();
  assert.deepEqual(h.startedTexts, ["keep going", "keep going", wake]);
  const woken = (await h.store.events(id)).filter((e) => e.type === "user/message"
    && (e.data as { text?: string }).text === wake);
  assert.equal(woken.length, 1);
  assert.equal((woken[0]!.data as { hiddenUserMessage?: boolean }).hiddenUserMessage, true);
  await h.store.close();
});

test("resumeNow with no pending resume rejects", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "hi" });
  await flush();
  await assert.rejects(() => h.sessions.resumeNow!(id), /no pending resume|no-resume/);
  await h.store.close();
});

test("a non-limit error stop leaves no resume plan", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "hi" });
  await flush();
  h.emit(id, { type: "turn/stopped", turnId: "t1", reason: "error", error: "boom" });
  await flush();
  const proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.equal(proj?.resume, undefined);
  await h.store.close();
});

test("server restart repairs a pending resume that lacks its terminal event", async () => {
  const first = harness();
  const { id } = await first.sessions.create({ projectId: "p1", title: "T" });
  await first.sessions.send(id, { text: "keep going" });
  await flush();

  const events = await first.store.events(id);
  const user = events.findLast((event) => event.type === "user/message");
  assert.ok(user);
  const projection = await first.store.projection(id);
  assert.ok(projection);
  const resumeAt = Date.now() + 50;
  await first.store.upsertProjection({
    ...projection,
    status: "idle",
    resume: {
      scope: "rate",
      provider: "anthropic",
      retryAfterSec: 60,
      resumeAt,
      attempt: 1,
      userMessageSeq: user.seq,
    },
  });
  await first.store.close();

  const second = harness(first.dbPath);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const repaired = await second.store.events(id);
  const stop = repaired.findLast((event) => event.type === "turn/stopped");
  assert.ok(stop, "restart should append the missing terminal event");
  const retry = (stop.data as { retry?: { resumeAt?: number; attempt?: number } }).retry;
  assert.equal(retry?.attempt, 1);
  assert.equal(retry?.resumeAt, resumeAt);
  assert.deepEqual(second.startedTexts, ["keep going"]);
  const messages = repaired.filter((event) => event.type === "user/message");
  assert.equal((messages.at(-1)?.data as { autoResume?: boolean }).autoResume, true);
  assert.equal((await second.store.projection(id))?.resume, undefined);
  await second.store.close();
});

test("server restart drops a resend an older server planned for a keep-alive, and its failure", async () => {
  const first = harness();
  const { id } = await first.sessions.create({ projectId: "p1", title: "T" });
  await first.sessions.send(id, { text: "real work" });
  await flush();
  first.emit(id, { type: "assistant/message", partId: "p1", text: "done" });
  first.emit(id, { type: "turn/stopped", turnId: "t1", reason: "completed" });
  await flush();
  await first.sessions.send(id, { text: "keep-alive", keepAlive: true });
  await flush();
  first.emit(id, { type: "turn/stopped", turnId: "t2", reason: "completed" });
  await flush();

  // What an older server left once the keep-alive met a limit: a failed chat
  // with the keep-alive planned for resending.
  const keepAlive = (await first.store.events(id)).findLast((event) => event.type === "user/message");
  assert.equal((keepAlive?.data as { keepAlive?: unknown }).keepAlive, true);
  const projection = await first.store.projection(id);
  assert.ok(projection && keepAlive);
  await first.store.upsertProjection({
    ...projection,
    status: "failed",
    resume: { scope: "rate", provider: "anthropic", resumeAt: Date.now() + 50, attempt: 1, userMessageSeq: keepAlive.seq },
  });
  await first.store.close();

  const second = harness(first.dbPath);
  await new Promise((resolve) => setTimeout(resolve, 200));

  const healed = await second.store.projection(id);
  assert.equal(healed?.resume, undefined);
  assert.equal(healed?.status, "idle");
  assert.deepEqual(second.startedTexts, [], "the keep-alive is not resent as an ordinary turn");
  const events = await second.store.events(id);
  assert.equal(events.findLast((event) => event.type === "user/message")?.seq, keepAlive.seq);
  assert.ok(events.some((event) => event.type === "turn/resume-cancelled"));
  await second.store.close();
});

test("compact before proceeding: resumeNow compacts the native context, then resends", async () => {
  const h = harness(undefined, { compaction: true });
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();
  h.emit(id, LIMIT_STOP);
  await flush();

  await h.sessions.setResumeCompact!(id, true);
  assert.equal((await h.store.projection(id))?.resume?.compactFirst, true);
  await h.sessions.setResumeCompact!(id, false);
  assert.equal((await h.store.projection(id))?.resume?.compactFirst, undefined);
  await h.sessions.setResumeCompact!(id, true);

  await h.sessions.resumeNow!(id);
  await flush();

  assert.deepEqual(h.calls, ["start:keep going", "compact", "start:keep going"]);
  assert.equal((await h.store.projection(id))?.resume, undefined);
  await h.store.close();
});

test("compact before proceeding: the scheduled resume compacts once, then resends", async () => {
  const first = harness(undefined, { compaction: true });
  const { id } = await first.sessions.create({ projectId: "p1", title: "T" });
  await first.sessions.send(id, { text: "keep going" });
  await flush();
  first.emit(id, LIMIT_STOP);
  await flush();
  await first.sessions.setResumeCompact!(id, true);
  const projection = await first.store.projection(id);
  assert.ok(projection?.resume);
  // Bring the wait forward: a restart re-arms the plan and fires it now.
  await first.store.upsertProjection({ ...projection, resume: { ...projection.resume, resumeAt: Date.now() + 50 } });
  await first.store.close();

  const second = harness(first.dbPath, { compaction: true });
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.deepEqual(second.calls, ["compact", "start:keep going"]);
  assert.equal((await second.store.projection(id))?.resume, undefined);
  await second.store.close();
});

test("setResumeCompact with no pending resume rejects", async () => {
  const h = harness(undefined, { compaction: true });
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await assert.rejects(h.sessions.setResumeCompact!(id, true), (err: { code?: string }) => err.code === "no-resume");
  await h.store.close();
});

// A provider that refuses the SELECTED MODEL is recoverable, but never by
// waiting and never by Polyth substituting a model on the user's behalf.
const MODEL_UNAVAILABLE_STOP: Extract<RuntimeEvent, { type: "turn/stopped" }> = {
  type: "turn/stopped",
  turnId: "t1",
  reason: "error",
  error: "403 MODEL_NOT_IN_PLAN: this model is available in higher plans",
  code: "model-unavailable",
};

test("an unavailable model fails the turn without a resume plan and recovers on an explicit switch", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();

  h.emit(id, MODEL_UNAVAILABLE_STOP);
  await flush();

  const proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.equal(proj?.resume, undefined, "an unavailable model must never auto-resume");
  const stop = (await h.store.events(id)).findLast((e) => e.type === "turn/stopped");
  assert.equal((stop!.data as { code?: string }).code, "model-unavailable");
  assert.equal((stop!.data as { retry?: unknown }).retry, undefined);
  assert.equal((await h.store.events(id)).filter((e) => e.type === "user/message").length, 1);

  // Without an explicit choice there is nothing to continue on: no fallback.
  await assert.rejects(() => h.sessions.resumeNow!(id), /no pending resume|no-resume/);

  await h.sessions.resumeNow!(id, { providerID: "openai", modelID: "gpt-5" });
  await flush();

  assert.deepEqual(h.startedTexts, ["keep going", "keep going"]);
  assert.deepEqual((await h.store.projection(id))?.model, { providerID: "openai", modelID: "gpt-5" });
  assert.equal((await h.store.events(id)).filter((e) => e.type === "session/created").length, 1);
  await h.store.close();
});

test("a late error observation does not relabel an aborted turn as failed", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();

  await h.sessions.abort(id, { source: "composer" });
  await flush();
  assert.equal((await h.store.projection(id))?.status, "idle");
  const abort = (await h.store.events(id)).findLast((event) => event.type === "turn/abort-requested");
  assert.equal((abort?.data as { source?: string }).source, "composer");
  const stopsBefore = (await h.store.events(id)).filter((event) => event.type === "turn/stopped");
  assert.equal(stopsBefore.length, 1);
  assert.equal((stopsBefore[0]!.data as { reason?: string }).reason, "aborted");

  const reconciliation = await h.store.reconciliation(id);
  assert.ok(reconciliation, "wired session should have a reconciliation ordinal");
  h.observe(id, {
    type: "turn/stopped",
    turnId: "late-error",
    reason: "error",
    error: "session failed",
  }, reconciliation.ordinal);
  for (let i = 0; i < 8; i++) await flush();

  assert.equal((await h.store.projection(id))?.status, "idle");
  const stops = (await h.store.events(id)).filter((event) => event.type === "turn/stopped");
  assert.equal(stops.length, 1);
  assert.equal((stops[0]!.data as { reason?: string }).reason, "aborted");
  await h.store.close();
});

test("a refused request retries a bounded number of times and then settles as a failure", async () => {
  const h = harness();
  const { id } = await h.sessions.create({ projectId: "p1", title: "T" });
  await h.sessions.send(id, { text: "keep going" });
  await flush();

  const REQUEST_STOP: Extract<RuntimeEvent, { type: "turn/stopped" }> = {
    type: "turn/stopped",
    turnId: "t1",
    reason: "error",
    error: '400: {"message":"{\"message\":\"invalid request error trace_id: abc\"}"}',
    retry: { scope: "request", provider: "commandcode", retryable: true },
  };

  h.emit(id, REQUEST_STOP);
  await flush();
  let proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.equal(proj?.resume?.scope, "request");
  assert.equal(proj?.resume?.attempt, 1);
  assert.equal(proj?.resume?.maxAttempts, REQUEST_RETRY_MAX_ATTEMPTS);
  assert.equal(proj?.autoRetry?.attempts, 1);
  const firstStop = (await h.store.events(id)).findLast((event) => event.type === "turn/stopped");
  assert.equal(
    (firstStop?.data as { retry?: { maxAttempts?: number } }).retry?.maxAttempts,
    REQUEST_RETRY_MAX_ATTEMPTS,
  );

  // Each retry is a hidden auto-resume resend plus its own turn. The attempt
  // budget survives both, which is exactly what makes the program bounded:
  // `turn/started` clears the pending wait but not the chain budget.
  for (const attempt of [2, 3]) {
    await h.store.append(id, "user/message", {
      text: "keep going", hiddenUserMessage: true, autoResume: true,
    });
    h.emit(id, { type: "turn/started", turnId: `t${attempt}` });
    await flush();
    assert.equal((await h.store.projection(id))?.resume, undefined);
    assert.equal((await h.store.projection(id))?.autoRetry?.attempts, attempt - 1);
    h.emit(id, { ...REQUEST_STOP, turnId: `t${attempt}` });
    await flush();
    proj = await h.store.projection(id);
    assert.equal(proj?.resume?.attempt, attempt);
  }

  // Budget spent: the next refusal is an ordinary failure with no resume plan,
  // so the person keeps the explicit retry instead of an endless resend loop.
  await h.store.append(id, "user/message", { text: "keep going", hiddenUserMessage: true, autoResume: true });
  h.emit(id, { type: "turn/started", turnId: "t4" });
  await flush();
  h.emit(id, { ...REQUEST_STOP, turnId: "t4" });
  await flush();
  proj = await h.store.projection(id);
  assert.equal(proj?.status, "failed");
  assert.equal(proj?.resume, undefined);
  assert.equal(proj?.autoRetry, undefined);
  const stops = (await h.store.events(id)).filter((event) => event.type === "turn/stopped");
  assert.equal(stops.length, 4);
  assert.equal((stops.at(-1)!.data as { retry?: unknown }).retry, undefined);
  await h.store.close();
});
