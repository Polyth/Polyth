import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClientFrame } from "../src/protocol.ts";

const event = (over: Record<string, unknown> = {}) => ({ seq: 1, at: 2, kind: "route", name: "go", ...over });
const frame = (events: unknown[], extra: Record<string, unknown> = {}) => JSON.stringify({ type: "events", events, ...extra });

test("rejects a bad kind, bad numbers and unknown frame types", () => {
  assert.equal(parseClientFrame(frame([event({ kind: "nope" })])), null);
  assert.equal(parseClientFrame(frame([event({ seq: Infinity })])), null);
  assert.equal(parseClientFrame(frame([event({ at: "1" })])), null);
  assert.equal(parseClientFrame(JSON.stringify({ type: "evil" })), null);
  assert.equal(parseClientFrame("not json"), null);
});

test("caps oversize strings and drops non-primitive data", () => {
  const parsed = parseClientFrame(frame([event({
    name: "n".repeat(500),
    data: { s: "x".repeat(5000), n: 1, b: true, z: null, o: { a: 1 }, arr: [1] },
  })]));
  assert.ok(parsed && parsed.type === "events");
  const e = parsed.events[0]!;
  assert.equal(e.name.length, 64);
  assert.equal(e.data!.s!.toString().length, 1024);
  assert.deepEqual(Object.keys(e.data!).sort(), ["b", "n", "s", "z"]);
});

test("rejects more than 200 events per frame and marks prior-page frames", () => {
  assert.equal(parseClientFrame(frame(Array.from({ length: 201 }, () => event()))), null);
  const ok = parseClientFrame(frame(Array.from({ length: 200 }, () => event()), { priorPage: true }));
  assert.ok(ok && ok.type === "events" && ok.priorPage);
});

test("hello and snapshot are validated", () => {
  const hello = parseClientFrame(JSON.stringify({ type: "hello", platform: "p".repeat(100), build: "b", label: "l".repeat(300), extra: 1 }));
  assert.ok(hello && hello.type === "hello");
  assert.equal(hello.platform.length, 64);
  assert.equal(hello.label!.length, 128);
  assert.equal("extra" in hello, false);
  assert.equal(parseClientFrame(JSON.stringify({ type: "hello", platform: 1, build: "b" })), null);
  assert.equal(parseClientFrame(JSON.stringify({ type: "snapshot", snapshot: [] })), null);
  assert.equal(parseClientFrame(JSON.stringify({ type: "snapshot", snapshot: { a: "x".repeat(70_000) } })), null);
  assert.ok(parseClientFrame(JSON.stringify({ type: "snapshot", snapshot: { a: 1 } })));
  assert.deepEqual(parseClientFrame(JSON.stringify({ type: "stop" })), { type: "stop" });
});
