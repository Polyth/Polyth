// A launch's timeline is one bounded record: the first of each milestone, the
// Link client's phases on the document's clock, and what the cache saved.
import test from "node:test";
import assert from "node:assert/strict";
import { buildLaunchTimeline } from "../src/launchTimeline.ts";

const ORIGIN = 1_797_000_000_000;

test("a launch timeline keeps the first of each launch mark and ignores other marks", () => {
  const record = buildLaunchTimeline({
    timeOrigin: ORIGIN + 0.4,
    marks: [
      { name: "polyth:launch:script", startTime: 41.6 },
      { name: "polyth:launch:ws-open", startTime: 610 },
      { name: "polyth:launch:ws-open", startTime: 9_000 },
      { name: "polyth:session:open", startTime: 700 },
      { name: "polyth:launch:bad name", startTime: 5 },
      { name: "polyth:launch:revealed", startTime: 1_820.2 },
    ],
    link: {},
    resources: [],
    info: { kind: "browser" },
  });
  assert.equal(record.v, 1);
  assert.equal(record.at, ORIGIN);
  assert.deepEqual(record.marks, { script: 42, "ws-open": 610, revealed: 1820 });
});

test("the Link client's instants move onto the document's clock and its flags pass through", () => {
  const record = buildLaunchTimeline({
    timeOrigin: ORIGIN,
    marks: [],
    link: {
      runtimeStartedAt: ORIGIN - 2_400,
      connectStartedAt: ORIGIN - 900,
      helloAt: ORIGIN - 310,
      portReused: true,
      path: "direct",
      nested: { secret: 1 },
      "bad key": 1,
      long: "x".repeat(40),
    },
    resources: [],
    info: { kind: "native" },
  });
  assert.deepEqual(record.link, {
    runtimeStartedAt: -2_400,
    connectStartedAt: -900,
    helloAt: -310,
    portReused: true,
    path: "direct",
  });
});

test("navigation and resource timing say what the cache saved", () => {
  const record = buildLaunchTimeline({
    timeOrigin: ORIGIN,
    marks: [],
    link: {},
    navigation: { type: "navigate", responseStart: 12.3, domInteractive: 80, domContentLoadedEventEnd: 0 },
    resources: [
      { transferSize: 0, decodedBodySize: 90_000 },
      { transferSize: 0, decodedBodySize: 0 },
      { transferSize: 4_000, decodedBodySize: 12_000 },
      {},
    ],
    info: { kind: "native", build: "b1" },
  });
  assert.deepEqual(record.marks, { "nav:response": 12, "nav:interactive": 80 });
  assert.deepEqual(record.info, {
    kind: "native",
    build: "b1",
    navigation: "navigate",
    resources: 4,
    resourcesCached: 1,
    transferBytes: 4_000,
  });
});
