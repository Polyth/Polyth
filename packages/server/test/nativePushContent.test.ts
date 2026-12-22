import assert from "node:assert/strict";
import { createECDH, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createNativePushService, parseContentKey, relaySender, sealNativeContent, validNativeActions } from "../src/nativePush.ts";

// Receiver-side reference opener: steps 1-11 of docs/mobile/native-push-content.md,
// written independently of encryptWebPush (HMAC/ECDH/AES-GCM from node:crypto only).
const hmac = (key: Buffer, data: Buffer) => createHmac("sha256", key).update(data).digest();
function open(message: Buffer, uaPrivate: Buffer, uaPublic: Buffer, auth: Buffer): Buffer {
  const salt = message.subarray(0, 16);
  const rs = message.readUInt32BE(16);
  const idlen = message[20]!;
  assert.ok(rs >= 18);
  assert.equal(idlen, 65);
  const asPublic = message.subarray(21, 86);
  assert.equal(asPublic[0], 0x04);
  const record = message.subarray(86);
  assert.ok(record.length >= 17 && record.length <= rs);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const secret = ecdh.computeSecret(asPublic);
  const prkKey = hmac(auth, secret);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(record.subarray(record.length - 16));
  let padded = Buffer.concat([decipher.update(record.subarray(0, record.length - 16)), decipher.final()]);
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end--;
  assert.equal(padded[end - 1], 0x02);
  return padded.subarray(0, end - 1);
}
const b = (value: string) => Buffer.from(value, "base64url");

const newKey = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    priv: ecdh.getPrivateKey(), pub: ecdh.getPublicKey(), auth,
    key: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
  };
};

test("reference opener opens the RFC 8291 Appendix A message", () => {
  const plain = open(
    b("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"),
    b("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"),
    b("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
    b("BTBZMqHH6r4Tts7J_aSIgg"),
  );
  assert.equal(plain.toString(), "When I grow up, I want to be a watermelon");
});

test("host sealing opens to the exact {v,title,body}", () => {
  const device = newKey();
  const sealed = sealNativeContent(device.key, "Build finished", "All 12 checks passed — ünïcode ✓");
  assert.match(sealed, /^[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(open(b(sealed), device.priv, device.pub, device.auth).toString()), { v: 1, title: "Build finished", body: "All 12 checks passed — ünïcode ✓" });
});

test("a long body is shortened on a word boundary to fit 3072 characters, never dropped", () => {
  const device = newKey();
  const words = Array.from({ length: 4000 }, (_, i) => `word${i}`).join(" ");
  const sealed = sealNativeContent(device.key, "T", words);
  assert.ok(sealed.length <= 3072);
  const opened = JSON.parse(open(b(sealed), device.priv, device.pub, device.auth).toString()) as { body: string };
  assert.ok(opened.body.length > 1000);
  assert.ok(words.startsWith(opened.body));
  assert.match(opened.body, /word\d+$/, "ends on a whole word");
  assert.ok(words[opened.body.length] === " ");
  // No spaces at all still shortens rather than drops.
  const solid = sealNativeContent(device.key, "T", "x".repeat(5000));
  assert.ok(solid.length <= 3072);
  assert.ok((JSON.parse(open(b(solid), device.priv, device.pub, device.auth).toString()) as { body: string }).body.length > 1000);
});

test("parseContentKey validates strictly", () => {
  const { key } = newKey();
  assert.deepEqual(parseContentKey(key), key);
  assert.equal(parseContentKey(undefined), undefined);
  assert.equal(parseContentKey("x"), undefined);
  assert.equal(parseContentKey({ p256dh: key.p256dh }), undefined);
  assert.equal(parseContentKey({ ...key, auth: key.auth.slice(1) }), undefined, "auth too short");
  assert.equal(parseContentKey({ ...key, auth: `${key.auth}A` }), undefined, "auth too long");
  assert.equal(parseContentKey({ ...key, p256dh: key.p256dh.slice(1) }), undefined, "p256dh too short");
  assert.equal(parseContentKey({ ...key, p256dh: `${key.p256dh}A` }), undefined, "p256dh too long");
  assert.equal(parseContentKey({ ...key, p256dh: `${key.p256dh.slice(0, 86)}+` }), undefined, "not base64url");
  assert.equal(parseContentKey({ ...key, auth: `${key.auth.slice(0, 21)}=` }), undefined, "padding");
  const compressed = Buffer.from(b(key.p256dh)); compressed[0] = 0x02;
  assert.equal(parseContentKey({ ...key, p256dh: compressed.toString("base64url") }), undefined, "not 0x04");
  const offCurve = Buffer.from(b(key.p256dh)); offCurve[64] ^= 1; offCurve[63] ^= 1;
  assert.equal(parseContentKey({ ...key, p256dh: offCurve.toString("base64url") }), undefined, "not a P-256 point");
  assert.equal(parseContentKey({ ...key, p256dh: Buffer.alloc(65, 0).fill(4, 0, 1).toString("base64url") }), undefined, "zero point");
});

const alice = { userId: "usr_alice", spaceId: "sp_alice", deviceId: "dev_alice", deviceEndpointId: "end_alice" };
const subscriptionId = `sub_${"c".repeat(22)}`;
const authority = () => ({ hostEndpointId: async () => "host-endpoint", validate: async () => true });

/** The push service's view: the alert each `/v1/send` carried. */
function harness(persisted = join(mkdtempSync(join(tmpdir(), "polyth-native-content-")), "native-push.json")) {
  const delivered: Array<Record<string, unknown>> = [];
  const service = createNativePushService({
    file: persisted, authority,
    relay: relaySender("http://127.0.0.1:8787", async (_url, init) => {
      delivered.push((JSON.parse(String(init?.body)) as { alert: Record<string, unknown> }).alert);
      return new Response(JSON.stringify({ result: "success" }), { status: 200 });
    }),
  });
  return { service, delivered, persisted };
}
const register = (service: ReturnType<typeof harness>["service"], contentKey?: unknown) =>
  service.register({ ...alice, subscriptionId, providerToken: "ab".repeat(32), environment: "production", ...(contentKey !== undefined ? { contentKey } : {}) });
const sendInput = { userId: alice.userId, spaceId: alice.spaceId, notificationId: "n-1", kind: "completed" as const, transitionKey: "s:turn:idle", title: "Done", body: "It worked" };

test("registration rejects an invalid content key and stores nothing", async () => {
  const { service, delivered } = harness();
  const { key } = newKey();
  for (const bad of [{ ...key, auth: "short" }, { p256dh: "!".repeat(87), auth: key.auth }, "nope", 7, {}]) {
    await assert.rejects(register(service, bad), { code: "invalid-input" });
  }
  assert.equal((await service.send(sendInput)).sent, 0);
  assert.equal(delivered.length, 0);
});

test("send seals for an entry with a key and omits sealed without one", async () => {
  const device = newKey();
  const keyed = harness();
  await register(keyed.service, device.key);
  assert.equal((await keyed.service.send(sendInput)).sent, 1);
  const body = keyed.delivered[0]!;
  assert.deepEqual(Object.keys(body).sort(), ["kind", "notificationId", "sealed", "subscriptionId", "tag", "version"]);
  assert.deepEqual(JSON.parse(open(b(body.sealed as string), device.priv, device.pub, device.auth).toString()), { v: 1, title: "Done", body: "It worked" });

  const plain = harness();
  await register(plain.service);
  await plain.service.send(sendInput);
  assert.deepEqual(Object.keys(plain.delivered[0]!).sort(), ["kind", "notificationId", "subscriptionId", "tag", "version"]);
});

test("a key persists (0600, survives restart); a re-send of its subscription without one keeps it, a new subscription clears it", async () => {
  const device = newKey();
  const first = harness();
  await register(first.service, device.key);
  assert.equal(statSync(first.persisted).mode & 0o777, 0o600);
  const restarted = harness(first.persisted);
  await restarted.service.send(sendInput);
  assert.ok(typeof restarted.delivered[0]!.sealed === "string");
  // The foreground re-send of the same subscription (an app whose status
  // omits the key) must not wipe it: that left every phone on generic text.
  await register(restarted.service);
  await restarted.service.send(sendInput);
  assert.ok(typeof restarted.delivered[1]!.sealed === "string");
  assert.deepEqual(JSON.parse(open(b(restarted.delivered[1]!.sealed as string), device.priv, device.pub, device.auth).toString()), { v: 1, title: "Done", body: "It worked" });
  // A re-enable mints a new subscription id; without a key it gets none.
  await restarted.service.register({ ...alice, subscriptionId: `sub_${"B".repeat(22)}`, providerToken: "ab".repeat(32), environment: "production" });
  await restarted.service.send(sendInput);
  assert.equal("sealed" in restarted.delivered[2]!, false);
  assert.equal("contentKey" in (JSON.parse(readFileSync(first.persisted, "utf8")).subscriptions[0] as object), false);
});

test("old files without a content key, and files with a malformed one, still load", async () => {
  const first = harness();
  await register(first.service);
  const file = JSON.parse(readFileSync(first.persisted, "utf8"));
  file.subscriptions[0].contentKey = { p256dh: "bad", auth: "bad" };
  writeFileSync(first.persisted, JSON.stringify(file));
  const loaded = harness(first.persisted);
  assert.equal((await loaded.service.send(sendInput)).sent, 1);
  assert.equal("sealed" in loaded.delivered[0]!, false);
});

test("an oversized body is shortened, not dropped, in send", async () => {
  const device = newKey();
  const { service, delivered } = harness();
  await register(service, device.key);
  await service.send({ ...sendInput, body: "lorem ".repeat(2000) });
  const sealed = delivered[0]!.sealed as string;
  assert.ok(sealed.length <= 3072);
  assert.ok((JSON.parse(open(b(sealed), device.priv, device.pub, device.auth).toString()) as { body: string }).body.startsWith("lorem lorem"));
});

const buttons = [{ id: "done", title: "Done", mode: "background" }, { id: "open", title: "Open", mode: "open" }];
const openJson = (device: ReturnType<typeof newKey>, sealed: unknown) =>
  JSON.parse(open(b(sealed as string), device.priv, device.pub, device.auth).toString()) as Record<string, unknown>;

test("actions travel only inside the seal; the relay alert has no button text", async () => {
  const device = newKey();
  const { service, delivered } = harness();
  await register(service, device.key);
  await service.send({ ...sendInput, actions: buttons, actionsExpireAt: Date.now() + 60_000 });
  const alert = delivered[0]!;
  assert.deepEqual(Object.keys(alert).sort(), ["kind", "notificationId", "sealed", "subscriptionId", "tag", "version"]);
  assert.equal(JSON.stringify(alert).includes("background"), false);
  assert.deepEqual(openJson(device, alert.sealed), { v: 1, title: "Done", body: "It worked", actions: buttons });
});

test("unsealed subscriptions, acted and expired records carry no actions", async () => {
  const device = newKey();
  const plain = harness();
  await register(plain.service);
  await plain.service.send({ ...sendInput, actions: buttons });
  assert.equal(JSON.stringify(plain.delivered[0]).includes("background"), false);
  assert.equal(plain.delivered[0]!.sealed, undefined);
  for (const extra of [{ acted: { actionId: "done", at: 1 } }, { actionsExpireAt: Date.now() - 1 }]) {
    const { service, delivered } = harness();
    await register(service, device.key);
    await service.send({ ...sendInput, actions: buttons, ...extra });
    assert.equal(openJson(device, delivered[0]!.sealed).actions, undefined);
  }
});

test("invalid actions are dropped, valid text still seals", () => {
  const device = newKey();
  for (const bad of [
    [{ id: "Bad", title: "x", mode: "open" }], [{ id: "a", title: "", mode: "open" }], [{ id: "a", title: "x".repeat(25), mode: "open" }],
    [{ id: "a", title: "x", mode: "run" }], [{ id: "a", title: "x", mode: "open" }, { id: "a", title: "y", mode: "open" }],
    [buttons[0], buttons[1], { id: "c", title: "C", mode: "open" }], "nope", [],
  ]) {
    const sealed = sealNativeContent(device.key, "T", "B", validNativeActions(bad));
    assert.deepEqual(openJson(device, sealed), { v: 1, title: "T", body: "B" });
  }
  assert.deepEqual(validNativeActions([{ id: "a", title: " Так ", mode: "open" }]), [{ id: "a", title: "Так", mode: "open" }]);
});

test("the size fallback shortens the body first, then drops the actions", () => {
  const device = newKey();
  const words = Array.from({ length: 4000 }, (_, i) => `word${i}`).join(" ");
  const sealed = sealNativeContent(device.key, "T", words, buttons as never);
  assert.ok(sealed.length <= 3072);
  assert.deepEqual(openJson(device, sealed).actions, buttons, "body shortened, buttons kept");
  const huge = sealNativeContent(device.key, "T".repeat(4000), "body", buttons as never);
  assert.equal(JSON.stringify(openJson(device, huge)).includes("background"), false, "actions dropped when text alone is too big");
});

test("noticeTap travels inside the seal, is dropped when answered or expired, and goes last when cut", async () => {
  const device = newKey();
  const { service, delivered } = harness();
  await register(service, device.key);
  await service.send({ ...sendInput, noticeTap: "peek", actionsExpireAt: Date.now() + 60_000 });
  assert.deepEqual(openJson(device, delivered[0]!.sealed), { v: 1, title: "Done", body: "It worked", noticeTap: "peek" });
  for (const extra of [{ acted: { actionId: "done", at: 1 } }, { actionsExpireAt: Date.now() - 1 }]) {
    const one = harness();
    await register(one.service, device.key);
    await one.service.send({ ...sendInput, actions: buttons, noticeTap: "peek", ...extra });
    const opened = openJson(device, one.delivered[0]!.sealed);
    assert.equal(opened.actions, undefined);
    assert.equal(opened.noticeTap, undefined);
  }
  // Find a fixed title that fits with the tap alone but not with buttons too:
  // the buttons go, the tap stays.
  let kept: Record<string, unknown> | undefined;
  for (let length = 2100; length < 2300 && !kept; length++) {
    const sealed = sealNativeContent(device.key, "T".repeat(length), "body", buttons as never, "peek");
    if (sealed.length > 3072) continue;
    const opened = openJson(device, sealed);
    if (opened.actions === undefined && opened.noticeTap === "peek") kept = opened;
  }
  assert.ok(kept, "a title where buttons were dropped and the tap was kept");
  const huge = sealNativeContent(device.key, "T".repeat(4000), "body", buttons as never, "peek");
  assert.equal(openJson(device, huge).noticeTap, undefined, "the tap is dropped when even it cannot fit");
});
