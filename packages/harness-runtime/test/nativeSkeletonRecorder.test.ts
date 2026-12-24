import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, rename, rm, stat, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { decodeSkeletonRecords, rebuildNativeFile, resolveSkeletonRef } from "../src/nativeSkeleton.ts";
import { createNativeSkeletonRecorder, DEFAULT_NATIVE_HISTORY_POLICY, MAX_SKELETON_FRAME_BYTES, TURN_FLUSH_GRACE_MS, openFilePaths, readNativeHistoryPolicy, type NativeHistoryPolicy, type NativeSkeletonCapture } from "../src/nativeSkeletonRecorder.ts";

const output = (label: string) => Array.from({ length: 30 }, (_, index) => `${label} line ${index} — Привіт "x"`).join("\n");
const line = (record: unknown) => `${JSON.stringify(record)}\n`;

async function fixture(t: test.TestContext, over: Partial<SessionProjection> = {}, options: Parameters<typeof createNativeSkeletonRecorder>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), "polyth-skeleton-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = join(root, "native", "abc12345-session.jsonl");
  await mkdir(join(root, "native"), { recursive: true });
  await writeFile(native, "");
  const events: SessionEvent[] = [];
  const projection = { id: "ses_1", projectId: "p", title: "t", createdAt: 0, updatedAt: 0, status: "idle", spaceId: "space-a", resolvedHarnessId: "claude", backendSessionId: "abc12345-session", ...over } as SessionProjection;
  let current: SessionProjection | undefined = projection;
  let pathError: Error | undefined;
  const state = { home: undefined as string | undefined, kept: false, live: false, owns: true, policy: { ...DEFAULT_NATIVE_HISTORY_POLICY } as NativeHistoryPolicy, clock: Date.now() + 2 * 60 * 60 * 1000, open: undefined as Set<string> | undefined };
  const recorder = createNativeSkeletonRecorder({
    projection: async () => current,
    events: async (_sessionId, types, afterSeq, limit) => events.filter((event) => types.includes(event.type) && event.seq > afterSeq).slice(0, limit),
    eventsAfter: async (_sessionId, afterSeq, limit) => events.filter((event) => event.seq > afterSeq).sort((a, b) => a.seq - b.seq).slice(0, limit),
    bookkeepingLine: (harnessId, text) => harnessId === "claude" && ["last-prompt", "cost-state"].includes((JSON.parse(text) as { type?: string }).type ?? ""),
    transcriptPath: async (harnessId, nativeSessionId, of) => {
      if (pathError) throw pathError;
      if (of.privateSession && (!state.kept || await missing(state.home ?? native))) return undefined;
      return harnessId === "claude" && nativeSessionId === "abc12345-session" ? native : undefined;
    },
    privatePath: () => state.home ?? native,
    storageDir: (spaceId) => join(root, "spaces", spaceId, "native-skeletons"),
    isLive: () => state.live,
    ownsNative: () => state.owns,
    openFiles: async () => state.open,
    spaceIds: async () => ["space-a"],
    allProjections: async () => current ? [current] : [],
    policy: async () => state.policy,
    now: () => state.clock,
    log: () => {},
  }, options);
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
  // Not understood: `auto`, and private files stay.
  for (const text of ["", "{", "null", "[]", '{"mode":"bth"}', '{"warmBytes":"20 GB"}', '{"mode":"auto","minIdleMs":"2 days"}']) {
    await writeFile(file, text);
    assert.deepEqual(await readNativeHistoryPolicy(file), { ...DEFAULT_NATIVE_HISTORY_POLICY, keepPrivate: true }, text);
  }
  await writeFile(file, "{}");
  assert.deepEqual(await readNativeHistoryPolicy(file), DEFAULT_NATIVE_HISTORY_POLICY);
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await readNativeHistoryPolicy(file), { ...DEFAULT_NATIVE_HISTORY_POLICY, keepPrivate: true }, "unreadable");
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
const push = (f: { events: SessionEvent[] }, seq: number, type: string, time = Date.now(), data: Record<string, unknown> = {}) =>
  f.events.push({ id: `x${seq}`, sessionId: "ses_1", seq, time, type, data } as SessionEvent);

/** A transcript Polyth recorded right after its turn 5 stopped. */
async function recordedTurn(t: test.TestContext, over: Partial<SessionProjection> = verifiedBinding(), stopTime = Date.now(), options: Parameters<typeof createNativeSkeletonRecorder>[1] = {}, kept = false) {
  const f = await fixture(t, over, options);
  f.state.kept = kept;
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

test("a scheduled run's marker and a terminal beside the chat leave the native session as it was", async (t) => {
  const f = await recordedTurn(t);
  ["schedule/run-started", "terminal/created", "terminal/closed"].forEach((type, index) => push(f, 6 + index, type));
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  // The run's own turn still counts once it starts, and so does the output of
  // a `!` command, a compaction or an uncertain operation.
  for (const type of ["turn/started", "tool/call", "session/compacted", "reconciliation/blocked"]) {
    const changed = await recordedTurn(t);
    push(changed, 6, "schedule/run-started");
    push(changed, 7, type);
    assert.deepEqual(await changed.recorder.continuity("ses_1", "claude"), { verified: false, reason: "history-changed", detail: type });
  }
});

test("a harness choice that stays on the same harness and account continues; any other or unclear one does not", async (t) => {
  const verdict = async (data: Record<string, unknown>) => {
    const f = await recordedTurn(t);
    push(f, 6, "harness/selection-changed", Date.now(), data);
    return f.recorder.continuity("ses_1", "claude");
  };
  const refused = { verified: false, reason: "history-changed", detail: "harness/selection-changed" };
  assert.deepEqual(await verdict({ selection: { mode: "pinned", harnessId: "claude" } }), { verified: true });
  // Auto and a Relay name no harness themselves; the event says what they resolved to.
  assert.deepEqual(await verdict({ selection: { mode: "auto" }, resolvedHarnessId: "claude" }), { verified: true });
  assert.deepEqual(await verdict({ selection: { mode: "pinned", harnessId: "relay" }, resolvedHarnessId: "claude" }), { verified: true });
  // Another harness, another account of the same one (its own harness id).
  assert.deepEqual(await verdict({ selection: { mode: "pinned", harnessId: "codex" } }), refused);
  assert.deepEqual(await verdict({ selection: { mode: "pinned", harnessId: "claude-work" } }), refused);
  assert.deepEqual(await verdict({ selection: { mode: "pinned", harnessId: "claude" }, resolvedHarnessId: "claude-work" }), refused);
  // An older event that does not say what Auto resolved to, or a damaged one.
  assert.deepEqual(await verdict({ selection: { mode: "auto" } }), refused);
  assert.deepEqual(await verdict({}), refused);
  assert.deepEqual(await verdict({ selection: null, resolvedHarnessId: 7 }), refused);
});

test("bytes later than the grace stay refused, and recording them without a new turn does not vouch for them", async (t) => {
  // Nothing in such a line says which process wrote it: Polyth's own, whose
  // background task finished, or a terminal that opened the same conversation.
  for (const tail of [
    line({ type: "queue-operation", operation: "enqueue", content: "task done" }),
    line({ type: "user", content: "from a terminal" }),
    line({ type: "assistant", content: "cut in the mid" }) + "{\"type\":\"assis",
  ]) {
    const f = await recordedTurn(t, verifiedBinding(), Date.now() - TURN_FLUSH_GRACE_MS - 60_000);
    await appendFile(f.native, tail);
    assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: false, reason: "transcript-changed", detail: "size" });
    recorded(await f.recorder.capture("ses_1"));
    assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: false, reason: "unattributed-bytes" });
  }
});

/** A rename that fails with `code` while `state.failures` lasts. */
const lockedRename = (code: string) => {
  const state = { failures: 0, calls: 0 };
  return {
    state,
    rename: async (from: string, to: string) => {
      state.calls += 1;
      if (state.failures > 0) {
        state.failures -= 1;
        throw Object.assign(new Error(code), { code });
      }
      await rename(from, to);
    },
  };
};

test("a scanner's short lock on the cursor file does not turn a passed check into a refusal", async (t) => {
  for (const code of ["EPERM", "EACCES", "EBUSY"]) {
    const lock = lockedRename(code);
    const f = await recordedTurn(t, verifiedBinding(), Date.now(), { rename: lock.rename });
    lock.state.failures = 2;
    assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true }, code);
  }
});

test("a lock that stays, or another failure, still refuses, leaves no temporary file and keeps the old cursor", async (t) => {
  for (const [code, bounded] of [["EPERM", true], ["ENOSPC", false]] as const) {
    const lock = lockedRename(code);
    const f = await recordedTurn(t, verifiedBinding(), Date.now(), { rename: lock.rename });
    const before = (await readdir(f.skeletonDir)).sort();
    lock.state.failures = Number.POSITIVE_INFINITY;
    lock.state.calls = 0;
    assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: false, reason: "failed", detail: code });
    assert.ok(bounded ? lock.state.calls > 1 && lock.state.calls < 20 : lock.state.calls === 1, `${code}: ${lock.state.calls} tries`);
    assert.deepEqual((await readdir(f.skeletonDir)).sort(), before);
    lock.state.failures = 0;
    assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  }
});

test("files a deletion left are dropped only for chats the store proves deleted", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "polyth-skeleton-drop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = (space: string, chat: string) => join(root, space, chat);
  const chats: Array<[string, string]> = [["space-a", "ses_deleted"], ["space-a", "ses_live"], ["space-a", "ses_archived"], ["space-a", "ses_no_row"], ["space-a", "ses_unreadable"], ["space-b", "ses_deleted"], ["space-broken", "ses_deleted"]];
  for (const [space, chat] of chats) {
    await mkdir(dir(space, chat), { recursive: true });
    await writeFile(join(dir(space, chat), "a.skel"), "x");
  }
  const base = {
    projection: async () => undefined, events: async () => [], transcriptPath: async () => undefined, log: () => {},
    storageDir: (space: string) => { if (space === "space-broken") throw new Error("space did not load"); return join(root, space); },
    spaceIds: async () => ["space-a", "space-b", "space-broken"],
  };
  const left = async () => (await Promise.all(chats.map(async ([space, chat]) => (await readdir(join(root, space))).includes(chat) ? `${space}/${chat}` : ""))).filter(Boolean);
  // A store that cannot prove anything, or cannot be read, removes nothing.
  assert.deepEqual(await createNativeSkeletonRecorder(base).dropDeleted(), { removed: 0, failed: 0 });
  assert.equal((await createNativeSkeletonRecorder({ ...base, wasDeleted: async () => { throw new Error("database is malformed"); } }).dropDeleted()).removed, 0);
  assert.equal((await left()).length, chats.length);
  // Recording may be off; what was deleted still goes, in every Space it was in.
  const report = await createNativeSkeletonRecorder({
    ...base,
    wasDeleted: async (id) => { if (id === "ses_unreadable") throw new Error("row is damaged"); return id === "ses_deleted"; },
  }, { enabled: () => false }).dropDeleted();
  assert.deepEqual(report, { removed: 2, failed: 1 });
  assert.deepEqual(await left(), ["space-a/ses_live", "space-a/ses_archived", "space-a/ses_no_row", "space-a/ses_unreadable", "space-broken/ses_deleted"]);
});

test("a private chat Polyth keeps the file of passes the same check as any other; without the file it is refused", async (t) => {
  const f = await fixture(t, { privateSession: true, ...verifiedBinding() });
  f.state.kept = true;
  const turn = async (seq: number, text: string) => {
    if (text) await appendFile(f.native, line({ type: "user", content: text }));
    f.events.push({ id: `s${seq}`, sessionId: "ses_1", seq, time: Date.now(), type: "turn/stopped", data: {} });
    return f.recorder.capture("ses_1");
  };
  recorded(await turn(3, "one"));
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  // Changed by someone else.
  const good = await readFile(f.native);
  await writeFile(f.native, line({ type: "user", content: "two" }));
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false);
  await writeFile(f.native, good);
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  // Gone, and not by Polyth's sweep: it stays gone, and the chat is retold.
  await rm(f.native);
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "skipped", reason: "private" });
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false);
  assert.equal(await missing(f.native), true);
});

test("a private chat's file that missed one turn is never continued, whatever later turns add", async (t) => {
  const f = await fixture(t, { privateSession: true, ...verifiedBinding() });
  f.state.kept = true;
  const stop = (seq: number) => f.events.push({ id: `s${seq}`, sessionId: "ses_1", seq, time: Date.now(), type: "turn/stopped", data: {} });
  await appendFile(f.native, line({ type: "user", content: "one" }));
  stop(3);
  recorded(await f.recorder.capture("ses_1"));
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  stop(5);
  assert.deepEqual(await f.recorder.capture("ses_1"), { outcome: "skipped", reason: "unchanged" });
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false, "the last turn is not in the file");
  await appendFile(f.native, line({ type: "user", content: "three" }));
  stop(7);
  recorded(await f.recorder.capture("ses_1"));
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false, "the second turn is still missing");
});

test("a proof a refused resume ended stays ended, whatever later turns add", async (t) => {
  const f = await recordedTurn(t, { privateSession: true, ...verifiedBinding() }, Date.now(), {}, true);
  await f.recorder.endProof("ses_1", "claude", "another-native-session");
  await f.recorder.endProof("ses_1", "codex", "abc12345-session");
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  await f.recorder.endProof("ses_1", "claude", "abc12345-session");
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false);
  await appendFile(f.native, line({ type: "user", content: "more" }));
  push(f, 7, "turn/stopped");
  recorded(await f.recorder.capture("ses_1"));
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false);
});

test("a private file that is empty, cut in a line or ends in a foreign line is not continued", async (t) => {
  const f = await recordedTurn(t, { privateSession: true, ...verifiedBinding() }, Date.now(), {}, true);
  const good = await readFile(f.native);
  const verdict = async (bytes: Buffer | string) => {
    await writeFile(f.native, bytes);
    return (await f.recorder.continuity("ses_1", "claude")).verified;
  };
  assert.equal(await verdict(good), true);
  assert.equal(await verdict(""), false, "empty");
  assert.equal(await verdict(good.subarray(0, good.length - 20)), false, "cut inside a recorded line");
  // Claude Code takes these two; both were written within the flush grace.
  assert.equal(await verdict(Buffer.concat([good, Buffer.from('{"type":"assist')])), false, "a new line was cut");
  assert.equal(await verdict(Buffer.concat([good, Buffer.from("not a record\n")])), false, "a foreign last line");
  assert.equal(await verdict(good), true, "the same bytes again");
});

test("a private chat's idle file follows the Space's policy, and a resume gets the identical file back", async (t) => {
  const f = await recordedTurn(t, { privateSession: true, ...verifiedBinding() }, Date.now(), {}, true);
  await appendFile(f.native, line({ type: "last-prompt" }));
  const original = await readFile(f.native);
  assert.equal((await f.recorder.sweep()).skipped["kept-warm"], 1, "inside the warm budget it stays in auto too");
  f.state.policy = polythOnly();
  // The guards of any chat: a process, an open file, a resume just allowed.
  f.state.live = true;
  assert.equal((await f.recorder.sweep()).skipped.live, 1);
  f.state.live = false;
  f.state.open = new Set([f.native]);
  assert.equal((await f.recorder.sweep()).skipped.live, 1);
  f.state.open = undefined;
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
  assert.equal((await f.recorder.sweep()).skipped.recent, 1);
  f.state.clock += 2 * 60 * 60 * 1000;
  assert.equal((await f.recorder.sweep()).removed, 1);
  assert.equal(await missing(f.native), true);
  assert.deepEqual(await f.recorder.restore("ses_1"), { outcome: "restored", bytes: original.length });
  assert.deepEqual(await readFile(f.native), original);
  if (process.platform !== "win32") assert.equal(((await stat(f.native)).mode & 0o777).toString(8), "600");
  assert.deepEqual(await f.recorder.continuity("ses_1", "claude"), { verified: true });
});

/** Idle current transcripts of equal size, `[id, private]`, oldest first. */
async function idleChats(t: test.TestContext, chats: ReadonlyArray<readonly [string, boolean]>) {
  const root = await mkdtemp(join(tmpdir(), "polyth-skeleton-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const native = (id: string) => join(root, `${id}-native.jsonl`);
  const projections = new Map(chats.map(([id, privateSession]) => [id, {
    ...base(), id, backendSessionId: `${id}-native`, ...verifiedBinding(`${id}-native`), ...(privateSession ? { privateSession: true } : {}),
  } as SessionProjection]));
  const state = { policy: { ...DEFAULT_NATIVE_HISTORY_POLICY } as NativeHistoryPolicy };
  const recorder = createNativeSkeletonRecorder({
    projection: async (id) => projections.get(id),
    events: async () => [],
    transcriptPath: async (_harnessId, _nativeId, of) => native(of.id),
    privatePath: (of) => native(of.id),
    storageDir: () => join(root, "skeletons"),
    isLive: () => false,
    ownsNative: () => true,
    spaceIds: async () => ["space-a"],
    policy: async () => state.policy,
    log: () => {},
  });
  let size = 0;
  for (const [index, [id]] of chats.entries()) {
    const text = line({ content: id.padEnd(40) });
    size = text.length;
    await writeFile(native(id), text);
    recorded(await recorder.capture(id));
    const written = new Date(Date.now() - (24 - index) * 60 * 60 * 1000);
    await utimes(native(id), written, written);
  }
  const left = async () => (await Promise.all(chats.map(async ([id]) => await missing(native(id)) ? "" : id))).filter(Boolean);
  return { recorder, state, size, left };
}

test("auto keeps private files up to the warm budget, newest first, and counts no ordinary transcript", async (t) => {
  const f = await idleChats(t, [["old_private", true], ["ordinary1", false], ["mid_private", true], ["new_private", true], ["ordinary2", false]]);
  const auto = (warmBytes: number): NativeHistoryPolicy => ({ ...DEFAULT_NATIVE_HISTORY_POLICY, warmBytes });
  f.state.policy = auto(3 * f.size);
  const inside = await f.recorder.sweep();
  assert.equal(inside.removed, 0, "three private files fit; the ordinary ones do not count");
  assert.deepEqual(inside.skipped, { "kept-warm": 3, reused: 2 });
  f.state.policy = { ...auto(0), mode: "both" };
  assert.equal((await f.recorder.sweep()).removed, 0);
  f.state.policy = { ...auto(0), keepPrivate: true };
  assert.equal((await f.recorder.sweep()).removed, 0, "a policy nobody could read removes nothing new");
  f.state.policy = auto(2 * f.size);
  assert.equal((await f.recorder.sweep()).removed, 1);
  assert.deepEqual(await f.left(), ["ordinary1", "mid_private", "new_private", "ordinary2"]);
  assert.equal((await f.recorder.restore("old_private")).outcome, "restored");
  f.state.policy = auto(0);
  assert.equal((await f.recorder.sweep()).skipped.recent, 1, "a file just rebuilt has its idle time first");
  assert.deepEqual(await f.left(), ["old_private", "ordinary1", "ordinary2"]);
});

test("an explicit polyth mode keeps one warm budget for private and ordinary files", async (t) => {
  const f = await idleChats(t, [["old_private", true], ["ordinary1", false], ["new_private", true], ["ordinary2", false]]);
  f.state.policy = polythOnly(2 * f.size);
  assert.equal((await f.recorder.sweep()).removed, 2);
  assert.deepEqual(await f.left(), ["new_private", "ordinary2"]);
});

test("a private file whose skeleton does not rebuild it exactly stays", async (t) => {
  const f = await recordedTurn(t, { privateSession: true, ...verifiedBinding() }, Date.now(), {}, true);
  const original = await readFile(f.native);
  f.state.policy = polythOnly();
  f.events.find((event) => event.id === "e3")!.data = { callId: "c3", tool: "bash", output: "edited since" };
  const report = await f.recorder.sweep();
  assert.equal(report.removed, 0);
  assert.equal(report.skipped.unverified, 1);
  assert.deepEqual(await readFile(f.native), original);
});

test("a removed private file comes back only where the chat keeps its files now", async (t) => {
  const f = await recordedTurn(t, { privateSession: true, ...verifiedBinding() }, Date.now(), {}, true);
  f.state.policy = polythOnly();
  assert.equal((await f.recorder.sweep()).removed, 1);
  f.state.home = join(f.root, "moved", "abc12345-session.jsonl");
  assert.equal((await f.recorder.restore("ses_1")).outcome, "unrecoverable");
  assert.equal(await missing(f.native), true);
  assert.equal((await f.recorder.continuity("ses_1", "claude")).verified, false);
});

test("a skeleton and its folder are for the server's account only", { skip: process.platform === "win32" }, async (t) => {
  const f = await recordedTurn(t);
  const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8);
  assert.equal(await mode(f.skeletonDir), "700");
  for (const name of await readdir(f.skeletonDir)) assert.equal(await mode(join(f.skeletonDir, name)), "600", name);
});
