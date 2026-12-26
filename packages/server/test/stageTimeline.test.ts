import test from "node:test";
import assert from "node:assert/strict";
import { createStartTimeline, createStopTimeline } from "../src/stageTimeline.ts";

test("one line says how long each stage of the start took and which packages were slow", () => {
  let now = 0;
  const timeline = createStartTimeline({ now: () => now, worked: () => 6_240 });
  const stage = (name: string, ms: number) => { now += ms; timeline.mark(name); };
  stage("code", 1_400);
  timeline.packageDone("quick", 99);
  timeline.packageDone("git", 2_000);
  timeline.packageDone("wait", 340);
  stage("packages", 2_510);
  stage("port", 20);
  assert.equal(
    timeline.summary(),
    "started in 3.9 s (6.2 s of processor time): code 1.4, packages 2.5, port 0.0; slowest packages: git 2.0, wait 0.3",
  );
});

test("a start without a slow package names none", () => {
  const timeline = createStartTimeline({ now: () => 1_000, worked: () => 900 });
  timeline.mark("code");
  assert.equal(timeline.summary(), "started in 1.0 s (0.9 s of processor time): code 1.0");
});

test("a stop counts from its own beginning, not from the start of the process", () => {
  let now = 3_600_000, worked = 500_000;
  const timeline = createStopTimeline({ now: () => now, worked: () => worked });
  now += 700; worked += 200;
  timeline.mark("requests");
  now += 1_300; worked += 400;
  timeline.mark("packages");
  assert.equal(timeline.summary(), "stopped in 2.0 s (0.6 s of processor time): requests 0.7, packages 1.3");
});
