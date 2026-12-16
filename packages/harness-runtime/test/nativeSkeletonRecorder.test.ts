import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { decodeSkeletonRecords, rebuildNativeFile, resolveSkeletonRef } from "../src/nativeSkeleton.ts";
import { createNativeSkeletonRecorder, DEFAULT_NATIVE_HISTORY_POLICY, MAX_SKELETON_FRAME_BYTES, TURN_FLUSH_GRACE_MS, openFilePaths, readNativeHistoryPolicy, type NativeHistoryPolicy, type NativeSkeletonCapture } from "../src/nativeSkeletonRecorder.ts";

const output = (label: string) => Array.from({ length: 30 }, (_, index) => `${label} line ${index} — Привіт "x"`).join("\n");
const line = (record: unknown) => `${JSON.stringify(record)}\n`;

async function fixture(t: test.TestContext, over: Partial<SessionProjection> = {}) {
  const root = await mkdtemp(join(tmpdir(), "polyth-skeleton-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, "native", "abc12345-session.jsonl");
  await mkdir(join(root, "native"), { recursive: true });
  await writeFile(native, "");
  const events: SessionEvent[] = [];
  const projection = { id: "ses_1", projectId: "p", title: "t", createdAt: 0, updatedAt: 0, status: "idle", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session", ...over } as SessionProjection;
  let current: SessionProjection | undefined = projection;
  let pathError: Error | undefined;
  const state = { live: false, owns: true, policy: { ...DEFAULT_NATIVE_HISTORY_POLICY } as NativeHistoryPolicy, clock: Date.now() + 2 * 60 * 60 * 1000, open: undefined as Set<string> | undefined };
  const recorder = createNativeSkeletonRecorder({
    projection: async () => current,
    events: async (_sessionId, types, afterSeq, limit) => events.filter((event) => types.includes(event.type) && event.seq > afterSeq).slice(0, limit),
    eventsAfter: async (_sessionId, afterSeq, limit) => events.filter((event) => event.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit),
    bookkeepingLine: (harnessId, text) => harnessId === "claude" && ["last-prompt", "cost-state"].includes((JSON.parse(text) as { type?: string }).type ?? ""),
    transcriptPath: async (harnessId, nativeSessionId) => {
      if (pathError) throw pathError;
      return harnessId === "claude" && nativeSessionId === "abc12345-session" ? native : undefined;
    },
    storageDir: (spaceId) => join(root, "spaces", spaceId, "native-skeletons"),
    isLive: () => state.live,
    ownsNative: () => state.owns,
    openFiles: async () => state.open,
    spaceIds: async () => ["space-a"],
    allProjections: async () => current ? [current] : [],
    policy: async () => state.policy,
    now: () => state.clock,
    log: () => {},
  });
  const addResult = (seq: number, text: string) => events.push({ id: `e${seq}`, sessionId: "ses_1", seq, time: seq, type: "tool/result", data: { callId: `c${seq}`, tool: "bash", output: text } });
  const skeletonDir = join(root, "spaces", "space-a", "native-skeletons", "ses_1");
  const skelFile = async () => join(skeletonDir, (await readdir(skeletonDir)).find((name) => name.endsWith(".skel"))!);
  const rebuild = async () => {
    const { frames } = decodeSkeletonRecords(await readFile(await skelFile()));
    const bySeq = new Map(events.map((event) => [event.seq, event.data]));
    return rebuildNativeFile(frames, (key) => resolveSkeletonRef(key, (seq) => bySeq.get(seq)));
  };
  return {
    root, native, recorder, addResult, skeletonDir, skelFile, rebuild, state, events,
    setProjection: (next: SessionProjection | undefined) => { current = next; },
    failPaths: (error: Error | undefined) => { pathError = error; },
  };
}

const recorded = (capture: NativeSkeletonCapture) => {
  assert.equal(capture.outcome, "recorded", JSON.stringify(capture));
  return capture as Extract<NativeSkeletonCapture, { outcome: "recorded" }>;
};

test("each turn appends a frame for the new bytes, and the frames rebuild the transcript exactly", async (t) => {
  const f = await fixture(t);
  f.addResult(4, output("first"));
  await writeFile(f.native, line({ type: "user", content: "hi" }) + line({ type: "tool_result", content: output("first") }));
  const one = recorded(await f.recorder.capture("ses_1"));
  assert.equal(one.from, 0);
  assert.equal(one.refs, 1);
  f.addResult(9, output("second"));
  await appendFile(f.native, line({ type: "tool_result", content: output("second") }) + "{\"half\":");
  const two = recorded(await f.recorder.capture("ses_1"));
  assert.equal(two.from, one.to, "the second frame starts where the first ended");
  const file = await readFile(f.native);
  assert.ok((await f.rebuild())?.equals(file.subarray(0, file.length - "{\"half\":".length)), "an unfinished last line waits for the next capture");
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "unchanged" });
});

test("a line the harness flushes after a capture still references the turn it belongs to", async (t) => {
  const f = await fixture(t);
  f.addResult(5, output("late"));
  await writeFile(f.native, line({ type: "assistant", content: "running" }));
  recorded(await f.recorder.capture("ses_1"));
  f.addResult(12, output("next"));
  await appendFile(f.native, line({ type: "tool_result", content: output("late") }) + line({ type: "tool_result", content: output("next") }));
  assert.equal(recorded(await f.recorder.capture("ses_1")).refs, 2);
  assert.ok((await f.rebuild())?.equals(await readFile(f.native)));
});

test("a transcript the harness rewrote starts its skeleton over", async (t) => {
  const f = await fixture(t);
  f.addResult(3, output("a"));
  await writeFile(f.native, line({ content: output("a") }) + line({ n: 1 }));
  recorded(await f.recorder.capture("ses_1"));
  await writeFile(f.native, line({ content: output("a") }) + line({ n: 2 }));
  const again = recorded(await f.recorder.capture("ses_1"));
  assert.equal(again.restarted, true);
  assert.equal(again.from, 0);
  assert.ok((await f.rebuild())?.equals(await readFile(f.native)));
});

test("a torn record from a crash is cut off before the next append", async (t) => {
  const f = await fixture(t);
  f.addResult(2, output("x"));
  await writeFile(f.native, line({ content: output("x") }));
  recorded(await f.recorder.capture("ses_1"));
  await appendFile(await f.skelFile(), Buffer.from([0, 0, 9, 9, 1, 2]));
  await appendFile(f.native, line({ more: true }));
  recorded(await f.recorder.capture("ses_1"));
  assert.ok((await f.rebuild())?.equals(await readFile(f.native)));
});

test("private, unknown and failing sessions record nothing and never throw", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ a: 1 }));
  f.setProjection({ id: "ses_1", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session", privateSession: true } as SessionProjection);
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "private" });
  f.setProjection({ id: "ses_1", spaceId: "space-a", resolvedHarnessId: "opencode", backendSessionId: "abc12345-session" } as SessionProjection);
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "no-transcript" });
  f.setProjection(undefined);
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "no-session" });
  f.setProjection({ id: "ses_1", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session" } as SessionProjection);
  f.failPaths(new Error("disk gone"));
  assert.equal((await f.recorder.capture("ses_1")).outcome, "failed");
  f.failPaths(undefined);
  recorded(await f.recorder.capture("ses_1"));
});

test("deleting the session removes its skeletons", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ a: 1 }));
  recorded(await f.recorder.capture("ses_1"));
  await f.recorder.forget({ id: "ses_1", spaceId: "space-a" });
  await assert.rejects(readdir(f.skeletonDir));
});

test("recording can be switched off", async (t) => {
  const f = await fixture(t);
  const off = createNativeSkeletonRecorder({
    projection: async () => undefined, events: async () => [], transcriptPath: async () => undefined, storageDir: () => f.root,
  }, { enabled: () => false });
  assert.deepEqual(await off.capture("ses_1"), { outcome: "skipped", reason: "disabled" });
});

const polythOnly = (warmBytes = 0): NativeHistoryPolicy => ({ mode: "polyth", warmBytes, minIdleMs: 30 * 60 * 1000 });
const missing = async (path: string) => readFile(path).then(() => false, () => true);

test("a swept transcript is rebuilt byte for byte at the same path before the harness needs it", async (t) => {
  const f = await fixture(t);
  f.addResult(4, output("first"));
  await writeFile(f.native, line({ type: "user", content: "hi" }) + line({ type: "tool_result", content: output("first") }));
  recorded(await f.recorder.capture("ses_1"));
  const original = await readFile(f.native);
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "present" });
  f.state.policy = polythOnly();
  const swept = await f.recorder.sweep();
  assert.equal(swept.removed, 1);
  assert.equal(swept.freedBytes, original.length);
  assert.ok(await missing(f.native), "Polyth removed the harness's copy");
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "restored", bytes: original.length });
  assert.ok((await readFile(f.native)).equals(original), "the rebuilt file is identical");
  // Recording continues where it left off.
  await appendFile(f.native, line({ type: "assistant", content: "next" }));
  assert.equal(recorded(await f.recorder.capture("ses_1")).from, original.length);
});

test("by default a transcript Polyth resumes is kept, and a Space that keeps copies keeps everything", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ a: 1 }));
  recorded(await f.recorder.capture("ses_1"));
  const report = await f.recorder.sweep();
  assert.equal(report.removed, 0);
  assert.deepEqual(report.skipped, { reused: 1 });
  assert.equal(await missing(f.native), false);
  f.state.policy = { ...DEFAULT_NATIVE_HISTORY_POLICY, mode: "both" };
  f.setProjection({ ...base(), runtimeBinding: generationOnly() });
  assert.deepEqual((await f.recorder.sweep()).skipped, {});
  assert.equal(await missing(f.native), false);
  f.state.policy = polythOnly();
  assert.equal((await f.recorder.sweep(["another-space"])).removed, 0, "a sweep limited to other Spaces leaves this one alone");
  assert.equal((await f.recorder.sweep(["space-a"])).removed, 1);
});

test("live, imported, recently written and unfinished transcripts stay", async (t) => {
  const f = await fixture(t);
  f.addResult(2, output("x"));
  await writeFile(f.native, line({ content: output("x") }));
  recorded(await f.recorder.capture("ses_1"));
  f.state.policy = polythOnly();
  f.state.live = true;
  assert.deepEqual((await f.recorder.sweep()).skipped, { live: 1 });
  f.state.live = false;
  f.state.owns = false;
  assert.deepEqual((await f.recorder.sweep()).skipped, { imported: 1 });
  f.state.owns = true;
  const clock = f.state.clock;
  f.state.clock = Date.now();
  assert.deepEqual((await f.recorder.sweep()).skipped, { recent: 1 });
  f.state.clock = clock;
  await appendFile(f.native, "{\"unfinished\":");
  assert.deepEqual((await f.recorder.sweep()).skipped, { "partial-line": 1 });
  assert.equal(await missing(f.native), false);
});

test("a transcript whose rebuild no longer verifies is kept", async (t) => {
  const f = await fixture(t);
  f.addResult(2, output("x"));
  await writeFile(f.native, line({ content: output("x") }));
  recorded(await f.recorder.capture("ses_1"));
  const event = f.events.find((item) => item.seq === 2)!;
  event.data = { ...event.data, output: `${output("x")}!` };
  f.state.policy = polythOnly();
  assert.deepEqual((await f.recorder.sweep()).skipped, { unverified: 1 });
  assert.equal(await missing(f.native), false);
});

test("a transcript the harness deleted itself comes back too; one that no longer rebuilds stays missing", async (t) => {
  const f = await fixture(t);
  f.addResult(2, output("x"));
  await writeFile(f.native, line({ content: output("x") }));
  recorded(await f.recorder.capture("ses_1"));
  const original = await readFile(f.native);
  await rm(f.native);
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "restored", bytes: original.length });
  assert.ok((await readFile(f.native)).equals(original));
  f.state.policy = polythOnly();
  assert.equal((await f.recorder.sweep()).removed, 1);
  const event = f.events.find((item) => item.seq === 2)!;
  event.data = { ...event.data, output: `${output("x")}!` };
  assert.equal((await f.recorder.restore("ses_1")).outcome, "unrecoverable");
  assert.ok(await missing(f.native), "nothing wrong is written in its place");
});

test("a transcript some process holds open is never removed", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ a: 1 }));
  recorded(await f.recorder.capture("ses_1"));
  f.state.policy = polythOnly();
  f.state.open = new Set([f.native]);
  assert.deepEqual((await f.recorder.sweep()).skipped, { live: 1 });
  assert.equal(await missing(f.native), false);
});

test("open files are read from /proc where it exists", { skip: process.platform !== "linux" }, async (t) => {
  const f = await fixture(t);
  const handle = await open(f.native, "r");
  try {
    assert.ok((await openFilePaths())?.has(f.native));
  } finally {
    await handle.close();
  }
});

test("a Space's history policy defaults to keeping the harness's copy", async (t) => {
  const f = await fixture(t);
  const file = join(f.root, "history.json");
  assert.deepEqual(await readNativeHistoryPolicy(file), DEFAULT_NATIVE_HISTORY_POLICY);
  await writeFile(file, JSON.stringify({ mode: "polyth", warmBytes: 1024, minIdleMs: 1 }));
  assert.deepEqual(await readNativeHistoryPolicy(file), { mode: "polyth", warmBytes: 1024, minIdleMs: DEFAULT_NATIVE_HISTORY_POLICY.minIdleMs });
});

test("the quick-resume budget keeps the most recently used transcripts", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ a: 1 }));
  recorded(await f.recorder.capture("ses_1"));
  const size = (await readFile(f.native)).length;
  f.state.policy = polythOnly(size);
  const kept = await f.recorder.sweep();
  assert.equal(kept.removed, 0);
  assert.equal(kept.keptBytes, size);
  f.state.policy = polythOnly(size - 1);
  assert.equal((await f.recorder.sweep()).removed, 1);
});

const base = () => ({ id: "ses_1", projectId: "p", title: "t", createdAt: 0, updatedAt: 0, status: "idle", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session" }) as SessionProjection;
const generationOnly = (backendSessionId = "abc12345-session") => ({ backendSessionId, continuity: "generation-only" }) as unknown as SessionProjection["runtimeBinding"];

test("by default a copy Polyth never reads again is removed without a warm budget, and is not rebuilt", async (t) => {
  const f = await fixture(t);
  f.addResult(3, output("gen"));
  await writeFile(f.native, line({ content: output("gen") }));
  recorded(await f.recorder.capture("ses_1"));
  // A Claude or Pi leg: a new process would start a new native session.
  f.setProjection({ ...base(), runtimeBinding: generationOnly() });
  const report = await f.recorder.sweep();
  assert.equal(report.removed, 1);
  assert.ok(await missing(f.native));
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "skipped", reason: "not-reused" });
  assert.ok(await missing(f.native), "nothing is rebuilt that nobody would read");
});

test("by default an earlier leg's copy is removed while the current leg's is kept", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ old: true }));
  recorded(await f.recorder.capture("ses_1"));
  // The session moved on to another native session (an epoch replacement).
  f.setProjection({ ...base(), backendSessionId: "next5678-session", runtimeBinding: { backendSessionId: "next5678-session", continuity: "verified" } as unknown as SessionProjection["runtimeBinding"] });
  assert.equal((await f.recorder.sweep()).removed, 1);
  assert.ok(await missing(f.native));
});

test("a long transcript is recorded in bounded frames and still rebuilds exactly, one oversized line included", async (t) => {
  const f = await fixture(t);
  f.addResult(2, output("big"));
  const lines = Array.from({ length: 4000 }, (_, index) => line({ n: index, pad: "x".repeat(1200), content: index === 7 ? output("big") : "" }));
  const huge = line({ huge: "y".repeat(MAX_SKELETON_FRAME_BYTES + 1000) });
  await writeFile(f.native, lines.slice(0, 2000).join("") + huge + lines.slice(2000).join(""));
  const capture = recorded(await f.recorder.capture("ses_1"));
  assert.equal(capture.to, (await readFile(f.native)).length);
  const { frames } = decodeSkeletonRecords(await readFile(await f.skelFile()));
  assert.ok(frames.length >= 3, `frames: ${frames.length}`);
  assert.ok(frames.every((frame, index) => index === 0 || frame.from === frames[index - 1]!.to), "frames are contiguous");
  assert.ok((await f.rebuild())?.equals(await readFile(f.native)));
});

test("transcripts from before recording are backfilled once; private chats and recorded ones are skipped", async (t) => {
  const f = await fixture(t);
  await writeFile(f.native, line({ before: "recording" }));
  assert.deepEqual(await f.recorder.backfill(), { sessions: 1, recorded: 1, skipped: 0 });
  assert.ok((await f.rebuild())?.equals(await readFile(f.native)));
  assert.deepEqual(await f.recorder.backfill(), { sessions: 1, recorded: 0, skipped: 1 });
  f.setProjection({ ...base(), privateSession: true } as SessionProjection);
  assert.deepEqual(await f.recorder.backfill(), { sessions: 0, recorded: 0, skipped: 0 });
  f.setProjection(base());
  assert.deepEqual(await f.recorder.backfill({ shouldStop: () => true }), { sessions: 0, recorded: 0, skipped: 0 });
});

// Continuity: may a new process continue the native session?
const verifiedBinding = (backendSessionId = "abc12345-session") => ({
  runtimeBinding: { backendSessionId, authorityId: "auth", generation: 1, continuity: "verified", protocol: "legacy", location: { directory: "/w" } },
}) as Partial<SessionProjection>;
const push = (f: { events: SessionEvent[] }, seq: number, type: string, time = Date.now()) =>
  f.events.push({ id: `x${seq}`, sessionId: "ses_1", seq, time, type, data: {} } as SessionEvent);

/** A transcript Polyth recorded right after its turn 5 stopped. */
async function recordedTurn(t: test.TestContext, over: Partial<SessionProjection> = verifiedBinding(), stopTime = Date.now()) {
  const f = await fixture(t, over);
  f.addResult(3, output("first"));
  push(f, 2, "turn/started", stopTime);
  await writeFile(f.native, line({ type: "user", content: "hi" }) + line({ type: "tool_result", content: output("first") }));
  push(f, 5, "turn/stopped", stopTime);
  recorded(await f.recorder.capture("ses_1"));
  return f;
}

test("a transcript recorded after Polyth's last turn may continue in a new process, a waiting prompt included", async (t) => {
  const f = await recordedTurn(t);
  // What a real chat logs after a turn, an archive and a restore, and while
  // the next prompt is prepared (seen in a live run, 2026-12-09).
  const between = ["workspace/checkpoint", "session/metadata-changed", "session/title-generated", "session/archived", "session/restored",
    "reconciliation/started", "reconciliation/completed", "user/message", "context/memory-prepared", "context/people-prepared",
    "mutation/prepared", "mutation/claimed", "context/memory-delivery"];
  between.forEach((type, index) => push(f, 6 + index, type));
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  // A sweep then leaves it alone while the new process opens it.
  f.state.policy = polythOnly();
  assert.equal((await f.recorder.sweep()).skipped.recent, 1);
});

test("a removed transcript rebuilt from its skeleton continues too", async (t) => {
  const f = await recordedTurn(t);
  f.state.policy = polythOnly();
  assert.equal((await f.recorder.sweep()).removed, 1);
  assert.ok(await missing(f.native));
  assert.equal((await f.recorder.restore("ses_1")).outcome, "restored");
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
});

test("a chat with nothing to continue, or a runtime of another harness, has nothing to check", async (t) => {
  const f = await recordedTurn(t);
  assert.deepEqual(await f.recorder.continuity("ses_1", "codex"), { verified: true });
  f.setProjection({ id: "ses_1", projectId: "p", spaceId: "space-a", resolvedHarnessId: "claude" } as SessionProjection);
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
});

test("every failed condition keeps today's behaviour: a new native session from Polyth's history", async (t) => {
  const reason = async (f: Awaited<ReturnType<typeof recordedTurn>>) => {
    const verdict = await f.recorder.continuity("ses_1", "claude");
    assert.equal(verdict.verified, false);
    return verdict.verified ? "" : `${verdict.reason}${verdict.detail ? `:${verdict.detail}` : ""}`;
  };
  // Not recorded yet.
  const fresh = await fixture(t, verifiedBinding());
  await writeFile(fresh.native, line({ a: 1 }));
  assert.equal((await fresh.recorder.continuity("ses_1", "claude") as { reason: string }).reason, "no-skeleton");
  // A binding that never promised continuity.
  assert.equal(await reason(await recordedTurn(t, {})), "binding-generation-only");
  // Private.
  const hidden = await recordedTurn(t);
  hidden.setProjection({ id: "ses_1", projectId: "p", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session", privateSession: true, ...verifiedBinding() } as SessionProjection);
  assert.equal(await reason(hidden), "private");
  // Someone wrote to the file after Polyth recorded it (a terminal `--resume`).
  const appended = await recordedTurn(t, verifiedBinding(), Date.now() - TURN_FLUSH_GRACE_MS - 60_000);
  await appendFile(appended.native, line({ type: "user", content: "from a terminal" }));
  assert.equal(await reason(appended), "transcript-changed:size");
  // The same size, other bytes.
  const rewritten = await recordedTurn(t);
  const bytes = await readFile(rewritten.native);
  bytes[3] = bytes[3] === 0x41 ? 0x42 : 0x41;
  await writeFile(rewritten.native, bytes);
  assert.equal(await reason(rewritten), "transcript-changed:bytes");
  // A turn started after the recorded stop and never stopped (a crash).
  const cut = await recordedTurn(t);
  push(cut, 6, "user/message");
  push(cut, 7, "turn/started");
  assert.equal(await reason(cut), "history-changed:turn/started");
  // Polyth's history changed in a way the file lacks.
  for (const type of ["session/rewound", "session/compacted", "runtime/epoch-replaced", "harness/switch-requested", "mutation/uncertainty-recorded", "some/new-event"]) {
    const changed = await recordedTurn(t);
    push(changed, 6, type);
    assert.equal(await reason(changed), `history-changed:${type}`);
  }
  // The native session the binding names is not the one recorded.
  const other = await recordedTurn(t);
  other.setProjection({ id: "ses_1", projectId: "p", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session", runtimeLeg: { nativeSessionId: "zzz" }, ...verifiedBinding() } as unknown as SessionProjection);
  assert.equal(await reason(other), "leg-mismatch");
});

test("bytes recorded with no turn behind them are not vouched for, unless written right after the last stop", async (t) => {
  // Backfill records a transcript no Polyth turn produced.
  const backfilled = await fixture(t, verifiedBinding());
  await writeFile(backfilled.native, line({ before: "recording" }));
  assert.equal((await backfilled.recorder.backfill()).recorded, 1);
  assert.deepEqual(await backfilled.recorder.continuity("ses_1", "claude"), { verified: false, reason: "unattributed-bytes" });

  // A line flushed within the grace of the stop belongs to that turn, even
  // when only the sweep's capture reads it.
  const late = await recordedTurn(t);
  await appendFile(late.native, line({ type: "summary", late: true }));
  late.state.policy = polythOnly();
  assert.equal((await late.recorder.sweep()).removed, 1);
  assert.equal((await late.recorder.restore("ses_1")).outcome, "restored");
  assert.deepEqual(await late.recorder.continuity("ses_1", "claude"), { verified: true });

  // Written long after the stop: someone else's.
  const foreign = await recordedTurn(t, verifiedBinding(), Date.now() - TURN_FLUSH_GRACE_MS - 60_000);
  await appendFile(foreign.native, line({ type: "user", content: "from a terminal" }));
  foreign.state.policy = polythOnly();
  assert.equal((await foreign.recorder.sweep()).removed, 1);
  assert.equal((await foreign.recorder.restore("ses_1")).outcome, "restored");
  assert.deepEqual(await foreign.recorder.continuity("ses_1", "claude"), { verified: false, reason: "unattributed-bytes" });

  // The next turn's capture vouches for the file again.
  push(foreign, 9, "turn/started");
  await appendFile(foreign.native, line({ type: "assistant", content: "next" }));
  push(foreign, 10, "turn/stopped");
  recorded(await foreign.recorder.capture("ses_1"));
  assert.deepEqual(await foreign.recorder.continuity("ses_1", "claude"), { verified: true });
});

test("a turn that wrote nothing new still moves the recorded stop", async (t) => {
  const f = await recordedTurn(t);
  push(f, 6, "user/message");
  push(f, 7, "turn/started");
  push(f, 8, "turn/stopped");
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "unchanged" });
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
});

test("the bookkeeping a harness writes when its process ends may follow the recorded turn", async (t) => {
  const old = Date.now() - TURN_FLUSH_GRACE_MS - 60_000;
  // Left on disk: checked as it is.
  const present = await recordedTurn(t, verifiedBinding(), old);
  await appendFile(present.native, line({ type: "last-prompt", lastPrompt: "hi" }) + line({ type: "cost-state", cost: 1 }));
  assert.deepEqual(await present.recorder.continuity("ses_1", "claude"), { verified: true });
  await appendFile(present.native, line({ type: "user", content: "from a terminal" }));
  assert.deepEqual(await present.recorder.continuity("ses_1", "claude"), { verified: false, reason: "transcript-changed", detail: "size" });

  // A line flushed right after the stop (Polyth writing Pi's title) is that turn's.
  const flushed = await recordedTurn(t);
  await appendFile(flushed.native, line({ type: "session_info", name: "A title" }));
  assert.deepEqual(await flushed.recorder.continuity("ses_1", "claude"), { verified: true });

  // Removed by a sweep, whose capture reads that bookkeeping, then rebuilt.
  const swept = await recordedTurn(t, verifiedBinding(), old);
  await appendFile(swept.native, line({ type: "last-prompt", lastPrompt: "hi" }));
  swept.state.policy = polythOnly();
  assert.equal((await swept.recorder.sweep()).removed, 1);
  assert.equal((await swept.recorder.restore("ses_1")).outcome, "restored");
  assert.deepEqual(await swept.recorder.continuity("ses_1", "claude"), { verified: true });
});
