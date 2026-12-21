import { test } from "node:test";
import assert from "node:assert/strict";
import {
  GRANT_MS, MAX_EVENTS, RETAIN_DISCONNECTED_MS, STREAMS_PER_OWNER, TICKET_MS, TOMBSTONE_MS,
  createDeviceDebugHub, type Owner, type SocketHandle,
} from "../src/hub.ts";
import type { DiagnosticEvent, ServerFrame } from "../src/protocol.ts";

const owner: Owner = { spaceId: "s1", userId: "u1" };
const principalKey = "ui-session|u1|a";

function setup() {
  const clock = { t: 1_000_000 };
  const hub = createDeviceDebugHub({ now: () => clock.t });
  const handle = () => {
    const h = { sent: [] as ServerFrame[], closed: [] as Array<[number, string]> } as {
      sent: ServerFrame[]; closed: Array<[number, string]>;
    } & SocketHandle;
    h.send = (f) => { h.sent.push(f); };
    h.close = (c, r) => { h.closed.push([c, r]); };
    return h;
  };
  const connect = (deviceKey = "browser:d1", tabId = "tab-1", who = owner, fresh = true) => {
    const issued = hub.issueTicket({ owner: who, deviceKey, principalKey, tabId, fresh });
    assert.ok(issued.ok);
    const binding = hub.consumeTicket(issued.ticket, principalKey)!;
    const h = handle();
    const ingress = hub.attach(binding, h);
    assert.ok(!("error" in ingress));
    return { h, ingress: ingress as Exclude<typeof ingress, { error: string }>, streamId: `${deviceKey}:${tabId}` };
  };
  const ev = (seq: number, kind: DiagnosticEvent["kind"] = "route", name = "go", data?: DiagnosticEvent["data"]): DiagnosticEvent =>
    ({ seq, at: seq, kind, name, ...(data ? { data } : {}) });
  return { clock, hub, connect, ev };
}

test("ticket is single use", () => {
  const { hub } = setup();
  const t = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(t.ok);
  assert.ok(hub.consumeTicket(t.ticket, principalKey));
  assert.equal(hub.consumeTicket(t.ticket, principalKey), null);
});

test("ticket expires after 30 s", () => {
  const { hub, clock } = setup();
  const t = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(t.ok);
  clock.t += TICKET_MS;
  assert.equal(hub.consumeTicket(t.ticket, principalKey), null);
});

test("ticket of another principal is refused and burnt", () => {
  const { hub } = setup();
  const t = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(t.ok);
  assert.equal(hub.consumeTicket(t.ticket, "ui-session|u1|other"), null);
  assert.equal(hub.consumeTicket(t.ticket, principalKey), null);
});

test("grant lasts 1 h on the server clock; fresh restarts it; non-fresh after expiry is refused", () => {
  const { hub, clock } = setup();
  const first = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false });
  assert.ok(first.ok);
  assert.equal(first.expiresAt, clock.t + GRANT_MS);
  clock.t += GRANT_MS / 2;
  const resumed = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false });
  assert.ok(resumed.ok);
  assert.equal(resumed.expiresAt, first.expiresAt, "a resume does not extend the grant");
  const restarted = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(restarted.ok);
  assert.equal(restarted.expiresAt, clock.t + GRANT_MS);
  clock.t += GRANT_MS;
  assert.deepEqual(hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false }), { ok: false, reason: "expired" });
  const again = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(again.ok);
});

test("grant expiry purges streams, sends expired and closes", () => {
  const { hub, clock, connect } = setup();
  const { h } = connect();
  clock.t += GRANT_MS;
  hub.sweep();
  assert.deepEqual(h.sent.at(-1), { type: "expired" });
  assert.equal(h.closed.length, 1);
  assert.deepEqual(hub.devices(owner), []);
});

test("owner isolation: other user and foreign space look like a missing stream", async () => {
  const { hub, connect, ev } = setup();
  const { ingress, streamId } = connect();
  ingress.events([ev(1)], false);
  const other: Owner = { spaceId: "s1", userId: "u2" };
  const foreign: Owner = { spaceId: "s2", userId: "u1" };
  const missing = hub.events(owner, "browser:nope:tab", {});
  assert.equal(missing, null);
  for (const who of [other, foreign]) {
    assert.deepEqual(hub.events(who, streamId), missing);
    assert.equal(await hub.snapshot(who, streamId, { fresh: true }), null);
    assert.equal(await hub.wait(who, streamId, { timeoutMs: 5 }), null);
    assert.deepEqual(hub.devices(who), []);
  }
  assert.equal(hub.stop(other, "browser:d1"), 0);
  assert.equal(hub.events(owner, streamId)?.events.length, 1);
});

test("limits: 2000 events, 1 MB, 8 streams with eviction of oldest disconnected", () => {
  const { hub, clock, connect, ev } = setup();
  const a = connect();
  a.ingress.events(Array.from({ length: MAX_EVENTS + 50 }, (_, i) => ev(i)), false);
  const read = hub.events(owner, a.streamId, { sinceSeq: 0, limit: 200 })!;
  assert.equal(read.events[0]!.serverSeq, 51, "oldest dropped first");
  const all: number[] = [];
  let since = 0;
  for (;;) {
    const page = hub.events(owner, a.streamId, { sinceSeq: since })!;
    if (page.events.length === 0) break;
    all.push(...page.events.map((e) => e.serverSeq));
    since = page.nextSeq;
  }
  assert.equal(all.length, MAX_EVENTS);

  const big = connect("browser:d1", "tab-big");
  const text = "x".repeat(1000);
  for (let i = 0; i < 20; i += 1) {
    big.ingress.events(Array.from({ length: 200 }, (_, j) => ev(i * 200 + j, "console", "log", { a: text, b: text })), false);
  }
  let bytes = 0; since = 0;
  for (;;) {
    const page = hub.events(owner, big.streamId, { sinceSeq: since })!;
    if (page.events.length === 0) break;
    bytes += page.events.reduce((n, e) => n + JSON.stringify(e).length, 0);
    since = page.nextSeq;
  }
  assert.ok(bytes <= 1_000_000, `bytes ${bytes}`);

  for (let i = 0; i < STREAMS_PER_OWNER - 2; i += 1) connect("browser:d1", `tab-${i + 10}`);
  assert.equal(hub.devices(owner).length, STREAMS_PER_OWNER);
  const full = hub.issueTicket({ owner, deviceKey: "browser:d1", principalKey, tabId: "tab-over", fresh: false });
  assert.ok(full.ok);
  const binding = hub.consumeTicket(full.ticket, principalKey)!;
  assert.deepEqual(hub.attach(binding, { send() {}, close() {} }), { error: "limit" });
  clock.t += 10;
  a.ingress.detach();
  clock.t += 10;
  big.ingress.detach();
  const issued = hub.issueTicket({ owner, deviceKey: "browser:d1", principalKey, tabId: "tab-over", fresh: false });
  assert.ok(issued.ok);
  const ok = hub.attach(hub.consumeTicket(issued.ticket, principalKey)!, { send() {}, close() {} });
  assert.ok(!("error" in ok));
  const ids = hub.devices(owner).map((d) => d.streamId);
  assert.equal(ids.length, STREAMS_PER_OWNER);
  assert.ok(!ids.includes(a.streamId), "oldest disconnected evicted");
  assert.ok(ids.includes(big.streamId));
});

test("disconnected stream is purged after 10 minutes", () => {
  const { hub, clock, connect, ev } = setup();
  const { ingress, streamId } = connect();
  ingress.events([ev(1)], false);
  ingress.detach();
  clock.t += RETAIN_DISCONNECTED_MS - 1;
  assert.equal(hub.devices(owner).length, 1);
  assert.equal(hub.devices(owner)[0]!.connected, false);
  clock.t += 1;
  assert.equal(hub.events(owner, streamId), null);
  assert.deepEqual(hub.devices(owner), []);
});

test("wait resolves on a match, null on timeout and abort, and leaves no timers", async () => {
  const { hub, connect, ev } = setup();
  const { ingress, streamId } = connect();
  const hit = hub.wait(owner, streamId, { kinds: ["error"], match: "BOOM", timeoutMs: 1000 });
  ingress.events([ev(1, "route", "go"), ev(2, "error", "x", { msg: "a boom happened" })], false);
  assert.equal((await hit)?.name, "x");
  assert.equal(await hub.wait(owner, streamId, { timeoutMs: 10 }), null);
  const ac = new AbortController();
  const aborted = hub.wait(owner, streamId, { timeoutMs: 60_000, signal: ac.signal });
  assert.equal(hub.pending(), 1);
  ac.abort();
  assert.equal(await aborted, null);
  assert.equal(await hub.wait(owner, streamId, { signal: ac.signal }), null);
  assert.equal(hub.pending(), 0);
});

test("every read notifies the device", () => {
  const { hub, connect } = setup();
  const { h, streamId } = connect();
  hub.events(owner, streamId);
  assert.deepEqual(h.sent.at(-1), { type: "read" });
});

test("snapshot fresh resolves on the next frame or times out stale", async () => {
  const { hub, connect } = setup();
  const { h, ingress, streamId } = connect();
  const fresh = hub.snapshot(owner, streamId, { fresh: true, timeoutMs: 1000 });
  assert.ok(h.sent.some((f) => f.type === "snapshot/request"));
  ingress.snapshot({ route: "/a" });
  const got = (await fresh)!;
  assert.equal(got.stale, false);
  assert.deepEqual(got.snapshot, { route: "/a" });
  const timedOut = (await hub.snapshot(owner, streamId, { fresh: true, timeoutMs: 10 }))!;
  assert.equal(timedOut.stale, true);
  assert.deepEqual(timedOut.snapshot, { route: "/a" });
  assert.equal(hub.pending(), 0);
});

test("stop purges the device, closes sockets and removes the grant", () => {
  const { hub, connect, clock } = setup();
  const a = connect("browser:d1", "tab-1");
  const b = connect("browser:d2", "tab-1");
  assert.equal(hub.stop(owner, "browser:d1"), 1);
  assert.deepEqual(a.h.sent.at(-1), { type: "stopped" });
  assert.equal(a.h.closed.length, 1);
  assert.equal(b.h.closed.length, 0);
  assert.equal(hub.devices(owner).length, 1);
  clock.t += 1;
  const again = hub.issueTicket({ owner, deviceKey: "browser:d1", principalKey, tabId: "tab-1", fresh: false });
  assert.deepEqual(again, { ok: false, reason: "expired" }, "a stopped device needs a fresh switch-on");
});

test("clear closes everything", () => {
  const { hub, connect } = setup();
  const a = connect("browser:d1", "tab-1");
  const b = connect("browser:d2", "tab-1", { spaceId: "s2", userId: "u9" });
  hub.clear();
  assert.equal(a.h.closed.length, 1);
  assert.equal(b.h.closed.length, 1);
  assert.deepEqual(hub.devices(owner), []);
});

test("non-fresh resume after expiry stays refused across sweeps", () => {
  const { hub, clock } = setup();
  const t = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(t.ok);
  clock.t += GRANT_MS;
  const ask = () => hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false });
  assert.deepEqual(ask(), { ok: false, reason: "expired" });
  hub.sweep();
  clock.t += 1000;
  hub.sweep();
  assert.deepEqual(ask(), { ok: false, reason: "expired" });
});

test("non-fresh resume after stop is refused; fresh re-enables", () => {
  const { hub } = setup();
  const t = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(t.ok);
  hub.stop(owner, "d");
  assert.deepEqual(hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false }), { ok: false, reason: "expired" });
  const fresh = hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  assert.ok(fresh.ok);
  assert.ok(hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: false }).ok);
});

test("tombstones purge after 24 h, are capped at 64 and cleared by clear()", () => {
  const { hub, clock } = setup();
  const ask = (key: string) => hub.issueTicket({ owner, deviceKey: key, principalKey, tabId: "t", fresh: false });
  hub.issueTicket({ owner, deviceKey: "d", principalKey, tabId: "t", fresh: true });
  hub.stop(owner, "d");
  clock.t += TOMBSTONE_MS - 1;
  assert.equal(ask("d").ok, false);
  clock.t += 1;
  assert.equal(ask("d").ok, true, "a day later the device may start again");
  for (let i = 0; i < 70; i += 1) { clock.t += 1; hub.issueTicket({ owner, deviceKey: `k${i}`, principalKey, tabId: "t", fresh: true }); hub.stop(owner, `k${i}`); }
  assert.equal(ask("k0").ok, true, "oldest tombstone dropped past the cap");
  assert.equal(ask("k69").ok, false);
  hub.clear();
  assert.equal(ask("k69").ok, true);
});
