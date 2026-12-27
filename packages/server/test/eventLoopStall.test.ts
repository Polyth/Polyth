import assert from "node:assert/strict";
import { test } from "node:test";
import { watchEventLoopStalls, type EventLoopStall } from "../src/eventLoopStall.ts";
import { describeStallCost, parseMachineSteal, parseRunQueueWait } from "../src/stallCost.ts";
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

/** Block without computing, as a synchronous call or a slow disk does. */
const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

test("a stall says how much of it the thread really ran", async () => {
  const stalls: EventLoopStall[] = [];
  const stop = watchEventLoopStalls({ sampleMs: 20, warnMs: 150, report: (stall) => stalls.push(stall) });
  try {
    await tick(50);
    sleepSync(400);
    await tick(60);
    busyWait(400);
    await tick(60);
    assert.equal(stalls.length, 2);
    const [slept, computed] = stalls.map((stall) => stall.cost!.cpuMs);
    // Bounds are loose: a loaded test machine gives a busy thread less.
    assert.ok(slept! < 100, `a sleeping thread ran ${slept}ms`);
    assert.ok(computed! > slept!, `a computing thread ran ${computed}ms`);
  } finally {
    stop();
  }
});

test("a stall's cost tells slow code from a machine that did not run it", () => {
  assert.equal(
    describeStallCost(4_000, { cpuMs: 3_900, queuedMs: 60, stolenMs: 0 }),
    "ran 3.9s, queued 0.1s for a processor, 0.0s taken by the VM host: slow code",
  );
  // 2026-12-26: 63 s in which the server was runnable and got next to nothing.
  assert.equal(
    describeStallCost(63_000, { cpuMs: 2_000, queuedMs: 14_000, stolenMs: 45_000 }),
    "ran 2.0s, queued 14.0s for a processor, 45.0s taken by the VM host: the machine did not run it",
  );
  assert.equal(
    describeStallCost(20_000, { cpuMs: 300, queuedMs: 200, stolenMs: 100 }),
    "ran 0.3s, queued 0.2s for a processor, 0.1s taken by the VM host: it waited (disk, swap, a synchronous call or a paused process)",
  );
  // Where the system has no such counters, only what is known is said.
  assert.equal(describeStallCost(4_000, { cpuMs: 3_000 }), "ran 3.0s: slow code");
  assert.equal(describeStallCost(4_000, { cpuMs: 100 }), "ran 0.1s: not slow code");
});

test("the kernel's counters are read in milliseconds", () => {
  assert.equal(parseRunQueueWait("578453705680 416220548720 1340649\n"), 416_220.54872);
  assert.equal(parseRunQueueWait(""), undefined);
  assert.equal(parseMachineSteal("cpu  233610944 3940927 86827200 1758297336 13026868 0 4669868 6196582 0 0\ncpu0 1 1 1 1 1 1 1 9 0 0\n"), 61_965_820);
  assert.equal(parseMachineSteal("intr 5"), undefined);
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
