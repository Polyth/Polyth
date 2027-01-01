import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  CreateSessionInput,
  DelegatedIsolationDto,
  HarnessContext,
  HarnessSelection,
  JsonObject,
  Project,
  ProjectService,
  SessionProjection,
  SessionService,
  SessionSummaryPage,
  SessionSummaryQuery,
  SpaceContext,
  ToolExecutionContext,
  UserTurnInput,
} from "@polyth/contracts";
import {
  createServerServiceRegistry,
  SERVER_DELEGATION_GATE,
  SERVER_DELEGATION_POLICY,
  SERVER_MODEL_ROUTING,
  SERVER_RUNTIME_CATALOG,
  SERVER_SESSION_ISOLATION,
  SERVER_SESSION_WATCHES,
  serverServiceKey,
  type ServerPackageHost,
  type ServerSessionIsolationService,
  type ServerSessionWatchDto,
} from "@polyth/plugins";
import { SessionOutputCache } from "@polyth/session/output-cache";
import { createCapabilityContributionRegistry } from "../src/contextualCapabilities.ts";
import { registerPolythSessionControl } from "../src/sessionControlTool.ts";

const space: SpaceContext = {
  spaceId: "space-a",
  spaceSlug: "space-a",
  userId: "user-a",
  role: "owner",
  deployment: "local-trusted",
  storageDir: "/tmp/polyth-space-a",
};

const context: HarnessContext = {
  space,
  spaceId: space.spaceId,
  projectId: "p1",
  cwd: "/projects/p1",
};

const toolContext: ToolExecutionContext = {
  sessionId: "caller",
  spaceId: space.spaceId,
  projectId: "p1",
  cwd: "/projects/p1",
};

const projection = (
  id: string,
  projectId = "p1",
  title = id,
): SessionProjection => ({
  id,
  projectId,
  title,
  status: "idle",
  createdAt: 1,
  updatedAt: 1,
});

test("polyth tool can discover projects and autonomously orchestrate canonical child sessions", async () => {
  const projects: Project[] = [
    { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 },
    { id: "p2", name: "External", path: "/projects/p2", spaceId: space.spaceId, createdAt: 1 },
  ];
  const projectService = {
    async list() { return projects; },
    async get(id: string) { return projects.find((project) => project.id === id); },
  } as unknown as ProjectService;

  const rows = new Map<string, SessionProjection>([
    ["caller", projection("caller", "p1", "Parent")],
    ["other-project", projection("other-project", "p2", "Foreign")],
  ]);
  const createdInputs: CreateSessionInput[] = [];
  const sends: unknown[] = [];
  const switches: unknown[] = [];
  const delegatedReplies: unknown[] = [];

  const sessions = {
    async create(input: CreateSessionInput) {
      createdInputs.push(input);
      const row: SessionProjection = {
        ...projection(`spawned-${input.projectId}`, input.projectId, input.title ?? ""),
        ...(input.parentId ? { parentId: input.parentId } : {}),
        ...(input.harness ? { harness: input.harness } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.agent ? { agent: input.agent } : {}),
      };
      rows.set(row.id, row);
      return { id: row.id };
    },
    async list() { return [...rows.values()]; },
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async events(_id: string) {
      return [
        { seq: 1, time: 1, type: "turn/stopped", data: { reason: "error" } },
        { seq: 2, time: 2, type: "assistant/message", data: { text: "diagnostic answer", reasoning: "never expose this" } },
      ];
    },
    async debug(_id: string) {
      return {
        status: "idle",
        eventCount: 2,
        latestSeq: 2,
        runtime: { attached: true, activeTurn: false, admissionPending: false },
        queue: [],
        pending: { permissions: [], questions: [], secrets: [] },
        recentErrors: [{ seq: 1, time: 1, type: "turn/stopped", message: "error" }],
      };
    },
    async send(id: string, input: UserTurnInput) {
      sends.push({ id, input });
      return { turnId: `turn-${id}` };
    },
    async abort(_id: string) {},
    async archive(id: string) {
      const row = rows.get(id)!;
      rows.set(id, { ...row, status: "archived", updatedAt: row.updatedAt + 1 });
    },
    async restore(id: string) {
      const row = rows.get(id)!;
      rows.set(id, { ...row, status: "idle", updatedAt: row.updatedAt + 1 });
    },
    async fork(id: string, _atSeq?: number) {
      const source = rows.get(id)!;
      const fork = { ...source, id: `${id}-fork`, title: `${source.title} fork` };
      rows.set(fork.id, fork);
      return { id: fork.id };
    },
    async replyDelegatedPermission(...args: unknown[]) {
      delegatedReplies.push(args);
    },
    async switchHarness(id: string, selection: HarnessSelection, timing?: "after-turn" | "stop-now") {
      switches.push({ id, selection, timing });
      const row = rows.get(id)!;
      const resolvedHarnessId = selection.mode === "pinned" ? selection.harnessId : "opencode";
      const next = { ...row, harness: selection, resolvedHarnessId, updatedAt: row.updatedAt + 1 };
      rows.set(id, next);
      return next;
    },
  } as unknown as SessionService;

  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const watchRows: ServerSessionWatchDto[] = [];
  services.provide(SERVER_SESSION_WATCHES, {
    async create(_space, input) {
      const watch: ServerSessionWatchDto = {
        id: `watch-${watchRows.length + 1}`,
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        events: input.events ?? ["completed", "error", "aborted"],
        delivery: input.delivery ?? "wake",
        once: input.once !== false,
        ...(input.each ? { each: true } : {}),
        createdAt: watchRows.length + 1,
      };
      watchRows.push(watch);
      return watch;
    },
    async list(_space, input = {}) {
      return watchRows.filter((watch) =>
        (!input.sourceSessionId || watch.sourceSessionId === input.sourceSessionId)
        && (!input.targetSessionId || watch.targetSessionId === input.targetSessionId));
    },
    async remove(_space, id, targetSessionId) {
      const index = watchRows.findIndex((watch) =>
        watch.id === id && (!targetSessionId || watch.targetSessionId === targetSessionId));
      if (index < 0) return false;
      watchRows.splice(index, 1);
      return true;
    },
  });
  const host = {
    services,
    forSpace: (ctx: SpaceContext) => {
      assert.equal(ctx.spaceId, space.spaceId);
      return { projects: projectService, sessions };
    },
  } as unknown as ServerPackageHost;

  const registration = registerPolythSessionControl(host);
  const [descriptor] = registry.resolve(context);
  assert.equal(descriptor?.id, "harness-runtime.polyth-control");
  assert.equal(descriptor?.kind, "tool");
  assert.equal(descriptor?.kind === "tool" ? descriptor.name : undefined, "polyth");

  const execute = registry.executor("harness-runtime.polyth-control");
  assert.ok(execute);

  const projectList = JSON.parse((await execute!({ action: "project.list" }, toolContext)).output) as {
    currentProjectId: string;
    projects: Array<{ id: string; name: string }>;
  };
  assert.equal(projectList.currentProjectId, "p1");
  assert.deepEqual(projectList.projects.map((project) => project.id), ["p1", "p2"]);

  await assert.rejects(
    () => execute!({ action: "session.create", parameters: {} }, toolContext),
    /title is required/,
  );

  await assert.rejects(
    () => execute!({
      action: "agent.spawn",
      parameters: { projectId: "p2", title: "Illegal cross-project child" },
    }, toolContext),
    /cannot cross project boundaries/,
  );

  const created = await execute!({
    action: "agent.spawn",
    parameters: {
      title: "  Fix   mobile navigation  ",
      prompt: "Audit and fix the mobile project navigator.",
      harnessId: "claude",
      model: { providerID: "anthropic", modelID: "claude-sonnet" },
      watchCaller: true,
    },
  }, toolContext);
  assert.match(created.output, /Fix mobile navigation/);
  const linkOf = (output: string): string => (JSON.parse(output) as { session: { link: string } }).session.link;
  assert.equal(linkOf(created.output), "[@Fix mobile navigation](polyth://session/spawned-p1)",
    "a result about one chat hands the agent the link that names it to the person");
  assert.deepEqual(created.metadata, {
    action: "agent.spawn",
    projectId: "p1",
    parentSessionId: "caller",
    childSessionId: "spawned-p1",
    childTitle: "Fix mobile navigation",
  });
  assert.deepEqual(createdInputs[0], {
    projectId: "p1",
    title: "Fix mobile navigation",
    parentId: "caller",
    delegated: true,
    harness: { mode: "pinned", harnessId: "claude" },
    model: { providerID: "anthropic", modelID: "claude-sonnet" },
  });
  assert.equal(sends.length, 1);
  assert.deepEqual(watchRows[0], {
    id: "watch-1",
    sourceSessionId: "spawned-p1",
    targetSessionId: "caller",
    events: ["completed", "error", "aborted"],
    delivery: "wake",
    once: true,
    createdAt: 1,
  });

  const customWatch = JSON.parse((await execute!({
    action: "session.watch",
    parameters: {
      sessionId: "spawned-p1",
      events: ["completed", "error"],
      watchDelivery: "observe",
      once: false,
      wakeEach: true,
    },
  }, toolContext)).output) as { watch: ServerSessionWatchDto };
  assert.equal(customWatch.watch.targetSessionId, "caller");
  assert.deepEqual(customWatch.watch.events, ["completed", "error"]);
  assert.equal(customWatch.watch.delivery, "observe");
  assert.equal(customWatch.watch.once, false);
  assert.equal(customWatch.watch.each, true);

  const listedWatches = JSON.parse((await execute!({
    action: "session.watches",
    parameters: { sessionId: "spawned-p1" },
  }, toolContext)).output) as {
    sourceSessionId: string | null;
    targetSessionId: string;
    watches: ServerSessionWatchDto[];
  };
  assert.equal(listedWatches.sourceSessionId, "spawned-p1");
  assert.equal(listedWatches.targetSessionId, "caller");
  assert.equal(listedWatches.watches.length, 2);

  const removedWatch = JSON.parse((await execute!({
    action: "session.unwatch",
    parameters: { watchId: customWatch.watch.id },
  }, toolContext)).output) as { removed: boolean };
  assert.equal(removedWatch.removed, true);
  assert.deepEqual(watchRows.map((watch) => watch.id), ["watch-1"]);

  // There is deliberately no orchestration child-count/depth gate here. The
  // caller may fan out as much work as runtime/provider resources permit.
  for (let index = 0; index < 12; index += 1) {
    await execute!({
      action: "agent.spawn",
      parameters: { title: `Worker ${index + 1}`, harnessId: index % 2 ? "codex" : "claude" },
    }, toolContext);
  }
  await execute!({
    action: "agent.spawn",
    parameters: { title: "Worker with explicit worktree", worktreePath: "/tmp/custom-worktree" },
  }, toolContext);
  assert.equal(createdInputs.filter((input) => input.projectId === "p1").length, 14);
  assert.equal(
    createdInputs.filter((input) => input.projectId === "p1").every((input) => input.parentId === "caller"),
    true,
  );
  assert.equal(createdInputs.at(-1)?.worktreePath, "/tmp/custom-worktree");
  const agents = JSON.parse((await execute!({ action: "agent.list" }, toolContext)).output) as {
    parentSessionId: string;
    agents: Array<{ parentId: string | null }>;
  };
  assert.equal(agents.parentSessionId, "caller");
  assert.equal(agents.agents.length, 1);
  assert.equal(agents.agents.every((agent) => agent.parentId === "caller"), true);
  assert.equal(agents.agents.some((agent) => "link" in agent), false, "a list holds the id and the title once");

  const debug = JSON.parse((await execute!({
    action: "session.debug",
    parameters: { sessionId: "spawned-p1" },
  }, toolContext)).output) as {
    debug: { eventCount: number };
    recentDiagnosticEvents: Array<{ type: string }>;
    session: { parentId: string | null };
  };
  assert.equal(debug.debug.eventCount, 2);
  assert.deepEqual(debug.recentDiagnosticEvents, [{ seq: 1, time: 1, type: "turn/stopped" }]);
  assert.equal(debug.session.parentId, "caller");
  assert.doesNotMatch(JSON.stringify(debug), /never expose this/);

  const external = await execute!({
    action: "session.create",
    parameters: {
      projectId: "p2",
      title: "Review external project",
      harnessId: "codex",
    },
  }, toolContext);
  assert.match(external.output, /Review external project/);
  assert.deepEqual(createdInputs.at(-1), {
    projectId: "p2",
    title: "Review external project",
    openedBy: { sessionId: "caller" },
    harness: { mode: "pinned", harnessId: "codex" },
  });

  // A standalone chat in the caller's own project is listed on its own, not
  // filed under the caller as a sub-session.
  await execute!({
    action: "session.create",
    parameters: { title: "Fix: visible to the person", standalone: true },
  }, toolContext);
  assert.deepEqual(createdInputs.at(-1), { projectId: "p1", title: "Fix: visible to the person", openedBy: { sessionId: "caller" } });
  await assert.rejects(
    () => execute!({ action: "agent.spawn", parameters: { title: "Hidden", standalone: true } }, toolContext),
    /standalone applies only to session.create/,
  );
  await assert.rejects(
    () => execute!({ action: "session.create", parameters: { title: "Odd", standalone: "yes" } }, toolContext),
    /standalone must be a boolean/,
  );

  const externalList = JSON.parse((await execute!({
    action: "session.list",
    parameters: { projectId: "p2" },
  }, toolContext)).output) as { sessions: Array<{ id: string }> };
  assert.deepEqual(new Set(externalList.sessions.map((row) => row.id)), new Set(["other-project", "spawned-p2"]));
  assert.equal(externalList.sessions.some((row) => "link" in row), false);

  const externalGet = await execute!({
    action: "session.get",
    parameters: { projectId: "p2", sessionId: "other-project" },
  }, toolContext);
  assert.equal(linkOf(externalGet.output), "[@Foreign](polyth://session/other-project)");

  await assert.rejects(
    () => execute!({ action: "session.get", parameters: { sessionId: "other-project" } }, toolContext),
    /does not belong to the requested project/,
  );

  await execute!({
    action: "session.switchHarness",
    parameters: { sessionId: "spawned-p1", harnessId: "codex", timing: "after-turn" },
  }, toolContext);
  assert.deepEqual(switches, [{
    id: "spawned-p1",
    selection: { mode: "pinned", harnessId: "codex" },
    timing: "after-turn",
  }]);

  // The calling session is the delegate; the service decides whether a
  // person actually delegated this request to it.
  await execute!({
    action: "permission.reply",
    parameters: { sessionId: "spawned-p1", requestId: "per_1", reply: "once" },
  }, toolContext);
  assert.deepEqual(delegatedReplies, [["caller", "spawned-p1", "per_1", "once"]]);
  await assert.rejects(() => execute!({
    action: "permission.reply",
    parameters: { sessionId: "spawned-p1", requestId: "per_1", reply: "always" },
  }, toolContext), /reply must be once or reject/);
  await assert.rejects(() => execute!({
    action: "permission.reply",
    parameters: { sessionId: "spawned-p1", reply: "once" },
  }, toolContext), /requestId is required/);

  sessions.send = async () => {
    throw Object.assign(new Error("admission response lost"), { code: "outcome-unknown" });
  };
  const previousWatchCount = watchRows.length;
  await assert.rejects(() => execute!({
    action: "agent.spawn",
    parameters: { title: "Uncertain worker", prompt: "Run once", watchCaller: true },
  }, toolContext), { code: "outcome-unknown" });
  assert.equal(watchRows.length, previousWatchCount + 1,
    "an uncertain send must preserve the completion watch for the admitted child");

  await registration.dispose();
  assert.equal(registry.resolve(context).length, 0);
});

test("agent.models returns the usage-owned shortlist for the caller's Space, or a fallback when Usage is off", async () => {
  const run = async (withRouting: boolean) => {
    const registry = createCapabilityContributionRegistry();
    const services = createServerServiceRegistry();
    services.provide(serverServiceKey("harness.capabilities"), registry);
    const calls: Array<{ space: SpaceContext; options: unknown }> = [];
    if (withRouting) {
      services.provide(SERVER_MODEL_ROUTING, {
        async candidates(callerSpace, options) {
          calls.push({ space: callerSpace, options });
          return { windowDays: 7, generatedAt: 1, candidates: [], quotas: [], omitted: 2, unlisted: 3, text: "1. ★ claude anthropic/opus · quota 51%" };
        },
      });
    }
    const host = { services, forSpace: () => ({}) } as unknown as ServerPackageHost;
    const registration = registerPolythSessionControl(host);
    registry.resolve(context);
    const execute = registry.executor("harness-runtime.polyth-control")!;
    const result = await execute({
      action: "agent.models",
      parameters: { harnessId: "claude", limit: 5, windowDays: 7 },
    }, toolContext);
    await registration.dispose();
    return { result, calls };
  };

  const routed = await run(true);
  assert.equal(routed.result.output, "1. ★ claude anthropic/opus · quota 51%");
  assert.deepEqual(routed.result.metadata, { action: "agent.models", candidates: 0, omitted: 2, unlisted: 3 });
  assert.equal(routed.calls[0]!.space.userId, "user-a");
  assert.deepEqual(routed.calls[0]!.options, { limit: 5, windowDays: 7, harnessId: "claude" });

  const fallback = await run(false);
  assert.match(fallback.result.output, /Usage package is disabled/);
});

test("agent.models leads with the person's routing policy and hides what it excludes; a failing policy leaves the plain shortlist", async () => {
  const run = async (brief: (space: SpaceContext, options?: { harnessId?: string }) => Promise<{ text: string; exclude: string[] } | undefined>) => {
    const registry = createCapabilityContributionRegistry();
    const services = createServerServiceRegistry();
    services.provide(serverServiceKey("harness.capabilities"), registry);
    const calls: Array<{ kind: string; space: SpaceContext; options: unknown }> = [];
    services.provide(SERVER_MODEL_ROUTING, {
      async candidates(callerSpace, options) {
        calls.push({ kind: "routing", space: callerSpace, options });
        return { windowDays: 30, generatedAt: 1, candidates: [], quotas: [], omitted: 0, unlisted: 0, excluded: 1, text: "Delegation candidates" };
      },
    });
    services.provide(SERVER_DELEGATION_POLICY, {
      async brief(callerSpace, options) {
        calls.push({ kind: "policy", space: callerSpace, options });
        return brief(callerSpace, options);
      },
    });
    const host = { services, forSpace: () => ({}) } as unknown as ServerPackageHost;
    const registration = registerPolythSessionControl(host);
    registry.resolve(context);
    const execute = registry.executor("harness-runtime.polyth-control")!;
    const result = await execute({ action: "agent.models", parameters: { harnessId: "claude" } }, toolContext);
    await registration.dispose();
    return { result, calls };
  };

  const ruled = await run(async () => ({ text: "Routing policy: explore → claude anthropic/sonnet", exclude: ["claude::anthropic/opus"] }));
  assert.equal(ruled.result.output, "Routing policy: explore → claude anthropic/sonnet\n\nDelegation candidates");
  assert.deepEqual(ruled.calls.map((call) => call.kind), ["policy", "routing"]);
  assert.equal(ruled.calls[0]!.space.userId, "user-a", "the policy of the person the turn acts for");
  assert.deepEqual(ruled.calls[0]!.options, { harnessId: "claude" });
  assert.deepEqual(ruled.calls[1]!.options, { harnessId: "claude", exclude: ["claude::anthropic/opus"] });
  assert.deepEqual(ruled.result.metadata, { action: "agent.models", candidates: 0, omitted: 0, unlisted: 0, policy: true, excluded: 1 });

  const automatic = await run(async () => undefined);
  assert.equal(automatic.result.output, "Delegation candidates");
  assert.deepEqual(automatic.calls[1]!.options, { harnessId: "claude" });

  // Auto mode with a reordered or trimmed list: no policy lines, the order rides along.
  const order = { pin: ["claude::anthropic/sonnet"], harnesses: { pi: "avoid" as const } };
  const reordered = await run(async () => ({ text: "", exclude: [], excludeHarnesses: ["cursor"], order }));
  assert.equal(reordered.result.output, "Delegation candidates");
  assert.deepEqual(reordered.calls[1]!.options, { harnessId: "claude", excludeHarnesses: ["cursor"], order });

  const broken = await run(async () => { throw new Error("policy store unreadable"); });
  assert.equal(broken.result.output, "Delegation candidates");
});

test("agent.spawn can isolate a child in its own worktree, and the delegator merges, resolves or discards it", async () => {
  const projects: Project[] = [
    { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 },
  ];
  const projectService = {
    async list() { return projects; },
    async get(id: string) { return projects.find((project) => project.id === id); },
  } as unknown as ProjectService;
  const rows = new Map<string, SessionProjection>([
    ["caller", projection("caller", "p1", "Orchestrator")],
    ["shared-child", { ...projection("shared-child", "p1", "Shared helper"), parentId: "caller" }],
    ["foreign-child", { ...projection("foreign-child", "p1", "Someone else's"), parentId: "other-parent" }],
  ]);
  const created: CreateSessionInput[] = [];
  const sends: Array<{ id: string; input: UserTurnInput }> = [];
  const archived: string[] = [];
  const sessions = {
    async create(input: CreateSessionInput) {
      created.push(input);
      return { id: "never" };
    },
    async list() { return [...rows.values()]; },
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async send(id: string, input: UserTurnInput) {
      sends.push({ id, input });
      return { turnId: `turn-${id}` };
    },
    async archive(id: string) { archived.push(id); },
  } as unknown as SessionService;

  const delegatedRow = (id: string, overrides: Partial<DelegatedIsolationDto> = {}): DelegatedIsolationDto => ({
    sessionId: id,
    title: rows.get(id)?.title ?? id,
    status: "idle",
    state: "merge-ready",
    hasChanges: true,
    revision: `${id}-rev`,
    worktreePath: `/projects/p1-polyth-isolate/${id}`,
    worktreeBranch: `polyth/isolate/${id}`,
    targetBranch: "polyth/isolate/caller",
    ...overrides,
  });
  const children = new Map<string, DelegatedIsolationDto>();
  const calls: string[] = [];
  let mergeFailure: Error | undefined;
  const isolation: ServerSessionIsolationService = {
    async createDelegatedSession(input) {
      calls.push(`create:${input.parentSessionId}:${input.title}:${input.harness?.mode === "pinned" ? input.harness.harnessId : ""}`);
      const row: SessionProjection = { ...projection("isolated-child", "p1", input.title ?? ""), parentId: input.parentSessionId };
      rows.set(row.id, row);
      children.set(row.id, delegatedRow(row.id, { state: "active", hasChanges: false }));
      return {
        id: row.id,
        originUncommitted: 2,
        isolation: {
          kind: "git-worktree",
          state: "active",
          createdAt: "now",
          worktreePath: "/projects/p1-polyth-isolate/isolated-child",
          worktreeBranch: "polyth/isolate/isolated-child",
          targetPath: "/projects/p1",
          targetBranch: "polyth/isolate/caller",
          originPath: "/projects/p1-polyth-isolate/caller",
          baseCommit: "a".repeat(40),
          sourceSessionId: input.parentSessionId,
        },
      };
    },
    async delegatedChildren(parentSessionId) {
      calls.push(`children:${parentSessionId}`);
      return parentSessionId === "caller" ? [...children.values()] : [];
    },
    async mergeDelegated(sessionId) {
      calls.push(`merge:${sessionId}`);
      if (mergeFailure) throw mergeFailure;
      children.delete(sessionId);
      return { merged: true, commit: "b".repeat(40), targetBranch: "polyth/isolate/caller", finalized: true, session: rows.get(sessionId)! };
    },
    async discard(sessionId) {
      calls.push(`discard:${sessionId}`);
      children.delete(sessionId);
      return rows.get(sessionId)!;
    },
    async resolveWithAgent(sessionId) {
      calls.push(`resolve:${sessionId}`);
      return { sessionId };
    },
    // The session control tool never merges a top-level isolation itself.
    async getStatus() { throw new Error("not used by the control tool"); },
    async mergeBack() { throw new Error("not used by the control tool"); },
    async isolateSession() { throw new Error("not used by agent.spawn"); },
  };

  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_ISOLATION, isolation);
  const watchRows: ServerSessionWatchDto[] = [];
  const dealtWith: object[] = [];
  services.provide(SERVER_SESSION_WATCHES, {
    async handled(_space, input) {
      dealtWith.push(input);
      return { withdrawn: 0, watching: false };
    },
    async create(_space, input) {
      const watch: ServerSessionWatchDto = {
        id: `watch-${watchRows.length + 1}`,
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        events: input.events ?? ["completed", "error", "aborted"],
        delivery: input.delivery ?? "wake",
        once: input.once !== false,
        createdAt: watchRows.length + 1,
      };
      watchRows.push(watch);
      return watch;
    },
    async list() { return watchRows; },
    async remove() { return false; },
  });
  const noted: string[] = [];
  const host = {
    services,
    store: { async latestSeq() { return 7; } },
    forSpace: () => ({ projects: projectService, sessions }),
  } as unknown as ServerPackageHost;
  const revalidated: string[] = [];
  const registration = registerPolythSessionControl(host, {
    delegations: {
      noteDelegation: (id) => noted.push(id),
      revalidate: async (id) => { revalidated.push(id); },
    },
  });
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;

  await assert.rejects(() => execute({
    action: "agent.spawn",
    parameters: { title: "Bad combo", isolation: "isolated", worktreePath: "/tmp/elsewhere" },
  }, toolContext), /cannot be combined with isolation=isolated/);
  await assert.rejects(() => execute({
    action: "session.create",
    parameters: { title: "Not a delegation", isolation: "isolated" },
  }, toolContext), /isolation applies only to agent.spawn/);
  await assert.rejects(() => execute({
    action: "agent.spawn",
    parameters: { title: "Typo", isolation: "worktree" },
  }, toolContext), /isolation must be shared or isolated/);

  const spawned = await execute({
    action: "agent.spawn",
    parameters: { title: "Parser rewrite", prompt: "Rewrite the parser.", harnessId: "codex", isolation: "isolated" },
  }, toolContext);
  const spawnedOutput = JSON.parse(spawned.output) as {
    session: { id: string; parentId: string };
    workspace: { mode: string; branch: string; mergeTarget: string; yourUncommittedFiles: number };
    next: string;
    watch: ServerSessionWatchDto;
  };
  assert.deepEqual(calls.splice(0), ["create:caller:Parser rewrite:codex"]);
  assert.equal(created.length, 0, "an isolated child is created by the isolation owner, not the shared path");
  assert.deepEqual(noted, ["caller"]);
  assert.equal(spawnedOutput.session.parentId, "caller");
  assert.equal(spawnedOutput.workspace.mode, "isolated");
  assert.equal(spawnedOutput.workspace.mergeTarget, "polyth/isolate/caller");
  assert.equal(spawnedOutput.workspace.yourUncommittedFiles, 2);
  assert.match(spawnedOutput.next, /agent\.merge/);
  assert.match(spawnedOutput.next, /2 uncommitted file/);
  assert.equal(spawnedOutput.watch.sourceSessionId, "isolated-child", "an isolated child wakes its delegator by default");
  assert.equal(spawnedOutput.watch.targetSessionId, "caller");
  assert.deepEqual(sends.map((send) => send.id), ["isolated-child"]);
  assert.equal(spawned.metadata?.isolation, "isolated");

  const quiet = JSON.parse((await execute({
    action: "agent.spawn",
    parameters: { title: "Quiet", isolation: "isolated", watchCaller: false },
  }, toolContext)).output) as { watch?: unknown };
  assert.equal(quiet.watch, undefined, "watchCaller=false opts out explicitly");
  calls.splice(0);

  children.set("isolated-child", delegatedRow("isolated-child"));
  const listed = JSON.parse((await execute({ action: "agent.list" }, toolContext)).output) as {
    agents: Array<{ id: string; workspace: { mode: string; next?: string } }>;
    unmergedIsolatedAgents: number;
  };
  assert.equal(listed.unmergedIsolatedAgents, 1);
  assert.deepEqual(listed.agents.find((agent) => agent.id === "shared-child")?.workspace, { mode: "shared" });
  const isolatedListing = listed.agents.find((agent) => agent.id === "isolated-child")?.workspace;
  assert.equal(isolatedListing?.mode, "isolated");
  assert.match(isolatedListing?.next ?? "", /agent\.merge/);

  await assert.rejects(() => execute({
    action: "session.archive",
    parameters: { sessionId: "isolated-child" },
  }, toolContext), /still holds isolated work/);
  assert.deepEqual(archived, []);
  await assert.rejects(() => execute({
    action: "agent.merge",
    parameters: { sessionId: "foreign-child" },
  }, toolContext), /only to agents you spawned/);
  const sharedMerge = JSON.parse((await execute({
    action: "agent.merge",
    parameters: { sessionId: "shared-child" },
  }, toolContext)).output) as { merged: boolean; isolated: boolean };
  assert.deepEqual([sharedMerge.merged, sharedMerge.isolated], [false, false]);
  await assert.rejects(() => execute({
    action: "agent.discard",
    parameters: { sessionId: "shared-child" },
  }, toolContext), /only to an agent with an isolated worktree/);

  children.set("isolated-child", delegatedRow("isolated-child", { status: "working", hasChanges: false }));
  await assert.rejects(() => execute({
    action: "agent.merge",
    parameters: { sessionId: "isolated-child" },
  }, toolContext), /still running/);

  children.set("isolated-child", delegatedRow("isolated-child"));
  mergeFailure = Object.assign(new Error("polyth/isolate/caller has uncommitted changes that overlap this merge."), {
    code: "conflict", reason: "target-overlap", files: ["src/parser.ts"],
  });
  const overlap = JSON.parse((await execute({
    action: "agent.merge",
    parameters: { sessionId: "isolated-child" },
  }, toolContext)).output) as { merged: boolean; reason: string; files: string[]; next: string };
  assert.equal(overlap.merged, false);
  assert.equal(overlap.reason, "target-overlap");
  assert.deepEqual(overlap.files, ["src/parser.ts"]);
  assert.match(overlap.next, /Commit/);

  mergeFailure = Object.assign(new Error("polyth/isolate/caller changed in conflicting areas."), {
    code: "conflict", files: ["src/parser.ts"],
  });
  const conflict = JSON.parse((await execute({
    action: "agent.merge",
    parameters: { sessionId: "isolated-child" },
  }, toolContext)).output) as { merged: boolean; reason: string; next: string };
  assert.equal(conflict.reason, "conflict");
  assert.match(conflict.next, /agent\.resolve/);
  mergeFailure = Object.assign(new Error("disk full"), { code: "git-failed" });
  await assert.rejects(() => execute({
    action: "agent.merge",
    parameters: { sessionId: "isolated-child" },
  }, toolContext), /disk full/, "only conflicts become structured results");
  mergeFailure = undefined;

  await assert.rejects(() => execute({
    action: "agent.resolve",
    parameters: { sessionId: "isolated-child" },
  }, toolContext), /no merge conflict/);
  children.set("isolated-child", delegatedRow("isolated-child", { state: "conflict", conflictFiles: ["src/parser.ts"] }));
  const watchesBeforeResolve = watchRows.length;
  const resolving = JSON.parse((await execute({
    action: "agent.resolve",
    parameters: { sessionId: "isolated-child" },
  }, toolContext)).output) as { resolving: boolean; watch: ServerSessionWatchDto };
  assert.equal(resolving.resolving, true);
  assert.equal(watchRows.length, watchesBeforeResolve + 1, "the delegator is woken when the resolution ends");
  assert.equal(resolving.watch.targetSessionId, "caller");

  assert.deepEqual(dealtWith.splice(0), [{ sourceSessionId: "isolated-child", targetSessionId: "caller", continuedAfter: 7 }],
    "a refused merge leaves the child to report; a resolution goes on with it");
  children.set("isolated-child", delegatedRow("isolated-child"));
  calls.splice(0);
  const merged = JSON.parse((await execute({
    action: "agent.merge",
    parameters: { sessionId: "isolated-child" },
  }, toolContext)).output) as { merged: boolean; commit: string; into: string; finalized: boolean };
  assert.deepEqual([merged.merged, merged.into, merged.finalized], [true, "polyth/isolate/caller", true]);
  assert.ok(calls.includes("merge:isolated-child"));
  assert.deepEqual(dealtWith.splice(0), [{ sourceSessionId: "isolated-child", targetSessionId: "caller" }]);
  // Two structured conflicts, one resolve and the merge each revalidate a
  // queued merge reminder before the tool returns (before the turn can end).
  assert.deepEqual(revalidated.splice(0), ["caller", "caller", "caller", "caller"]);

  children.set("quiet-child", delegatedRow("quiet-child"));
  rows.set("quiet-child", { ...projection("quiet-child", "p1", "Quiet"), parentId: "caller" });
  await assert.rejects(() => execute({
    action: "agent.discard",
    parameters: { sessionId: "quiet-child" },
  }, toolContext), /pass force=true/);
  const dropped = JSON.parse((await execute({
    action: "agent.discard",
    parameters: { sessionId: "quiet-child", force: true },
  }, toolContext)).output) as { discarded: boolean; droppedChanges: boolean };
  assert.deepEqual([dropped.discarded, dropped.droppedChanges], [true, true]);
  assert.deepEqual(revalidated, ["caller"], "a discard revalidates the queued reminder too");
  assert.deepEqual(dealtWith, [{ sourceSessionId: "quiet-child", targetSessionId: "caller" }]);

  await registration.dispose();
});

test("session.isolate moves an existing chat into its own worktree through the acting person's sessions", async () => {
  const projects: Project[] = [
    { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 },
  ];
  const projectService = {
    async list() { return projects; },
    async get(id: string) { return projects.find((project) => project.id === id); },
  } as unknown as ProjectService;
  const rows = new Map<string, SessionProjection>([
    ["caller", { ...projection("caller", "p1", "Orchestrator"), status: "working" }],
    ["shared-child", { ...projection("shared-child", "p1", "Shared helper"), parentId: "caller" }],
    ["other-chat", projection("other-chat", "p1", "Someone's chat")],
    ["busy-chat", { ...projection("busy-chat", "p1", "Busy"), status: "working" }],
    ["old-chat", { ...projection("old-chat", "p1", "Old"), status: "archived" }],
    ["elsewhere", projection("elsewhere", "p2", "Other project")],
  ]);
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async rebindWorkspace() { throw new Error("the fake isolation service owns the rebind"); },
  } as unknown as SessionService;
  const calls: Array<{ sessionId: string; scoped: boolean }> = [];
  const isolated = (id: string, sourceSessionId?: string) => ({
    kind: "git-worktree" as const,
    state: "active" as const,
    createdAt: "now",
    worktreePath: `/projects/p1-polyth-isolate/${id}`,
    worktreeBranch: `polyth/isolate/${id}`,
    targetPath: "/projects/p1",
    targetBranch: "main",
    originPath: "/projects/p1",
    baseCommit: "c".repeat(40),
    ...(sourceSessionId ? { sourceSessionId } : {}),
  });
  const isolation = {
    async isolateSession(sessionId, options) {
      calls.push({ sessionId, scoped: options?.sessions === sessions });
      const row = rows.get(sessionId)!;
      const next = { ...row, isolation: isolated(sessionId, row.parentId) };
      rows.set(sessionId, next);
      return { ok: true as const, session: next, targetBranch: "main", originUncommitted: sessionId === "shared-child" ? 3 : 0 };
    },
  } as Partial<ServerSessionIsolationService> as ServerSessionIsolationService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_ISOLATION, isolation);
  const noted: string[] = [];
  const host = {
    services,
    forSpace: () => ({ projects: projectService, sessions }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host, { delegations: { noteDelegation: (id) => noted.push(id) } });
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;

  await assert.rejects(() => execute({ action: "session.isolate" }, toolContext));
  await assert.rejects(() => execute({ action: "session.isolate", parameters: { sessionId: "caller" } }, toolContext), /your own running session/);
  await assert.rejects(() => execute({ action: "session.isolate", parameters: { sessionId: "busy-chat" } }, toolContext), /still running/);
  await assert.rejects(() => execute({ action: "session.isolate", parameters: { sessionId: "old-chat" } }, toolContext), /archived/);
  await assert.rejects(() => execute({ action: "session.isolate", parameters: { sessionId: "elsewhere" } }, toolContext), /does not belong/);
  await assert.rejects(() => execute({ action: "session.isolate", parameters: { sessionId: "missing" } }, toolContext), /not found/);
  await assert.rejects(() => execute({
    action: "session.isolate", parameters: { sessionId: "other-chat", isolation: "isolated" },
  }, toolContext), /isolation applies only to agent.spawn/);
  assert.deepEqual(calls, [], "refusals never reach the Git owner");

  const child = await execute({ action: "session.isolate", parameters: { sessionId: "shared-child" } }, toolContext);
  const childOutput = JSON.parse(child.output) as {
    session: { id: string; parentId: string };
    workspace: { mode: string; branch: string; mergeTarget: string; uncommittedLeftBehind?: number };
    next: string;
  };
  assert.deepEqual(calls, [{ sessionId: "shared-child", scoped: true }], "the acting person's scoped sessions authorize it");
  assert.equal(childOutput.workspace.mode, "isolated");
  assert.equal(childOutput.workspace.branch, "polyth/isolate/shared-child");
  assert.equal(childOutput.workspace.mergeTarget, "main");
  assert.equal(childOutput.workspace.uncommittedLeftBehind, 3);
  assert.match(childOutput.next, /agent\.merge/);
  assert.match(childOutput.next, /3 uncommitted file/);
  assert.deepEqual(noted, ["caller"], "the delegator is reminded of its new isolated child");
  assert.equal(child.metadata?.childSessionId, "shared-child");

  const other = JSON.parse((await execute({ action: "session.isolate", parameters: { sessionId: "other-chat" } }, toolContext)).output) as {
    workspace: { uncommittedLeftBehind?: number };
    next: string;
  };
  assert.equal(other.workspace.uncommittedLeftBehind, undefined);
  assert.match(other.next, /isolation card/);
  assert.doesNotMatch(other.next, /agent\.merge/);
  assert.deepEqual(noted, ["caller"]);

  await registration.dispose();
});

test("a session an automation started opens only visible chats, never subagents", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const rows = new Map<string, SessionProjection>([
    ["caller", { ...projection("caller", "p1", "Bug triage"), status: "working", origin: { source: "agents", wake: "schedule", label: "Bug triage", id: "agent-7" } }],
  ]);
  const calls: string[] = [];
  const created: CreateSessionInput[] = [];
  const starts: CreateSessionInput[] = [];
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async create(input: CreateSessionInput) {
      created.push(input);
      const id = `chat-${created.length}`;
      calls.push(`create:${id}`);
      rows.set(id, { ...projection(id, input.projectId, input.title ?? ""), ...(input.parentId ? { parentId: input.parentId } : {}) });
      return { id };
    },
    async start(input: CreateSessionInput) {
      starts.push(input);
      const id = `started-${starts.length}`;
      calls.push(`start:${id}`);
      rows.set(id, { ...projection(id, input.projectId, input.title ?? ""), status: "reconciling", ...(input.parentId ? { parentId: input.parentId } : {}) });
      return { id, queueId: `q-${starts.length}` };
    },
    async send(id: string) { calls.push(`send:${id}`); return { turnId: `turn-${id}` }; },
  } as unknown as SessionService;
  const isolation = {
    async createDelegatedSession() { throw new Error("an automation's session has no delegated children"); },
    async isolateSession(sessionId, options) {
      calls.push(`isolate:${sessionId}:${options?.sessions === sessions ? "scoped" : "unscoped"}`);
      const next: SessionProjection = {
        ...rows.get(sessionId)!,
        isolation: {
          kind: "git-worktree",
          state: "active",
          createdAt: "now",
          worktreePath: `/projects/p1-polyth-isolate/${sessionId}`,
          worktreeBranch: `polyth/isolate/${sessionId}`,
          targetPath: "/projects/p1",
          targetBranch: "devel",
          originPath: "/projects/p1",
          baseCommit: "d".repeat(40),
        },
      };
      rows.set(sessionId, next);
      return { ok: true as const, session: next, targetBranch: "devel", originUncommitted: 0 };
    },
  } as Partial<ServerSessionIsolationService> as ServerSessionIsolationService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_ISOLATION, isolation);
  const watches: Array<{ sourceSessionId: string; targetSessionId: string }> = [];
  services.provide(SERVER_SESSION_WATCHES, {
    async create(_space, input) {
      watches.push({ sourceSessionId: input.sourceSessionId, targetSessionId: input.targetSessionId });
      return {
        id: `watch-${watches.length}`,
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        events: input.events ?? ["completed", "error", "aborted"],
        delivery: input.delivery ?? "wake",
        once: true,
        createdAt: watches.length,
      };
    },
    async list() { return []; },
    async remove() { return false; },
  });
  const noted: string[] = [];
  const host = {
    services,
    forSpace: () => ({
      projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
      sessions,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host, { delegations: { noteDelegation: (id) => noted.push(id) } });
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  type Output = { session: { id: string; parentId: string | null }; visibility?: string; workspace?: { mode: string; mergeTarget: string }; next?: string; watch?: unknown };

  // An isolated hand-off is created at rest, isolated, then briefed; it is
  // the person's chat, so nothing files it under the caller.
  const isolatedResult = await execute({
    action: "agent.spawn",
    parameters: { title: "Fix: link attachment blocks send", prompt: "fix it", isolation: "isolated" },
  }, toolContext);
  const isolatedChat = JSON.parse(isolatedResult.output) as Output;
  assert.deepEqual(calls, ["create:chat-1", "isolate:chat-1:scoped", "send:chat-1"]);
  assert.equal(created[0]!.parentId, undefined);
  assert.equal(isolatedChat.session.parentId, null);
  assert.equal(isolatedChat.visibility, "standalone");
  assert.deepEqual(isolatedChat.workspace?.mode, "isolated");
  assert.equal(isolatedChat.workspace?.mergeTarget, "devel");
  assert.match(isolatedChat.next ?? "", /isolation card/);
  assert.equal(isolatedResult.metadata?.parentSessionId, undefined);
  assert.deepEqual(watches, [{ sourceSessionId: "chat-1", targetSessionId: "caller" }], "the automation still hears when it ends");
  assert.deepEqual(noted, [], "no merge duty lands on the automation");
  const opener = { sessionId: "caller", source: "agents", id: "agent-7" };
  assert.deepEqual(created[0]!.openedBy, opener, "what leads from the person's chat back to the agent");

  // A shared hand-off and a plain session.create are standalone too.
  const shared = JSON.parse((await execute({
    action: "agent.spawn",
    parameters: { title: "Look into it", prompt: "read the logs" },
  }, toolContext)).output) as Output;
  assert.equal(shared.session.id, "started-1");
  assert.equal(starts[0]!.parentId, undefined);
  assert.deepEqual(starts[0]!.openedBy, opener);
  assert.equal(shared.visibility, "standalone");
  const plain = JSON.parse((await execute({
    action: "session.create",
    parameters: { title: "Notes" },
  }, toolContext)).output) as Output;
  assert.equal(created.at(-1)!.parentId, undefined);
  assert.equal(plain.session.parentId, null);

  // An ordinary chat still delegates subagents under itself.
  rows.set("caller", { ...rows.get("caller")!, origin: undefined });
  await execute({ action: "agent.spawn", parameters: { title: "Worker", prompt: "go" } }, toolContext);
  assert.equal(starts.at(-1)!.parentId, "caller");
  assert.equal(starts.at(-1)!.openedBy, undefined, "its parent already leads back");
  await execute({ action: "session.create", parameters: { title: "For the person", standalone: true } }, toolContext);
  assert.deepEqual(created.at(-1)!.openedBy, { sessionId: "caller" });
  await registration.dispose();
});

test("polyth tool acts for the person who sent the turn and refuses for someone who left", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const used: string[] = [];
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const host = {
    services,
    personSpaceContext: (userId: string, spaceId: string) =>
      userId === "user-b" && spaceId === space.spaceId ? { ...space, userId, role: "member" } : undefined,
    forSpace: (ctx: SpaceContext) => {
      used.push(ctx.userId);
      return {
        projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
        sessions: { async list() { return [projection("caller")]; } } as unknown as SessionService,
      };
    },
  } as unknown as ServerPackageHost;
  registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;

  await execute({ action: "session.list" }, { ...toolContext, actorUserId: "user-b" });
  assert.deepEqual(used, ["user-b"], "the actor's own access scopes what the agent sees");
  await execute({ action: "session.list" }, toolContext);
  assert.deepEqual(used, ["user-b", "user-a"], "a turn no person started keeps the provisioned context");
  await assert.rejects(execute({ action: "session.list" }, { ...toolContext, actorUserId: "user-gone" }), { code: "forbidden" });
  assert.deepEqual(used, ["user-b", "user-a"]);
});

test("a delegated child spawned for one person cannot pin another person's private profile", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const created: Array<{ as: string; harness?: string }> = [];
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const host = {
    services,
    personSpaceContext: (userId: string, spaceId: string) =>
      (userId === "user-a" || userId === "user-b") && spaceId === space.spaceId ? { ...space, userId, role: "member" } : undefined,
    forSpace: (ctx: SpaceContext) => ({
      projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
      // The actor's session facade: user-a's private login is refused for
      // anyone else, exactly as accountPermissions.ts does on the server.
      sessions: {
        async create(input: CreateSessionInput) {
          if (input.harness?.mode === "pinned" && input.harness.harnessId === "claude-user-a" && ctx.userId !== "user-a") {
            throw Object.assign(new Error("This assistant account belongs to someone else"), { code: "forbidden" });
          }
          created.push({ as: ctx.userId, ...(input.harness?.mode === "pinned" ? { harness: input.harness.harnessId } : {}) });
          return { id: `child-${created.length}` };
        },
        async snapshot(id: string) { return { ...projection(id), parentId: "caller" }; },
        async send() { return { turnId: "t" }; },
        async list() { return [projection("caller")]; },
      } as unknown as SessionService,
    }),
  } as unknown as ServerPackageHost;
  registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const spawn = (actorUserId: string) => execute({
    action: "agent.spawn",
    parameters: { title: "Child", prompt: "Do it.", harnessId: "claude-user-a" },
  }, { ...toolContext, actorUserId });

  await assert.rejects(spawn("user-b"), { code: "forbidden" });
  assert.deepEqual(created, [], "nothing was created for user-b");
  await spawn("user-a");
  assert.deepEqual(created, [{ as: "user-a", harness: "claude-user-a" }]);
});

test("session.send queues behind a busy chat by default, or interrupts or steers it on request", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const rows = new Map<string, SessionProjection>([
    ["caller", { ...projection("caller"), status: "working" }],
    ["busy", { ...projection("busy"), status: "working" }],
    ["idle", projection("idle")],
    ["paused", { ...projection("paused"), paused: { at: 1, stopSeq: 4 } }],
  ]);
  const sends: Array<{ id: string; delivery?: string; by?: string }> = [];
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async send(id: string, input: UserTurnInput, admission?: { bySessionId?: string }) {
      sends.push({
        id,
        ...(input.delivery ? { delivery: input.delivery } : {}),
        ...(admission?.bySessionId ? { by: admission.bySessionId } : {}),
      });
      if (rows.get(id)?.status !== "working") return { turnId: `turn-${sends.length}` };
      if (input.delivery === "interrupt") return { queueId: `q-${sends.length}`, queued: true, interrupting: true };
      if (input.delivery === "steer") return { turnId: "running" };
      return { queueId: `q-${sends.length}`, queued: true };
    },
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const host = {
    services,
    store: { async latestSeq() { return 7; } },
    forSpace: () => ({
      projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
      sessions,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const send = async (parameters: Record<string, unknown>) => JSON.parse((await execute({
    action: "session.send",
    parameters: { text: "hello", ...parameters },
  }, toolContext)).output) as { outcome: string; delivery: string; note: string; sendResult: { queueId?: string } };

  const queued = await send({ sessionId: "busy" });
  assert.equal(queued.delivery, "queue", "a send without delivery queues instead of disturbing the chat");
  assert.equal(queued.outcome, "queued");
  assert.equal(queued.sendResult.queueId, "q-1");
  assert.equal((await send({ sessionId: "busy", delivery: "interrupt" })).outcome, "interrupting");
  assert.equal((await send({ sessionId: "busy", delivery: "steer" })).outcome, "steered");
  assert.equal((await send({ sessionId: "idle", delivery: "interrupt" })).outcome, "started");
  assert.equal((await send({ sessionId: "idle" })).outcome, "started");
  assert.equal((await send({ sessionId: "busy", delivery: "normal" })).delivery, "queue", "legacy normal is a queue send");
  assert.deepEqual(sends.map((row) => row.delivery), ["queue", "interrupt", "steer", "interrupt", "queue", "queue"]);

  await assert.rejects(send({ sessionId: "busy", delivery: "now" }), /delivery must be queue, interrupt or steer/);
  await assert.rejects(send({ sessionId: "caller", delivery: "interrupt" }), /cannot target your own session/);
  await assert.rejects(send({ sessionId: "caller", delivery: "steer" }), /cannot target your own session/);
  assert.equal((await send({ sessionId: "caller" })).outcome, "queued", "a chat can still queue its own follow-up");
  assert.equal(sends.length, 7);
  // Every send to another chat names the caller, so a stop its interrupt
  // causes is not reported back to it; its own follow-up names no one.
  assert.deepEqual(sends.slice(0, 6).map((row) => row.by), Array(6).fill(toolContext.sessionId));
  assert.equal(sends[6]!.by, undefined);
  // A person's pause is theirs to continue: an agent's message never lands.
  await assert.rejects(send({ sessionId: "paused" }), /paused by a person; only they can continue it/);
  assert.equal(sends.length, 7);
  const got = JSON.parse((await execute({ action: "session.get", parameters: { sessionId: "paused" } }, toolContext)).output) as {
    session: { status: string; paused?: boolean };
  };
  assert.equal(got.session.paused, true, "the delegator sees the pause, not just an idle session");
  await registration.dispose();
});

test("a refused start leaves nothing behind, and whoever is at work is still heard", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const helper = (id: string, more: Partial<SessionProjection> = {}): [string, SessionProjection] => [id, { ...projection(id), parentId: "caller", ...more }];
  const rows = new Map<string, SessionProjection>([
    ["caller", { ...projection("caller"), status: "working" }], ["other", projection("other")],
    helper("resting"), helper("busy", { status: "working" }), helper("asking", { status: "waiting" }), helper("fork", { forkOf: "caller" }),
  ]);
  const sent: string[] = [];
  const opened: unknown[] = [];
  const open = async (input: unknown) => { opened.push(input); return { id: "resting" }; };
  const sessions = {
    async snapshot(id: string) { return rows.get(id)!; },
    async send(id: string) { sent.push(id); return { turnId: "t" }; },
    create: open, start: open,
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const asked: string[] = [];
  let spent = true;
  services.provide(SERVER_DELEGATION_GATE, {
    async refusal(id, to) {
      asked.push(to ? `${id} to ${to}` : id);
      return spent && (!to || rows.get(to)!.status === "idle") ? { reason: "The limit is spent.", advice: "Say what is left." } : undefined;
    },
  });
  const host = {
    services, store: { async latestSeq() { return 7; } },
    forSpace: () => ({ projects: { async list() { return [project]; }, async get() { return project; } }, sessions }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const run = (action: string, parameters: Record<string, unknown>) => execute({ action, parameters }, toolContext);
  const refused = { code: "refused", message: "The limit is spent.\nSay what is left." };
  await assert.rejects(run("agent.spawn", { title: "Worker", prompt: "go" }), refused);
  await assert.rejects(run("agent.spawn", { title: "Worker", prompt: "go", isolation: "isolated" }), refused);
  await assert.rejects(run("session.create", { title: "Aside", prompt: "go", standalone: true }), refused, "a chat of its own is no way around");
  for (const sessionId of ["resting", "fork", "other"]) await assert.rejects(run("session.send", { sessionId, text: "one more thing" }), refused, sessionId);
  assert.deepEqual([opened, sent], [[], []]);
  for (const sessionId of ["busy", "asking", "caller"]) await run("session.send", { sessionId, text: "news" });
  assert.deepEqual(sent, ["busy", "asking", "caller"]);
  assert.deepEqual(asked, [
    "caller", "caller", "caller", "caller to resting", "caller to fork", "caller to other", "caller to busy", "caller to asking",
  ], "a follow-up to itself hands nothing out");
  spent = false;
  await run("session.send", { sessionId: "resting", text: "one more thing" });
  await run("session.create", { title: "Aside", prompt: "go", standalone: true });
  assert.deepEqual([sent.at(-1), opened.length], ["resting", 1]);
  await registration.dispose();
});

test("a chat that answers or archives another takes back its waiting wakes about it", async (t) => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const log: unknown[] = [];
  let withdrawn = 1;
  const services = createServerServiceRegistry();
  const registry = createCapabilityContributionRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_WATCHES, {
    async create() { throw new Error("not used"); },
    async list() { return []; },
    async remove() { return false; },
    async handled(scope, input) {
      if (withdrawn < 0) throw new Error("the watch service is closing");
      log.push([scope.spaceId, input]);
      return { withdrawn, watching: withdrawn > 0 };
    },
  });
  const host = {
    services,
    store: { async latestSeq(id: string) { log.push(`seq of ${id}`); return 7; } },
    forSpace: () => ({
      projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
      sessions: {
        async snapshot(id: string) { return projection(id); },
        async send(id: string) { log.push(`send to ${id}`); return { turnId: "next" }; },
        async archive(id: string) { log.push(`archive ${id}`); },
      } as unknown as SessionService,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  t.after(() => registration.dispose());
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const run = async (action: string, sessionId: string) => JSON.parse((await execute({
    action, parameters: { sessionId, ...(action === "session.send" ? { text: "one more thing" } : {}) },
  }, toolContext)).output) as { outcome?: string; notice?: string };
  const pair = { sourceSessionId: "child", targetSessionId: "caller" };

  // The log's end is read before the message can add to it.
  assert.match((await run("session.send", "child")).notice ?? "", /already ended its previous turn.+withdrawn.+woken when it ends again/);
  assert.deepEqual(log.splice(0), ["seq of child", "send to child", [space.spaceId, { ...pair, continuedAfter: 7 }]]);
  await run("session.archive", "child");
  assert.deepEqual(log.splice(0), ["archive child", [space.spaceId, pair]]);

  withdrawn = 0;
  assert.equal((await run("session.send", "child")).notice, undefined);
  log.splice(0);
  await run("session.send", "caller");
  assert.deepEqual(log.splice(0), ["seq of caller", "send to caller"], "a follow-up to itself is about no other chat");

  const warn = t.mock.method(console, "warn", () => {});
  withdrawn = -1;
  assert.equal((await run("session.send", "child")).outcome, "started", "the message went out all the same");
  assert.equal(warn.mock.callCount(), 1);
});

test("agent.spawn sends its prompt with the create when the server can start a chat", async () => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const rows = new Map<string, SessionProjection>([["caller", projection("caller")]]);
  const starts: Array<Record<string, unknown>> = [];
  const admissions: unknown[] = [];
  const calls: string[] = [];
  let startStatus: SessionProjection["status"] = "reconciling";
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async create() { calls.push("create"); return { id: "never" }; },
    async send() { calls.push("send"); return { turnId: "never" }; },
    async start(input: CreateSessionInput & { start: unknown }, admission?: unknown) {
      starts.push(input as unknown as Record<string, unknown>);
      admissions.push(admission);
      const id = `started-${starts.length}`;
      rows.set(id, { ...projection(id, input.projectId, input.title ?? ""), status: startStatus, ...(input.parentId ? { parentId: input.parentId } : {}) });
      return { id, queueId: `q-${starts.length}` };
    },
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const host = {
    services,
    forSpace: () => ({
      projects: { async list() { return [project]; }, async get() { return project; } } as unknown as ProjectService,
      sessions,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const spawn = async () => JSON.parse((await execute({
    action: "agent.spawn",
    parameters: { title: "Worker", prompt: "do the work" },
  }, toolContext)).output) as { session: { id: string; status: string }; sendResult?: { queueId?: string }; startFailed?: string };

  const spawned = await spawn();
  assert.equal(spawned.session.id, "started-1");
  assert.deepEqual(spawned.sendResult, { queueId: "q-1" });
  assert.equal(spawned.startFailed, undefined);
  assert.deepEqual(calls, [], "one start replaces the create and the send");
  assert.equal(starts[0]!.parentId, "caller");
  assert.deepEqual(starts[0]!.start, { firstTurn: { text: "do the work" } });
  assert.equal(starts[0]!.delegated, true, "the server learns that an agent delegated this chat");
  assert.deepEqual(admissions[0], { bySessionId: "caller" }, "and that an agent wrote its first message");
  await execute({ action: "session.create", parameters: { title: "A chat", prompt: "hello" } }, toolContext);
  assert.equal("delegated" in starts[1]!, false, "a chat it opens for the person is no worker");
  assert.equal(admissions[1], undefined);

  // A start that already failed is said plainly: no watch will report it.
  startStatus = "failed";
  assert.match((await spawn()).startFailed ?? "", /could not start/);
  await registration.dispose();
});

test("agent.spawn refuses a model or thinking level the pinned harness does not offer before any child exists", async () => {
  const projects: Project[] = [{ id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 }];
  const rows = new Map<string, SessionProjection>([["caller", projection("caller", "p1", "Parent")], ["child", projection("child", "p1", "Worker")]]);
  const createdInputs: CreateSessionInput[] = [];
  const started: unknown[] = [];
  const sessions = {
    async create(input: CreateSessionInput) {
      createdInputs.push(input);
      return { id: "child" };
    },
    async start(input: unknown) {
      started.push(input);
      return { id: "child" };
    },
    async snapshot(id: string) { return rows.get(id)!; },
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  let catalog: Array<Record<string, unknown>> = [
    { providerID: "opencode-go", modelID: "flash", name: "Flash", harnessId: "pi", variants: [] },
    { providerID: "opencode-go", modelID: "pro", name: "Pro", harnessId: "pi", variants: ["low", "high"] },
  ];
  services.provide(SERVER_RUNTIME_CATALOG, { models: async () => catalog } as never);
  services.provide(SERVER_SESSION_WATCHES, {
    async create() { return { id: "w", sourceSessionId: "child", targetSessionId: "caller", events: [], delivery: "wake", once: true, createdAt: 1 }; },
    async list() { return []; },
    async remove() { return false; },
  });
  const host = {
    services,
    forSpace: () => ({
      projects: { async list() { return projects; }, async get(id: string) { return projects.find((project) => project.id === id); } },
      sessions,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const spawn = (model: Record<string, string>, harnessId = "pi") => execute({
    action: "agent.spawn",
    parameters: { title: "Worker", prompt: "go", harnessId, model },
  }, toolContext);

  await assert.rejects(
    () => spawn({ providerID: "opencode-go", modelID: "flash", variant: "high" }),
    (error: Error & { code?: string }) => error.code === "invalid-variant" && /does not offer a thinking level/.test(error.message),
  );
  await assert.rejects(
    () => spawn({ providerID: "opencode-go", modelID: "pro", variant: "max" }),
    (error: Error & { code?: string }) => error.code === "invalid-variant" && /Choose one of: low, high/.test(error.message),
  );
  await assert.rejects(
    () => spawn({ providerID: "opencode-go", modelID: "gone" }),
    (error: Error & { code?: string }) => error.code === "invalid-model",
  );
  assert.deepEqual([createdInputs, started], [[], []], "a refused selection creates no child");

  await spawn({ providerID: "opencode-go", modelID: "pro", variant: "high" });
  assert.equal(started.length, 1, "an offered selection still starts the child");

  // An unknown catalog for the harness keeps today's behavior.
  catalog = [];
  await spawn({ providerID: "opencode-go", modelID: "flash", variant: "high" });
  assert.equal(started.length, 2);
  await registration.dispose();
});

/** A host that only reads: its projects (one unless given), the given chats and
 *  one event log, plus the debug facts, watches and isolated children to report. */
const readingHost = (
  rows: SessionProjection[],
  events: Array<{ seq: number; time: number; type: string; data: unknown }>,
  extras: {
    projects?: Project[];
    debug?: object;
    watches?: ServerSessionWatchDto[];
    isolated?: DelegatedIsolationDto[];
    withdrawObserved?: (input: { sourceSessionId: string; targetSessionId: string; throughSeq: number }) => Promise<number>;
    summaries?: (query: SessionSummaryQuery) => Promise<SessionSummaryPage>;
  } = {},
) => {
  const project: Project = { id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 };
  const projects = extras.projects ?? [project];
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_WATCHES, {
    async create() { throw new Error("this host only reads"); },
    async list() { return extras.watches ?? []; },
    async remove() { return false; },
    ...(extras.withdrawObserved ? { withdrawObserved: (_space: SpaceContext, input: Parameters<NonNullable<typeof extras.withdrawObserved>>[0]) => extras.withdrawObserved!(input) } : {}),
  });
  services.provide(SERVER_SESSION_ISOLATION, {
    async delegatedChildren() { return extras.isolated ?? []; },
  } as unknown as ServerSessionIsolationService);
  const host = {
    services,
    forSpace: () => ({
      projects: {
        async list() { return projects; },
        async get(id: string) { return projects.find((candidate) => candidate.id === id); },
      } as unknown as ProjectService,
      sessions: {
        async list() { return rows; },
        async snapshot(id: string) {
          const row = rows.find((candidate) => candidate.id === id);
          if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
          return row;
        },
        async events() { return events; },
        ...(extras.debug ? { async debug() { return extras.debug; } } : {}),
        ...(extras.summaries ? { summaries: extras.summaries } : {}),
      } as unknown as SessionService,
    }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  return { execute: registry.executor("harness-runtime.polyth-control")!, registration };
};

type MessagesOutput = {
  session: { id: string };
  total: number;
  returned: number;
  older: number;
  newer: number;
  messages: Array<{ seq: number; time: number; role: string; text: string }>;
};

test("session.messages pages and searches a long chat, one message per line", async () => {
  // Sixty messages with sparse seqs, as in a real log where tool events sit between them.
  const seqOf = (index: number): number => 10 + index * 5;
  const events: Array<{ seq: number; time: number; type: string; data: JsonObject }> = Array.from({ length: 60 }, (_, index) => ({
    seq: seqOf(index),
    time: 1_000 + index,
    type: index % 2 ? "assistant/message" : "user/message",
    data: { text: index === 37 ? "Draft for the team:\nThe Rollout has three steps." : `message ${index + 1}\nits second line` },
  }));
  events.push(
    { seq: 12, time: 1, type: "tool/call", data: { tool: "bash" } },
    { seq: 13, time: 1, type: "assistant/message", data: { reasoning: "no visible text" } },
  );
  events.sort((a, b) => a.seq - b.seq);
  const { execute, registration } = readingHost([projection("chat")], events);
  const read = async (parameters: JsonObject = {}) => {
    const result = await execute({ action: "session.messages", parameters: { sessionId: "chat", ...parameters } }, toolContext);
    return { output: result.output, ...(JSON.parse(result.output) as MessagesOutput) };
  };
  const seqs = (page: MessagesOutput): number[] => page.messages.map((message) => message.seq);
  const range = (from: number, to: number): number[] => Array.from({ length: to - from }, (_, index) => seqOf(from + index));

  // The default page is unchanged: the newest twenty, oldest first.
  const latest = await read();
  assert.equal(latest.session.id, "chat");
  assert.deepEqual(seqs(latest), range(40, 60));
  assert.deepEqual([latest.total, latest.returned, latest.older, latest.newer], [60, 20, 40, 0]);
  assert.deepEqual(latest.messages[0], { seq: seqOf(40), time: 1_040, role: "user", text: "message 41\nits second line" });

  // One message per line, whatever line breaks its text holds: an oversized
  // result is then paged message by message instead of as one unbroken line.
  const outputLines = latest.output.split("\n");
  assert.equal(outputLines.length, 22);
  assert.match(outputLines[0]!, /^\{"session":\{.*"total":60,"returned":20,"older":40,"newer":0,"messages":\[$/);
  assert.equal(outputLines.at(-1), "]}");
  assert.deepEqual(
    outputLines.slice(1, -1).map((line) => (JSON.parse(line.replace(/,$/, "")) as { seq: number }).seq),
    range(40, 60),
  );

  // beforeSeq reads further back from the first message of a page, to the start.
  const collected: number[] = [...seqs(latest)];
  let page: MessagesOutput = latest;
  while (page.older > 0) {
    page = await read({ beforeSeq: page.messages[0]!.seq });
    collected.unshift(...seqs(page));
  }
  assert.deepEqual(collected, range(0, 60));
  assert.deepEqual([page.older, page.newer, page.returned], [0, 40, 20]);

  // afterSeq reads on, oldest first; 0 starts at the beginning of the chat.
  const first = await read({ afterSeq: 0, limit: 5 });
  assert.deepEqual(seqs(first), range(0, 5));
  assert.deepEqual([first.older, first.newer], [0, 55]);
  const next = await read({ afterSeq: first.messages.at(-1)!.seq, limit: 5 });
  assert.deepEqual(seqs(next), range(5, 10));
  assert.deepEqual([next.older, next.newer], [5, 50]);
  // A seq between two messages is a valid bound; so is one message by its seq.
  assert.deepEqual(seqs(await read({ afterSeq: seqOf(7) + 1, limit: 2 })), range(8, 10));
  assert.deepEqual(seqs(await read({ afterSeq: seqOf(37) - 1, limit: 1 })), [seqOf(37)]);

  // Both bounds cut a span; reading on from afterSeq it is served oldest first.
  const span = await read({ afterSeq: seqOf(9), beforeSeq: seqOf(13) });
  assert.deepEqual(seqs(span), range(10, 13));
  assert.deepEqual([span.older, span.newer], [10, 47]);
  const empty = await read({ afterSeq: seqOf(20), beforeSeq: seqOf(20) });
  assert.deepEqual([empty.messages, empty.returned, empty.total], [[], 0, 60]);
  assert.equal(empty.older + empty.newer, 60);

  // A keyword finds the one message without reading the chat, in any letter case.
  const found = await read({ query: "  ROLLOUT " });
  assert.deepEqual(seqs(found), [seqOf(37)]);
  assert.match(found.messages[0]!.text, /^Draft for the team:\nThe Rollout/);
  assert.deepEqual([found.total, found.returned, found.older, found.newer], [1, 1, 0, 0]);
  // With a query the counts and the paging are over the matching messages only.
  const second = await read({ query: "second line", limit: 10, beforeSeq: seqOf(30) });
  assert.deepEqual(seqs(second), range(20, 30));
  assert.deepEqual([second.total, second.older, second.newer], [59, 20, 29]);
  const none = await read({ query: "no such text" });
  assert.deepEqual([none.messages, none.total, none.older, none.newer], [[], 0, 0, 0]);

  // A bound that cannot be used is refused: ignoring it would answer another page.
  for (const [parameters, message] of [
    [{ beforeSeq: 0 }, /beforeSeq must be a positive integer/],
    [{ beforeSeq: 1.5 }, /beforeSeq must be a positive integer/],
    [{ afterSeq: -1 }, /afterSeq must be zero or a positive integer/],
    [{ afterSeq: "soon" }, /afterSeq must be zero or a positive integer/],
    [{ query: 7 }, /query must be a string/],
    [{ query: "x".repeat(201) }, /query must be 200 characters or fewer/],
  ] as const) {
    await assert.rejects(
      () => read(parameters),
      (error: Error & { code?: string }) => error.code === "invalid-input" && message.test(error.message),
      JSON.stringify(parameters),
    );
  }
  await registration.dispose();
});

test("reading a chat's newest messages withdraws the completion wake queued for it", async () => {
  const events = [
    { seq: 4, time: 1, type: "user/message", data: { text: "inventory the agent page" } },
    { seq: 9, time: 2, type: "assistant/message", data: { text: "Report: twelve controls" } },
    { seq: 11, time: 3, type: "turn/stopped", data: { reason: "completed" } },
    { seq: 12, time: 4, type: "workspace/checkpoint", data: {} },
  ];
  const calls: Array<{ sourceSessionId: string; targetSessionId: string; throughSeq: number }> = [];
  let withdrawn = 1;
  let failing = false;
  const { execute, registration } = readingHost([projection("child")], events, {
    async withdrawObserved(input) {
      calls.push(input);
      if (failing) throw new Error("store unavailable");
      return withdrawn;
    },
  });
  const read = async (parameters: JsonObject = {}) => JSON.parse((await execute(
    { action: "session.messages", parameters: { sessionId: "child", ...parameters } },
    toolContext,
  )).output) as MessagesOutput & { notice?: string };

  const newest = await read({ limit: 1 });
  assert.deepEqual(calls, [{ sourceSessionId: "child", targetSessionId: "caller", throughSeq: 12 }],
    "the whole log read so far is what the caller has seen");
  assert.match(newest.notice ?? "", /queued wake was withdrawn/);
  assert.deepEqual(newest.messages.map((message) => message.seq), [9]);

  // Pages that stop short of the newest message, or a search, have not shown the result.
  await read({ beforeSeq: 9 });
  await read({ query: "inventory" });
  await read({ afterSeq: 0, limit: 1 });
  assert.equal(calls.length, 1);

  // Nothing was queued, or the withdrawal failed: the read still answers, without a notice.
  withdrawn = 0;
  assert.equal((await read()).notice, undefined);
  failing = true;
  const answered = await read();
  assert.equal(answered.notice, undefined);
  assert.equal(answered.returned, 2);
  assert.equal(calls.length, 3);

  // A chat reading its own log has no wake from itself to withdraw.
  const self = readingHost([projection("caller")], events, { async withdrawObserved(input) { calls.push(input); return 1; } });
  await self.execute({ action: "session.messages", parameters: { sessionId: "caller" } }, toolContext);
  assert.equal(calls.length, 3);
  await self.registration.dispose();
  await registration.dispose();
});

test("an oversized session.messages result is paged message by message", async () => {
  // Twenty long messages: far past what the agent-tool bridge delivers whole,
  // and past what one read of a single line can return.
  const events = Array.from({ length: 20 }, (_, index) => ({
    seq: index + 1,
    time: index,
    type: index % 2 ? "assistant/message" : "user/message",
    data: { text: `${index === 15 ? "THE-MESSAGE-TO-FIND\n" : ""}${"a line of the message\n".repeat(230)}` },
  }));
  const { execute, registration } = readingHost([projection("chat")], events);
  const { output } = await execute({ action: "session.messages", parameters: { sessionId: "chat" } }, toolContext);
  assert.ok(output.length > 100_000, `fixture was only ${output.length} chars`);
  const cache = new SessionOutputCache();
  const paged = cache.page("caller", output, { tool: "polyth" });
  assert.equal(paged.paged, true);
  if (!paged.paged) return;
  assert.equal(paged.output.includes("THE-MESSAGE-TO-FIND"), false);
  // Header line, twenty messages, closing line: the note offers line ranges.
  assert.equal(paged.totalLines, 22);
  assert.match(paged.output, /with start_line and end_line/);
  // Message sixteen is line seventeen, whole and on its own.
  const line = cache.read("caller", paged.uri, { startLine: 17, endLine: 17 })!.lines[0]!;
  const message = JSON.parse(line.replace(/,$/, "")) as { seq: number; text: string };
  assert.equal(message.seq, 16);
  assert.ok(message.text.startsWith("THE-MESSAGE-TO-FIND\n"));
  await registration.dispose();
});

test("session.list keeps to a limit and lists one chat per line", async () => {
  const rows = Array.from({ length: 7 }, (_, index) => ({ ...projection(`chat-${index}`), updatedAt: 100 + index }));
  rows.push({ ...projection("archived"), status: "archived", updatedAt: 50 }, projection("elsewhere", "p2"));
  const { execute, registration } = readingHost(rows, []);
  type ListOutput = { project: { id: string }; total: number; returned: number; sessions: Array<{ id: string }> };
  const list = async (parameters?: JsonObject) => {
    const result = await execute({ action: "session.list", ...(parameters ? { parameters } : {}) }, toolContext);
    return { output: result.output, ...(JSON.parse(result.output) as ListOutput) };
  };

  // Without a limit the whole project is listed, most recently updated first.
  const all = await list();
  assert.deepEqual(
    all.sessions.map((row) => row.id),
    ["chat-6", "chat-5", "chat-4", "chat-3", "chat-2", "chat-1", "chat-0", "archived"],
  );
  assert.deepEqual([all.project.id, all.total, all.returned], ["p1", 8, 8]);
  const outputLines = all.output.split("\n");
  assert.equal(outputLines.length, 10);
  assert.match(outputLines[0]!, /^\{"project":\{.*"total":8,"returned":8,"sessions":\[$/);
  assert.equal((JSON.parse(outputLines[3]!.replace(/,$/, "")) as { id: string }).id, "chat-4");

  // A limit keeps the most recently updated chats and still says how many there are.
  const recent = await list({ limit: 3 });
  assert.deepEqual(recent.sessions.map((row) => row.id), ["chat-6", "chat-5", "chat-4"]);
  assert.deepEqual([recent.total, recent.returned], [8, 3]);
  // A limit outside the schema's range falls back to the default, as it does elsewhere.
  assert.equal((await list({ limit: 0 })).returned, 8);
  assert.equal((await list({ limit: 5_000 })).returned, 8);

  // An empty project is still one valid document.
  const none = readingHost([], []);
  const emptyList = JSON.parse((await none.execute({ action: "session.list" }, toolContext)).output) as ListOutput;
  assert.deepEqual([emptyList.sessions, emptyList.total, emptyList.returned], [[], 0, 0]);
  await none.registration.dispose();
  await registration.dispose();
});

test("session.find reads one finder line through summaries and answers one line per chat", async () => {
  const reads: SessionSummaryQuery[] = [];
  const now = Date.now();
  const { execute, registration } = readingHost([], [], {
    async summaries(query) {
      reads.push(query);
      return {
        sessions: [
          { ...projection("iso"), title: "Isolated work", updatedAt: now - 2 * 3_600_000, parentId: "caller" },
          { ...projection("elsewhere", "p2") },
        ],
        found: { iso: { isolation: "merge-ready", labels: ["bug"], error: "rate limited" }, elsewhere: { error: "leak" } },
        next: { updatedAt: 5, id: "iso" },
        complete: false,
        revision: 1,
      };
    },
  });
  const { output, metadata } = await execute({ action: "session.find", parameters: { query: "is:isolated parent:me auth", limit: 5 } }, toolContext);
  assert.deepEqual(reads[0], {
    find: { isolated: true, parentId: "caller" }, query: "auth", archived: false, projectId: "p1", limit: 5,
  });
  // Rows of another project never print, even when a summaries read returns them.
  assert.equal(output, "1 chat in Current · more: add before:5~iso\niso · idle · 2h · Isolated work · sub · iso:merge-ready · #bug · error: rate limited");
  assert.equal(metadata?.returned, 1);
  await assert.rejects(execute({ action: "session.find", parameters: { query: "is:sleepy" } }, toolContext), { code: "invalid-input", message: /unknown is:sleepy/ });
  await registration.dispose();
});

/** One row of a list result: its line without the comma that ends it. */
const rowOf = (line: string): JsonObject => JSON.parse(line.replace(/,$/, "")) as JsonObject;

const isolatedChild = (sessionId: string): DelegatedIsolationDto => ({
  sessionId,
  title: sessionId,
  status: "idle",
  state: "merge-ready",
  hasChanges: true,
  revision: `${sessionId}-rev`,
  worktreePath: `/projects/p1-polyth-isolate/${sessionId}`,
  worktreeBranch: `polyth/isolate/${sessionId}`,
  targetBranch: "devel",
});

test("project.list, agent.list, session.watches and session.debug put each row on a line of its own", async () => {
  const projects: Project[] = ["p1", "p2", "p3"].map((id) => ({
    id, name: `Project ${id}`, path: `/projects/${id}`, spaceId: space.spaceId, createdAt: 1,
  }));
  const rows: SessionProjection[] = [
    projection("caller"),
    { ...projection("shared-child"), parentId: "caller", updatedAt: 3 },
    { ...projection("isolated-child"), parentId: "caller", updatedAt: 2 },
    projection("not-a-child"),
  ];
  const watches: ServerSessionWatchDto[] = [
    { id: "watch-1", sourceSessionId: "shared-child", targetSessionId: "caller", events: ["completed", "error", "aborted"], delivery: "wake", once: true, createdAt: 1 },
    { id: "watch-2", sourceSessionId: "isolated-child", targetSessionId: "caller", events: ["completed"], delivery: "observe", once: false, createdAt: 2 },
  ];
  // As the session service reports it: the queue sits between the facts.
  const debug = {
    status: "idle",
    eventCount: 6,
    latestSeq: 6,
    runtime: { attached: true, activeTurn: false, admissionPending: false },
    queue: [
      { id: "q1", sessionId: "shared-child", position: 0, text: "Run the migration.\nThen report.", delivery: "queue", createdAt: 7 },
      { id: "q2", sessionId: "shared-child", position: 1, text: "And the tests.", delivery: "queue", createdAt: 8 },
    ],
    pending: { permissions: ["perm-1"], questions: [], secrets: [] },
    recentErrors: [
      { seq: 3, time: 3, type: "turn/failed", message: "the provider refused the request" },
      { seq: 5, time: 5, type: "tool/error", message: "exit 1", tool: "bash" },
    ],
    counts: { fencedOperations: 0, unknownOperations: 0, heldForReview: 0 },
  };
  const events = [
    { seq: 3, time: 3, type: "turn/failed", data: { error: "the provider refused the request" } },
    { seq: 4, time: 4, type: "assistant/message", data: { text: "not a diagnostic event" } },
    { seq: 5, time: 5, type: "tool/error", data: { error: "exit 1" } },
    { seq: 6, time: 6, type: "queue/enqueued", data: { queueId: "q2" } },
  ];
  const { execute, registration } = readingHost(rows, events, { projects, watches, debug, isolated: [isolatedChild("isolated-child")] });
  const run = async (action: string, parameters?: JsonObject) => {
    const { output } = await execute({ action, ...(parameters ? { parameters } : {}) }, toolContext);
    return { lines: output.split("\n"), value: JSON.parse(output) as JsonObject };
  };

  // Each result is the document it was, now with a row on every line between
  // the line that opens its list and the one that closes it.
  const projectList = await run("project.list");
  assert.deepEqual(projectList.value, {
    currentProjectId: "p1",
    projects: projects.map(({ id, name, path }) => ({ id, name, path, remote: false })),
  });
  assert.equal(projectList.lines.length, 5);
  assert.equal(projectList.lines[0], '{"currentProjectId":"p1","projects":[');
  assert.deepEqual(projectList.lines.slice(1, -1).map(rowOf), projectList.value.projects);
  assert.equal(projectList.lines.at(-1), "]}");

  const agents = await run("agent.list");
  assert.deepEqual(
    (agents.value.agents as Array<{ id: string; parentId: string; workspace: { mode: string } }>)
      .map((agent) => [agent.id, agent.parentId, agent.workspace.mode]),
    [["shared-child", "caller", "shared"], ["isolated-child", "caller", "isolated"]],
  );
  assert.deepEqual(
    [agents.value.parentSessionId, agents.value.unmergedIsolatedAgents, (agents.value.project as { id: string }).id],
    ["caller", 1, "p1"],
  );
  assert.equal(agents.lines.length, 4);
  // The merge duty is on the opening line, ahead of the list it used to follow.
  assert.match(agents.lines[0]!, /^\{"project":\{[^\n]*\},"parentSessionId":"caller","unmergedIsolatedAgents":1,"agents":\[$/);
  assert.deepEqual(agents.lines.slice(1, -1).map(rowOf), agents.value.agents);
  assert.equal(agents.lines.at(-1), "]}");

  const watching = await run("session.watches");
  assert.deepEqual(watching.value, { sourceSessionId: null, targetSessionId: "caller", watches });
  assert.equal(watching.lines.length, 4);
  assert.equal(watching.lines[0], '{"sourceSessionId":null,"targetSessionId":"caller","watches":[');
  // A list inside a row stays in its row: only lists of records are broken up.
  assert.equal(watching.lines[1], `${JSON.stringify(watches[0])},`);
  assert.equal(watching.lines[2], JSON.stringify(watches[1]));

  const inspected = await run("session.debug", { sessionId: "shared-child" });
  const diagnosticEvents = [
    { seq: 3, time: 3, type: "turn/failed" },
    { seq: 5, time: 5, type: "tool/error" },
    { seq: 6, time: 6, type: "queue/enqueued" },
  ];
  assert.deepEqual(inspected.value.debug, debug);
  assert.deepEqual(inspected.value.recentDiagnosticEvents, diagnosticEvents);
  assert.equal((inspected.value.session as { id: string }).id, "shared-child");
  assert.deepEqual(Object.keys(inspected.value), ["session", "debug", "recentDiagnosticEvents"]);
  // The facts lead on one line, also those the service lists after the queue;
  // then the queue, the recent errors and the events, a row a line.
  assert.equal(inspected.lines.length, 11);
  assert.match(inspected.lines[0]!, /^\{"session":\{[^\n]*\},"debug":\{"status":"idle",[^\n]*"queue":\[$/);
  assert.ok(inspected.lines[0]!.includes('"pending":{"permissions":["perm-1"],"questions":[],"secrets":[]}'));
  assert.ok(inspected.lines[0]!.includes('"counts":{"fencedOperations":0,"unknownOperations":0,"heldForReview":0}'));
  assert.deepEqual(inspected.lines.slice(1, 3).map(rowOf), debug.queue);
  // A queued prompt keeps its own line breaks inside its row.
  assert.ok(inspected.lines[1]!.includes(String.raw`Run the migration.\nThen report.`));
  assert.equal(inspected.lines[3], '],"recentErrors":[');
  assert.deepEqual(inspected.lines.slice(4, 6).map(rowOf), debug.recentErrors);
  assert.equal(inspected.lines[6], ']},"recentDiagnosticEvents":[');
  assert.deepEqual(inspected.lines.slice(7, 10).map(rowOf), diagnosticEvents);
  assert.equal(inspected.lines[10], "]}");
  await registration.dispose();

  // With no rows to list, a result is the single line it always was; a field
  // without a value is left out of it, as JSON leaves it out.
  const bare = readingHost([projection("caller"), projection("quiet")], [], {
    debug: { ...debug, queue: [], recentErrors: [], lastEvent: undefined },
  });
  for (const [action, parameters] of [
    ["agent.list", undefined],
    ["session.watches", undefined],
    ["session.debug", { sessionId: "quiet" }],
  ] as const) {
    const { output } = await bare.execute({ action, ...(parameters ? { parameters } : {}) }, toolContext);
    assert.equal(output.includes("\n"), false, action);
    assert.equal(output, JSON.stringify(JSON.parse(output)), action);
    assert.equal(output.includes("lastEvent"), false, action);
  }
  await bare.registration.dispose();
});

test("oversized agent.list and session.debug results are paged row by row", async () => {
  // Sixty subagents, and a chat with six long prompts queued: each result is
  // past what the agent-tool bridge delivers whole.
  const children: SessionProjection[] = Array.from({ length: 60 }, (_, index) => ({
    ...projection(`child-${index}`, "p1", `Worker ${index}: ${"one part of a long title ".repeat(4).trim()}`),
    parentId: "caller",
    updatedAt: 1_000 - index,
  }));
  const debug = {
    status: "idle",
    eventCount: 2,
    latestSeq: 2,
    runtime: { attached: true, activeTurn: false, admissionPending: false },
    queue: Array.from({ length: 6 }, (_, index) => ({
      id: `q${index}`,
      sessionId: "child-0",
      position: index,
      text: `${index === 4 ? "THE-QUEUED-PROMPT-TO-FIND\n" : ""}${"a line of the prompt\n".repeat(200)}`,
      delivery: "queue",
      createdAt: index,
    })),
    pending: { permissions: ["perm-1"], questions: [], secrets: [] },
    recentErrors: [{ seq: 2, time: 2, type: "turn/failed", message: "the provider refused the request" }],
    counts: { fencedOperations: 0, unknownOperations: 0, heldForReview: 0 },
  };
  const { execute, registration } = readingHost(
    [projection("caller"), ...children],
    [{ seq: 2, time: 2, type: "turn/failed", data: { error: "the provider refused the request" } }],
    { debug, isolated: [isolatedChild("child-7"), isolatedChild("child-40")] },
  );
  const cache = new SessionOutputCache();
  const page = async (action: string, parameters?: JsonObject) => {
    const { output } = await execute({ action, ...(parameters ? { parameters } : {}) }, toolContext);
    assert.ok(output.length > cache.maxChars, `${action} fixture was only ${output.length} chars`);
    const paged = cache.page("caller", output, { tool: "polyth" });
    assert.equal(paged.paged, true);
    if (!paged.paged) throw new Error("unreachable");
    // Rows shorter than the paging budget: line ranges are all it takes.
    assert.match(paged.output, /with start_line and end_line\.$/);
    return paged;
  };
  const lineOf = (uri: string, line: number): string => cache.read("caller", uri, { startLine: line, endLine: line })!.lines[0]!;

  // The opening line, sixty subagents, the closing line.
  const agents = await page("agent.list");
  assert.equal(agents.totalLines, 62);
  // What is left to merge leads the result, so the preview still says it.
  assert.ok(agents.output.slice(0, cache.headChars).includes('"unmergedIsolatedAgents":2,"agents":['));
  assert.equal(agents.output.includes('"id":"child-40"'), false);
  // The forty-first subagent is line forty-two, whole and on its own.
  const child = rowOf(lineOf(agents.uri, 42)) as { id: string; workspace: { mode: string; branch: string } };
  assert.deepEqual([child.id, child.workspace.mode, child.workspace.branch], ["child-40", "isolated", "polyth/isolate/child-40"]);

  // The facts, six queued prompts, one error and one event, each list with a
  // line that opens it; the last line closes the result.
  const inspected = await page("session.debug", { sessionId: "child-0" });
  assert.equal(inspected.totalLines, 12);
  const preview = inspected.output.slice(0, cache.headChars);
  assert.ok(preview.includes('"pending":{"permissions":["perm-1"],"questions":[],"secrets":[]}'));
  assert.ok(preview.includes('"counts":{"fencedOperations":0,"unknownOperations":0,"heldForReview":0}'));
  assert.equal(inspected.output.includes("THE-QUEUED-PROMPT-TO-FIND"), false);
  // The fifth queued prompt is line six.
  const queued = rowOf(lineOf(inspected.uri, 6)) as { id: string; text: string };
  assert.equal(queued.id, "q4");
  assert.ok(queued.text.startsWith("THE-QUEUED-PROMPT-TO-FIND\n"));
  assert.equal(lineOf(inspected.uri, 8), '],"recentErrors":[');
  assert.deepEqual(rowOf(lineOf(inspected.uri, 9)), debug.recentErrors[0]);
  await registration.dispose();
});

test("session.watch says plainly when the source is idle and only its next turn fires", async () => {
  const projects: Project[] = [{ id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 }];
  const projectService = {
    async list() { return projects; },
    async get(id: string) { return projects.find((project) => project.id === id); },
  } as unknown as ProjectService;
  const rows = new Map<string, SessionProjection>([
    ["caller", projection("caller", "p1", "Parent")],
    ["idle-child", { ...projection("idle-child", "p1", "Idle child"), parentId: "caller", status: "idle" }],
    ["busy-child", { ...projection("busy-child", "p1", "Busy child"), parentId: "caller", status: "working" }],
  ]);
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  services.provide(SERVER_SESSION_WATCHES, {
    async create(_space, input) {
      return {
        id: "watch-idle",
        sourceSessionId: input.sourceSessionId,
        targetSessionId: input.targetSessionId,
        events: input.events ?? ["completed", "error", "aborted"],
        delivery: input.delivery ?? "wake",
        once: input.once !== false,
        createdAt: 1,
      } as ServerSessionWatchDto;
    },
    async list() { return []; },
    async remove() { return false; },
  });
  const host = {
    services,
    forSpace: () => ({ projects: projectService, sessions }),
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  const idle = await execute({
    action: "session.watch",
    parameters: { sessionId: "idle-child" },
  }, toolContext);
  const idleResult = JSON.parse(idle.output) as { note?: string; watch: ServerSessionWatchDto };
  assert.match(idleResult.note ?? "", /idle/i);
  assert.match(idleResult.note ?? "", /NEXT turn/i);
  const busy = await execute({
    action: "session.watch",
    parameters: { sessionId: "busy-child" },
  }, toolContext);
  const busyResult = JSON.parse(busy.output) as { note?: string; watch: ServerSessionWatchDto };
  assert.equal(busyResult.note, undefined, "a running chat needs no idle warning");
  await registration.dispose();
});

test("session.archive stamps the archiving agent session through the host actor seam", async () => {
  const projects: Project[] = [{ id: "p1", name: "Current", path: "/projects/p1", spaceId: space.spaceId, createdAt: 1 }];
  const projectService = {
    async list() { return projects; },
    async get(id: string) { return projects.find((project) => project.id === id); },
  } as unknown as ProjectService;
  const calls: Array<[string, string]> = [];
  const rows = new Map<string, SessionProjection>([
    ["caller", projection("caller", "p1", "Parent")],
    ["child", { ...projection("child", "p1", "Child"), parentId: "caller" }],
  ]);
  const sessions = {
    async snapshot(id: string) {
      const row = rows.get(id);
      if (!row) throw Object.assign(new Error("not found"), { code: "not-found" });
      return row;
    },
    async archive(id: string) { calls.push(["archive", id]); },
  } as unknown as SessionService;
  const registry = createCapabilityContributionRegistry();
  const services = createServerServiceRegistry();
  services.provide(serverServiceKey("harness.capabilities"), registry);
  const host = {
    services,
    forSpace: () => ({ projects: projectService, sessions }),
    runWithArchiveActor: <T,>(bySessionId: string, action: () => T): T => {
      calls.push(["actor", bySessionId]);
      return action();
    },
  } as unknown as ServerPackageHost;
  const registration = registerPolythSessionControl(host);
  registry.resolve(context);
  const execute = registry.executor("harness-runtime.polyth-control")!;
  await execute({
    action: "session.archive",
    parameters: { sessionId: "child" },
  }, toolContext);
  assert.deepEqual(calls, [["actor", "caller"], ["archive", "child"]]);
  await registration.dispose();
});
