import test from "node:test";
import assert from "node:assert/strict";
import type { ClientDiagnosticEvent } from "@polyth/web-sdk";
import { assembleClientSnapshot, type ClientSnapshotInput } from "../src/clientDiagnostics/snapshot.ts";

const event = (seq: number, kind: ClientDiagnosticEvent["kind"], name: string): ClientDiagnosticEvent =>
  ({ seq, at: seq, kind, name });

function input(patch: Partial<ClientSnapshotInput> = {}): ClientSnapshotInput {
  return {
    now: 1,
    build: "b1",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) PolythMobile/2.1",
    nativeMobile: true,
    route: { page: "session", path: "/p/x?token=abc#f" },
    activeSession: { id: "s1", status: "idle", lastSeq: 9 },
    sync: { status: "connected", reconnects: 2, lastClose: { code: 1006, reason: "Bearer zzz", at: 5 }, lastFrameAt: 7 },
    pendingSends: [{ id: "p1", sessionId: null, delivery: "steer", text: "секрет чернетки" } as ClientSnapshotInput["pendingSends"][number]],
    visibility: "visible",
    viewport: { height: 600.4, keyboardInset: 300, offsetTop: 0, covering: true },
    appearance: { density: "compact", motion: "full", fontSize: "m" },
    memory: undefined,
    events: [],
    ...patch,
  };
}

test("snapshot never carries draft text and states sends by id", () => {
  const snapshot = assembleClientSnapshot(input());
  assert.ok(!JSON.stringify(snapshot).includes("секрет"));
  assert.deepEqual(snapshot.sends, [{ id: "p1", state: "creating-session:steer" }]);
});

test("snapshot redacts the route path and the close reason", () => {
  const snapshot = assembleClientSnapshot(input());
  assert.equal(snapshot.route.path, "/p/x");
  assert.equal(snapshot.sync.lastClose?.reason, "Bearer [redacted]");
});

test("snapshot keeps at most 5 recent errors and counts them all", () => {
  const events = Array.from({ length: 9 }, (_, i) => event(i + 1, i % 2 ? "error" : "console", i % 2 ? "window" : "error"));
  events.push(event(10, "console", "warn"));
  const snapshot = assembleClientSnapshot(input({ events }));
  assert.equal(snapshot.errors.count, 9);
  assert.deepEqual(snapshot.errors.recent.map((e) => e.seq), [5, 6, 7, 8, 9]);
});

test("snapshot platform, viewport and memory", () => {
  const ios = assembleClientSnapshot(input());
  assert.equal(ios.platform, "ios");
  assert.deepEqual(ios.viewport, { height: 600, keyboardInset: 300, keyboardOpen: true, offsetTop: 0 });
  assert.equal(ios.memory, null);
  const desktop = assembleClientSnapshot(input({
    nativeMobile: false,
    userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140 PolythDesktop/1.0",
    memory: { usedJSHeapSize: 10, jsHeapSizeLimit: 20, other: 1 },
    sync: null,
  }));
  assert.equal(desktop.platform, "desktop");
  assert.deepEqual(desktop.memory, { usedJSHeapSize: 10, jsHeapSizeLimit: 20 });
  assert.equal(desktop.sync.status, "unknown");
  assert.equal(assembleClientSnapshot(input({ nativeMobile: false, userAgent: "Mozilla/5.0 Chrome/140" })).platform, "browser");
});
