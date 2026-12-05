import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCapabilityContribution, JsonObject, ToolExecutionContext } from "@polyth/contracts";
import { SERVER_VOICE_NOTICES, type ServerPackageHost, type ServerVoiceNotices } from "@polyth/plugins";
import { SAY_LATE_LIMIT_MS, createSayScheduler, type SayClock, type SayJob } from "../src/sayScheduler.ts";
import { SAY_MAX_PENDING, createSayAgentTool, deliverSayJob, type SayToolDeps } from "../src/sayTool.ts";
import { isoWithOffset, parseAt, resolveDeliverAt } from "../src/sayTime.ts";
import { wavFromPcm } from "../src/saySpeech.ts";
import registerPackage from "../src/serverEntry.ts";

const ZONE = "Europe/Kyiv";
// 2026-11-30 12:00 in Kyiv (UTC+2).
const NOW = Date.parse("2026-11-30T10:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

test("inMinutes, HH:MM, wall clock and RFC 3339 resolve to an instant", () => {
  const due = (input: { inMinutes?: unknown; at?: unknown }) => resolveDeliverAt(input, ZONE, NOW);
  assert.deepEqual(due({}), { deliverAt: NOW, immediate: true });
  assert.deepEqual(due({ inMinutes: 10 }), { deliverAt: NOW + 10 * MINUTE, immediate: false });
  assert.equal(due({ inMinutes: 0.5 }).deliverAt, NOW + 30_000);
  assert.equal(due({ inMinutes: 10_080 }).deliverAt, NOW + 10_080 * MINUTE);
  assert.equal(due({ at: "18:30" }).deliverAt, Date.parse("2026-11-30T16:30:00Z"));
  // Already past, or exactly now: the next day.
  assert.equal(due({ at: "09:00" }).deliverAt, Date.parse("2026-12-01T07:00:00Z"));
  assert.equal(due({ at: "12:00" }).deliverAt, Date.parse("2026-12-01T10:00:00Z"));
  assert.equal(due({ at: "2026-12-02T08:15" }).deliverAt, Date.parse("2026-12-02T06:15:00Z"));
  assert.equal(due({ at: "2026-11-30T14:00:00+01:00" }).deliverAt, Date.parse("2026-11-30T13:00:00Z"));
  assert.equal(isoWithOffset(Date.parse("2026-11-30T16:30:00Z"), ZONE), "2026-11-30T18:30:00+02:00");
  assert.equal(isoWithOffset(NOW, "America/New_York"), "2026-11-30T05:00:00-05:00");
});

test("the next HH:MM is right across a daylight saving change", () => {
  // Kyiv leaves summer time on 2026-10-25; 23:30 the evening before is already past.
  const evening = Date.parse("2026-10-24T20:45:00Z");
  assert.equal(parseAt("23:30", ZONE, evening), Date.parse("2026-10-25T21:30:00Z"));
  assert.equal(parseAt("2026-10-25T05:00", ZONE, evening), Date.parse("2026-10-25T03:00:00Z"));
});

test("times outside the allowed range are refused", () => {
  for (const input of [
    { inMinutes: 0 }, { inMinutes: -1 }, { inMinutes: 10_081 }, { inMinutes: "soon" },
    { inMinutes: 5, at: "18:00" }, { at: "25:00" }, { at: "2026-11-31T10:00" }, { at: "tomorrow" },
    { at: "2026-11-30T11:00" }, { at: "2026-12-08T12:01" }, { at: 1800 },
  ]) {
    assert.throws(() => resolveDeliverAt(input, ZONE, NOW), { code: "invalid-input" }, JSON.stringify(input));
  }
});

function fakeClock(start = NOW) {
  let now = start;
  let seq = 0;
  const timers = new Map<number, { due: number; run: () => void }>();
  const sleeps: number[] = [];
  const clock: SayClock = {
    now: () => now,
    after(ms, run) {
      const id = ++seq;
      sleeps.push(ms);
      timers.set(id, { due: now + ms, run });
      return () => { timers.delete(id); };
    },
  };
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  /** Runs every timer due within `ms`, in order. */
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].sort((a, b) => a[1].due - b[1].due)[0];
      if (!next || next[1].due > end) break;
      timers.delete(next[0]);
      now = Math.max(now, next[1].due);
      next[1].run();
      await flush();
    }
    now = end;
    await flush();
  };
  return { clock, advance, sleeps, pending: () => timers.size, skip: (ms: number) => { now += ms; } };
}

const job = (patch: Partial<SayJob> = {}): SayJob => ({
  id: "one", spaceId: "spc_a", userId: "usr_ann", sessionId: "ses_1", projectId: "prj_1",
  text: "Wake up", title: "", deliverAt: NOW + 10 * MINUTE, createdAt: NOW, ...patch,
});

function rig(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "polyth-say-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const time = fakeClock();
  const delivered: Array<{ at: number; job: SayJob }> = [];
  const logs: string[] = [];
  let failures = 0;
  const file = (spaceId: string) => join(root, `${spaceId}.json`);
  const scheduler = () => createSayScheduler({
    file,
    spaceIds: async () => ["spc_a", "spc_b"],
    deliver: async (item) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("host busy");
      }
      delivered.push({ at: time.clock.now(), job: item });
    },
    clock: time.clock,
    log: (line) => logs.push(line),
  });
  return { time, delivered, logs, file, scheduler, failNext: (count: number) => { failures = count; } };
}

test("a reminder is delivered once, on time", async (t) => {
  const { time, delivered, scheduler } = rig(t);
  const first = scheduler();
  await first.start();
  first.add(job());
  await time.advance(10 * MINUTE - 1);
  assert.equal(delivered.length, 0);
  await time.advance(1);
  assert.deepEqual(delivered.map((entry) => entry.at), [NOW + 10 * MINUTE]);
  assert.deepEqual(first.list("spc_a", "usr_ann"), []);
  await time.advance(HOUR);
  assert.equal(delivered.length, 1);
  assert.equal(time.pending(), 0);
});

test("a delay past Node's timer limit is slept in chunks", async (t) => {
  const { time, delivered, scheduler } = rig(t);
  const first = scheduler();
  await first.start();
  const far = 30 * 24 * HOUR;
  first.add(job({ deliverAt: NOW + far }));
  assert.ok(time.sleeps.every((ms) => ms <= 2 ** 31 - 1));
  time.skip(far - MINUTE);
  await time.advance(MINUTE - 1);
  assert.equal(delivered.length, 0);
  await time.advance(2 * MINUTE);
  assert.equal(delivered.length, 1);
});

test("a restart re-arms stored reminders of every Space and stop disposes the timers", async (t) => {
  const { time, delivered, scheduler } = rig(t);
  const first = scheduler();
  await first.start();
  first.add(job());
  first.add(job({ id: "two", spaceId: "spc_b", deliverAt: NOW + 20 * MINUTE }));
  first.stop();
  assert.equal(time.pending(), 0);
  await time.advance(5 * MINUTE);
  const second = scheduler();
  await second.start();
  await second.start();
  assert.equal(time.pending(), 2);
  await time.advance(15 * MINUTE);
  assert.deepEqual(delivered.map((entry) => [entry.job.id, entry.job.spaceId, entry.at]), [
    ["one", "spc_a", NOW + 10 * MINUTE],
    ["two", "spc_b", NOW + 20 * MINUTE],
  ]);
});

test("after downtime a reminder up to 6 h late is delivered, a later one is dropped", async (t) => {
  const { time, delivered, logs, scheduler } = rig(t);
  const first = scheduler();
  // Stored while stopped: nothing is armed until the next start.
  first.add(job({ id: "late", deliverAt: NOW }));
  first.add(job({ id: "stale", deliverAt: NOW - 1 }));
  time.skip(SAY_LATE_LIMIT_MS);
  await first.start();
  await time.advance(0);
  assert.deepEqual(delivered.map((entry) => entry.job.id), ["late"]);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /dropped spoken reminder stale/);
  assert.deepEqual(first.list("spc_a", "usr_ann"), []);
});

test("a failed delivery stays pending and is retried", async (t) => {
  const { time, delivered, logs, scheduler, failNext } = rig(t);
  const first = scheduler();
  await first.start();
  failNext(2);
  first.add(job());
  await time.advance(10 * MINUTE);
  assert.equal(first.list("spc_a", "usr_ann").length, 1);
  await time.advance(2 * MINUTE);
  assert.equal(delivered.length, 1);
  assert.equal(logs.length, 1);
  assert.deepEqual(first.list("spc_a", "usr_ann"), []);
});

test("an unreadable document is never overwritten", async (t) => {
  const { file, logs, scheduler } = rig(t);
  writeFileSync(file("spc_a"), "{broken");
  const first = scheduler();
  await first.start();
  assert.equal(logs.length, 1);
  assert.throws(() => first.add(job()));
  assert.equal(readFileSync(file("spc_a"), "utf8"), "{broken");
  first.stop();
});

const ctx = (patch: Partial<ToolExecutionContext> = {}): ToolExecutionContext => ({
  sessionId: "ses_1", projectId: "prj_1", cwd: "/tmp", spaceId: "spc_a", actorUserId: "usr_ann", ...patch,
});

function toolRig(t: { after(fn: () => void): void }, patch: Partial<SayToolDeps> = {}) {
  const base = rig(t);
  const prepared: Array<{ account: unknown; bytes: number; expiresAt: number }> = [];
  const sent: Array<{ account: unknown; notice: Record<string, unknown> }> = [];
  const notices: ServerVoiceNotices = {
    prepare: (account, clip) => {
      prepared.push({ account, bytes: clip.wav.length, expiresAt: clip.expiresAt });
      return "clip.wav";
    },
    deliver: async (account, notice) => { sent.push({ account, notice }); },
  };
  const scheduler = createSayScheduler({
    file: base.file,
    spaceIds: async () => [],
    deliver: (item) => deliverSayJob(notices, item),
    clock: base.time.clock,
  });
  void scheduler.start();
  const tool = createSayAgentTool({
    scheduler,
    notices: () => notices,
    speak: async () => ({ wav: wavFromPcm({ pcm: Buffer.alloc(32), sampleRate: 16_000 }) }),
    sessionProject: async () => "prj_1",
    now: base.time.clock.now,
    defaultTimeZone: () => ZONE,
    ...patch,
  });
  const call = (input: JsonObject, context = ctx()) => tool.execute!(input, context);
  return { ...base, scheduler, prepared, sent, call, tool };
}

test("create speaks at once, stores the reminder and delivers it on time", async (t) => {
  const { call, prepared, sent, time, scheduler } = toolRig(t);
  const result = await call({ action: "create", text: "Сьогодні буде прекрасний день.", inMinutes: 10 });
  const account = { userId: "usr_ann", spaceId: "spc_a" };
  assert.deepEqual(prepared, [{ account, bytes: 76, expiresAt: NOW + 10 * MINUTE + 6 * HOUR }]);
  assert.equal(sent.length, 0);
  const { id } = result.metadata as { id: string };
  assert.deepEqual(result.metadata, {
    id, deliverAt: "2026-11-30T12:10:00+02:00", localTime: "2026-11-30 12:10 Europe/Kyiv",
    timeZone: ZONE, voice: "spoken", status: "scheduled",
  });
  assert.match(result.output, /Confirm the time \(2026-11-30 12:10 Europe\/Kyiv\) to the person/);
  assert.equal(scheduler.list("spc_a", "usr_ann").length, 1);
  await time.advance(10 * MINUTE);
  assert.deepEqual(sent, [{
    account,
    notice: {
      key: `say:${id}`, title: "Polyth", body: "Сьогодні буде прекрасний день.",
      sound: "clip.wav", sessionId: "ses_1", projectId: "prj_1",
    },
  }]);
});

test("without a time the notice goes out immediately and nothing stays pending", async (t) => {
  const { call, sent, prepared, scheduler } = toolRig(t);
  const result = await call({ action: "create", text: "Hello", title: "Note" });
  assert.equal((result.metadata as { status: string }).status, "sent");
  assert.equal(prepared.length, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.notice.title, "Note");
  assert.deepEqual(scheduler.list("spc_a", "usr_ann"), []);
});

test("a reminder without a voice is still scheduled, as text only", async (t) => {
  for (const patch of [
    { speak: async () => ({ reason: "speech synthesis timed out" }) },
    {
      notices: () => ({
        prepare: () => { throw Object.assign(new Error("too long"), { code: "invalid" }); },
        deliver: async () => {},
      }),
    },
  ] satisfies Array<Partial<SayToolDeps>>) {
    const { call, scheduler } = toolRig(t, patch);
    const result = await call({ action: "create", text: "Hello", inMinutes: 5 });
    const metadata = result.metadata as { voice: string; reason: string };
    assert.equal(metadata.voice, "text-only");
    assert.ok(metadata.reason);
    const [stored] = scheduler.list("spc_a", "usr_ann");
    assert.equal(stored!.sound, undefined);
    scheduler.cancel("spc_a", "usr_ann", stored!.id);
  }
});

test("list and cancel reach only the calling person's reminders set from this chat", async (t) => {
  const { call } = toolRig(t);
  const mine = await call({ action: "create", text: "Mine", inMinutes: 5 });
  const { id } = mine.metadata as { id: string };
  await call({ action: "create", text: "Bob's", inMinutes: 5 }, ctx({ actorUserId: "usr_bob" }));
  const listed = await call({ action: "list" });
  assert.match(listed.output, /Mine/);
  assert.doesNotMatch(listed.output, /Bob's/);
  // Another chat may be shared: a reminder set here stays out of it.
  const elsewhere = await call({ action: "list" }, ctx({ sessionId: "ses_2" }));
  assert.equal(elsewhere.metadata!.count, 0);
  assert.doesNotMatch(elsewhere.output, /Mine/);
  for (const foreign of [ctx({ actorUserId: "usr_bob" }), ctx({ spaceId: "spc_b" }), ctx({ sessionId: "ses_2" })]) {
    await assert.rejects(call({ action: "cancel", id }, foreign), { code: "not-found" });
  }
  assert.equal((await call({ action: "list" }, ctx({ spaceId: "spc_b" }))).metadata!.count, 0);
  await call({ action: "cancel", id });
  assert.equal((await call({ action: "list" })).metadata!.count, 0);
});

test("a call without a person, or from a foreign session, is refused", async (t) => {
  const { call, sent, prepared } = toolRig(t);
  for (const context of [ctx({ actorUserId: undefined }), ctx({ actorUserId: "system:polyth-runtime" })]) {
    for (const action of ["create", "list", "cancel"]) {
      await assert.rejects(call({ action, text: "Hello", id: "x" }, context), { code: "forbidden" });
    }
  }
  await assert.rejects(call({ action: "create", text: "Hello" }, ctx({ projectId: "prj_other" })), { code: "not-found" });
  assert.equal(sent.length + prepared.length, 0);
});

test("input limits, the pending cap and a stopped call are enforced", async (t) => {
  const { call, scheduler } = toolRig(t);
  const refused: JsonObject[] = [
    { action: "create", text: "" }, { action: "create", text: "x".repeat(301) },
    { action: "create", text: "ok", title: "t".repeat(61) }, { action: "create", text: "ok", timeZone: "Mars/Base" },
    { action: "create", text: "ok", lang: "not a tag" }, { action: "nope" },
  ];
  for (const input of refused) await assert.rejects(call(input), { code: "invalid-input" });
  const stopped = AbortSignal.abort();
  await assert.rejects(call({ action: "create", text: "ok", inMinutes: 1 }, ctx({ signal: stopped })));
  assert.equal(scheduler.list("spc_a", "usr_ann").length, 0);
  for (let i = 0; i < SAY_MAX_PENDING; i++) await call({ action: "create", text: "x".repeat(300), inMinutes: 5 });
  await assert.rejects(call({ action: "create", text: "one more", inMinutes: 5 }), { code: "conflict" });
});

test("the package registers polyth_say while enabled and stores reminders in the Space's directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "polyth-say-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const registered = new Map<string, AgentCapabilityContribution>();
  const sent: unknown[] = [];
  const voiceSettings = {
    get: () => ({
      stt: { baseUrl: "", model: "", apiKeyEnv: "", language: "en-US" },
      tts: { baseUrl: "", model: "", apiKeyEnv: "", voice: "" },
      dictation: { provider: "web-speech", localModel: "" },
    }),
    resolveKey: () => undefined,
    resolveDictationProviderKey: () => undefined,
  };
  const host = {
    pluginId: "dictation",
    storageDir: root,
    services: {
      require: () => voiceSettings,
      provide: () => {},
      get: (key: { id: string }) => {
        if (key.id === SERVER_VOICE_NOTICES.id) {
          return { prepare: () => "clip.wav", deliver: async (...args: unknown[]) => { sent.push(args); } };
        }
        return {
          register: (owner: string, contribution: AgentCapabilityContribution) => {
            const id = `${owner}/${(contribution.descriptor as { name: string }).name}`;
            registered.set(id, contribution);
            return { dispose: () => { registered.delete(id); } };
          },
        };
      },
    },
    projects: { list: async () => [{ id: "prj_1", spaceId: "spc_a" }] },
    systemSpaceContext: (spaceId: string) => ({ spaceId }),
    spaceStorage: (space: { spaceId: string }) => ({ packageDir: (id: string) => join(root, space.spaceId, id) }),
    forSpace: () => ({ sessions: { snapshot: async () => ({ projectId: "prj_1" }) } }),
  } as unknown as ServerPackageHost;

  const pkg = registerPackage(host);
  await pkg.onEnable!();
  const tool = registered.get("dictation/polyth_say")!;
  const result = await tool.execute!({ action: "create", text: "Hello", inMinutes: 30 }, ctx());
  // No voice is set up here, so the reminder is text only.
  assert.equal((result.metadata as { voice: string }).voice, "text-only");
  assert.equal(existsSync(join(root, "spc_a", "dictation", "spoken-reminders.json")), true);
  await tool.execute!({ action: "create", text: "Now" }, ctx());
  assert.equal(sent.length, 1);
  await pkg.onDisable!();
  assert.equal(registered.size, 0);
  await assert.rejects(tool.execute!({ action: "list" }, ctx()), { code: "unavailable" });
});
