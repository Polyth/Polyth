import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentCapabilityContribution, JsonObject, SessionPrivacy, ToolExecutionContext } from "@polyth/contracts";
import { OUTPUT_CAP, REFUSAL, createDeviceDebugTool } from "../src/agentTool.ts";
import { createDeviceDebugHub, type Owner, type SocketHandle } from "../src/hub.ts";
import type { DiagnosticEvent, ServerFrame } from "../src/protocol.ts";
import registerPackage from "../src/serverEntry.ts";

type Row = { id: string; parentId?: string; origin?: unknown; actor?: { userId: string; via?: "delegation" | "schedule" | "judge" } };

const alice: Owner = { spaceId: "space-a", userId: "alice" };
const bob: Owner = { spaceId: "space-a", userId: "bob" };
const aliceB: Owner = { spaceId: "space-b", userId: "alice" };

function world() {
  const clock = { now: 1_000_000 };
  const hub = createDeviceDebugHub({ now: () => clock.now });
  const frames = new Map<string, ServerFrame[]>();
  const connect = (owner: Owner, deviceKey: string, label: string) => {
    const issued = hub.issueTicket({ owner, deviceKey, principalKey: "p", tabId: "tab-1", fresh: true });
    assert.ok(issued.ok);
    const binding = hub.consumeTicket(issued.ticket, "p")!;
    const sent: ServerFrame[] = [];
    const handle: SocketHandle = { send: (f) => { sent.push(f); }, close() {} };
    const ingress = hub.attach(binding, handle);
    assert.ok(!("error" in ingress));
    ingress.hello({ platform: "ios", build: "1.0", label });
    const streamId = `${deviceKey}:tab-1`;
    frames.set(streamId, sent);
    return { ingress, streamId, sent };
  };
  const ev = (seq: number, kind: DiagnosticEvent["kind"] = "route", name = "go", data?: DiagnosticEvent["data"]): DiagnosticEvent =>
    ({ seq, at: seq * 1000, kind, name, ...(data ? { data } : {}) });
  return { hub, connect, ev, clock };
}

function fixture(rows: Row[] = [{ id: "chat", actor: { userId: "alice" } }], privacy: Record<string, SessionPrivacy | undefined> = { chat: { privateTo: "alice" } as SessionPrivacy }) {
  const w = world();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const tool = createDeviceDebugTool({
    hub: w.hub,
    sessionPrivacy: (_space, sessionId) => privacy[sessionId],
    sessionSnapshot: async (_ctx, sessionId) => byId.get(sessionId) as never,
  });
  const call = (input: JsonObject, extra: Partial<ToolExecutionContext> = {}) =>
    tool.execute!(input, { sessionId: "chat", projectId: "p", cwd: "/", spaceId: "space-a", actorUserId: "alice", ...extra });
  return { ...w, tool, call };
}

test("devices lists only the caller's streams", async () => {
  const f = fixture();
  f.connect(alice, "browser:a1", "Alice phone");
  f.connect(bob, "browser:b1", "Bob phone");
  f.connect(aliceB, "browser:a2", "Alice other space");
  const { output } = await f.call({ action: "devices" });
  assert.match(output, /^browser:a1:tab-1 · ios · 1\.0 · Alice phone · connected · 60m left$/);
  assert.doesNotMatch(output, /Bob|other space/);
});

test("another person's or Space's stream reads as not found", async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  const bobs = f.connect(bob, "browser:b1", "y");
  const other = f.connect(aliceB, "browser:a2", "z");
  mine.ingress.events([f.ev(1)], false);
  for (const stream of [bobs.streamId, other.streamId]) {
    for (const action of ["snapshot", "events", "wait"]) {
      const { output } = await f.call({ action, stream, timeoutSec: 1 });
      assert.equal(output, 'No such device stream. Use action "devices".');
    }
  }
  assert.equal(bobs.sent.length, 0);
  assert.equal(other.sent.length, 0);
});

test("refuses without actor, for system actors and without spaceId", async () => {
  const f = fixture();
  f.connect(alice, "browser:a1", "x");
  for (const extra of [{ actorUserId: undefined }, { actorUserId: "system:monitoring" }, { spaceId: undefined }] as Partial<ToolExecutionContext>[]) {
    assert.equal((await f.call({ action: "devices" }, extra)).output, REFUSAL);
  }
});

test("refuses in a shared chat and when privacy is unknown", async () => {
  const shared = fixture(undefined, { chat: { audience: [] } as unknown as SessionPrivacy });
  shared.connect(alice, "browser:a1", "x");
  assert.equal((await shared.call({ action: "devices" })).output, REFUSAL);
  const other = fixture(undefined, { chat: { privateTo: "bob" } as SessionPrivacy });
  assert.equal((await other.call({ action: "devices" })).output, REFUSAL);
  const unknown = fixture(undefined, {});
  assert.equal((await unknown.call({ action: "devices" })).output, REFUSAL);
});

test("refuses in a Polyth Agent run, a monitoring alert chat and a child of one", async () => {
  const origin = (wake: string) => ({ kind: "agent", id: "a1", wake });
  const privacy = { chat: { privateTo: "alice" }, child: { privateTo: "alice" } } as unknown as Record<string, SessionPrivacy>;
  for (const wake of ["schedule", "alert"]) {
    const run = fixture([{ id: "chat", origin: origin(wake), actor: { userId: "alice" } }], privacy);
    assert.equal((await run.call({ action: "devices" })).output, REFUSAL);
  }
  // Origin only on the root of a child.
  const child = fixture([
    { id: "root", origin: origin("alert") },
    { id: "chat", parentId: "root", actor: { userId: "alice", via: "delegation" } },
  ], { ...privacy, root: { privateTo: "alice" } as SessionPrivacy });
  assert.equal((await child.call({ action: "devices" })).output, REFUSAL);
  // A missing parent and an over-long chain fail closed.
  const orphan = fixture([{ id: "chat", parentId: "gone", actor: { userId: "alice" } }], privacy);
  assert.equal((await orphan.call({ action: "devices" })).output, REFUSAL);
  const long: Row[] = [{ id: "chat", parentId: "n1", actor: { userId: "alice" } }];
  for (let i = 1; i <= 20; i += 1) long.push({ id: `n${i}`, parentId: `n${i + 1}` });
  assert.equal((await fixture(long, privacy).call({ action: "devices" })).output, REFUSAL);
});

test("refuses when the turn was admitted by a schedule or a judge", async () => {
  for (const via of ["schedule", "judge"] as const) {
    const own = fixture([{ id: "chat", actor: { userId: "alice", via } }]);
    assert.equal((await own.call({ action: "devices" })).output, REFUSAL);
    const root = fixture([
      { id: "root", actor: { userId: "alice", via } },
      { id: "chat", parentId: "root", actor: { userId: "alice", via: "delegation" } },
    ], { chat: { privateTo: "alice" } as SessionPrivacy });
    assert.equal((await root.call({ action: "devices" })).output, REFUSAL);
  }
  const foreign = fixture([{ id: "chat", actor: { userId: "bob" } }]);
  assert.equal((await foreign.call({ action: "devices" })).output, REFUSAL);
});

test("allows a delegated child of the person's own private chat", async () => {
  const f = fixture([
    { id: "root", actor: { userId: "alice" } },
    { id: "chat", parentId: "root", actor: { userId: "alice", via: "delegation" } },
  ]);
  f.connect(alice, "browser:a1", "Alice phone");
  assert.match((await f.call({ action: "devices" })).output, /Alice phone/);
});

test("wait honours timeout and abort", async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  const started = Date.now();
  assert.equal((await f.call({ action: "wait", stream: mine.streamId, timeoutSec: 1 })).output, "No matching event within 1s.");
  assert.ok(Date.now() - started >= 900);
  const controller = new AbortController();
  const pending = f.call({ action: "wait", stream: mine.streamId, timeoutSec: 60 }, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  assert.match((await pending).output, /^No matching event within 60s\.$/);
  assert.equal(f.hub.pending(), 0);
  const hit = f.call({ action: "wait", stream: mine.streamId, kinds: ["error"], match: "boom", timeoutSec: 5 });
  setTimeout(() => mine.ingress.events([f.ev(1, "error", "uncaught", { message: "Boom here" })], false), 10);
  assert.match((await hit).output, /^#1 \d\d:\d\d:\d\d\.\d{3} error\/uncaught message="Boom here"$/);
});

test("snapshot fresh returns a stale snapshot on timeout", { timeout: 15_000 }, async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  mine.ingress.snapshot({ route: "/chat" });
  const { output } = await f.call({ action: "snapshot", stream: mine.streamId, fresh: true });
  assert.ok(mine.sent.some((frame) => frame.type === "snapshot/request"));
  assert.match(output, /^Snapshot at \d{4}-\d\d-\d\dT[\d:.]+Z \(stale\)\n/);
  assert.match(output, /"route": "\/chat"/);
  const plain = await f.call({ action: "snapshot", stream: mine.streamId });
  assert.doesNotMatch(plain.output, /stale/);
});

test("events prints one line per event and a continuation cursor", async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  mine.ingress.events([f.ev(1, "route", "go", { to: "/a" }), f.ev(2, "console", "log")], false);
  mine.ingress.events([f.ev(3, "http", "get")], true);
  const { output } = await f.call({ action: "events", stream: mine.streamId });
  const lines = output.split("\n");
  assert.match(lines[0]!, /^#1 00:00:01\.000 route\/go to="\/a"$/);
  assert.match(lines[2]!, /^#3 .* http\/get \[prior page\]$/);
  assert.equal(lines.at(-1), "next sinceSeq: 3");
  assert.equal((await f.call({ action: "events", stream: mine.streamId, kinds: ["console"] })).output.split("\n").length, 2);
});

test("every successful read blinks the device, and a refused call does not blink", async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  const reads = () => mine.sent.filter((frame) => frame.type === "read").length;
  await f.call({ action: "events", stream: mine.streamId });
  assert.equal(reads(), 1);
  await f.call({ action: "snapshot", stream: mine.streamId });
  assert.equal(reads(), 2);
  await f.call({ action: "events", stream: mine.streamId }, { actorUserId: "system:x" });
  await f.call({ action: "snapshot", stream: mine.streamId }, { spaceId: undefined });
  assert.equal(reads(), 2);
  const shared = fixture(undefined, {});
  const theirs = shared.connect(alice, "browser:a1", "x");
  await shared.call({ action: "events", stream: theirs.streamId });
  assert.equal(theirs.sent.filter((frame) => frame.type === "read").length, 0);
});

test("output is capped at 30000 chars", async () => {
  const f = fixture();
  const mine = f.connect(alice, "browser:a1", "x");
  const big = (n: number) => f.ev(n, "console", "log", { text: "x".repeat(1000) });
  mine.ingress.events(Array.from({ length: 50 }, (_, i) => big(i + 1)), false);
  const { output } = await f.call({ action: "events", stream: mine.streamId, limit: 200 });
  assert.ok(output.length < OUTPUT_CAP + 100);
  assert.ok(output.endsWith(`… [output cut at ${OUTPUT_CAP} chars]`));
});

test("the tool is registered on enable and disposed on disable", async () => {
  const registered: Array<{ owner: string; contribution: AgentCapabilityContribution }> = [];
  let disposed = 0;
  const registry = {
    register: (owner: string, contribution: AgentCapabilityContribution) => {
      registered.push({ owner, contribution });
      return { dispose: () => { disposed += 1; } };
    },
  };
  let resolvedDuringRegister = true;
  const host = {
    services: { provide: () => {}, get: () => { if (resolvedDuringRegister) throw new Error("resolved too early"); return registry; } },
    onHttpServer: () => {},
  };
  const pkg = registerPackage(host as never);
  resolvedDuringRegister = false;
  await pkg.onEnable?.();
  await pkg.onEnable?.();
  assert.equal(registered.length, 1);
  assert.equal(registered[0]!.owner, "device-debug");
  const { descriptor } = registered[0]!.contribution;
  assert.equal(descriptor.kind, "tool");
  if (descriptor.kind !== "tool") return;
  assert.equal(descriptor.name, "polyth_device_debug");
  assert.equal(descriptor.mutating, false);
  assert.equal(descriptor.trust, "pure");
  assert.ok(descriptor.description.length <= 600);
  await pkg.onDisable?.();
  assert.equal(disposed, 1);
  await pkg.onEnable?.();
  assert.equal(registered.length, 2);
  await pkg.onDisable?.();
  assert.equal(disposed, 2);
});
