import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEvent } from "@polyth/contracts";
import { dialRetryDelays, SyncClient } from "../src/sync.ts";

class FakeSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  sent: string[] = [];
  closed = false;
  send(data: string): void { this.sent.push(data); }
  close(): void { this.closed = true; this.readyState = 3; }
  open(): void { this.readyState = 1; this.onopen?.({} as Event); }
  message(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) } as MessageEvent); }
  ended(code = 1006): void { this.readyState = 3; this.onclose?.({ code } as CloseEvent); }
}

const event = (seq: number, sessionId = "s1"): SessionEvent => ({
  id: `${sessionId}-${seq}`, sessionId, seq, time: seq, type: "test/event", data: {}, v: 1,
});

test("default reconnect timers retain their browser global receiver", () => {
  const schedule = globalThis.setTimeout;
  const cancel = globalThis.clearTimeout;
  const handle = {} as ReturnType<typeof setTimeout>;
  let scheduled = 0;
  let cancelled = 0;
  const socket = new FakeSocket();
  let client: SyncClient | undefined;
  try {
    globalThis.setTimeout = function (this: unknown) {
      assert.equal(this, globalThis, "window.setTimeout rejects a SyncClient receiver");
      scheduled++;
      return handle;
    } as unknown as typeof setTimeout;
    globalThis.clearTimeout = function (this: unknown) {
      assert.equal(this, globalThis, "window.clearTimeout requires its global receiver");
      cancelled++;
    } as typeof clearTimeout;
    client = new SyncClient({ webSocket: () => socket });
    client.connect("ws://test/ws");
    socket.open();
    socket.ended();
    assert.equal(scheduled, 1);
    client.close();
    assert.equal(cancelled, 1);
  } finally {
    globalThis.setTimeout = schedule;
    globalThis.clearTimeout = cancel;
    client?.close();
  }
});

test("manual acknowledgement reconnects from the applied prefix, never the maximum received sequence", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ manualAcknowledgement: true, webSocket: () => {
    const socket = new FakeSocket(); sockets.push(socket); return socket;
  } });
  const received: number[] = [];
  client.onEvent((message) => { if (message.type === "events") received.push(...message.events.map((e) => e.seq)); });
  client.setSubscription("s1", 40);
  client.connect("ws://test/ws");
  sockets[0]!.open();
  sockets[0]!.message({ type: "events", events: [event(41), event(42)] });
  client.acknowledge([event(42)]); // not contiguous, cannot acknowledge it
  client.acknowledge([event(41)]);
  client.reconnect();
  sockets[1]!.open();
  assert.equal(JSON.parse(sockets[1]!.sent[0]!).afterSeq, 41);
  sockets[1]!.message({ type: "events", events: [event(42)] });
  assert.deepEqual(received, [41, 42, 42]);
  client.acknowledge([event(42)]);
  client.close();
});

test("cursor-only replay is contiguous, recovers gaps, and remains bounded at 10k events", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  const received: number[] = [];
  client.onEvent((msg) => {
    if (msg.type === "event") received.push(msg.event.seq);
    if (msg.type === "events") received.push(...msg.events.map((entry) => entry.seq));
  });
  client.setSubscription("s1", 0);
  client.connect("ws://test/ws");
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: "event", event: event(1) });
  socket.message({ type: "event", event: event(3) });
  assert.deepEqual(received, [1], "a gap is not applied or cursor-skipped");
  assert.deepEqual(socket.sent.map((raw) => JSON.parse(raw).afterSeq), [0, 1], "gap resubscribes from contiguous cursor");
  socket.message({ type: "events", events: [event(2), event(3)] });
  assert.deepEqual(received, [1, 2, 3]);

  const rest = Array.from({ length: 9_997 }, (_, index) => event(index + 4));
  socket.message({ type: "events", events: rest });
  assert.equal(received.length, 10_000);
  client.setSubscription("s1", 0);
  assert.equal(JSON.parse(socket.sent.at(-1)!).afterSeq, 10_000, "only highest contiguous cursor is retained");
});

test("live batch metadata survives cursor filtering", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  const received: Array<{ live: boolean; seqs: number[] }> = [];
  client.onEvent((msg) => {
    if (msg.type === "events") {
      received.push({ live: msg.live === true, seqs: msg.events.map((entry) => entry.seq) });
    }
  });
  client.setSubscription("s1", 0);
  client.connect("ws://test/ws");
  const socket = sockets[0]!;
  socket.open();

  socket.message({ type: "events", live: true, events: [event(1), event(2)] });
  assert.deepEqual(received, [{ live: true, seqs: [1, 2] }]);
});

test("an out-of-order replay frame is not sorted or partially trusted past its gap", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  const received: number[] = [];
  client.onEvent((msg) => { if (msg.type === "events") received.push(...msg.events.map((entry) => entry.seq)); });
  client.setSubscription("s1", 0);
  client.connect("ws://test/ws");
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: "events", events: [event(1), event(3), event(2)] });
  assert.deepEqual(received, [1]);
  assert.equal(JSON.parse(socket.sent.at(-1)!).afterSeq, 1);
  socket.message({ type: "events", events: [event(2), event(3)] });
  assert.deepEqual(received, [1, 2, 3]);
});

test("session cursors use a bounded LRU and revisits trust the caller cursor", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ maxSessionCursors: 3, webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  client.setSubscription("active", 0);
  client.connect("ws://test/ws");
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: "event", event: event(1, "active") });
  client.setSubscription("evicted", 0);
  socket.message({ type: "event", event: event(1, "evicted") });
  client.setSubscription("recent-a", 0);
  socket.message({ type: "event", event: event(1, "recent-a") });
  client.setSubscription("recent-b", 0);
  socket.message({ type: "event", event: event(1, "recent-b") });
  client.setSubscription("active", 77);
  assert.equal(JSON.parse(socket.sent.at(-1)!).afterSeq, 77, "evicted cursors are not retained as hidden history");
  socket.message({ type: "event", event: event(78, "active") });
});

test("session-specific subscriptions reject wrong-session single and batch frames", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  const received: number[] = [];
  client.onEvent((msg) => {
    if (msg.type === "event") received.push(msg.event.seq);
    if (msg.type === "events") received.push(...msg.events.map((entry) => entry.seq));
  });
  client.setSubscription("expected", 0);
  client.connect("ws://test/ws");
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: "event", event: event(1, "wrong") });
  socket.message({ type: "event", event: event(2, "wrong") });
  socket.message({ type: "events", events: [event(1, "expected"), event(1, "wrong")] });
  assert.deepEqual(received, []);
  assert.equal(socket.sent.length, 2, "wrong traffic reasserts the active subscription/cursor once");
  socket.message({ type: "event", event: event(1, "expected") });
  assert.deepEqual(received, [1], "wrong frames did not advance expected cursor");
});

test("no selected session rejects unsolicited detail events", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  } });
  const received: string[] = [];
  client.onEvent((msg) => {
    if (msg.type === "events") received.push(...msg.events.map((entry) => `${entry.sessionId}:${entry.seq}`));
  });
  client.setSubscription(undefined, 0, "project");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  sockets[0]!.message({ type: "events", events: [event(1, "one"), event(1, "two")] });
  assert.deepEqual(received, []);
});

test("flapping opens preserve backoff; only a stable connection resets it", () => {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  let now = 0;
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length as never;
    },
    clearTimeout: () => {},
    random: () => 0,
    now: () => now,
    baseDelayMs: 10,
    maxDelayMs: 80,
    stableConnectionMs: 50,
  });
  client.connect("ws://test/ws");
  sockets[0]!.open();
  now = 1;
  sockets[0]!.ended();
  assert.equal(timers[0]!.delay, 5);
  timers[0]!.callback();
  sockets[1]!.open();
  now = 2;
  sockets[1]!.ended();
  assert.equal(timers[1]!.delay, 10, "short successful open did not reset the doubled backoff");
  timers[1]!.callback();
  sockets[2]!.open();
  now = 60;
  sockets[2]!.ended();
  assert.equal(timers[2]!.delay, 5, "stable open reset backoff before retry");
});

test("reconnect jitter stays within the bounded half-to-one-and-a-half window", () => {
  const delayFor = (random: number): number => {
    const sockets: FakeSocket[] = [];
    let delay = -1;
    const client = new SyncClient({
      webSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket;
      },
      setTimeout: (_callback, ms) => { delay = ms; return 1 as never; },
      clearTimeout: () => {},
      random: () => random,
      baseDelayMs: 100,
      maxDelayMs: 1_000,
    });
    client.connect("ws://test/ws");
    sockets[0]!.open();
    sockets[0]!.ended();
    return delay;
  };
  assert.equal(delayFor(0), 50);
  assert.equal(delayFor(0.999), 149);
});

test("100 manual reconnects keep one authoritative socket and no timer tree", () => {
  const sockets: FakeSocket[] = [];
  let scheduled = 0;
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: () => { scheduled += 1; return scheduled as never; },
    clearTimeout: () => {},
  });
  client.connect("ws://test/ws");
  for (let i = 0; i < 100; i += 1) client.reconnect();
  assert.equal(sockets.length, 101);
  assert.ok(sockets.slice(0, -1).every((socket) => socket.closed));
  assert.equal(sockets.at(-1)?.closed, false);
  assert.equal(scheduled, 0);
  client.close();
  assert.equal(sockets.at(-1)?.closed, true);
});

test("foreground resume supersedes a pending timer and uses the latest subscription", () => {
  const sockets: FakeSocket[] = [];
  const timers: Array<() => void> = [];
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: (callback) => { timers.push(callback); return timers.length as never; },
    clearTimeout: () => {},
  });
  client.setSubscription("old", 3);
  client.connect("ws://test/ws");
  sockets[0]!.open();
  sockets[0]!.ended();
  assert.equal(timers.length, 1);
  client.setRetryHints({ foreground: false });
  client.setSubscription("new", 7);
  client.setRetryHints({ foreground: true });
  assert.equal(sockets.length, 2);
  sockets[1]!.open();
  assert.deepEqual(JSON.parse(sockets[1]!.sent[0]!), { type: "subscribe", sessionId: "new", afterSeq: 7, liveEventBatches: true, summaryProjections: true });
  timers[0]!();
  assert.equal(sockets.length, 2, "superseded timer cannot create another socket");
  client.close();
  timers[0]!();
  assert.equal(sockets.length, 2, "close fences every future retry callback");
});

test("100 background/foreground cycles retain no live socket or reconnect timer", () => {
  const sockets: FakeSocket[] = [];
  let timers = 0;
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: () => ++timers as never,
    clearTimeout: () => {},
  });
  client.connect("ws://test/ws");
  sockets[0]!.open();
  for (let i = 0; i < 100; i += 1) {
    client.setRetryHints({ foreground: false });
    client.setRetryHints({ foreground: true });
  }
  client.setRetryHints({ foreground: false });
  assert.equal(sockets.length, 101, "each foreground resumes exactly one transport");
  assert.ok(sockets.every((socket) => socket.closed));
  assert.equal(timers, 0, "suspension does not retain or schedule reconnect work");
  assert.equal(client.getStatus(), "suspended");
});

test("oversized canonical close is terminal instead of replaying the same cursor forever", () => {
  const sockets: FakeSocket[] = [];
  let timers = 0;
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: () => ++timers as never,
    clearTimeout: () => {},
  });
  client.connect("ws://test/ws");
  sockets[0]!.open();
  sockets[0]!.ended(1009);
  assert.equal(client.getStatus(), "disconnected");
  assert.equal(timers, 0);
});

test("stale socket callbacks and retry collisions cannot corrupt the current generation", () => {
  const sockets: FakeSocket[] = [];
  const timers: Array<() => void> = [];
  const client = new SyncClient({
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: (callback) => {
      timers.push(callback);
      return timers.length as never;
    },
    clearTimeout: () => {},
    random: () => 0,
    baseDelayMs: 10,
    maxDelayMs: 20,
  });
  const received: number[] = [];
  client.onEvent((msg) => { if (msg.type === "event") received.push(msg.event.seq); });
  client.setSubscription("s1", 0);
  client.connect("ws://test/ws");
  const first = sockets[0]!;
  first.open();
  client.reconnect();
  const second = sockets[1]!;
  second.open();
  first.open();
  first.message({ type: "event", event: event(1) });
  first.onerror?.({} as Event);
  first.ended();
  assert.deepEqual(received, []);
  assert.equal(timers.length, 0, "stale close/error cannot schedule retries");

  second.ended();
  assert.equal(client.getStatus(), "reconnecting");
  assert.equal(timers.length, 1);
  client.reconnect();
  assert.equal(sockets.length, 3, "manual reconnect replaces, rather than races, timer generation");
  timers[0]!();
  assert.equal(sockets.length, 3, "superseded timer is fenced");
  client.setRetryHints({ online: false });
  sockets[2]!.ended();
  assert.equal(client.getStatus(), "offline");
  client.close();
  assert.equal(client.getStatus(), "disconnected");
});

function receiptClient(options: { fallbackMs?: number } = {}) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  const client = new SyncClient({
    syncReceipts: true,
    ...(options.fallbackMs !== undefined ? { receiptFallbackMs: options.fallbackMs } : {}),
    webSocket: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    setTimeout: (callback, ms) => { timers.push({ callback, ms, cleared: false }); return timers.length as never; },
    clearTimeout: (id) => { const timer = timers[(id as unknown as number) - 1]; if (timer) timer.cleared = true; },
  });
  const seen: string[] = [];
  client.onFreshness((value) => seen.push(`${value.session ? "S" : "s"}${value.sessions ? "L" : "l"}`));
  const token = (socket: FakeSocket) => (JSON.parse(socket.sent.at(-1)!) as { syncToken: number }).syncToken;
  return { client, sockets, timers, seen, token };
}

test("freshness follows receipts: the open session is confirmed before the list, and a transport break makes both stale", () => {
  const { client, sockets, seen, token } = receiptClient();
  client.setSubscription("s1", 0, "p1");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  const first = token(sockets[0]!);
  sockets[0]!.message({ type: "synced", phase: "session", token: first });
  assert.deepEqual(client.getFreshness(), { session: true, sessions: false });
  sockets[0]!.message({ type: "synced", phase: "sessions", token: first });
  assert.deepEqual(client.getFreshness(), { session: true, sessions: true });
  client.setRetryHints({ foreground: false });
  assert.deepEqual(client.getFreshness(), { session: false, sessions: false });
  client.setRetryHints({ foreground: true });
  sockets[1]!.open();
  sockets[1]!.message({ type: "synced", phase: "sessions", token: token(sockets[1]!) });
  assert.deepEqual(seen, ["sl", "Sl", "SL", "sl", "SL"]);
  client.close();
});

test("a receipt for a superseded subscription confirms nothing; moving the session keeps the list's confirmation", () => {
  const { client, sockets, token } = receiptClient();
  client.setSubscription("s1", 0, "p1");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  const old = token(sockets[0]!);
  sockets[0]!.message({ type: "synced", phase: "sessions", token: old });
  client.setSubscription("s2", 0, "p1");
  assert.deepEqual(client.getFreshness(), { session: false, sessions: true });
  sockets[0]!.message({ type: "synced", phase: "session", token: old });
  assert.deepEqual(client.getFreshness(), { session: false, sessions: true });
  sockets[0]!.message({ type: "synced", phase: "session", token: token(sockets[0]!) });
  assert.deepEqual(client.getFreshness(), { session: true, sessions: true });
  client.setSubscription("s2", 5, "p1");
  assert.deepEqual(client.getFreshness(), { session: true, sessions: true }, "a cursor refresh of the same session stays confirmed");
  client.close();
});

test("a gateway that never sends receipts settles freshness after the bounded fallback; one that does is never guessed", () => {
  const legacy = receiptClient({ fallbackMs: 4_000 });
  legacy.client.setSubscription("s1", 0);
  legacy.client.connect("ws://test/ws");
  legacy.sockets[0]!.open();
  const fallback = legacy.timers.find((timer) => timer.ms === 4_000 && !timer.cleared)!;
  assert.ok(fallback);
  fallback.callback();
  assert.deepEqual(legacy.client.getFreshness(), { session: true, sessions: true });
  legacy.client.close();

  const modern = receiptClient({ fallbackMs: 4_000 });
  modern.client.setSubscription("s1", 0);
  modern.client.connect("ws://test/ws");
  modern.sockets[0]!.open();
  modern.sockets[0]!.message({ type: "synced", phase: "sessions", token: modern.token(modern.sockets[0]!) });
  modern.sockets[0]!.ended();
  modern.timers.find((timer) => timer.ms !== 4_000 && !timer.cleared)!.callback();
  modern.sockets[1]!.open();
  assert.equal(modern.timers.filter((timer) => timer.ms === 4_000 && !timer.cleared).length, 0, "no fallback once receipts are known");
  assert.deepEqual(modern.client.getFreshness(), { session: false, sessions: false });
  modern.client.close();
});

test("every subscribe carries the rows the client still shows as active", () => {
  const sockets: FakeSocket[] = [];
  let active: string[] = ["working-elsewhere"];
  const client = new SyncClient({
    webSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    refreshSessionIds: () => active,
  });
  client.setSubscription("s1", 0, "p1");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!).refreshSessionIds, ["working-elsewhere"]);
  // Nothing shown as active: the field is left out, not sent empty.
  active = [];
  client.setSubscription("s2", 0, "p1");
  assert.equal("refreshSessionIds" in JSON.parse(sockets[0]!.sent.at(-1)!), false);
  // A reconnect asks again with what the store shows now.
  active = ["a", "b"];
  sockets[0]!.ended();
  client.reconnect();
  sockets[1]!.open();
  assert.deepEqual(JSON.parse(sockets[1]!.sent[0]!).refreshSessionIds, ["a", "b"]);
  client.close();
});

function keptClient(options: { graceMs?: number; probeMs?: number } = {}) {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  let now = 0;
  const client = new SyncClient({
    syncReceipts: true,
    backgroundGraceMs: options.graceMs ?? 60_000,
    resumeProbeMs: options.probeMs ?? 2_000,
    webSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    setTimeout: (callback, ms) => { timers.push({ callback, ms, cleared: false }); return timers.length as never; },
    clearTimeout: (id) => { const timer = timers[(id as unknown as number) - 1]; if (timer) timer.cleared = true; },
    now: () => now,
  });
  const live = (ms: number) => timers.filter((timer) => timer.ms === ms && !timer.cleared);
  const token = (socket: FakeSocket) => (JSON.parse(socket.sent.at(-1)!) as { syncToken: number }).syncToken;
  return { client, sockets, timers, live, token, advance: (ms: number) => { now += ms; } };
}

test("a quick trip to the background keeps the live socket: the return re-asks on it and opens nothing new", () => {
  const { client, sockets, live, token, advance } = keptClient();
  const statuses: string[] = [];
  client.onStatus((status) => statuses.push(status));
  client.setSubscription("s1", 4, "p1");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  sockets[0]!.message({ type: "synced", phase: "sessions", token: token(sockets[0]!) });
  client.setRetryHints({ foreground: false });
  assert.equal(sockets[0]!.closed, false, "hidden within the grace: still open");
  assert.equal(client.getStatus(), "connected");
  assert.equal(live(60_000).length, 1, "the grace is armed");
  advance(10_000);
  client.setRetryHints({ foreground: true });
  assert.equal(sockets.length, 1, "no new handshake");
  assert.equal(live(60_000).length, 0, "the grace is cancelled");
  const probe = JSON.parse(sockets[0]!.sent.at(-1)!);
  assert.equal(probe.type, "subscribe");
  assert.equal(probe.sessionId, "s1");
  assert.deepEqual(client.getFreshness(), { session: false, sessions: false }, "unconfirmed until the same subscription answers");
  assert.equal(live(2_000).length, 1, "the probe deadline is armed");
  sockets[0]!.message({ type: "synced", phase: "sessions", token: token(sockets[0]!) });
  assert.deepEqual(client.getFreshness(), { session: true, sessions: true });
  assert.equal(live(2_000).length, 0, "any answer proves the socket");
  assert.deepEqual(statuses, ["disconnected", "connecting", "connected"], "the person never saw a reconnect");
  client.close();
});

test("a kept socket that does not answer the return is replaced", () => {
  const { client, sockets, live, advance } = keptClient();
  client.setSubscription("s1", 0, "p1");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  client.setRetryHints({ foreground: false });
  advance(5_000);
  client.setRetryHints({ foreground: true });
  live(2_000)[0]!.callback();
  assert.equal(sockets.length, 2, "a fresh handshake");
  assert.equal(sockets[0]!.closed, true, "the silent socket is let go");
  assert.equal(client.getStatus(), "reconnecting");
  client.close();
});

test("the grace ends in an ordinary suspension, and a frozen page's late return reconnects", () => {
  const expired = keptClient({ graceMs: 30_000 });
  expired.client.setSubscription("s1", 0);
  expired.client.connect("ws://test/ws");
  expired.sockets[0]!.open();
  expired.client.setRetryHints({ foreground: false });
  expired.live(30_000)[0]!.callback();
  assert.equal(expired.sockets[0]!.closed, true);
  assert.equal(expired.client.getStatus(), "suspended");
  expired.client.setRetryHints({ foreground: true });
  assert.equal(expired.sockets.length, 2, "foreground dials again, as before the grace existed");
  expired.client.close();

  // The timer never ran (the page was frozen), but the clock moved past it.
  const frozen = keptClient({ graceMs: 30_000 });
  frozen.client.setSubscription("s1", 0);
  frozen.client.connect("ws://test/ws");
  frozen.sockets[0]!.open();
  frozen.client.setRetryHints({ foreground: false });
  frozen.advance(45_000);
  frozen.client.setRetryHints({ foreground: true });
  assert.equal(frozen.sockets.length, 2, "an old socket is not trusted");
  assert.equal(frozen.sockets[0]!.closed, true);
  frozen.client.close();
});

test("a kept socket that closes while hidden is redialled on return", () => {
  const { client, sockets, timers } = keptClient();
  client.setSubscription("s1", 0);
  client.connect("ws://test/ws");
  sockets[0]!.open();
  client.setRetryHints({ foreground: false });
  sockets[0]!.ended();
  assert.equal(client.getStatus(), "suspended");
  assert.equal(timers.filter((timer) => !timer.cleared && timer.ms !== 8_000).length, 0, "no retry work while hidden");
  client.setRetryHints({ foreground: true });
  assert.equal(sockets.length, 2);
  client.close();
});

test("a handshake that never opens is abandoned for a fresh one", () => {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  const client = new SyncClient({
    connectTimeoutMs: 8_000,
    webSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    setTimeout: (callback, ms) => { timers.push({ callback, ms, cleared: false }); return timers.length as never; },
    clearTimeout: (id) => { const timer = timers[(id as unknown as number) - 1]; if (timer) timer.cleared = true; },
  });
  client.connect("ws://test/ws");
  const stall = timers.find((timer) => timer.ms === 8_000)!;
  stall.callback();
  assert.equal(sockets.length, 2);
  assert.equal(sockets[0]!.closed, true);
  sockets[0]!.ended();
  assert.equal(sockets.length, 2, "the abandoned socket's late close schedules nothing");
  sockets[1]!.open();
  assert.equal(client.getStatus(), "connected");
  assert.equal(timers.filter((timer) => timer !== stall && timer.ms === 8_000 && !timer.cleared).length, 0, "an open socket clears its deadline");
  client.close();
});

test("the first retry after a settled connection can go at once; the ladder then starts from its base", () => {
  const sockets: FakeSocket[] = [];
  const timers: Array<{ callback: () => void; delay: number }> = [];
  let now = 0;
  const client = new SyncClient({
    webSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; },
    setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length as never; },
    clearTimeout: () => {},
    random: () => 0,
    now: () => now,
    baseDelayMs: 10,
    maxDelayMs: 80,
    stableConnectionMs: 50,
    settledRetryDelayMs: 0,
  });
  client.connect("ws://test/ws");
  sockets[0]!.open();
  now = 100;
  sockets[0]!.ended();
  assert.equal(timers[0]!.delay, 0, "a drop after a settled connection retries at once");
  timers[0]!.callback();
  sockets[1]!.ended();
  assert.equal(timers[1]!.delay, 5, "a failed quick retry backs off from the base");
  timers[1]!.callback();
  sockets[2]!.ended();
  assert.equal(timers[2]!.delay, 10);
  client.close();
});

/** A page whose `/ws` is refused until `listensAt`, on a clock of its own:
 *  when each dial went out, the last one being the one that opened. */
function dialsUntil(listensAt: number, ownDevice: boolean, random: number): number[] {
  const dials: number[] = [];
  const timers: Array<{ at: number; run: () => void } | null> = [];
  let now = 0;
  let socket = new FakeSocket();
  const client = new SyncClient({
    ...dialRetryDelays(ownDevice),
    now: () => now,
    random: () => random,
    setTimeout: (run, ms) => { timers.push({ at: now + ms, run }); return timers.length as never; },
    clearTimeout: (id) => { timers[(id as unknown as number) - 1] = null; },
    webSocket: () => { dials.push(now); socket = new FakeSocket(); return socket; },
  });
  client.connect("ws://127.0.0.1:1/ws");
  while (now < listensAt) {
    socket.ended();
    const next = timers.findLastIndex((timer) => timer !== null);
    const { at, run } = timers[next]!;
    timers[next] = null;
    now = at;
    run();
  }
  socket.open();
  assert.equal(client.getStatus(), "connected");
  client.close();
  return dials;
}

test("a page served on this device is back within a moment of its listener, without polling it", () => {
  for (const random of [0, 0.5, 0.999]) {
    // iOS took the listener of a suspended app; the native layer binds the same
    // port again about this long after the return.
    const back = dialsUntil(80, true, random).at(-1)!;
    assert.ok(back <= 200, `connected ${back} ms after the return (jitter ${random})`);
    const minute = dialsUntil(60_000, true, random);
    assert.ok(minute.length <= 130, `${minute.length} dials in a minute without a listener (jitter ${random})`);
    // Over a network a refusal says nothing of the kind: that ladder stays.
    assert.ok(dialsUntil(80, false, random).at(-1)! >= 250);
  }
});

test("a Space switch drops the old Space's socket: restart dials afresh, or closes it while dialing must wait", () => {
  const sockets: FakeSocket[] = [];
  const client = new SyncClient({ webSocket: () => { const socket = new FakeSocket(); sockets.push(socket); return socket; } });
  const received: number[] = [];
  client.onEvent((msg) => { if (msg.type === "event") received.push(msg.event.seq); });
  client.setSubscription("s1", 0, "old-project");
  client.connect("ws://test/ws");
  sockets[0]!.open();
  // The server binds a socket to the Space active when it opened.
  client.restart();
  assert.equal(sockets[0]!.closed, true, "the old Space's socket is closed");
  assert.equal(sockets.length, 2, "and a new one is dialed at once");
  client.setSubscription(undefined, 0, "new-project");
  sockets[1]!.open();
  assert.equal(JSON.parse(sockets[1]!.sent.at(-1)!).projectId, "new-project", "the new socket names the new Space's project");
  sockets[0]!.message({ type: "event", event: event(1) });
  assert.deepEqual(received, [], "nothing the old socket still says is taken");

  // Offline: no dial, but the old socket still goes.
  client.setRetryHints({ online: false });
  client.restart();
  assert.equal(sockets[1]!.closed, true);
  assert.equal(sockets.length, 2);
  assert.equal(client.getStatus(), "offline");
  client.setRetryHints({ online: true });
  assert.equal(sockets.length, 3, "the next allowed dial opens the new Space's socket");
  client.close();
});
