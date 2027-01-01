// A person cancels what would wake a chat: whoever armed the wait lets go of it
// first, the chat stops showing it, and its next turn is told once.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentRuntime, CanonicalTurnRequest, ProjectService, RuntimeEvent, SessionService, SpaceContext } from "@polyth/contracts";
import type { PermissionService } from "@polyth/permissions";
import type { ServerSessionWaitRef } from "@polyth/plugins";
import { createStore } from "@polyth/session";
import { cancelledWaitsBlock, untoldCancelledWaits } from "../src/cancelledWaits.ts";
import { createHttpServer } from "../src/http.ts";
import { createSessionService } from "../src/sessions.ts";
import { createSessionWaitOwners } from "../src/sessionWaitOwners.ts";
import { createSessionWatchCoordinator } from "../src/sessionWatches.ts";
import { testTenancy } from "./support/spaces.ts";

const SPACE = "spc_home";
const waitUntil = async (check: () => boolean | Promise<boolean>): Promise<void> => {
  const end = Date.now() + 4000;
  while (!await check()) {
    if (Date.now() > end) throw new Error("condition not reached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

function rig(t: TestContext) {
  const store = createStore(":memory:");
  const listeners = new Set<(sessionId: string, event: RuntimeEvent) => void>();
  const emit = (sessionId: string, event: RuntimeEvent) => { for (const listener of listeners) listener(sessionId, event); };
  const requests: CanonicalTurnRequest[] = [];
  const runtime = {
    harnessId: "fake",
    capabilities: async () => ({ streaming: true, permissions: false, questions: false, compaction: false, subagents: false }),
    commands: async () => [], models: async () => [], agents: async () => [],
    ensureSession: async ({ sessionId }: { sessionId: string }) => `native-${sessionId}`,
    sessions: async () => [], history: async () => [],
    async startTurn(request: CanonicalTurnRequest) {
      requests.push(request);
      emit(request.sessionId, { type: "turn/started", turnId: `turn-${requests.length}` });
    },
    abort: async () => {}, replyPermission: async () => {}, replyQuestion: async () => {},
    onEvent: (listener: (sessionId: string, event: RuntimeEvent) => void) => {
      listeners.add(listener);
      return { dispose: () => { listeners.delete(listener); } };
    },
    dispose: async () => {},
  } as unknown as AgentRuntime;
  const owners = createSessionWaitOwners();
  const cancelled: ((sessionId: string) => void)[] = [];
  const sessions = createSessionService({
    store,
    projects: {
      get: async (id: string) => id === "p" ? { id: "p", name: "p", path: "/tmp", spaceId: SPACE, createdAt: 0 } : undefined,
      list: async () => [],
    } as unknown as ProjectService,
    runtimes: { forProject: async () => runtime },
    permissions: { evaluate: () => "allow" } as unknown as PermissionService,
    broadcast: { event() {}, projection() {} },
    queue: store,
    notify: {
      attention() {}, turnStopped() {},
      waitCancelled: (sessionId: string) => { for (const tell of cancelled) tell(sessionId); },
    },
    releaseWait: owners.release,
  } as never);
  t.after(async () => { sessions.dispose(); await store.close(); });
  const say = async (id: string, text: string, more: { keepAlive?: true } = {}) => {
    await sessions.send(id, { text, clientOperationId: `op-${requests.length + 1}`, ...more });
    const request = requests.at(-1)!;
    const turnId = `turn-${requests.length}`;
    emit(id, { type: "assistant/message", partId: `p-${requests.length}`, text: "ok" });
    emit(id, { type: "turn/stopped", turnId, reason: "completed" });
    // The chat is also idle before the turn's events are written: wait for its own end.
    await waitUntil(async () => (await store.events(id)).some((event) => event.type === "turn/stopped" && event.data.turnId === turnId)
      && (await store.projection(id))?.status === "idle");
    return request.text;
  };
  const arm = (id: string, wait: { id: string; label: string }) =>
    sessions.recordWait!(id, { op: "armed", wait: { kind: "file", since: 1, ...wait } });
  const waits = async (id: string) => (await store.projection(id))?.waits?.map((wait) => wait.id) ?? [];
  const ends = async (id: string) => (await store.events(id)).filter((event) => event.type === "session/wait-ended").map((event) => event.data);
  return { store, sessions, owners, cancelled, say, arm, waits, ends };
}

test("the owner lets go before the chat stops showing the wait, and the log names the person", async (t) => {
  const r = rig(t);
  const { id } = await r.sessions.create({ projectId: "p", title: "T" });
  await r.arm(id, { id: "w1", label: "file /tmp/done.txt" });
  await r.arm(id, { id: "w2", label: "file /tmp/other.txt" });
  const asked: ServerSessionWaitRef[] = [];
  const shownThen: string[][] = [];
  r.owners.register(async () => false);
  r.owners.register(async (wait) => { asked.push(wait); shownThen.push(await r.waits(id)); return true; });
  r.owners.register(async () => { throw new Error("its owner was found already"); });

  await r.sessions.cancelWait!(id, "w1", { userId: "usr_olia" });
  assert.deepEqual(asked, [{ spaceId: SPACE, sessionId: id, id: "w1" }]);
  assert.deepEqual(shownThen, [["w1", "w2"]]);
  assert.deepEqual(await r.waits(id), ["w2"], "the other wait stays armed");
  assert.deepEqual(await r.ends(id), [{ id: "w1", outcome: "cancelled", by: "person", byUserId: "usr_olia" }]);

  // A second press, or a wait that has just fired: nothing is left to cancel.
  await r.sessions.cancelWait!(id, "w1", { userId: "usr_olia" });
  assert.equal(asked.length, 1);
  assert.equal((await r.ends(id)).length, 1);
  await assert.rejects(r.sessions.cancelWait!("ses_missing", "w1"), { code: "not-found" });
});

test("a wait its owner cannot let go of stays on the chat; one nobody holds any more goes", async (t) => {
  const r = rig(t);
  const { id } = await r.sessions.create({ projectId: "p", title: "T" });
  await r.arm(id, { id: "w1", label: "file /tmp/done.txt" });
  const broken = r.owners.register(async () => { throw new Error("disk full"); });
  await assert.rejects(r.sessions.cancelWait!(id, "w1"), /disk full/);
  assert.deepEqual(await r.waits(id), ["w1"]);
  assert.deepEqual(await r.ends(id), []);

  // Its package was turned off since: it cannot fire, so the chat lets it go.
  await broken.dispose();
  await r.sessions.cancelWait!(id, "w1", { userId: "system:runtime" });
  assert.deepEqual(await r.waits(id), []);
  assert.deepEqual(await r.ends(id), [{ id: "w1", outcome: "cancelled", by: "person" }], "the system is no person to name");
});

test("a wait that fires while its owner is asked was not cancelled", async (t) => {
  const r = rig(t);
  const { id } = await r.sessions.create({ projectId: "p", title: "T" });
  await r.arm(id, { id: "w1", label: "file /tmp/done.txt" });
  r.owners.register(async (wait) => {
    await r.sessions.recordWait!(wait.sessionId, { op: "ended", id: wait.id, outcome: "appeared" });
    return false;
  });
  await r.sessions.cancelWait!(id, "w1");
  assert.deepEqual(await r.ends(id), [{ id: "w1", outcome: "appeared" }]);
  assert.doesNotMatch(await r.say(id, "go on"), /polyth-cancelled-waits/);
});

test("a cancelled watch on another chat does not wake this one when that chat ends", async (t) => {
  const r = rig(t);
  const space = { spaceId: SPACE, spaceSlug: "home", userId: "usr_olia", role: "owner", deployment: "local-trusted", storageDir: "/tmp" } as SpaceContext;
  const source = (await r.sessions.create({ projectId: "p", title: "Worker" })).id;
  const target = (await r.sessions.create({ projectId: "p", title: "Lead" })).id;
  const woken: string[] = [];
  const watches = createSessionWatchCoordinator({
    store: r.store,
    sessions: () => ({ recordWait: r.sessions.recordWait, send: async (sessionId: string) => { woken.push(sessionId); return { turnId: "t" }; } }) as unknown as SessionService,
    broadcast: { event() {} },
  });
  t.after(() => watches.close());
  // As the host composes it (indexCore.ts).
  r.owners.register(({ spaceId, sessionId, id }) => r.store.deleteSessionWatch(id, { spaceId, targetSessionId: sessionId }));
  const watch = await watches.create(space, { sourceSessionId: source, targetSessionId: target });
  assert.deepEqual(await r.waits(target), [watch.id]);

  // The id names one chat's wait: another chat cannot cancel it.
  await r.sessions.cancelWait!(source, watch.id);
  assert.equal((await watches.list(space)).length, 1);

  await r.sessions.cancelWait!(target, watch.id, { userId: "usr_olia" });
  assert.deepEqual(await r.waits(target), []);
  assert.equal((await watches.list(space)).length, 0);
  await r.store.append(source, "turn/stopped", { reason: "completed" });
  await watches.kick(source);
  assert.deepEqual(woken, []);
  assert.match(await r.say(target, "go on"), new RegExp(`- the end of session "${source}" \\(watch "${watch.id}"\\)`));
});

test("a result that waited only for the cancelled chat goes out at once, after the log names the person", async (t) => {
  const r = rig(t);
  const space = { spaceId: SPACE, spaceSlug: "home", userId: "usr_olia", role: "owner", deployment: "local-trusted", storageDir: "/tmp" } as SpaceContext;
  const [quick, slow, lead] = await Promise.all(["Quick", "Slow", "Lead"].map(async (title) => (await r.sessions.create({ projectId: "p", title })).id)) as [string, string, string];
  const wakes: { text: string; told: unknown[] }[] = [];
  const watches = createSessionWatchCoordinator({
    store: r.store,
    sessions: () => ({
      recordWait: r.sessions.recordWait,
      send: async (_id: string, { text }: { text: string }) => { wakes.push({ text, told: await r.ends(lead) }); return { turnId: "t" }; },
    }) as unknown as SessionService,
    broadcast: { event() {} },
  });
  t.after(() => watches.close());
  // As the host composes it (indexCore.ts).
  r.owners.register(({ spaceId, sessionId, id }) => r.store.deleteSessionWatch(id, { spaceId, targetSessionId: sessionId }));
  r.cancelled.push((sessionId) => void watches.kick(sessionId).then(() => watches.kickTarget(sessionId)));
  await watches.create(space, { sourceSessionId: quick, targetSessionId: lead, once: true });
  const rest = await watches.create(space, { sourceSessionId: slow, targetSessionId: lead, once: true });
  await r.store.upsertProjection({ ...(await r.store.projection(slow))!, status: "working" });
  await r.store.append(quick, "assistant/message", { partId: "p", text: "The quick part is done." });
  await r.store.append(quick, "turn/stopped", { reason: "completed" });
  await watches.kick(quick);
  assert.deepEqual(wakes, [], "the quick one waits for the slow one");

  await r.sessions.cancelWait!(lead, rest.id, { userId: "usr_olia" });
  await waitUntil(() => wakes.length > 0);
  assert.equal(wakes.length, 1);
  assert.match(wakes[0]!.text, new RegExp(quick));
  assert.ok((wakes[0]!.told as { id: string; by?: string }[]).some((end) => end.id === rest.id && end.by === "person"), "the turn it starts can be told of the cancelled wait");
  assert.deepEqual(await r.waits(lead), []);
});

test("the chat's next turn is told of a cancelled wait, once, past a keep-alive", async (t) => {
  const r = rig(t);
  const { id } = await r.sessions.create({ projectId: "p", title: "T" });
  await r.say(id, "start");
  await r.arm(id, { id: "w1", label: "file /tmp/done.txt" });
  await r.arm(id, { id: "w2", label: "run <b>nightly</b>" });
  await r.arm(id, { id: "w3", label: "60 seconds" });
  await r.sessions.cancelWait!(id, "w1");
  await r.sessions.cancelWait!(id, "w2");
  // What the agent cancelled itself, or what fired, is no news to it.
  await r.sessions.recordWait!(id, { op: "ended", id: "w3", outcome: "cancelled" });

  assert.doesNotMatch(await r.say(id, "ping", { keepAlive: true }), /polyth-cancelled-waits/);
  const told = await r.say(id, "what now?");
  assert.match(told, /<polyth-cancelled-waits>\nA person cancelled what this chat was waiting for:\n- "file \/tmp\/done\.txt" \(wait "w1"\)\n- "run b nightly \/b" \(wait "w2"\)\nIt will not wake this chat any more/);
  assert.doesNotMatch(told, /60 seconds/);
  const record = (await r.store.events(id)).findLast((event) => event.type === "context/turn-prepared")!;
  assert.ok(told.includes(String(record.data.modelVisibleText)), "recorded as it was delivered");
  assert.deepEqual(record.data.cancelledWaits, ["w1", "w2"]);

  assert.doesNotMatch(await r.say(id, "and now?"), /polyth-cancelled-waits/);
  await r.arm(id, { id: "w4", label: "file /tmp/later.txt" });
  await r.sessions.cancelWait!(id, "w4");
  const again = await r.say(id, "once more");
  assert.match(again, /later\.txt/);
  assert.doesNotMatch(again, /done\.txt/);
});

test("a wait whose start is not in the log is still named by its id", () => {
  const ended = { type: "session/wait-ended", data: { id: "w9", by: "person" } } as never;
  assert.deepEqual(untoldCancelledWaits([ended, ended]), ["w9"]);
  assert.match(cancelledWaitsBlock(["w9"], []), /\n- \(wait "w9"\)\n/);
});

test("DELETE /api/sessions/:id/waits/:waitId cancels as the signed-in person, in their own Space only", async (t) => {
  const webDist = mkdtempSync(join(tmpdir(), "polyth-cancel-wait-"));
  t.after(() => rmSync(webDist, { recursive: true, force: true }));
  const calls: unknown[][] = [];
  const sessions = { cancelWait: async (...args: unknown[]) => { calls.push(args); } } as unknown as SessionService;
  const scoped = await testTenancy({ sessions: () => sessions });
  scoped.sessionOwners.own("s1", scoped.defaultContext.spaceId);
  const server = createHttpServer({
    sessions, spaces: scoped.gateway, runtimes: {} as never, capabilities: () => [],
    webDist, version: "test",
  });
  server.listen(0);
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/sessions`;
  try {
    const done = await fetch(`${base}/s1/waits/${encodeURIComponent("w 1")}`, { method: "DELETE" });
    assert.equal(done.status, 200);
    assert.deepEqual(calls, [["s1", "w 1", { userId: scoped.defaultContext.userId }]]);
    assert.equal((await fetch(`${base}/s-elsewhere/waits/w1`, { method: "DELETE" })).status, 404);
    assert.equal(calls.length, 1);
  } finally {
    server.close();
  }
});
