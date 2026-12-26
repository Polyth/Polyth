// A process kept ready for the next new chat (src/standby.ts): who may take
// it, when it is dropped, and what its ownership record says at every moment.
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentRuntime, HarnessContext, HarnessProvider, SessionProjection, SpaceContext } from "@polyth/contracts";
import { createHarnessPool, createHarnessRegistry, type StandbyLedgerEntry, type StandbyPolicy } from "../src/index.ts";
import { reclaimProcessAuthorityState } from "../src/processAuthority.ts";

type FakeRuntime = AgentRuntime & { context: HarnessContext; disposed: boolean; exit(): void };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function fixture(options: { standby?: StandbyPolicy | false; holdWarm?: boolean } = {}) {
  const state = {
    signedIn: true,
    cli: "1.0.0",
    revision: "r1",
    /** Chats that get tools of their own, as an agent's runs do. */
    kinds: new Map<string, string>(),
    grant: "/grants/a",
    privateSessions: false,
    releaseProven: true,
    allow: true,
    spare: true,
    probes: 0,
    discovers: 0,
    verifies: 0,
  };
  const created: FakeRuntime[] = [];
  const reclaimed: string[] = [];
  const discarded: string[] = [];
  const ledger = new Map<string, StandbyLedgerEntry>();
  /** What the ledger held at the moment each runtime was created. */
  const ledgerAtCreate: string[][] = [];
  const spaces = new Map([["p1", "space-a"], ["p2", "space-a"], ["p3", "space-b"]]);
  const actors = new Map<string, string>();
  let warmGate: (() => void) | undefined;
  const warmHeld = options.holdWarm ? new Promise<void>((resolve) => { warmGate = resolve; }) : undefined;
  let reserved = 0;

  const provider: HarnessProvider = {
    descriptor: { id: "fast", name: "Fast", integration: "test", priority: 0, privateSessions: true },
    async probe() {
      state.probes += 1;
      return { harnessId: "fast", installed: true, healthy: true, authenticated: "unknown", state: "unknown" };
    },
    async discover() {
      state.discovers += 1;
      return state.signedIn
        ? { state: "ready" as const, authenticated: true }
        : { state: "auth-required" as const, authenticated: false, message: "Fast is signed out" };
    },
    async createRuntime(context) {
      ledgerAtCreate.push([...ledger.keys()]);
      const listeners = new Set<() => void>();
      const runtime = {
        context,
        disposed: false,
        listeners,
        async dispose() { runtime.disposed = true; },
        exit() { for (const listener of [...listeners]) listener(); },
      } as unknown as FakeRuntime & { listeners: Set<() => void> };
      created.push(runtime);
      return runtime;
    },
    standby: {
      launchIdentity: async (context) => JSON.stringify([state.cli, context.launchEnv?.env ?? null]),
      async warm() { await warmHeld; },
      onExit(runtime, listener) {
        const listeners = (runtime as unknown as { listeners: Set<() => void> }).listeners;
        listeners.add(listener);
        return { dispose() { listeners.delete(listener); } };
      },
      async verify() {
        state.verifies += 1;
        return state.signedIn
          ? { state: "ready" as const, authenticated: true }
          : { state: "auth-required" as const, authenticated: false, message: "Fast is signed out" };
      },
      async reclaim(context) {
        reclaimed.push(context.sessionId!);
        return state.releaseProven;
      },
    },
  } as HarnessProvider;

  const registry = createHarnessRegistry();
  registry.configurePolicy(async () => ({ fast: { privateSessions: state.privateSessions } }));
  const registration = registry.register(provider);
  const pool = createHarnessPool({
    registry,
    legacyHarnessId: "legacy",
    context: async (projectId, cwd, sessionId) => {
      const spaceId = spaces.get(projectId) ?? "space-a";
      const actorUserId = sessionId ? actors.get(sessionId) : undefined;
      return {
        space: { spaceId } as SpaceContext,
        spaceId,
        projectId,
        cwd: cwd ?? `/work/${projectId}`,
        sessionId,
        remote: false,
        ...(actorUserId ? { actorUserId } : {}),
      };
    },
    beforeCreate: async (_provider, context) => ({
      launchRevision: `${state.revision}${state.kinds.get(context.likeSessionId ?? context.sessionId!) ?? ""}`,
      launchEnv: { env: { GRANT: state.grant }, pathPrepend: [] },
    }),
    ...(options.standby === false ? {} : {
      standby: {
        prepareDelayMs: 0,
        newSessionId: () => `reserved-${++reserved}`,
        allow: () => state.allow,
        spare: () => state.spare,
        ledger: {
          record: (entry) => { ledger.set(entry.sessionId, entry); },
          remove: (sessionId) => { ledger.delete(sessionId); },
        },
        discarded: (context) => { discarded.push(context.sessionId!); },
        ...options.standby,
      },
    }),
  });

  /** What the session service does for an ordinary new chat. */
  const start = async (input: { id: string; projectId?: string; actor?: string; cwd?: string }) => {
    const projectId = input.projectId ?? "p1";
    const claimed = input.cwd ? undefined : await pool.claimStandby({
      projectId,
      harnessId: "fast",
      ...(input.actor ? { actorUserId: input.actor } : {}),
    });
    const id = claimed ?? input.id;
    if (input.actor) actors.set(id, input.actor);
    const projection = {
      id, projectId, title: id, createdAt: 0, updatedAt: 0, status: "idle",
      harness: { mode: "pinned", harnessId: "fast" },
    } as SessionProjection;
    const runtime = await pool.forSession(projection, input.cwd ?? `/work/${projectId}`) as FakeRuntime;
    return { id, claimed, runtime };
  };
  /** Lets the delayed start run and finish. */
  const ready = async () => {
    await wait(5);
    await pool.standby()!.settled();
  };
  return { state, created, reclaimed, discarded, ledger, ledgerAtCreate, actors, pool, registry, registration, provider, start, ready, releaseWarm: () => warmGate?.() };
}

test("nothing waits until a harness was used, and the next chat that fits exactly takes the waiting process once", async () => {
  const f = fixture();
  assert.equal(await f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), undefined);
  assert.deepEqual(f.pool.standby()!.snapshot(), []);

  const first = await f.start({ id: "chat-1", actor: "ann" });
  assert.equal(first.claimed, undefined);
  assert.equal(f.created.length, 1);
  await f.ready();
  assert.deepEqual(f.pool.standby()!.snapshot(), [{ harnessId: "fast", sessionId: "reserved-1", state: "ready" }]);
  assert.equal(f.created.length, 2);
  // Created exactly as a chat's runtime is, for the reserved id, after its note was durable.
  assert.equal(f.created[1]!.context.sessionId, "reserved-1");
  assert.equal(f.created[1]!.context.actorUserId, "ann");
  assert.deepEqual(f.created[1]!.context.launchEnv, { env: { GRANT: "/grants/a" }, pathPrepend: [] });
  assert.deepEqual(f.ledgerAtCreate[1], ["reserved-1"]);
  assert.deepEqual([...f.ledger.keys()], ["reserved-1"]);

  const natives = f.state.discovers;
  // Two creates at once: the process is offered once.
  const claims = await Promise.all([
    f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }),
    f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }),
  ]);
  assert.deepEqual(claims.filter(Boolean), ["reserved-1"]);
  f.actors.set("reserved-1", "ann");
  const projection = { id: "reserved-1", projectId: "p1", title: "t", createdAt: 0, updatedAt: 0, status: "idle", harness: { mode: "pinned", harnessId: "fast" } } as SessionProjection;
  const runtime = await f.pool.forSession(projection, "/work/p1");
  assert.equal(runtime, f.created[1]);
  assert.equal(f.created.length, 2, "no second process was started for the chat");
  assert.equal(f.state.verifies, 1, "the process itself was asked whether it is ready");
  assert.equal(f.state.discovers, natives, "its answer stood in for a check on a throwaway process");
  assert.deepEqual(f.pool.acquisitionInfo(runtime, "reserved-1"), { warmRuntimeHit: true });
  assert.deepEqual([...f.ledger.keys()].filter((id) => id === "reserved-1"), [], "the chat owns it now");
  assert.equal(f.created[1]!.disposed, false);
  assert.deepEqual(f.pool.liveSessionIds("space-a", "fast").sort(), ["chat-1", "reserved-1"]);
  await f.pool.dispose();
});

test("a process is prepared with the tools of the last chat's kind, and only a chat that has them itself takes it", async () => {
  const f = fixture();
  f.state.kinds.set("run-1", "agent");
  await f.start({ id: "run-1", actor: "ann" });
  await f.ready();
  assert.equal(f.created[1]!.context.likeSessionId, "run-1");
  // The next run of that kind: what its own id gets equals what was prepared.
  f.state.kinds.set("reserved-1", "agent");
  const run = await f.start({ id: "run-2", actor: "ann" });
  assert.equal(run.claimed, "reserved-1");
  assert.equal(run.runtime, f.created[1]);
  await f.ready();
  // An ordinary chat has no such tools, whatever the process resembles.
  const chat = await f.start({ id: "chat-1", actor: "ann" });
  assert.equal(chat.claimed, undefined);
  assert.equal(chat.runtime.context.sessionId, "chat-1");
  assert.equal(chat.runtime.context.likeSessionId, undefined);
  await f.pool.dispose();
});

const differences: Array<{ name: string; change: (f: ReturnType<typeof fixture>) => void; next?: { projectId?: string; actor?: string; cwd?: string } }> = [
  { name: "another person", change: () => {}, next: { actor: "bob" } },
  { name: "no person", change: () => {}, next: { actor: undefined } },
  { name: "another project", change: () => {}, next: { projectId: "p2" } },
  { name: "another Space", change: () => {}, next: { projectId: "p3" } },
  { name: "another permissions, tools or MCP set", change: (f) => { f.state.revision = "r2"; } },
  { name: "another environment", change: (f) => { f.state.grant = "/grants/b"; } },
  { name: "another CLI version", change: (f) => { f.state.cli = "1.0.1"; } },
  { name: "the private-sessions setting changed", change: (f) => { f.state.privateSessions = true; } },
];
for (const difference of differences) {
  test(`a chat that differs (${difference.name}) never gets the waiting process: it is released and the chat starts as usual`, async () => {
    const f = fixture();
    await f.start({ id: "chat-1", actor: "ann" });
    await f.ready();
    const waitingRuntime = f.created[1]!;
    difference.change(f);
    const next = await f.start({ id: "chat-2", actor: "ann", ...difference.next });
    assert.equal(next.claimed, undefined);
    assert.equal(next.id, "chat-2");
    assert.notEqual(next.runtime, waitingRuntime);
    assert.equal(next.runtime.context.sessionId, "chat-2");
    await wait(5);
    assert.equal(waitingRuntime.disposed, true);
    assert.ok(f.reclaimed.includes("reserved-1"), "its release was proven");
    assert.ok(f.discarded.includes("reserved-1"), "what was staged for it was dropped");
    assert.equal(f.ledger.has("reserved-1"), false);
    await f.pool.dispose();
  });
}

test("a reserved id used in another Space or directory is not the waiting process", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  const waitingRuntime = f.created[1]!;
  // Knowing the id is not enough: the lease lives under its own Space, project and directory.
  const other = await f.pool.forSession({
    id: "reserved-1", projectId: "p3", title: "t", createdAt: 0, updatedAt: 0, status: "idle",
    harness: { mode: "pinned", harnessId: "fast" },
  } as SessionProjection, "/work/p3");
  assert.notEqual(other, waitingRuntime);
  assert.equal((other as FakeRuntime).context.spaceId, "space-b");
  // A claim whose chat then turns out to live elsewhere is released before anything starts.
  const claimed = await f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" });
  assert.equal(claimed, "reserved-1");
  f.actors.set("reserved-1", "ann");
  const elsewhere = await f.pool.forSession({
    id: "reserved-1", projectId: "p1", title: "t", createdAt: 0, updatedAt: 0, status: "idle",
    harness: { mode: "pinned", harnessId: "fast" },
  } as SessionProjection, "/work/other-checkout") as FakeRuntime;
  assert.notEqual(elsewhere, waitingRuntime);
  assert.equal(waitingRuntime.disposed, true);
  assert.equal(elsewhere.context.cwd, "/work/other-checkout");
  await f.pool.dispose();
});

test("the chat's own row decides: a claim whose row names another person releases the process, with proof, before a normal start", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  const waitingRuntime = f.created[1]!;
  assert.equal(await f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), "reserved-1");
  f.actors.set("reserved-1", "bob");
  const projection = { id: "reserved-1", projectId: "p1", title: "t", createdAt: 0, updatedAt: 0, status: "idle", harness: { mode: "pinned", harnessId: "fast" } } as SessionProjection;
  const runtime = await f.pool.forSession(projection, "/work/p1") as FakeRuntime;
  assert.notEqual(runtime, waitingRuntime);
  assert.equal(waitingRuntime.disposed, true);
  assert.equal(runtime.context.actorUserId, "bob");
  assert.deepEqual(f.reclaimed, ["reserved-1"]);
  await f.pool.dispose();
});

test("no chat attaches while the release of a refused process is unproven", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  assert.equal(await f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), "reserved-1");
  f.actors.set("reserved-1", "bob");
  f.state.releaseProven = false;
  const projection = { id: "reserved-1", projectId: "p1", title: "t", createdAt: 0, updatedAt: 0, status: "idle", harness: { mode: "pinned", harnessId: "fast" } } as SessionProjection;
  await assert.rejects(f.pool.forSession(projection, "/work/p1"), { code: "runtime-unavailable", message: /has not been released/ });
  assert.equal(f.created.length, 2, "no process was started beside the unreleased one");
  assert.equal(f.ledger.has("reserved-1"), true, "its record still names it");
  await f.pool.dispose();
});

test("a harness signed out while a process waited is reported exactly as without one", async (t) => {
  const clock = Date.now.bind(Date);
  let skew = 0;
  t.mock.method(Date, "now", () => clock() + skew);
  const control = fixture({ standby: false });
  control.state.signedIn = false;
  const expected = await control.start({ id: "chat-1", actor: "ann" }).then(() => undefined, (error: Error & { code?: string }) => error);
  assert.equal(expected?.code, "runtime-unavailable");
  assert.equal(expected!.message, "Selected harness fast is unavailable");
  await control.pool.dispose();

  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  const waitingRuntime = f.created[1]!;
  const listing = { spaceId: "space-a", projectId: "p1", cwd: "/work/p1", remote: false } as HarnessContext;
  assert.equal((await f.registry.snapshots(listing, { harnessId: "fast", detail: true }))[0]?.availability.state, "ready");
  f.state.signedIn = false;
  // Past the seconds for which a listing's own check is trusted at execution.
  skew = 20_000;
  const natives = f.state.discovers;
  const actual = await f.start({ id: "chat-2", actor: "ann" }).then(() => undefined, (error: Error & { code?: string }) => error);
  assert.equal(f.state.verifies, 1, "the waiting process was asked and said it is signed out");
  assert.equal(f.state.discovers, natives + 1, "and the execution boundary made its own native check");
  assert.equal(actual?.code, expected!.code);
  assert.equal(actual?.message, expected!.message);
  await wait(5);
  assert.equal(waitingRuntime.disposed, true);
  assert.equal(f.created.length, 2, "nothing was started for the refused chat");
  // The listing that said "ready" a moment ago now carries execution's answer.
  assert.equal((await f.registry.snapshots(listing, { harnessId: "fast" }))[0]?.availability.state, "auth-required");
  await f.pool.dispose();
});

test("the waiting process is dropped a short while after the last new chat", async () => {
  const f = fixture({ standby: { idleMs: 40 } });
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  assert.equal(f.pool.standby()!.snapshot().length, 1);
  await wait(80);
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
  assert.equal(f.created[1]!.disposed, true);
  assert.deepEqual(f.reclaimed, ["reserved-1"]);
  assert.equal(f.ledger.size, 0);
  assert.equal(await f.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), undefined);
  await f.pool.dispose();
});

test("one process per harness in the whole server: the latest new chat decides whose", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  await f.start({ id: "chat-2", actor: "bob", projectId: "p3" });
  await f.ready();
  const snapshot = f.pool.standby()!.snapshot();
  assert.equal(snapshot.length, 1);
  const waiting = f.created.filter((runtime) => runtime.context.sessionId?.startsWith("reserved-") && !runtime.disposed);
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0]!.context.spaceId, "space-b");
  assert.equal(waiting[0]!.context.actorUserId, "bob");
  assert.deepEqual([...f.ledger.keys()], [snapshot[0]!.sessionId]);
  await f.pool.dispose();
});

test("a waiting process that exits is forgotten and released; the next chat starts as usual", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  f.created[1]!.exit();
  await wait(5);
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
  assert.deepEqual(f.reclaimed, ["reserved-1"]);
  assert.equal(f.ledger.size, 0);
  const next = await f.start({ id: "chat-2", actor: "ann" });
  assert.equal(next.claimed, undefined);
  assert.equal(next.runtime.context.sessionId, "chat-2");
  await f.pool.dispose();
});

test("a create that races the start does not wait for it and does not take a process that is not ready", async () => {
  const f = fixture({ holdWarm: true });
  await f.start({ id: "chat-1", actor: "ann" });
  await wait(10);
  assert.deepEqual(f.pool.standby()!.snapshot().map((entry) => entry.state), ["preparing"]);
  const started = Date.now();
  const racing = await f.start({ id: "chat-2", actor: "ann" });
  assert.ok(Date.now() - started < 500);
  assert.equal(racing.claimed, undefined);
  assert.equal(racing.runtime.context.sessionId, "chat-2");
  assert.equal(f.state.verifies, 0);
  // The start is not thrown away: it serves the chat after it.
  f.releaseWarm();
  await f.ready();
  const next = await f.start({ id: "chat-3", actor: "ann" });
  assert.equal(next.claimed, "reserved-1");
  await f.pool.dispose();
});

test("shutdown releases the waiting process with proof and starts nothing afterwards", async () => {
  const f = fixture();
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  await f.pool.dispose();
  assert.equal(f.created[1]!.disposed, true);
  assert.deepEqual(f.reclaimed, ["reserved-1"]);
  assert.equal(f.ledger.size, 0);
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
});

test("after a restart a note without a chat is reclaimed, a note with a chat is the chat's, and an unproven release keeps its note", async () => {
  const f = fixture();
  const entry = (sessionId: string): StandbyLedgerEntry => ({ sessionId, spaceId: "space-a", projectId: "p1", cwd: "/work/p1", harnessId: "fast" });
  for (const id of ["orphan", "became-a-chat", "unproven", "foreign"]) f.ledger.set(id, entry(id));
  const resolve = async (item: StandbyLedgerEntry) => {
    if (item.sessionId === "became-a-chat") return { owned: true as const };
    if (item.sessionId === "foreign") return undefined;
    f.state.releaseProven = item.sessionId !== "unproven";
    return { owned: false as const, context: { space: { spaceId: "space-a" } as SpaceContext, spaceId: "space-a", projectId: "p1", cwd: "/work/p1", sessionId: item.sessionId, remote: false } };
  };
  await f.pool.standby()!.reclaim([...f.ledger.values()], resolve);
  assert.deepEqual(f.reclaimed, ["orphan", "unproven"]);
  assert.deepEqual([...f.ledger.keys()].sort(), ["foreign", "unproven"]);
  assert.equal(f.created.length, 0, "reclaiming never starts a process");
  await f.pool.dispose();
});

test("nothing waits on a host short of memory, and a waiting process is dropped when memory runs short", async () => {
  const f = fixture({ standby: { pressureIntervalMs: 10 } });
  f.state.allow = false;
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
  assert.equal(f.created.length, 1);
  f.state.allow = true;
  await f.start({ id: "chat-2", actor: "ann" });
  await f.ready();
  assert.equal(f.pool.standby()!.snapshot().length, 1);
  f.state.allow = false;
  await wait(40);
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
  assert.equal(f.created.at(-1)!.disposed, true);
  assert.equal(f.ledger.size, 0);
  await f.pool.dispose();
});

test("a claim whose chat is never created is released, at once when told and otherwise after a bounded wait", async () => {
  const told = fixture();
  await told.start({ id: "chat-1", actor: "ann" });
  await told.ready();
  assert.equal(await told.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), "reserved-1");
  await told.pool.abandonStandby("reserved-1");
  assert.equal(told.created[1]!.disposed, true);
  assert.equal(told.ledger.size, 0);
  assert.deepEqual(told.pool.liveSessionIds("space-a", "fast"), ["chat-1"]);
  await told.pool.dispose();

  const silent = fixture({ standby: { adoptTimeoutMs: 20 } });
  await silent.start({ id: "chat-1", actor: "ann" });
  await silent.ready();
  assert.equal(await silent.pool.claimStandby({ projectId: "p1", harnessId: "fast", actorUserId: "ann" }), "reserved-1");
  await wait(60);
  assert.equal(silent.created[1]!.disposed, true);
  assert.equal(silent.ledger.size, 0);
  await silent.pool.dispose();
});

test("a waiting process never keeps a harness from being disabled", async () => {
  const f = fixture();
  const first = await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  await f.pool.retireSession(first.id);
  await f.registration.dispose();
  assert.equal(f.registry.get("fast"), undefined);
  assert.equal(f.created[1]!.disposed, true);
  assert.equal(f.ledger.size, 0);
  await f.pool.dispose();
});

test("a readiness witness answers only for its own harness and only while seconds old", async (t) => {
  let now = 50_000;
  t.mock.method(Date, "now", () => now);
  const f = fixture({ standby: false });
  const context = { spaceId: "space-a", projectId: "p1", cwd: "/work/p1", remote: false } as HarnessContext;
  const pinned = { mode: "pinned" as const, harnessId: "fast" };
  await f.registry.resolve(context, pinned, undefined, { witness: { harnessId: "fast", at: now } });
  assert.deepEqual([f.state.probes, f.state.discovers], [0, 0]);
  await f.registry.resolve(context, pinned, undefined, { witness: { harnessId: "other", at: now } });
  assert.deepEqual([f.state.probes, f.state.discovers], [1, 1]);
  now += 20_000;
  await f.registry.resolve(context, pinned, undefined, { witness: { harnessId: "fast", at: now - 10_000 } });
  assert.deepEqual([f.state.probes, f.state.discovers], [2, 2], "an old answer is checked again natively");
  await f.registry.resolve(context, pinned, undefined, { witness: { harnessId: "fast", at: now + 5_000 } });
  assert.deepEqual([f.state.probes, f.state.discovers], [3, 3], "an answer from the future is not an answer");
  // A signed-out harness is still noticed at execution once the witness is gone.
  f.state.signedIn = false;
  await assert.rejects(f.registry.resolve(context, pinned), { code: "runtime-unavailable", message: "Selected harness fast is unavailable" });
  await f.pool.dispose();
});

test("an ownership record is removed only with release proof", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-standby-"));
  try {
    const file = join(dir, "state.json");
    assert.equal(await reclaimProcessAuthorityState(file), "absent");
    writeFileSync(file, "{not json");
    assert.equal(await reclaimProcessAuthorityState(file), "unknown");
    assert.equal(existsSync(file), true);
    // A live process this authority recorded, with no receipt: release is not proven.
    writeFileSync(file, JSON.stringify({ authorityId: "a", generation: 1, pid: process.pid, releasedAuthorities: [], receipts: {} }));
    assert.equal(await reclaimProcessAuthorityState(file), "unknown");
    assert.equal(existsSync(file), true);
    const receipt = `${file}.a.1.released`;
    writeFileSync(receipt, JSON.stringify({ authorityId: "a", generation: 1 }));
    writeFileSync(file, JSON.stringify({ authorityId: "a", generation: 1, pid: process.pid, receiptFile: receipt, releasedAuthorities: [], receipts: {} }));
    assert.equal(await reclaimProcessAuthorityState(file), "released");
    assert.equal(existsSync(file), false);
    assert.equal(existsSync(receipt), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nothing is started while the host has no idle processor, and a process that already waits stays", async () => {
  const f = fixture({ standby: { pressureIntervalMs: 10 } });
  f.state.spare = false;
  await f.start({ id: "chat-1", actor: "ann" });
  await f.ready();
  assert.deepEqual(f.pool.standby()!.snapshot(), []);
  assert.equal(f.created.length, 1, "only the chat's own process");
  assert.equal(f.ledger.size, 0);
  f.state.spare = true;
  await f.start({ id: "chat-2", actor: "ann" });
  await f.ready();
  assert.equal(f.pool.standby()!.snapshot().length, 1);
  // Busy again: waiting costs no processor time, so it is kept and still taken.
  f.state.spare = false;
  await wait(40);
  assert.equal(f.pool.standby()!.snapshot().length, 1);
  const before = f.created.length;
  await f.start({ id: "chat-3", actor: "ann" });
  assert.equal(f.created.length, before, "the waiting process became the chat's");
  await f.ready();
  assert.deepEqual(f.pool.standby()!.snapshot(), [], "and no other was started meanwhile");
  await f.pool.dispose();
});
