// Ten seconds before anything leaves a matter. Every test drives a real tool
// call through the agent tool bridge and counts how often it really ran.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "@polyth/session";
import { foldPermissionHold, type PermissionHold } from "@polyth/session/permission-hold";
import type { AgentRuntime, JsonObject, Project, ProjectService, RuntimeEvent, SessionEvent } from "@polyth/contracts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import type { PermissionService } from "@polyth/permissions";
import { AGENT_TOOLS_MCP_PATH, authorizePackageToolAfterPermissions, createAgentToolBridge } from "../src/agentTools.ts";
import { createSessionService, type Broadcaster } from "../src/sessions.ts";
import { guardedSessionService } from "../src/accountGuardrails.ts";
import { letOutUnseen, OUTGOING_INPUT_MAX_BYTES, readAbout, shownInput, withinMatter, type AboutReader } from "../src/sessions/outgoingHold.ts";

const settle = async (rounds = 6): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

function fakeClock() {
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

const DRAFT = { to: ["ada@example.test"], subject: "Hello", body: "All of it, to the last word.", api_key: "sk-aaaaaaaaaaaaaaaaaaaaaaaa" };

async function setup(t: test.TestContext, opts: { purpose?: string; dir?: string; verdict?: "allow" | "ask" | "deny"; outgoing?: boolean; about?: AboutReader } = {}) {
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
    autoApprove: () => true,
  });
  const contribution = registry.contribution("mail.send")!;
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    resolveSession: (grant, runtimeSessionId) => sessions.resolveAgentToolSession({ ...grant, runtimeSessionId }),
    authorize: async (tool, grant, signal, input) => authorizePackageToolAfterPermissions({
      tool, grant, contribution, permissionVerdict: permissions.evaluate("package-tool", [tool.id]),
      personOnly: Boolean(tool.outgoing) && await withinMatter((id) => store.projection(id), grant.sessionId),
      ...(signal ? { signal } : {}), ...(input ? { input } : {}), ...(opts.about ? { about: opts.about } : {}),
      requestPermission: (request) => sessions.requestAgentToolPermission(request),
    }),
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
    return { done, answer: () => answer?.result as { isError?: boolean } | undefined, hangUp: () => hangUp.forEach((run) => run()) };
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
async function standing(t: test.TestContext, opts: Parameters<typeof setup>[1] = {}) {
  const h = await setup(t, opts);
  const id = await h.session({ purpose: "agents.matter" });
  const call = h.call(id);
  await settle();
  const requestId = String((await h.asked(id)).data.requestId);
  return { ...h, id, call, requestId };
}
const resolved = (events: SessionEvent[]) => events.filter((event) => event.type === "permission/resolved");

test("once holds the call for ten seconds, then it runs exactly once", async (t) => {
  const h = await standing(t);
  const request = await h.asked(h.id);
  assert.deepEqual(request.data.allowedScopes, ["once"]);
  assert.equal(request.data.manual, true);
  assert.deepEqual(request.data.outgoing, { undo: "none" });

  const until = h.clock.now() + 10_000;
  assert.deepEqual(await h.hold(h.id, h.requestId, "start", { userId: "u1" }), { state: "held", until });
  assert.deepEqual(await h.heldOf(h.id, h.requestId), { until, by: "u1" });
  assert.equal((await h.store.projection(h.id))?.status, "waiting");
  h.clock.advance(9_999);
  await settle();
  assert.equal(h.ran.length, 0);
  h.clock.advance(1);
  await h.call.done;
  assert.deepEqual(h.ran, [DRAFT]);
  assert.equal(resolved(await h.events(h.id)).length, 1);
  assert.equal(await h.heldOf(h.id, h.requestId), undefined);
  h.clock.advance(60_000);
  await settle();
  assert.equal(h.ran.length, 1);
  assert.equal(await h.code(h.hold(h.id, h.requestId, "cancel")), "already-released");
});

test("no rule, level or package answers it, and nobody but the hold lets it out", async (t) => {
  const h = await setup(t, { verdict: "allow" });
  const id = await h.session({ purpose: "agents.matter" });
  await h.sessions.autoAcceptSet!(id, "all");
  h.call(id);
  await settle();
  const requestId = String((await h.asked(id)).data.requestId);
  for (const reply of ["once", "always"] as const) {
    assert.equal(await h.code(h.sessions.replyPermission(id, requestId, reply, undefined, { userId: "judge-owner" })), "forbidden");
  }
  await h.hold(id, requestId, "start");
  assert.equal(await h.code(h.sessions.replyPermission(id, requestId, "once")), "forbidden", "not during the hold either");
  await settle();
  assert.equal(h.ran.length, 0);
  assert.deepEqual(h.rules, []);
});

test("an ordinary chat, and a harmless tool in a matter, are as before", async (t) => {
  const h = await setup(t, { verdict: "allow" });
  await h.call(await h.session()).done;
  assert.equal(h.ran.length, 1);
  const asking = await setup(t);
  const id = await asking.session();
  assert.equal((await asking.call(id).done, asking.ran.length), 1, "the package may still approve its own call");
  const calm = await setup(t, { outgoing: false, verdict: "allow" });
  await calm.call(await calm.session({ purpose: "agents.matter" })).done;
  assert.equal(calm.ran.length, 1);
});

test("stop freezes, cancel reopens, and a new once begins ten new seconds", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(6_000);
  assert.deepEqual(await h.hold(h.id, h.requestId, "stop"), { state: "held", until: null });
  assert.deepEqual(await h.heldOf(h.id, h.requestId), { until: null });
  h.clock.advance(60_000);
  await settle();
  assert.equal(h.ran.length, 0);
  let until = h.clock.now() + 10_000;
  assert.deepEqual(await h.hold(h.id, h.requestId, "start"), { state: "held", until });
  assert.deepEqual(await h.hold(h.id, h.requestId, "cancel"), { state: "open" });
  assert.equal(await h.heldOf(h.id, h.requestId), undefined);
  h.clock.advance(60_000);
  await settle();
  assert.equal(h.ran.length, 0);
  assert.equal(await h.code(h.hold(h.id, h.requestId, "cancel")), "already-cancelled");
  assert.equal(await h.code(h.hold(h.id, h.requestId, "stop")), "already-cancelled");
  until = h.clock.now() + 10_000;
  assert.deepEqual(await h.hold(h.id, h.requestId, "start"), { state: "held", until });
  h.clock.advance(10_000);
  await h.call.done;
  assert.equal(h.ran.length, 1);
});

test("two devices: a second once changes nothing, two take-backs have one winner", async (t) => {
  const h = await standing(t);
  const [first, second] = await Promise.all([h.hold(h.id, h.requestId, "start"), h.hold(h.id, h.requestId, "start")]);
  assert.deepEqual(first, second);
  h.clock.advance(4_000);
  assert.deepEqual(await h.hold(h.id, h.requestId, "start"), first);
  assert.equal((await h.events(h.id)).filter((event) => event.type === "permission/held").length, 1);
  assert.equal(h.clock.pending(), 1);
  const codes = await Promise.all([h.code(h.hold(h.id, h.requestId, "cancel")), h.code(h.hold(h.id, h.requestId, "cancel"))]);
  assert.deepEqual(codes, ["ok", "already-cancelled"]);
  h.clock.advance(20_000);
  await settle();
  assert.equal(h.ran.length, 0);
});

test("cancel against once from another device never leaves a countdown behind a cancel", async (t) => {
  for (const order of [["cancel", "start"], ["start", "cancel"]] as const) {
    const h = await standing(t);
    await h.hold(h.id, h.requestId, "start");
    await Promise.all(order.map((action) => h.code(h.hold(h.id, h.requestId, action))));
    const held = await h.heldOf(h.id, h.requestId);
    assert.equal(h.clock.pending(), held ? 1 : 0, "what the log says is what is armed");
    h.clock.advance(10_000);
    await settle();
    assert.equal(h.ran.length, held ? 1 : 0);
  }
});

test("cancel at any step of the release: one winner, and it is told what happened", async (t) => {
  const seen = new Set<string>();
  // Each step is one turn of the event loop later than the one before it.
  for (let step = 0; step < 14; step += 1) {
    const h = await standing(t);
    await h.hold(h.id, h.requestId, "start");
    h.clock.advance(10_000);
    for (let i = 0; i < step; i += 1) await (step < 7 ? Promise.resolve() : new Promise((resolve) => setImmediate(resolve)));
    const told = await h.code(h.hold(h.id, h.requestId, "cancel"));
    await settle();
    seen.add(told);
    if (told === "ok") {
      assert.equal(h.ran.length, 0, `step ${step}`);
      assert.equal(resolved(await h.events(h.id)).length, 0);
    } else {
      assert.equal(told, "already-released", `step ${step}`);
      assert.equal(h.ran.length, 1);
    }
  }
  assert.ok(seen.has("ok"));
});

test("cancel while the approval is being written is told already-released, and it ran once", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  const store = h.store as unknown as { settleResponseIntent: (...args: unknown[]) => Promise<unknown> };
  const write = store.settleResponseIntent.bind(h.store);
  let told: Promise<string> | undefined;
  store.settleResponseIntent = async (...args) => {
    told ??= h.code(h.hold(h.id, h.requestId, "cancel"));
    await settle(1);
    return write(...args);
  };
  h.clock.advance(10_000);
  await h.call.done;
  assert.equal(await told, "already-released");
  assert.equal(h.ran.length, 1);
});

test("a release whose approval cannot be written lets nothing out", async (t) => {
  const h = await standing(t);
  t.mock.method(console, "warn", () => {});
  await h.hold(h.id, h.requestId, "start");
  const store = h.store as unknown as { chooseResponseIntent: (...args: unknown[]) => Promise<unknown> };
  store.chooseResponseIntent = async () => { throw new Error("disk"); };
  h.clock.advance(10_000);
  await settle();
  assert.equal(h.ran.length, 0);
  assert.equal(await h.heldOf(h.id, h.requestId), undefined);
  assert.equal(await h.code(h.hold(h.id, h.requestId, "cancel")), "already-cancelled");
});

test("reject during the hold rejects, also in the moment of release", async (t) => {
  for (const late of [false, true]) {
    const h = await standing(t);
    await h.hold(h.id, h.requestId, "start");
    if (late) h.clock.advance(10_000);
    await h.sessions.replyPermission(h.id, h.requestId, "reject");
    h.clock.advance(20_000);
    await h.call.done;
    assert.equal(h.ran.length, 0);
    assert.equal(h.call.answer()?.isError, true);
    assert.equal(resolved(await h.events(h.id))[0]?.data.reply, "reject");
    assert.equal(await h.code(h.hold(h.id, h.requestId, "cancel")), "already-cancelled");
  }
});

test("the session stopped, paused, archived or deleted during the hold: nothing runs", async (t) => {
  for (const end of ["abort", "pause", "archive", "delete"] as const) {
    for (const late of [false, true]) {
      const h = await standing(t);
      await h.hold(h.id, h.requestId, "start");
      if (late) h.clock.advance(10_000);
      await h.sessions[end]!(h.id);
      h.clock.advance(20_000);
      await h.call.done;
      await settle();
      assert.equal(h.ran.length, 0, `${end}${late ? " at the release" : ""}`);
      assert.equal(h.clock.pending(), 0);
    }
  }
});

test("the run ended by itself, and a next one has begun: the old call stays put", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  h.emit(h.id, { type: "turn/stopped", turnId: "t1", reason: "completed" });
  await h.call.done;
  await settle();
  h.emit(h.id, { type: "turn/started", turnId: "t9" });
  await settle();
  h.clock.advance(10_000);
  await settle();
  assert.equal(h.ran.length, 0);
  assert.ok((await h.events(h.id)).some((event) => event.type === "permission/expired" && event.data.requestId === h.requestId));
});

test("a level or rule changed during the hold releases nothing early; a deny rule stops it", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  h.setVerdict("allow");
  await h.sessions.autoAcceptSet!(h.id, "all");
  await settle();
  assert.equal(h.ran.length, 0);
  assert.equal(resolved(await h.events(h.id)).length, 0);
  h.setVerdict("deny");
  h.clock.advance(10_000);
  await h.call.done;
  assert.equal(h.ran.length, 0);
  assert.equal(resolved(await h.events(h.id))[0]?.data.reply, "reject");
});

test("the harness gave the call up during the hold: nothing runs", async (t) => {
  for (const late of [false, true]) {
    const h = await standing(t);
    await h.hold(h.id, h.requestId, "start");
    if (late) h.clock.advance(10_000);
    h.call.hangUp();
    h.clock.advance(10_000);
    await h.call.done;
    await settle();
    assert.equal(h.ran.length, 0);
  }
});

test("a release that comes far too late reopens the request", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(3_600_000);
  await settle();
  assert.equal(h.ran.length, 0);
  assert.equal((await h.events(h.id)).findLast((event) => event.type === "permission/hold-cancelled")?.data.reason, "late");
  assert.equal((await h.store.projection(h.id))?.status, "waiting");
});

test("a restart loses the call: nothing is sent, the log says so, and once cannot revive it", async (t) => {
  const h = await standing(t);
  await h.hold(h.id, h.requestId, "start");
  h.sessions.dispose();
  h.clock.advance(20_000);
  await settle();
  const next = await setup(t, { dir: h.dir });
  await settle();
  assert.equal(await next.heldOf(h.id, h.requestId), undefined);
  assert.notEqual(await next.code(next.hold(h.id, h.requestId, "start")), "ok");
  next.clock.advance(20_000);
  await settle();
  assert.equal(h.ran.length + next.ran.length, 0);
  assert.equal(resolved(await next.events(h.id)).length, 0);
});

test("a call started from a matter is held too, and its mirrored card cannot bypass it", async (t) => {
  const h = await setup(t, { verdict: "allow" });
  const matter = await h.session({ purpose: "agents.matter" });
  const child = await h.session({ parentId: matter });
  const call = h.call(child);
  await settle();
  const requestId = String((await h.asked(child)).data.requestId);
  assert.equal((await h.asked(matter)).data.sourceSessionId, child);
  assert.equal(await h.code(h.sessions.replyPermission(matter, requestId, "once")), "forbidden");
  assert.equal(await h.code(h.sessions.delegatePermission!(matter, requestId)), "forbidden");
  assert.equal(await h.code(h.sessions.replyDelegatedPermission!(matter, child, requestId, "once")), "forbidden");
  const held = await h.hold(matter, requestId, "start");
  assert.equal(held?.state, "held");
  assert.deepEqual(await h.heldOf(matter, requestId), await h.heldOf(child, requestId));
  await h.hold(matter, requestId, "cancel");
  assert.equal(await h.heldOf(matter, requestId), undefined);
  await h.hold(matter, requestId, "start");
  h.clock.advance(10_000);
  await call.done;
  assert.equal(h.ran.length, 1);
});

test("the whole input is read while it is open or held, redacted, and never logged", async (t) => {
  const h = await standing(t);
  const read = () => h.sessions.permissionInput!(h.id, h.requestId);
  const open = await read();
  assert.equal(open.input.body, DRAFT.body);
  assert.deepEqual(open.input.to, DRAFT.to);
  assert.equal(open.input.api_key, "[redacted]");
  await h.hold(h.id, h.requestId, "start");
  assert.deepEqual(await read(), open);
  const other = await h.session();
  assert.equal(await h.code(h.sessions.permissionInput!(other, h.requestId)), "not-found");
  assert.equal(await h.code(h.hold(other, h.requestId, "cancel")), "not-found");
  assert.ok(await h.heldOf(h.id, h.requestId), "another chat's id takes nothing back");
  h.clock.advance(10_000);
  await h.call.done;
  assert.equal(await h.code(read()), "not-found");
  assert.doesNotMatch(JSON.stringify(await h.events(h.id)), /to the last word|sk-aaaa/);
});

/** A matter whose tool answers from `state`, and may be made to wait. */
async function named(t: test.TestContext, opts: Parameters<typeof setup>[1] = {}) {
  const state = { subject: "Offer", mark: "m1" as string | undefined, fail: false, reads: 0, gate: undefined as Promise<void> | undefined };
  const about: AboutReader = async () => {
    state.reads += 1;
    const { subject, mark, fail } = state;
    await state.gate;
    if (fail) throw new Error("scope: secret words of Offer");
    return { subject, ...(mark ? { mark } : {}) };
  };
  const h = await standing(t, { ...opts, about });
  const read = async (again = false) => (await h.sessions.permissionInput!(h.id, h.requestId, undefined, { again })).about;
  const wait = () => { let free!: () => void; state.gate = new Promise((resolve) => { free = resolve; }); return () => { state.gate = undefined; free(); }; };
  const reasons = async () => (await h.events(h.id)).filter((event) => event.type === "permission/hold-cancelled").map((event) => event.data.reason);
  return { ...h, state, read, wait, reasons };
}

test("what the call is about is asked once for everybody, and never logged", async (t) => {
  const h = await named(t);
  const free = h.wait();
  const both = [h.read(), h.read()];
  await settle();
  free();
  assert.deepEqual(await Promise.all(both), [{ subject: "Offer", mark: "m1" }, { subject: "Offer", mark: "m1" }]);
  assert.deepEqual(await h.read(true), { subject: "Offer", mark: "m1" }, "again is for a failure only");
  assert.equal(h.state.reads, 1);
  const other = await h.session();
  assert.equal(await h.code(h.sessions.permissionInput!(other, h.requestId)), "not-found");
  assert.equal(h.state.reads, 1);
  assert.doesNotMatch(JSON.stringify([await h.events(h.id), await h.store.projection(h.id)]), /Offer/);
});

test("a failed or slow answer never keeps the input back, and again asks once more", async (t) => {
  const h = await named(t);
  h.state.fail = true;
  const whole = await h.sessions.permissionInput!(h.id, h.requestId);
  assert.equal(whole.input.body, DRAFT.body);
  assert.deepEqual(whole.about, { failed: true });
  h.state.fail = false;
  assert.deepEqual(await h.read(), { failed: true });
  assert.equal(h.state.reads, 1);
  const free = h.wait();
  const slow = h.read(true);
  await settle();
  h.clock.advance(5_000);
  assert.deepEqual(await slow, { failed: true });
  free();
  assert.deepEqual(await h.read(true), { subject: "Offer", mark: "m1" });
  assert.equal(h.state.reads, 3);
});

test("the read is called off after five seconds, and its answer is plain bounded text", async () => {
  const clock = fakeClock();
  let signal: AbortSignal | undefined;
  const slow = readAbout((given) => { signal = given; return new Promise(() => {}); }, clock);
  clock.advance(5_000);
  assert.deepEqual(await slow, { failed: true });
  assert.equal(signal?.aborted, true);

  const answer = await readAbout(async () => ({
    to: Array.from({ length: 300 }, (_, i) => `p${i}@example.test`),
    subject: "invoice\u202efdp.exe\u0007\nBcc: x",
    text: `one\r\ntwo\u0000 authorization: Bearer abcdefghijk\n${"я".repeat(300_000)}`,
    access: { count: 40, names: Array.from({ length: 40 }, (_, i) => `n${i}`) },
    html: "<b>", mark: "e-1",
  } as never), clock);
  assert.ok("shown" in answer);
  assert.equal(answer.shown.to?.length, 200);
  assert.equal(answer.shown.subject, "invoicefdp.exe Bcc: x");
  assert.doesNotMatch(answer.shown.text ?? "", /abcdefghijk|\u0000|\r/);
  assert.deepEqual([answer.shown.access?.count, answer.shown.access?.names.length], [40, 10]);
  assert.equal(answer.shown.more, true);
  assert.equal("html" in answer.shown, false);
  assert.ok(Buffer.byteLength(JSON.stringify(answer.shown)) <= OUTGOING_INPUT_MAX_BYTES + 20);
  assert.equal(clock.pending(), 0);
});

test("the same mark leaves; without a mark, or never shown, it leaves as before", async (t) => {
  for (const [mark, look, reads] of [["m1", true, 2], [undefined, true, 1], ["m1", false, 0]] as const) {
    const h = await named(t);
    h.state.mark = mark;
    if (look) await h.read();
    await h.hold(h.id, h.requestId, "start");
    h.clock.advance(10_000);
    await h.call.done;
    assert.deepEqual([h.ran.length, h.state.reads], [1, reads]);
  }
});

test("what changed since it was shown does not leave, not even on a second once, until it was read", async (t) => {
  const h = await named(t);
  await h.read();
  Object.assign(h.state, { subject: "Other offer", mark: "m2" });
  for (const count of [1, 2]) {
    await h.hold(h.id, h.requestId, "start");
    h.clock.advance(10_000);
    await settle();
    assert.equal(h.ran.length, 0);
    assert.deepEqual(await h.reasons(), Array(count).fill("changed"));
    assert.equal(await h.heldOf(h.id, h.requestId), undefined);
  }
  assert.deepEqual(await h.read(), { subject: "Other offer", mark: "m2" });
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(10_000);
  await h.call.done;
  assert.equal(h.ran.length, 1);
});

test("a mark that cannot be read again, or not in time, lets nothing out", async (t) => {
  for (const how of ["fail", "slow", "gone"] as const) {
    const h = await named(t);
    await h.read();
    if (how === "fail") h.state.fail = true;
    if (how === "gone") h.state.mark = undefined;
    if (how === "slow") h.wait();
    await h.hold(h.id, h.requestId, "start");
    h.clock.advance(10_000);
    await settle();
    if (how === "slow") { h.clock.advance(5_000); await settle(); }
    assert.equal(h.ran.length, 0, how);
    assert.deepEqual(await h.reasons(), ["release-failed"], how);
  }
});

test("an answer still on its way to the page when the time is up counts as shown", async (t) => {
  const h = await named(t);
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(6_000);
  const free = h.wait();
  const page = h.read();
  await settle();
  h.state.mark = "m2";
  h.clock.advance(4_000);
  await settle();
  assert.equal(h.ran.length, 0, "the release waits for it");
  free();
  assert.deepEqual(await page, { subject: "Offer", mark: "m1" });
  await settle();
  assert.equal(h.ran.length, 0);
  assert.deepEqual(await h.reasons(), ["changed"]);
});

test("while the tool is asked again: a take-back, an end or a restart wins", async (t) => {
  for (const how of ["cancel", "stop", "reject", "abort", "hangUp", "restart"] as const) {
    const h = await named(t);
    await h.read();
    await h.hold(h.id, h.requestId, "start");
    const free = h.wait();
    h.clock.advance(10_000);
    await settle();
    assert.equal(h.state.reads, 2, "it is being asked");
    const act = how === "cancel" || how === "stop" ? h.code(h.hold(h.id, h.requestId, how))
      : how === "reject" ? h.code(h.sessions.replyPermission(h.id, h.requestId, "reject"))
      : how === "abort" ? h.code(h.sessions.abort(h.id))
      : how === "hangUp" ? h.call.hangUp() : h.sessions.dispose();
    await settle(2);
    free();
    const told = await act;
    await settle();
    assert.equal(h.ran.length, 0, how);
    if (told !== undefined) assert.equal(told, "ok", how);
    if (how === "cancel") assert.deepEqual(await h.reasons(), [undefined]);
    if (how === "stop") assert.deepEqual(await h.heldOf(h.id, h.requestId).then((held) => held?.until), null);
    assert.equal(resolved(await h.events(h.id)).filter((event) => event.data.reply === "once").length, 0, how);
    if (how !== "restart") continue;
    const next = await setup(t, { dir: h.dir });
    await settle();
    next.clock.advance(20_000);
    await settle();
    assert.equal(await next.code(next.sessions.permissionInput!(h.id, h.requestId)), "not-found");
    assert.equal(h.ran.length + next.ran.length, 0);
  }
});

test("the shown input is bounded and says when it was cut", () => {
  assert.equal(shownInput({ body: "x".repeat(1_000) }).truncated, undefined);
  const cut = shownInput({ to: "ada@example.test", body: "я".repeat(300_000) });
  assert.equal(cut.truncated, true);
  assert.equal(cut.input.to, "ada@example.test");
  assert.ok(Buffer.byteLength(JSON.stringify(cut.input)) <= OUTGOING_INPUT_MAX_BYTES);
  assert.deepEqual(shownInput({ headers: { note: "authorization: Bearer abcdefghijk" } }).input, { headers: { note: "[redacted]" } });
});

test("stopped after it was let out: the result says that the outcome is unknown", async (t) => {
  const h = await standing(t);
  h.emit(h.id, { type: "tool/started", callId: "c1", tool: "mcp__polyth-agent-tools__mail_send", input: {} });
  await settle();
  const free = h.blockRun();
  await h.hold(h.id, h.requestId, "start");
  h.clock.advance(10_000);
  await settle();
  assert.equal(h.ran.length, 1);
  await h.sessions.abort(h.id);
  const error = (await h.events(h.id)).find((event) => event.type === "tool/error" && event.data.callId === "c1");
  assert.match(String(error?.data.error), /unknown/);
  free();
  await h.call.done;
  const before = await standing(t);
  before.emit(before.id, { type: "tool/started", callId: "c1", tool: "mail_send", input: {} });
  await settle();
  await before.hold(before.id, before.requestId, "start");
  await before.sessions.abort(before.id);
  const plain = (await before.events(before.id)).find((event) => event.type === "tool/error");
  assert.doesNotMatch(String(plain?.data.error), /unknown/, "it never left");
  assert.equal(letOutUnseen([], "mail_send"), false);
});

test("an account without approval rights may stop a call but neither let it out nor read it", async () => {
  const did: string[] = [];
  const base = {
    holdPermission: async (_s: string, _r: string, action: string) => { did.push(action); return { state: "open" }; },
    permissionInput: async () => ({ requestId: "r", tool: "x", input: {} }),
    replyPermission: async () => {}, create: async () => {}, send: async () => {},
  };
  const guarded = guardedSessionService(base as never, { approvals: "none", models: [] } as never);
  await assert.rejects(guarded.holdPermission!("s", "r", "start"), { code: "forbidden" });
  await assert.rejects(guarded.permissionInput!("s", "r"), { code: "forbidden" });
  await guarded.holdPermission!("s", "r", "cancel");
  assert.deepEqual(did, ["cancel"]);
});
