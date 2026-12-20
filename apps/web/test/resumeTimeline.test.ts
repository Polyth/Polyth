// A return to a live page is measured from the moment it is on screen again
// to the moment its connection is usable.
import test from "node:test";
import assert from "node:assert/strict";
import type { LaunchTimelineRecord } from "../src/launchTimeline.ts";
import { createResumeTimeline, RESUME_GIVE_UP_MS, RESUME_MIN_HIDDEN_MS, RESUME_SETTLE_MS } from "../src/resumeTimeline.ts";

const T0 = 1_797_700_000_000;

function fixture(link: Record<string, unknown> = {}) {
  let now = T0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const sent: LaunchTimelineRecord[] = [];
  const timeline = createResumeTimeline({
    now: () => now,
    setTimer: (run, ms) => { timers.set(nextId, { at: now + ms, run }); return nextId++; },
    clearTimer: (handle) => { if (typeof handle === "number") timers.delete(handle); },
    linkPhases: async () => link,
    info: () => ({ kind: "native", build: "b1" }),
    send: (record) => { sent.push(record); },
  });
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].run();
    }
    now = until;
  };
  // The record is built after the Link phases are read.
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  return { timeline, advance, sent, settled, pending: () => timers.size };
}

test("a return that had to reconnect reports when the connection was lost and when it was back", async () => {
  const { timeline, advance, sent, settled, pending } = fixture({ resumeProbeAt: T0 + 2_700_000 + 40, resumeLoopback: "ok" });
  timeline.status("connected");
  timeline.hidden();
  advance(2_700_000);
  timeline.visible();
  advance(120);
  timeline.status("reconnecting");
  advance(2_180);
  timeline.status("connected");
  await settled();
  assert.equal(sent.length, 1);
  const record = sent[0]!;
  assert.equal(record.at, T0 + 2_700_000);
  assert.deepEqual(record.marks, { "resume:lost": 120, "resume:connected": 2_300 });
  assert.equal(record.info.navigation, "resume");
  assert.equal(record.info.outcome, "reconnected");
  assert.equal(record.info.hiddenFor, 2_700_000);
  assert.equal(record.info.kind, "native");
  // The Link client's instants land on the return's own clock.
  assert.deepEqual(record.link, { resumeProbeAt: 40, resumeLoopback: "ok" });
  assert.equal(pending(), 0);
});

test("a socket that survived the absence is reported as kept once its probe window passed", async () => {
  const { timeline, advance, sent, settled } = fixture();
  timeline.status("connected");
  timeline.hidden();
  advance(RESUME_MIN_HIDDEN_MS);
  timeline.visible();
  advance(RESUME_SETTLE_MS - 1);
  assert.equal(sent.length, 0);
  advance(1);
  await settled();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.info.outcome, "kept");
  assert.deepEqual(sent[0]!.marks, {});
});

test("a page that was already reconnecting when it came back is measured from the return", async () => {
  const { timeline, advance, sent, settled } = fixture();
  timeline.status("connected");
  timeline.hidden();
  timeline.status("reconnecting");
  advance(60_000);
  timeline.visible();
  advance(900);
  timeline.status("connected");
  await settled();
  assert.deepEqual(sent[0]!.marks, { "resume:lost": 0, "resume:connected": 900 });
});

test("a return that never connects is reported as it stands, once", async () => {
  const { timeline, advance, sent, settled } = fixture();
  timeline.status("connected");
  timeline.hidden();
  advance(60_000);
  timeline.visible();
  advance(50);
  timeline.status("reconnecting");
  advance(RESUME_GIVE_UP_MS);
  await settled();
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.info.outcome, "timeout");
  assert.deepEqual(sent[0]!.marks, { "resume:lost": 50 });
  timeline.status("connected");
  await settled();
  assert.equal(sent.length, 1);
});

test("a short absence, and a return the person left again, report nothing", async () => {
  const { timeline, advance, sent, settled, pending } = fixture();
  timeline.status("connected");
  timeline.hidden();
  advance(RESUME_MIN_HIDDEN_MS - 1);
  timeline.visible();
  assert.equal(pending(), 0);
  timeline.hidden();
  advance(60_000);
  timeline.visible();
  timeline.status("reconnecting");
  timeline.hidden();
  advance(RESUME_GIVE_UP_MS * 2);
  timeline.status("connected");
  await settled();
  assert.equal(sent.length, 0);
  assert.equal(pending(), 0);
});
