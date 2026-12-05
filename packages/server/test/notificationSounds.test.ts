import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NOTIFICATION_SOUND_NAME } from "@polyth/contracts";
import { PUSH_SOUND_NAME } from "@polyth/push-relay";
import { spaceStorageDir } from "@polyth/tenancy";
import { createNotificationSounds, notificationSoundRoutes, parseCueWav } from "../src/notificationSounds.ts";
import { CORE_REMOTE_ACCESS, findRemoteHttpRule } from "../src/remotePolicy.ts";

interface WavShape { format?: number; channels?: number; rate?: number; bits?: number; samples?: number; fill?: number }
const chunk = (id: string, body: Buffer, declared = body.length): Buffer => {
  const head = Buffer.alloc(8);
  head.write(id, 0, "latin1");
  head.writeUInt32LE(declared, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
};
const fmt = ({ format = 1, channels = 1, rate = 16_000, bits = 16 }: WavShape): Buffer => {
  const body = Buffer.alloc(16);
  body.writeUInt16LE(format, 0);
  body.writeUInt16LE(channels, 2);
  body.writeUInt32LE(rate, 4);
  body.writeUInt32LE(rate * channels * 2, 8);
  body.writeUInt16LE(channels * 2, 12);
  body.writeUInt16LE(bits, 14);
  return chunk("fmt ", body);
};
const riff = (...chunks: Buffer[]): Buffer => {
  const body = Buffer.concat([Buffer.from("WAVE"), ...chunks]);
  return Buffer.concat([chunk("RIFF", Buffer.alloc(0), body.length), body]);
};
const wav = (shape: WavShape = {}): Buffer => {
  const { channels = 1, samples = 1_600, fill = 0 } = shape;
  return riff(fmt(shape), chunk("data", Buffer.alloc(samples * channels * 2, fill)));
};
const soundName = (bytes: Buffer) => `polyth-cue-${createHash("sha256").update(bytes).digest("hex").slice(0, 20)}.wav`;

/** Calls the routes as one signed-in member of the home Space. */
const caller = ({ service, ctx }: Pick<ReturnType<typeof setup>, "service" | "ctx">, changed?: (account: unknown) => void) => {
  const routes = notificationSoundRoutes(service, changed);
  return async (userId: string, method: string, path: string, body: Record<string, unknown> = {}) => {
    const answer: { status?: number; body?: unknown; headers?: Record<string, string>; bytes?: Buffer } = {};
    const handled = await routes({
      method, path, space: ctx(userId), body: async () => body,
      json: (status: number, value: unknown) => { answer.status = status; answer.body = value; },
      res: {
        writeHead: (status: number, headers: Record<string, string>) => { answer.status = status; answer.headers = headers; },
        end: (bytes: Buffer) => { answer.bytes = bytes; },
      },
    } as never);
    return { handled, ...answer };
  };
};

const home = { id: "spc_home00000001", slug: "home" };
const work = { id: "spc_work00000002", slug: "work" };
const setup = ({ now = () => 1_000 }: { now?: () => number } = {}) => {
  const dataDir = mkdtempSync(join(tmpdir(), "polyth-cues-"));
  const members = new Set([`usr_alice ${home.id}`, `usr_alice ${work.id}`, `usr_bob ${home.id}`]);
  const service = createNotificationSounds({
    dataDir, now,
    spaceOf: ({ userId, spaceId }) => {
      if (!members.has(`${userId} ${spaceId}`)) throw new Error("not a member");
      return [home, work].find((space) => space.id === spaceId);
    },
  });
  const ctx = (userId: string, space = home) => ({ userId, spaceId: space.id, storageDir: spaceStorageDir(dataDir, space) });
  const personDir = (userId: string, space = home) =>
    join(spaceStorageDir(dataDir, space), "notification-sounds", createHash("sha256").update(userId).digest("hex").slice(0, 32));
  return { dataDir, service, ctx, personDir, members, done: () => rmSync(dataDir, { recursive: true, force: true }) };
};

test("the relay and the contract accept the same sound names", () => {
  assert.equal(PUSH_SOUND_NAME.source, NOTIFICATION_SOUND_NAME.source);
  assert.equal(PUSH_SOUND_NAME.flags, NOTIFICATION_SOUND_NAME.flags);
});

test("only 16-bit PCM WAV of a playable shape, length and size is a cue", () => {
  assert.deepEqual(parseCueWav(wav()), { seconds: 0.1 });
  assert.deepEqual(parseCueWav(wav({ channels: 2, rate: 48_000, samples: 48_000 })), { seconds: 1 });
  assert.deepEqual(parseCueWav(wav({ rate: 8_000, samples: 236_000 })), { seconds: 29.5 });
  // Other chunks, an odd one with its pad byte included, are skipped.
  assert.deepEqual(parseCueWav(riff(chunk("LIST", Buffer.alloc(3)), fmt({}), chunk("fact", Buffer.alloc(4)), chunk("data", Buffer.alloc(3_200)))), { seconds: 0.1 });

  const refused: Array<[string, Buffer]> = [
    ["empty", Buffer.alloc(0)],
    ["not RIFF", Buffer.concat([Buffer.from("OggS"), wav().subarray(4)])],
    ["not WAVE", Buffer.concat([wav().subarray(0, 8), Buffer.from("AVI "), wav().subarray(12)])],
    ["float", wav({ format: 3 })],
    ["extensible", wav({ format: 0xfffe })],
    ["no channel", riff(fmt({ channels: 0 }), chunk("data", Buffer.alloc(320)))],
    ["three channels", wav({ channels: 3 })],
    ["8 bit", wav({ bits: 8 })],
    ["24 bit", wav({ bits: 24 })],
    ["rate too low", wav({ rate: 7_999 })],
    ["rate too high", wav({ rate: 48_001 })],
    ["no samples", wav({ samples: 0 })],
    ["too long", wav({ rate: 8_000, samples: 236_001 })],
    ["too large", wav({ rate: 48_000, channels: 2, samples: 524_288 })],
    ["no fmt", riff(chunk("data", Buffer.alloc(320)))],
    ["no data", riff(fmt({}))],
    ["short fmt", riff(chunk("fmt ", Buffer.alloc(14)), chunk("data", Buffer.alloc(320)))],
    ["data past the end", riff(fmt({}), chunk("data", Buffer.alloc(320), 321))],
    ["truncated", wav().subarray(0, 100)],
  ];
  for (const [name, bytes] of refused) assert.throws(() => parseCueWav(bytes), { code: "invalid" }, name);
});

test("put, list and remove keep one clip per referenced sound", () => {
  const { service, ctx, personDir, done } = setup();
  try {
    const alice = ctx("usr_alice");
    const first = wav({ fill: 1 });
    const second = wav({ fill: 2 });
    assert.deepEqual(service.list(alice), []);
    assert.equal(service.soundFor(alice, "completed"), undefined);

    assert.deepEqual(service.put(alice, "completed", { text: "  Done  ", wav: first }),
      { kind: "completed", text: "Done", sound: soundName(first), seconds: 0.1, updatedAt: 1_000 });
    assert.match(soundName(first), NOTIFICATION_SOUND_NAME);
    assert.equal(service.soundFor(alice, "completed"), soundName(first), "a write drops the cached answer");
    service.put(alice, "failed", { text: "Failed", wav: first });
    assert.deepEqual(readdirSync(personDir("usr_alice")).sort(), ["cues.json", soundName(first)].sort());
    assert.deepEqual(service.list(alice).map((cue) => cue.kind), ["completed", "failed"]);
    assert.deepEqual(service.audio(alice, soundName(first)), first);

    // A clip another cue still names stays; leftovers of an interrupted write go.
    writeFileSync(join(personDir("usr_alice"), `${soundName(second)}.dead.tmp`), "x");
    writeFileSync(join(personDir("usr_alice"), "stray.wav"), "x");
    service.put(alice, "completed", { text: "All done", wav: second });
    assert.deepEqual(readdirSync(personDir("usr_alice")).sort(), ["cues.json", soundName(first), soundName(second)].sort());
    assert.equal(service.soundFor(alice, "completed"), soundName(second));

    service.remove(alice, "failed");
    assert.deepEqual(readdirSync(personDir("usr_alice")).sort(), ["cues.json", soundName(second)].sort());
    assert.equal(service.audio(alice, soundName(first)), undefined);
    assert.equal(service.soundFor(alice, "failed"), undefined);
    service.remove(alice, "failed");
    service.remove(alice, "completed");
    assert.deepEqual(readdirSync(personDir("usr_alice")), ["cues.json"]);
    assert.deepEqual(service.list(alice), []);

    for (const text of ["", "   ", "x".repeat(201)]) assert.throws(() => service.put(alice, "completed", { text, wav: first }), { code: "invalid" });
    assert.equal(service.put(alice, "completed", { text: "x".repeat(200), wav: first }).text.length, 200);
    assert.throws(() => service.put(alice, "completed", { text: "Done", wav: Buffer.from("nope") }), { code: "invalid" });
    assert.throws(() => service.put(alice, "../x" as never, { text: "Done", wav: first }), { code: "invalid" });

    writeFileSync(join(personDir("usr_alice"), "cues.json"), "{broken");
    assert.deepEqual(service.list(alice), [], "a corrupt index is empty");
  } finally { done(); }
});

test("a cue belongs to one person in one Space", () => {
  const { service, ctx, members, done } = setup();
  try {
    const bytes = wav();
    const alice = ctx("usr_alice");
    service.put(alice, "completed", { text: "Done", wav: bytes });
    for (const other of [ctx("usr_bob"), ctx("usr_alice", work)]) {
      assert.deepEqual(service.list(other), []);
      assert.equal(service.audio(other, soundName(bytes)), undefined);
      assert.equal(service.soundFor(other, "completed"), undefined);
      service.remove(other, "completed");
    }
    assert.equal(service.list(alice).length, 1, "another scope's delete touches nothing");
    assert.equal(service.soundFor(alice, "completed"), soundName(bytes));
    members.delete(`usr_alice ${home.id}`);
    assert.equal(service.soundFor(alice, "completed"), undefined, "no membership, no sound");
  } finally { done(); }
});

test("the routes serve only the caller's cues and refuse malformed input", async () => {
  const { service, ctx, done } = setup();
  try {
    const call = caller({ service, ctx });
    const bytes = wav();
    const audio = bytes.toString("base64");
    const cue = { kind: "question", text: "A question", sound: soundName(bytes), seconds: 0.1, updatedAt: 1_000 };

    const put = await call("usr_alice", "PUT", "/api/notification-sounds/question", { text: "A question", audio });
    assert.deepEqual([put.status, put.body], [200, { cue }]);
    assert.deepEqual((await call("usr_alice", "GET", "/api/notification-sounds")).body, { cues: [cue], uploads: [], oneShots: [] });
    assert.deepEqual((await call("usr_bob", "GET", "/api/notification-sounds")).body, { cues: [], uploads: [], oneShots: [] });

    const file = await call("usr_alice", "GET", `/api/notification-sounds/audio/${cue.sound}`);
    assert.equal(file.status, 200);
    assert.deepEqual(file.headers, { "content-type": "audio/wav", "content-length": String(bytes.length), "cache-control": "private, max-age=31536000, immutable" });
    assert.deepEqual(file.bytes, bytes);
    for (const [user, sound] of [["usr_bob", cue.sound], ["usr_alice", "cues.json"], ["usr_alice", "..%2Fcues.json"], ["usr_alice", soundName(wav({ fill: 9 }))]] as const) {
      const missing = await call(user, "GET", `/api/notification-sounds/audio/${sound}`);
      assert.deepEqual([missing.status, missing.body, missing.bytes], [404, { code: "not-found" }, undefined], `${user} ${sound}`);
    }

    // `invalid-input` is what the gateway answers with HTTP 400.
    const refused = [
      { audio },
      { text: 1, audio },
      { text: " ", audio },
      { text: "ok" },
      { text: "ok", audio: 1 },
      { text: "ok", audio: [audio] },
      { text: "ok", audio: "" },
      { text: "ok", audio: "not base64!!" },
      { text: "ok", audio: `data:audio/wav;base64,${audio}` },
      { text: "ok", audio: audio.slice(0, -1) },
      { text: "ok", audio: "A".repeat(3 * 1024 * 1024) },
      { text: "ok", audio: Buffer.from("not a wav").toString("base64") },
    ];
    for (const body of refused) {
      await assert.rejects(call("usr_alice", "PUT", "/api/notification-sounds/question", body), { code: "invalid-input" }, JSON.stringify(body).slice(0, 80));
    }
    for (const path of ["/api/notification-sounds/nonsense", "/api/notification-sounds/audio", "/api/notification-sounds/__proto__", "/api/notification-sounds/toString"]) {
      await assert.rejects(call("usr_alice", "PUT", path, { text: "ok", audio }), { code: "invalid-input" }, path);
      await assert.rejects(call("usr_alice", "DELETE", path), { code: "invalid-input" }, path);
    }
    assert.equal((await call("usr_alice", "GET", "/api/notification-sounds/question")).handled, false);
    assert.equal((await call("usr_alice", "GET", "/api/notification-soundsx")).handled, false);

    assert.deepEqual((await call("usr_bob", "DELETE", "/api/notification-sounds/question")).body, { ok: true });
    assert.equal(service.list(ctx("usr_alice")).length, 1);
    assert.deepEqual((await call("usr_alice", "DELETE", "/api/notification-sounds/question")).body, { ok: true });
    assert.deepEqual(service.list(ctx("usr_alice")), []);
  } finally { done(); }
});

test("uploads are listed newest first, served, deduplicated by bytes and removed with their file", () => {
  let clock = 0;
  const { service, ctx, personDir, done } = setup({ now: () => ++clock });
  try {
    const alice = ctx("usr_alice");
    const first = wav({ fill: 1 });
    const second = wav({ fill: 2 });
    assert.deepEqual(service.uploads(alice), []);
    assert.deepEqual(service.upload(alice, { label: "  Chime  ", wav: first }),
      { sound: soundName(first), label: "Chime", seconds: 0.1, createdAt: 1 });
    service.upload(alice, { label: "x".repeat(80), wav: second });
    assert.deepEqual(service.uploads(alice).map((upload) => upload.sound), [soundName(second), soundName(first)]);
    assert.deepEqual(service.audio(alice, soundName(first)), first);
    assert.equal(service.soundFor(alice, "completed"), undefined, "an upload is not a cue");
    assert.deepEqual(service.list(alice), []);

    assert.deepEqual(service.upload(alice, { label: "Bell", wav: first }),
      { sound: soundName(first), label: "Bell", seconds: 0.1, createdAt: 1 });
    assert.deepEqual(service.uploads(alice).map((upload) => upload.label), ["x".repeat(80), "Bell"]);

    for (const label of ["", "   ", "x".repeat(81)]) assert.throws(() => service.upload(alice, { label, wav: first }), { code: "invalid" });
    assert.throws(() => service.upload(alice, { label: "Bad", wav: Buffer.from("nope") }), { code: "invalid" });

    // Cue writes keep uploads, and a cue's removal keeps an uploaded clip.
    service.put(alice, "completed", { text: "Done", wav: first });
    service.remove(alice, "completed");
    assert.equal(service.uploads(alice).length, 2);
    assert.deepEqual(service.audio(alice, soundName(first)), first);

    // A cue that holds the same bytes keeps the file after the upload goes.
    service.put(alice, "completed", { text: "Done", wav: first });
    service.removeUpload(alice, soundName(first));
    service.removeUpload(alice, soundName(second));
    assert.deepEqual(service.uploads(alice), []);
    assert.deepEqual(readdirSync(personDir("usr_alice")).sort(), ["cues.json", soundName(first)].sort());
    assert.deepEqual(service.audio(alice, soundName(first)), first);
    assert.equal(service.audio(alice, soundName(second)), undefined);
    assert.equal(service.soundFor(alice, "completed"), soundName(first));
    for (const unknown of [soundName(second), "cues.json", "__proto__", "toString"]) service.removeUpload(alice, unknown);
    assert.equal(service.list(alice).length, 1);
  } finally { done(); }
});

test("one person keeps at most 24 uploads", () => {
  const { service, ctx, personDir, done } = setup();
  try {
    const alice = ctx("usr_alice");
    for (let fill = 1; fill <= 24; fill++) service.upload(alice, { label: `Sound ${fill}`, wav: wav({ fill }) });
    const extra = wav({ fill: 25 });
    assert.throws(() => service.upload(alice, { label: "One more", wav: extra }), { code: "invalid", message: /at most 24/ });
    assert.equal(service.uploads(alice).length, 24);
    assert.equal(readdirSync(personDir("usr_alice")).includes(soundName(extra)), false);
    assert.equal(service.upload(alice, { label: "Renamed", wav: wav({ fill: 24 }) }).label, "Renamed");
    service.upload(ctx("usr_bob"), { label: "Mine", wav: extra });
    service.removeUpload(alice, soundName(wav({ fill: 1 })));
    service.upload(alice, { label: "One more", wav: extra });
    assert.equal(service.uploads(alice).length, 24);
  } finally { done(); }
});

test("a cue may be an intro alone, and outlives the upload it started with", () => {
  const { service, ctx, done } = setup();
  try {
    const alice = ctx("usr_alice");
    const intro = wav({ fill: 1 });
    const mixed = wav({ fill: 2 });
    service.upload(alice, { label: "Intro", wav: intro });
    const cue = { kind: "completed", text: "", intro: soundName(intro), sound: soundName(mixed), seconds: 0.1, updatedAt: 1_000 };
    assert.deepEqual(service.put(alice, "completed", { text: "  ", intro: soundName(intro), wav: mixed }), cue);
    service.removeUpload(alice, soundName(intro));
    assert.deepEqual(service.list(alice), [cue]);
    assert.deepEqual(service.audio(alice, soundName(mixed)), mixed);
    assert.equal(service.audio(alice, soundName(intro)), undefined);

    // Neither a built-in intro nor an unknown upload needs to be stored here.
    assert.equal(service.put(alice, "failed", { text: "Failed", intro: "builtin:soft-bell", wav: mixed }).intro, "builtin:soft-bell");
    assert.equal(service.put(alice, "question", { text: "", intro: soundName(wav({ fill: 9 })), wav: mixed }).text, "");
    assert.equal("intro" in service.put(alice, "failed", { text: "Failed", wav: mixed }), false);

    assert.throws(() => service.put(alice, "completed", { text: "", wav: mixed }), { code: "invalid" });
    assert.throws(() => service.put(alice, "completed", { text: "x".repeat(201), intro: "builtin:bell", wav: mixed }), { code: "invalid" });
    for (const bad of ["", "bell", "builtin:", "builtin:Bell", `builtin:${"a".repeat(33)}`, "../cues.json", `${soundName(intro)} `]) {
      assert.throws(() => service.put(alice, "completed", { text: "Done", intro: bad, wav: mixed }), { code: "invalid" }, bad);
    }
    assert.deepEqual(service.list(alice)[0], cue, "a refused write changes nothing");
  } finally { done(); }
});

test("an index written before uploads still lists its cues", () => {
  const { service, ctx, personDir, done } = setup();
  try {
    const alice = ctx("usr_alice");
    const bytes = wav();
    service.put(alice, "completed", { text: "Done", wav: bytes });
    const cue = { text: "Done", sound: soundName(bytes), seconds: 0.1, bytes: bytes.length, updatedAt: 1_000 };
    writeFileSync(join(personDir("usr_alice"), "cues.json"), JSON.stringify({ version: 1, cues: { completed: cue } }));
    assert.deepEqual(service.list(alice).map((entry) => entry.text), ["Done"]);
    assert.deepEqual(service.uploads(alice), []);
    assert.deepEqual(service.audio(alice, soundName(bytes)), bytes);
    service.upload(alice, { label: "New", wav: wav({ fill: 1 }) });
    assert.equal(service.list(alice).length, 1);
  } finally { done(); }
});

test("a one-shot is listed, served and swept by its expiry, for one person in one Space", () => {
  let clock = 1_000;
  const { service, ctx, personDir, done } = setup({ now: () => clock });
  try {
    const alice = ctx("usr_alice");
    const account = { userId: "usr_alice", spaceId: home.id };
    const [first, second, shared] = [wav({ fill: 1 }), wav({ fill: 2 }), wav({ fill: 3 })];
    const files = () => readdirSync(personDir("usr_alice")).filter((name) => name.endsWith(".wav")).sort();

    assert.equal(service.prepareOneShot(account, { wav: first, expiresAt: 9_000 }), soundName(first));
    service.prepareOneShot(account, { wav: second, expiresAt: 5_000 });
    service.prepareOneShot(account, { wav: shared, expiresAt: 5_000 });
    // The same bytes keep the later time.
    service.prepareOneShot(account, { wav: second, expiresAt: 6_000 });
    service.prepareOneShot(account, { wav: second, expiresAt: 2_000 });
    // A cue made of the same bytes holds the file past the one-shot.
    service.put(alice, "completed", { text: "Done", wav: shared });
    assert.deepEqual(service.oneShots(alice), [
      { sound: soundName(shared), seconds: 0.1, expiresAt: 5_000 },
      { sound: soundName(second), seconds: 0.1, expiresAt: 6_000 },
      { sound: soundName(first), seconds: 0.1, expiresAt: 9_000 },
    ]);
    assert.deepEqual(service.audio(alice, soundName(first)), first);
    assert.equal(service.soundFor(account, "reminder"), undefined, "a one-shot is not a cue");

    for (const foreign of [ctx("usr_bob"), ctx("usr_alice", work)]) {
      assert.deepEqual(service.oneShots(foreign), []);
      assert.equal(service.audio(foreign, soundName(first)), undefined);
    }
    for (const outsider of [{ userId: "usr_bob", spaceId: work.id }, { userId: "usr_eve", spaceId: home.id }]) {
      assert.throws(() => service.prepareOneShot(outsider, { wav: first, expiresAt: 5_000 }), { code: "forbidden" });
    }

    clock = 6_000;
    assert.equal(service.audio(alice, soundName(second)), undefined);
    assert.deepEqual(service.oneShots(alice).map((clip) => clip.sound), [soundName(first)]);
    assert.deepEqual(files(), [soundName(first), soundName(shared)].sort());
    clock = 9_000;
    assert.deepEqual(service.oneShots(alice), []);
    assert.deepEqual(files(), [soundName(shared)]);
  } finally { done(); }
});

test("a one-shot must be playable and expire within 8 days; one person keeps at most 50", () => {
  let clock = 1_000;
  const { service, ctx, done } = setup({ now: () => clock });
  try {
    const account = { userId: "usr_alice", spaceId: home.id };
    const eightDays = 8 * 24 * 60 * 60 * 1_000;
    for (const expiresAt of [clock, clock - 1, clock + eightDays + 1, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(() => service.prepareOneShot(account, { wav: wav(), expiresAt }), { code: "invalid" }, String(expiresAt));
    }
    assert.throws(() => service.prepareOneShot(account, { wav: Buffer.from("nope"), expiresAt: 5_000 }), { code: "invalid" });
    service.prepareOneShot(account, { wav: wav(), expiresAt: clock + eightDays });
    for (let fill = 1; fill < 50; fill++) service.prepareOneShot(account, { wav: wav({ fill }), expiresAt: 5_000 });
    assert.throws(() => service.prepareOneShot(account, { wav: wav({ fill: 50 }), expiresAt: 5_000 }), { code: "invalid" });
    // One already waiting is not a new one, and another person has their own room.
    service.prepareOneShot(account, { wav: wav({ fill: 1 }), expiresAt: 7_000 });
    service.prepareOneShot({ userId: "usr_bob", spaceId: home.id }, { wav: wav({ fill: 50 }), expiresAt: 5_000 });
    clock = 5_000;
    service.prepareOneShot(account, { wav: wav({ fill: 50 }), expiresAt: 8_000 });
    assert.equal(service.oneShots(ctx("usr_alice")).length, 3);
  } finally { done(); }
});

test("the routes list and serve the caller's one-shots, and announce every write of theirs", async () => {
  const { service, ctx, done } = setup();
  try {
    const announced: unknown[] = [];
    const call = caller({ service, ctx }, (account) => announced.push(account));
    const bytes = wav({ fill: 4 });
    const sound = service.prepareOneShot({ userId: "usr_alice", spaceId: home.id }, { wav: bytes, expiresAt: 5_000 });
    assert.deepEqual((await call("usr_alice", "GET", "/api/notification-sounds")).body,
      { cues: [], uploads: [], oneShots: [{ sound, seconds: 0.1, expiresAt: 5_000 }] });
    assert.deepEqual((await call("usr_alice", "GET", `/api/notification-sounds/audio/${sound}`)).bytes, bytes);
    assert.equal((await call("usr_bob", "GET", `/api/notification-sounds/audio/${sound}`)).status, 404);
    assert.deepEqual(announced, [], "reading changes nothing");

    const audio = wav().toString("base64");
    await call("usr_alice", "PUT", "/api/notification-sounds/completed", { text: "Done", audio });
    await call("usr_alice", "DELETE", "/api/notification-sounds/completed");
    await call("usr_alice", "POST", "/api/notification-sounds/uploads", { label: "Chime", audio });
    await call("usr_alice", "DELETE", `/api/notification-sounds/uploads/${soundName(wav())}`);
    assert.deepEqual(announced, Array(4).fill({ userId: "usr_alice", spaceId: home.id }));
    await assert.rejects(call("usr_alice", "PUT", "/api/notification-sounds/completed", { text: "", audio }), { code: "invalid-input" });
    assert.equal(announced.length, 4, "a refused write announces nothing");
  } finally { done(); }
});

test("the upload and intro routes are scoped to the caller and refuse malformed input", async () => {
  const { service, ctx, done } = setup();
  try {
    const call = caller({ service, ctx });
    const bytes = wav();
    const audio = bytes.toString("base64");
    const upload = { sound: soundName(bytes), label: "Chime", seconds: 0.1, createdAt: 1_000 };
    const path = `/api/notification-sounds/uploads/${upload.sound}`;

    const posted = await call("usr_alice", "POST", "/api/notification-sounds/uploads", { label: " Chime ", audio });
    assert.deepEqual([posted.status, posted.body], [200, { upload }]);
    assert.deepEqual((await call("usr_alice", "GET", "/api/notification-sounds")).body, { cues: [], uploads: [upload], oneShots: [] });
    assert.deepEqual((await call("usr_alice", "GET", `/api/notification-sounds/audio/${upload.sound}`)).bytes, bytes);

    // Another member of the same Space sees, reads and deletes nothing of it.
    assert.deepEqual((await call("usr_bob", "GET", "/api/notification-sounds")).body, { cues: [], uploads: [], oneShots: [] });
    assert.equal((await call("usr_bob", "GET", `/api/notification-sounds/audio/${upload.sound}`)).status, 404);
    assert.deepEqual((await call("usr_bob", "DELETE", path)).body, { ok: true });
    assert.deepEqual(service.uploads(ctx("usr_alice")), [upload]);
    assert.deepEqual(service.audio(ctx("usr_alice"), upload.sound), bytes);
    assert.deepEqual(service.uploads(ctx("usr_alice", work)), []);

    for (const body of [
      { audio }, { label: 1, audio }, { label: " ", audio }, { label: "x".repeat(81), audio },
      { label: "ok" }, { label: "ok", audio: "not base64!!" }, { label: "ok", audio: "A".repeat(3 * 1024 * 1024) },
      { label: "ok", audio: Buffer.from("not a wav").toString("base64") },
    ]) {
      await assert.rejects(call("usr_alice", "POST", "/api/notification-sounds/uploads", body), { code: "invalid-input" }, JSON.stringify(body).slice(0, 80));
    }
    for (const method of ["PUT", "DELETE"]) {
      await assert.rejects(call("usr_alice", method, "/api/notification-sounds/uploads", { text: "ok", audio }), { code: "invalid-input" }, method);
    }
    assert.equal((await call("usr_alice", "POST", "/api/notification-sounds/completed", { label: "ok", audio })).handled, false);

    const intro = await call("usr_alice", "PUT", "/api/notification-sounds/completed", { text: "", intro: upload.sound, audio });
    assert.deepEqual(intro.body, { cue: { kind: "completed", text: "", intro: upload.sound, sound: upload.sound, seconds: 0.1, updatedAt: 1_000 } });
    for (const body of [
      { text: "", audio }, { text: "ok", intro: "nope", audio }, { text: "ok", intro: "", audio },
      { text: "ok", intro: 1, audio }, { text: "ok", intro: null, audio }, { intro: "builtin:bell", audio },
    ]) {
      await assert.rejects(call("usr_alice", "PUT", "/api/notification-sounds/completed", body), { code: "invalid-input" }, JSON.stringify(body).slice(0, 80));
    }

    assert.deepEqual((await call("usr_alice", "DELETE", path)).body, { ok: true });
    assert.deepEqual((await call("usr_alice", "DELETE", path)).body, { ok: true }, "an unknown upload is still ok");
    assert.deepEqual(service.uploads(ctx("usr_alice")), []);
    assert.equal(service.list(ctx("usr_alice")).length, 1);
  } finally { done(); }
});

test("a paired device may read and change its person's cues, and nothing else under that path", () => {
  const rule = (method: string, path: string) => findRemoteHttpRule([{ owner: "core", policy: CORE_REMOTE_ACCESS }], method, path)?.rule;
  for (const [method, path, mutation] of [
    ["GET", "/api/notification-sounds", false],
    ["GET", `/api/notification-sounds/audio/polyth-cue-${"a".repeat(20)}.wav`, false],
    ["PUT", "/api/notification-sounds/completed", true],
    ["DELETE", "/api/notification-sounds/completed", true],
    ["POST", "/api/notification-sounds/uploads", true],
    ["DELETE", `/api/notification-sounds/uploads/polyth-cue-${"a".repeat(20)}.wav`, true],
  ] as const) {
    assert.equal(rule(method, path)?.capability, "core.notifications.read", `${method} ${path}`);
    assert.equal(rule(method, path)?.mutation, mutation, `${method} ${path}`);
  }
  assert.equal(rule("POST", "/api/notification-sounds/completed"), undefined);
  assert.equal(rule("PUT", "/api/notification-sounds"), undefined);
  assert.equal(rule("POST", `/api/notification-sounds/uploads/polyth-cue-${"a".repeat(20)}.wav`), undefined);
  assert.equal(rule("GET", "/api/notification-sounds/uploads"), undefined);
});
