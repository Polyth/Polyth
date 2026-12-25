import assert from "node:assert/strict";
import { test } from "node:test";
import { watchEventLoopStalls, type EventLoopStall } from "../src/eventLoopStall.ts";
import { describeRecording, startStallRecorder, type RecordedProfile } from "../src/stallRecorder.ts";

const busyWait = (ms: number): void => {
  const until = Date.now() + ms;
  while (Date.now() < until) { /* hold the event loop */ }
};
const tick = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

test("a blocked event loop is reported once it runs again", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls({ sampleMs: 20, warnMs: 150, report: (stall) => stalls.push(stall) });
  try {
    await tick(50);
    assert.equal(stalls.length, 0, "an idle loop is quiet");
    busyWait(300);
    await tick(60);
    assert.equal(stalls.length, 1);
    assert.ok(stalls[0]!.blockedMs >= 150, `blocked ${stalls[0]!.blockedMs}ms`);
    assert.ok(stalls[0]!.blockedMs < 1_000);
  } finally {
    stop();
  }
});

test("the disposer stops sampling", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls({ sampleMs: 20, warnMs: 50, report: (stall) => stalls.push(stall) });
  stop();
  busyWait(150);
  await tick(60);
  assert.equal(stalls.length, 0);
});

function holdTheLoopForTheTest(ms: number): void { busyWait(ms); }

test("while recording, a stall names the code that held the loop", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls({ sampleMs: 20, warnMs: 150, record: () => true, report: (stall) => stalls.push(stall) });
  try {
    await tick(50);
    holdTheLoopForTheTest(400);
    await tick(60);
    assert.equal(stalls.length, 1);
    assert.match(stalls[0]!.where ?? "", /holdTheLoopForTheTest packages\/server\/test\/eventLoopStall\.test\.ts:\d+/);
  } finally {
    stop();
  }
});

test("without the switch a stall has no call path", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls({ sampleMs: 20, warnMs: 150, record: () => false, report: (stall) => stalls.push(stall) });
  try {
    await tick(50);
    busyWait(300);
    await tick(60);
    assert.equal(stalls.length, 1);
    assert.equal(stalls[0]!.where, undefined);
  } finally {
    stop();
  }
});

test("each reading covers only what ran since the one before", () => {
  const recorder = startStallRecorder();
  assert.ok(recorder);
  try {
    holdTheLoopForTheTest(200);
    assert.match(recorder.read(200) ?? "", /holdTheLoopForTheTest/);
    busyWait(200);
    assert.doesNotMatch(recorder.read(1_000) ?? "", /holdTheLoopForTheTest/);
    holdTheLoopForTheTest(200);
    recorder.renew();
    busyWait(200);
    assert.doesNotMatch(recorder.read(1_000) ?? "", /holdTheLoopForTheTest/);
  } finally {
    recorder.stop();
  }
});

test("a recording is summed over its last part, along the path most of it shares", () => {
  const frame = (functionName: string, url = "", lineNumber = 0) => ({ functionName, url, lineNumber });
  const profile: RecordedProfile = {
    startTime: 0,
    endTime: 100_000,
    nodes: [
      { id: 1, callFrame: frame("(root)"), children: [2, 6] },
      { id: 2, callFrame: frame("tick", "node:internal/timers", 9), children: [3] },
      { id: 3, callFrame: frame("report", "file:///home/someone/app/a/b/report.ts", 4), children: [4, 5] },
      { id: 4, callFrame: frame("all") },
      { id: 5, callFrame: frame("parse", "file:///home/someone/app/a/b/parse.ts", 6) },
      { id: 6, callFrame: frame("earlier", "file:///home/someone/app/a/b/earlier.ts", 1) },
    ],
    // 0-50 ms ran `earlier`, outside the window asked for.
    samples: [6, 4, 4, 4, 5],
    timeDeltas: [0, 50_000, 10_000, 10_000, 20_000],
  };
  const text = describeRecording(profile, 50) ?? "";
  assert.equal(
    text,
    "100% report a/b/report.ts:5 > 80% all; time in 80% all, 20% parse a/b/parse.ts:7",
  );
  assert.doesNotMatch(text, /someone/, "a home directory is never named");
  assert.equal(describeRecording({ ...profile, samples: [], timeDeltas: [] }, 50), undefined);
});
