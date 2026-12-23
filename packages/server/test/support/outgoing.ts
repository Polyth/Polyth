// One real tool call standing at its card, driven through the agent tool
// bridge, with a clock the test moves and a count of how often it really ran.
import type { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "@polyth/session";
import { foldPermissionHold, type PermissionHold } from "@polyth/session/permission-hold";
import type { AgentRuntime, JsonObject, Project, ProjectService, RuntimeEvent, SessionEvent } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { PermissionService } from "@polyth/permissions";
import { AGENT_TOOLS_MCP_PATH, authorizePackageToolAfterPermissions, createAgentToolBridge } from "../../src/agentTools.ts";
import { createSessionService, type Broadcaster } from "../../src/sessions.ts";
import { withinMatter, type AboutReader } from "../../src/sessions/outgoingHold.ts";

export const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

export function fakeClock() {
  let now = 1_000_000;
  let id = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  return {
    now: () => now,
    after(ms: number, run: () => void) {
      const key = (id += 1);
      timers.set(key, { at: now + ms, run });
      return () => { timers.delete(key); };
    },
    /** Fires what is due; `skipTo` first jumps without firing. */
    advance(ms: number) {
      now += ms;
      for (const [key, timer] of [...timers]) if (timer.at <= now) { timers.delete(key); timer.run(); }
    },
    pending: () => timers.size,
  };
}

export const DRAFT = { to: ["ada@example.test"], subject: "Hello", body: "All of it, to the last word.", api_key: "sk-aaaaaaaaaaaaaaaaaaaaaaaa" };

export async function setup(t: test.TestContext, opts: { purpose?: string; dir?: string; verdict?: "allow" | "ask" | "deny"; outgoing?: boolean; about?: AboutReader; holds?: string; autoApprove?: boolean } = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "polyth-hold-"));
  const store = createStore(join(dir, "s.db"));
  const project: Project = { id: "p1", path: dir, name: "p", spaceId: "space-a", createdAt: 1 };
  const projects: ProjectService = {
    list: async () => [project], get: async (id) => (id === "p1" ? project : undefined),
    add: async () => project, create: async () => project, remove: async () => {},
  };
  let verdict = opts.verdict ?? "ask";
  const rules: unknown[] = [];
  const permissions = {
    evaluate: () => verdict, addRule: (rule: unknown) => { rules.push(rule); }, rules: () => [],
  } as unknown as PermissionService;
  const listeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  const emit = (sessionId: string, event: RuntimeEvent) => { for (const listener of listeners) listener(sessionId, event); };
  let turn = 0;
  const runtime = {
    harnessId: "opencode",
    capabilities: async () => ({ streaming: true, permissions: true, questions: true, compaction: false, subagents: true }),
    models: async () => [], agents: async () => [],
    ensureSession: async (c: { sessionId: string }) => `be_${c.sessionId}`,
    sessions: async () => [], history: async () => [],
    startTurn: async (request: { sessionId: string }) => { emit(request.sessionId, { type: "turn/started", turnId: `t${turn += 1}` }); },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent(listener: (sessionId: string, event: RuntimeEvent) => void) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    dispose: async () => {},
  } as unknown as AgentRuntime;
  const clock = fakeClock();
  const broadcast: Broadcaster = { event: () => {}, projection: () => {} };
  const sessions = createSessionService({
    store, projects, permissions, broadcast, queue: store, holdClock: clock, autoContinueIncomplete: false,
    runtimes: { forProject: async () => runtime },
    holdsOutgoing: (purpose) => purpose === opts.holds,
  });
  t.after(async () => {
    sessions.dispose();
    await settle();
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const ran: JsonObject[] = [];
  let blockRun: Promise<void> | undefined;
  const registry = createCapabilityContributionRegistry();
  registry.register("mail", {
    descriptor: {
      id: "mail.send", kind: "tool", owner: "mail", scope: "project", revision: "1", name: "mail_send",
      description: "Send mail", inputSchema: { type: "object" }, trust: "credentialed", mutating: true,
      ...(opts.outgoing === false ? {} : { outgoing: { undo: "none" as const } }),
    },
    execute: async (input) => { ran.push(input); await blockRun; return { output: "sent" }; },
    autoApprove: () => opts.autoApprove !== false,
    edit: {
      fields: () => ["to", "subject", "body", "api_key"],
      apply(input, changes) {
        const next = { ...input };
        for (const [name, value] of Object.entries(changes)) if (value === null || value === "") delete next[name]; else next[name] = value;
        if (!next.body) throw new Error("body is required");
        return next;
      },
    },
  });
  const contribution = registry.contribution("mail.send")!;
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    resolveSession: (grant, runtimeSessionId) => sessions.resolveAgentToolSession({ ...grant, runtimeSessionId }),
    authorize: async (tool, grant, signal, input) => {
      let current = input ?? {};
      const edit = {
        fields: () => contribution.edit!.fields(current),
        input: () => current,
        apply: (changes: JsonObject) => (current = contribution.edit!.apply(current, changes)),
      };
      return authorizePackageToolAfterPermissions({
      tool, grant, contribution, permissionVerdict: permissions.evaluate("package-tool", [tool.id]),
      personOnly: Boolean(tool.outgoing) && (await withinMatter((id) => store.projection(id), grant.sessionId)
        || sessions.awaitsRewording(grant.sessionId!, tool.name)),
      ...(signal ? { signal } : {}), ...(input ? { input } : {}), ...(opts.about ? { about: opts.about } : {}), edit,
        requestPermission: (request) => sessions.requestAgentToolPermission(request),
      });
    },
  });
  const session = async (input: { purpose?: string; parentId?: string } = {}) => {
    const { id } = await sessions.create({ projectId: "p1", title: "M", ...input });
    await sessions.send(id, { text: "go" });
    await settle();
    return id;
  };
  const call = (sessionId: string, input: JsonObject = DRAFT) => {
    const grant = bridge.mint({
      spaceId: "space-a", projectId: "p1", cwd: dir, sessionId, harnessId: "opencode",
      tools: [contribution.descriptor as never],
    });
    let answer: JsonObject | undefined;
    const hangUp: Array<() => void> = [];
    const done = Promise.resolve(bridge.route({
      path: AGENT_TOOLS_MCP_PATH, method: "POST",
      ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
      req: { headers: { authorization: `Bearer ${grant.token}` }, once: (_: string, run: () => void) => hangUp.push(run), off() {} },
      res: { once() {}, off() {} },
      body: async () => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "mail_send", arguments: input } }),
      json: (_code: number, body: JsonObject) => { answer = body; },
    } as never));
    return { done, answer: () => answer?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined, hangUp: () => hangUp.forEach((run) => run()) };
  };
  const events = (id: string) => store.events(id);
  const asked = async (id: string): Promise<SessionEvent> => {
    const event = (await events(id)).findLast((row) => row.type === "permission/requested");
    assert.ok(event, "the call asked");
    return event;
  };
  const hold = sessions.holdPermission!.bind(sessions);
  const code = async (run: Promise<unknown>): Promise<string> =>
    run.then(() => "ok", (error: { code?: string }) => error.code ?? "error");
  const heldOf = async (id: string, requestId: string): Promise<PermissionHold | undefined> =>
    (await events(id)).filter((row) => row.data.requestId === requestId)
      .reduce<PermissionHold | undefined>(foldPermissionHold, undefined);
  return {
    dir, store, sessions, clock, emit, ran, rules, session, call, events, asked, hold, code, heldOf,
    setVerdict: (value: "allow" | "ask" | "deny") => { verdict = value; },
    blockRun: () => { let free!: () => void; blockRun = new Promise((resolve) => { free = resolve; }); return () => free(); },
  };
}

/** A matter whose call stands at its card. */
export async function standing(t: test.TestContext, opts: Parameters<typeof setup>[1] = {}) {
  const h = await setup(t, opts);
  const id = await h.session({ purpose: "agents.matter" });
  const call = h.call(id);
  await settle();
  const requestId = String((await h.asked(id)).data.requestId);
  return { ...h, id, call, requestId, callAgain: (input?: JsonObject) => h.call(id, input) };
}
export const resolved = (events: SessionEvent[]) => events.filter((event) => event.type === "permission/resolved");
