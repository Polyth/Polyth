import test from "node:test";
import assert from "node:assert/strict";
import { deliverPackageIntent, onPackageIntent, type PackageIntent } from "../src/packageIntents.ts";

const realNow = Date.now;
const at = (t: number) => { Date.now = () => t; };
test.afterEach(() => { Date.now = realNow; });

test("an intent waiting for its package arrives right after subscribing, once", () => {
  at(1_000);
  deliverPackageIntent("pkg-a", { projectId: "p1", intent: "practice:1" });
  const seen: PackageIntent[] = [];
  const off = onPackageIntent("pkg-a", (i) => seen.push(i));
  assert.deepEqual(seen, [{ projectId: "p1", intent: "practice:1" }]);
  off();
  const later: PackageIntent[] = [];
  onPackageIntent("pkg-a", (i) => later.push(i))();
  assert.deepEqual(later, [], "already delivered");
});

test("a live subscriber gets the intent at once, and only the subscriber of that package id", () => {
  const a: PackageIntent[] = [];
  const b: PackageIntent[] = [];
  const offA = onPackageIntent("pkg-live-a", (i) => a.push(i));
  const offB = onPackageIntent("pkg-live-b", (i) => b.push(i));
  deliverPackageIntent("pkg-live-a", { projectId: "p", intent: "x" });
  assert.deepEqual([a.length, b.length], [1, 0]);
  offA(); offB();
});

test("with two subscribers the newest takes it, never both", () => {
  const first: PackageIntent[] = [];
  const second: PackageIntent[] = [];
  const offFirst = onPackageIntent("pkg-two", (i) => first.push(i));
  const offSecond = onPackageIntent("pkg-two", (i) => second.push(i));
  deliverPackageIntent("pkg-two", { projectId: "p", intent: "x" });
  assert.deepEqual([first.length, second.length], [0, 1]);
  offSecond();
  deliverPackageIntent("pkg-two", { projectId: "p", intent: "y" });
  assert.deepEqual([first.length, second.length], [1, 1], "the older one takes over after the newer leaves");
  offFirst();
});

test("an intent older than 60 s is dropped; one at 60 s still arrives", () => {
  at(10_000);
  deliverPackageIntent("pkg-old", { projectId: "p", intent: "old" });
  at(10_000 + 60_001);
  const seen: PackageIntent[] = [];
  onPackageIntent("pkg-old", (i) => seen.push(i))();
  assert.deepEqual(seen, []);
  const edge: PackageIntent[] = [];
  at(20_000);
  deliverPackageIntent("pkg-edge", { projectId: "p", intent: "edge" });
  at(20_000 + 60_000);
  onPackageIntent("pkg-edge", (i) => { edge.push(i); })();
  assert.deepEqual(edge.map((i) => i.intent), ["edge"]);
});

test("a throwing handler does not break delivery, and the buffer keeps the newest eight", () => {
  at(5_000);
  for (let n = 0; n < 10; n++) deliverPackageIntent("pkg-many", { projectId: "p", intent: `i${n}` });
  const seen: string[] = [];
  onPackageIntent("pkg-many", (i) => seen.push(i.intent))();
  assert.deepEqual(seen, ["i2", "i3", "i4", "i5", "i6", "i7", "i8", "i9"]);
  const off = onPackageIntent("pkg-throw", () => { throw new Error("x"); });
  assert.doesNotThrow(() => deliverPackageIntent("pkg-throw", { projectId: "p", intent: "x" }));
  off();
});
