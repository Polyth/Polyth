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
    resourcesRevalidated: 0,
    resourcesFetched: 3,
    resourcesLive: 0,
    transferBytes: 4_000,
    liveBytes: 0,
  });
});

// The phone app is WebKit, which has no zero `transferSize` for a cache
// answer: every launch of a real iPhone said `resourcesCached: 0` of ~600
// while its transfer fell from 13 MB to about 1 MB after a build's first run.
test("a phone's cache answers are counted, and live requests are kept apart from files", () => {
  const origin = "http://127.0.0.1:41873";
  const record = buildLaunchTimeline({
    timeOrigin: ORIGIN,
    marks: [],
    link: {},
    origin,
    resources: [
      // WebKit cache answers: the header allowance alone, or no sizes at all.
      { name: `${origin}/chunks/g-1/app-ABCDEFGH.js`, transferSize: 300, encodedBodySize: 0, decodedBodySize: 52_000 },
      { name: `${origin}/main.css?b=b1`, transferSize: 0, encodedBodySize: 0, decodedBodySize: 0 },
      // A file read from the proxy again: its body was transferred.
      { name: `${origin}/index.html`, transferSize: 37_300, encodedBodySize: 37_000, decodedBodySize: 37_000 },
      // A 304, where the browser says so.
      { name: `${origin}/manifest.json`, transferSize: 300, encodedBodySize: 0, decodedBodySize: 0, responseStatus: 304 },
      // Answered live through the tunnel or by the proxy itself: never the
      // cache's business, even when the answer has no body.
      { name: `${origin}/api/projects`, transferSize: 18_300, encodedBodySize: 18_000, decodedBodySize: 18_000 },
      { name: `${origin}/api/notifications/read`, transferSize: 300, encodedBodySize: 0, decodedBodySize: 0 },
      { name: `${origin}/__polyth/client-context`, transferSize: 900, encodedBodySize: 600, decodedBodySize: 600 },
      { name: `${origin}/ws`, transferSize: 0 },
      // Another origin tells nothing by its sizes: not counted as cached.
      { name: "https://elsewhere.example/a.js", transferSize: 0, decodedBodySize: 0 },
    ],
    info: {},
  });
  assert.deepEqual(record.info, {
    resources: 9,
    resourcesCached: 2,
    resourcesRevalidated: 1,
    resourcesFetched: 2,
    resourcesLive: 4,
    transferBytes: 300 + 37_300 + 300 + 18_300 + 300 + 900,
    liveBytes: 18_300 + 300 + 900,
  });
});
