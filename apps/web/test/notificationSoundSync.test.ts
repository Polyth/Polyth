// Voice cues reach the phone: only missing clips are downloaded, the phone ends
// up with exactly the person's cues, and nothing happens without the app.
import assert from "node:assert/strict";
import test from "node:test";
import type { NotificationKind, NotificationSoundCue, NotificationSoundOneShot } from "../../../packages/contracts/src/index.ts";
import type { NativeNotificationSound } from "../../mobile/src/nativePush.ts";

const name = (digit: string) => `polyth-cue-${digit.repeat(20)}.wav`;
const cue = (kind: NotificationKind, sound: string): NotificationSoundCue => ({ kind, sound, text: kind, seconds: 1, updatedAt: 1 });
const wav = new TextEncoder().encode("RIFF0000WAVE").buffer as ArrayBuffer;

// A native shell whose PolythPush plugin and server are answered here.
const calls: Array<[method: string, options: { sounds?: NativeNotificationSound[] }]> = [];
const requests: string[] = [];
let appHasCues = false;
Object.assign(globalThis, {
  CapacitorCustomPlatform: { name: "android" },
  Capacitor: {
    PluginHeaders: [{ name: "PolythPush", methods: ["getSounds", "setSounds"].map((method) => ({ name: method, rtype: "promise" })) }],
    nativePromise: async (_plugin: string, method: string, options: { sounds?: NativeNotificationSound[] }) => {
      if (!appHasCues) throw Object.assign(new Error("not implemented"), { code: "UNIMPLEMENTED" });
      calls.push([method, options]);
      return method === "getSounds" ? { supported: true, sounds: [] } : { sounds: options.sounds?.map((sound) => sound.name) };
    },
  },
  fetch: async (path: string) => {
    requests.push(String(path));
    return String(path).includes("/audio/") ? new Response(wav) : Response.json({ cues: [cue("failed", name("a"))] });
  },
});

const { createNotificationSoundSync, syncNotificationSounds } = await import("../src/notificationSoundSync.ts");
const { setNativePushAuthoritativeProjection } = await import("../../mobile/src/nativePush.ts");
const { SyncClient, isSyncInbound } = await import("../src/sync.ts");

function rig(options: { cues?: NotificationSoundCue[]; oneShots?: NotificationSoundOneShot[]; installed?: string[]; supported?: boolean; enabled?: boolean } = {}) {
  const state = { cues: options.cues ?? [], installed: options.installed ?? [], reads: 0, downloads: [] as string[], writes: [] as NativeNotificationSound[][] };
  const deps: Parameters<typeof createNotificationSoundSync>[0] = {
    enabled: () => options.enabled ?? true,
    installed: async () => ({ supported: options.supported ?? true, sounds: state.installed }),
    install: async (sounds) => { state.writes.push(sounds); state.installed = sounds.map((sound) => sound.name); },
    cues: async () => { state.reads++; return { cues: state.cues, ...(options.oneShots ? { oneShots: options.oneShots } : {}) }; },
    audio: async (sound) => { state.downloads.push(sound); return wav; },
    label: (kind) => `label:${kind}`,
    oneShotLabel: () => "label:one-shot",
  };
  return { state, deps, sync: createNotificationSoundSync(deps) };
}

test("downloads only missing clips and lists every cue", async () => {
  const { state, sync } = rig({ cues: [cue("completed", name("a")), cue("question", name("b"))], installed: [name("a"), name("f")] });
  await sync();
  assert.deepEqual(state.downloads, [name("b")]);
  assert.deepEqual(state.writes, [[
    { name: name("a"), attention: false, label: "label:completed" },
    { name: name("b"), attention: true, label: "label:question", data: Buffer.from(wav).toString("base64") },
  ]]);
});

test("attention follows the kind; a clip shared by two kinds is listed once", async () => {
  const kinds: NotificationKind[] = ["completed", "failed", "question", "permission", "subagent", "mention", "message", "reminder"];
  const each = rig({ cues: kinds.map((kind, index) => cue(kind, name(String(index)))) });
  await each.sync();
  assert.deepEqual(each.state.writes[0]!.map((sound) => sound.attention), [false, true, true, true, false, true, true, true]);
  const shared = rig({ cues: [cue("completed", name("c")), cue("failed", name("c"))] });
  await shared.sync();
  assert.deepEqual(shared.state.downloads, [name("c")]);
  assert.deepEqual(shared.state.writes[0]!.map(({ attention, label }) => [attention, label]), [[true, "label:failed"]]);
});

test("one-off clips are downloaded and installed as one-shots after the cues", async () => {
  const oneShot = (sound: string, expiresAt = 10): NotificationSoundOneShot => ({ sound, seconds: 2, expiresAt });
  const { state, sync } = rig({
    cues: [cue("completed", name("a"))],
    // A clip that is also a cue stays a cue; a foreign name is ignored.
    oneShots: [oneShot(name("b")), oneShot(name("a")), oneShot("../other.wav")],
  });
  await sync();
  assert.deepEqual(state.downloads, [name("a"), name("b")]);
  const data = Buffer.from(wav).toString("base64");
  assert.deepEqual(state.writes, [[
    { name: name("a"), attention: false, label: "label:completed", data },
    { name: name("b"), attention: true, label: "label:one-shot", oneShot: true, data },
  ]]);
});

test("the phone's limit keeps the cues and the one-shots that expire first", async () => {
  const sound = (index: number) => `polyth-cue-${index.toString(16).padStart(20, "0")}.wav`;
  const oneShots = Array.from({ length: 70 }, (_, index) => ({ sound: sound(index), seconds: 1, expiresAt: 1000 - index }));
  const { state, sync } = rig({ cues: [cue("failed", name("a"))], oneShots });
  await sync();
  const listed = state.writes[0]!;
  assert.equal(listed.length, 64);
  assert.equal(listed[0]!.name, name("a"));
  assert.equal(listed[1]!.name, sound(69));
  assert.ok(!listed.some((entry) => entry.name === sound(6)));
});

test("a large clip is encoded whole", async () => {
  const bytes = new Uint8Array(200_001).map((_, index) => index % 251);
  const { state, deps } = rig({ cues: [cue("failed", name("a"))] });
  await createNotificationSoundSync({ ...deps, audio: async () => bytes.buffer })();
  assert.equal(state.writes[0]![0]!.data, Buffer.from(bytes).toString("base64"));
});

test("removes the phone's cues when the person has none", async () => {
  const { state, sync } = rig({ installed: [name("a")] });
  await sync();
  assert.deepEqual(state.writes, [[]]);
});

test("does nothing without the native methods or with push off", async () => {
  for (const options of [{ supported: false }, { enabled: false }]) {
    const { state, sync } = rig({ ...options, cues: [cue("failed", name("a"))] });
    await sync();
    assert.equal(state.reads, 0);
    assert.deepEqual(state.writes, []);
  }
});

test("a failed cue list leaves the phone alone; a failed clip does not stop the rest", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const offline = rig({ installed: [name("a")] });
  await createNotificationSoundSync({ ...offline.deps, cues: async () => { throw new Error("offline"); } })();
  assert.deepEqual(offline.state.writes, []);
  const partial = rig({ cues: [cue("failed", name("a")), cue("question", name("b"))] });
  await createNotificationSoundSync({
    ...partial.deps,
    audio: async (sound) => { if (sound === name("a")) throw new Error("gone"); return wav; },
  })();
  assert.deepEqual(partial.state.writes[0]!.map((sound) => [sound.name, sound.data !== undefined]), [[name("a"), false], [name("b"), true]]);
  assert.equal(warn.mock.callCount(), 2);
});

test("single-flight: calls during a run share one more run", async () => {
  const { state, deps } = rig();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let active = 0;
  let most = 0;
  const sync = createNotificationSoundSync({
    ...deps,
    cues: async () => {
      most = Math.max(most, ++active);
      state.reads++;
      if (state.reads === 1) await gate;
      active--;
      return { cues: [] };
    },
  });
  const all = [sync(), sync(), sync()];
  release();
  await Promise.all(all);
  assert.equal(state.reads, 2);
  assert.equal(most, 1);
  await sync();
  assert.equal(state.reads, 3, "a finished run does not block the next one");
});

test("the app's own wiring: an older app is a no-op, then cues are installed", async () => {
  setNativePushAuthoritativeProjection(true);
  await syncNotificationSounds();
  assert.deepEqual(requests, []);
  appHasCues = true;
  await syncNotificationSounds();
  assert.deepEqual(requests, ["/api/notification-sounds", `/api/notification-sounds/audio/${name("a")}`]);
  assert.deepEqual(calls.map(([method]) => method), ["getSounds", "setSounds"]);
  assert.deepEqual(calls[1]![1].sounds, [
    { name: name("a"), attention: true, label: "Polyth voice: Turn failed", data: Buffer.from(wav).toString("base64") },
  ]);
});

test("a `notification-sounds/changed` message on the socket syncs the phone", async () => {
  assert.ok(isSyncInbound({ type: "notification-sounds/changed" }));
  const socket = {
    readyState: 0,
    onopen: null as ((event: Event) => void) | null,
    onmessage: null as ((event: MessageEvent) => void) | null,
    onerror: null as ((event: Event) => void) | null,
    onclose: null as ((event: CloseEvent) => void) | null,
    send() {},
    close() {},
  };
  const client = new SyncClient({ webSocket: () => socket });
  client.connect("ws://polyth.test/ws");
  socket.readyState = 1;
  socket.onopen?.({} as Event);
  calls.length = 0;
  requests.length = 0;
  socket.onmessage?.({ data: JSON.stringify({ type: "notification-sounds/changed" }) } as MessageEvent);
  for (let tries = 0; calls.length < 2 && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 5));
  client.close();
  assert.equal(requests[0], "/api/notification-sounds");
  assert.deepEqual(calls.map(([method]) => method), ["getSounds", "setSounds"]);
});
