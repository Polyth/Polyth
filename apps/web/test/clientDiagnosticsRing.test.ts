import test from "node:test";
import assert from "node:assert/strict";
import type { ClientDiagnosticEvent } from "@polyth/web-sdk";
import {
  clientDiagnosticEvents,
  recordClientDiagnostic,
  resetClientDiagnosticsForTest,
  subscribeClientDiagnostics,
} from "../src/clientDiagnostics/ring.ts";

test("ring keeps the newest 500 events with increasing seq", () => {
  resetClientDiagnosticsForTest();
  for (let i = 0; i < 10_000; i += 1) recordClientDiagnostic("sync", "tick", { i });
  const events = clientDiagnosticEvents();
  assert.equal(events.length, 500);
  assert.equal(events[0]?.seq, 9501);
  assert.equal(events.at(-1)?.seq, 10_000);
  for (let i = 1; i < events.length; i += 1) assert.ok(events[i]!.seq > events[i - 1]!.seq);
});

test("a new subscriber receives the ring first, then new events", () => {
  resetClientDiagnosticsForTest();
  for (let i = 0; i < 3; i += 1) recordClientDiagnostic("route", "page", { i });
  const seen: ClientDiagnosticEvent[] = [];
  const off = subscribeClientDiagnostics((event) => seen.push(event));
  assert.deepEqual(seen.map((event) => event.data?.["i"]), [0, 1, 2]);
  recordClientDiagnostic("route", "page", { i: 3 });
  assert.equal(seen.length, 4);
  off();
  recordClientDiagnostic("route", "page", { i: 4 });
  assert.equal(seen.length, 4);
});

test("a throwing subscriber does not stop the others", () => {
  resetClientDiagnosticsForTest();
  const seen: string[] = [];
  const offBad = subscribeClientDiagnostics(() => { throw new Error("bad"); });
  const offGood = subscribeClientDiagnostics((event) => seen.push(event.name));
  recordClientDiagnostic("lifecycle", "pagehide");
  assert.deepEqual(seen, ["pagehide"]);
  offBad();
  offGood();
});

test("recording from inside a subscriber is dropped instead of recursing", () => {
  resetClientDiagnosticsForTest();
  let calls = 0;
  const off = subscribeClientDiagnostics((event) => {
    calls += 1;
    recordClientDiagnostic("console", "error", { text: `echo ${event.name}` });
  });
  recordClientDiagnostic("error", "window");
  assert.equal(calls, 1);
  assert.deepEqual(clientDiagnosticEvents().map((event) => event.name), ["window"]);
  off();
});

test("data is redacted before it reaches the ring", () => {
  resetClientDiagnosticsForTest();
  recordClientDiagnostic("http", "fail", { path: "Bearer abc", nested: { x: 1 } });
  const [event] = clientDiagnosticEvents();
  assert.deepEqual(event?.data, { path: "Bearer [redacted]" });
  assert.equal(event?.kind, "http");
  assert.equal(typeof event?.at, "number");
  assert.ok(Object.isFrozen(event));
});

test("a package's diagnostics subscription ends when its activation is disposed", async () => {
  const { createPackageActivation } = await import("../src/packages/activation.ts");
  resetClientDiagnosticsForTest();
  const own: Record<string | symbol, unknown> = {
    notifications: undefined,
    diagnostics: { subscribe: subscribeClientDiagnostics, snapshot: () => { throw new Error("unused"); } },
  };
  // Every other host area is an object of no-op functions.
  const area = new Proxy({}, { get: () => () => () => {} });
  const host = new Proxy(own, {
    get: (target, key) => (key in target ? target[key] : area),
  }) as unknown as import("@polyth/web-sdk").WebPackageHost;
  const activation = createPackageActivation("device-debug-test", host);
  const seen: string[] = [];
  activation.host.diagnostics!.subscribe((event) => seen.push(event.name));
  recordClientDiagnostic("lifecycle", "first");
  activation.dispose();
  recordClientDiagnostic("lifecycle", "second");
  assert.deepEqual(seen, ["first"]);
  const warn = console.warn;
  console.warn = () => {};
  try {
    activation.host.diagnostics!.subscribe((event) => seen.push(event.name));
  } finally {
    console.warn = warn;
  }
  recordClientDiagnostic("lifecycle", "third");
  assert.deepEqual(seen, ["first"]);
});
