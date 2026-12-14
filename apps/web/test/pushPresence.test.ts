import { test } from "node:test";
import assert from "node:assert/strict";
import { startPushPresence, type PushPresenceEnvironment } from "../src/push.ts";

function rig(endpoint: string | null = "https://push.example.net/me") {
  let clock = 0;
  let visible = true;
  let onChange: (hiding: boolean) => void = () => {};
  let beat: () => void = () => {};
  const reports: Array<{ endpoint: string; windowId: string; visible: boolean }> = [];
  const env: PushPresenceEnvironment = {
    windowId: "window-test-1",
    now: () => clock,
    visible: () => visible,
    endpoint: () => endpoint,
    report: async (r) => { reports.push(r); },
    listen: (cb) => { onChange = cb; return () => {}; },
    every: (_ms, cb) => { beat = cb; return () => {}; },
  };
  return {
    reports,
    start: () => startPushPresence(env),
    advance: (ms: number) => { clock += ms; },
    setVisible: (v: boolean) => { visible = v; },
    change: (hiding: boolean) => onChange(hiding),
    heartbeat: () => beat(),
  };
}

test("reports visibility on start, throttles bursts, always reports a hide, and heartbeats while visible", () => {
  const r = rig();
  r.start();
  assert.deepEqual(r.reports.map((x) => x.visible), [true]);
  r.change(false); // focus burst inside the throttle window
  assert.equal(r.reports.length, 1);
  r.advance(3_000);
  r.change(false);
  assert.equal(r.reports.length, 2);
  r.setVisible(false);
  r.change(true); // hide goes out immediately
  assert.deepEqual(r.reports.map((x) => x.visible), [true, true, false]);
  r.heartbeat(); // hidden: no heartbeat
  assert.equal(r.reports.length, 3);
  r.setVisible(true);
  r.heartbeat();
  assert.equal(r.reports.at(-1)!.visible, true);
  assert.ok(r.reports.every((x) => x.windowId === "window-test-1" && x.endpoint === "https://push.example.net/me"));
});

test("a browser with no confirmed push subscription reports nothing", () => {
  const r = rig(null);
  r.start();
  r.change(true);
  r.heartbeat();
  assert.equal(r.reports.length, 0);
});
