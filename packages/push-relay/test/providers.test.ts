import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";

import {
  ApnsProvider, type ApnsRequest, type ApnsTransport, FcmProvider, type FcmRequest, type FcmTransport,
  FetchFcmTransport, ProviderTransportError, pushTtlSeconds, ServiceAccountAccessTokenProvider,
} from "../src/index.ts";
import type { ActivityInput, DeliveryInput, Destination, ProviderReply } from "../src/types.ts";

const message: DeliveryInput = { version: 1, subscriptionId: "sub_abcdefghijklmnopqrstuv", notificationId: "bbbeeeee-1111-4222-8333-444444444444", kind: "permission", tag: "tag_opaque" };
const iosDestination: Destination = { subscriptionId: message.subscriptionId, version: 1, platform: "ios", environment: "sandbox", providerToken: "a".repeat(64) };
const ios = iosDestination;
const android: Destination = { subscriptionId: message.subscriptionId, version: 1, platform: "android", providerToken: "fcm:opaque-token-abcdefghijklmnopqrstuvwxyz" };

class ApnsFake implements ApnsTransport {
  calls: ApnsRequest[] = [];
  replies: Array<ProviderReply | Error> = [];
  async send(request: ApnsRequest): Promise<ProviderReply> {
    this.calls.push(request);
    const next = this.replies.shift() ?? { status: 200 };
    if (next instanceof Error) throw next;
    return next;
  }
}

class FcmFake implements FcmTransport {
  calls: FcmRequest[] = [];
  reply: ProviderReply = { status: 200 };
  async send(request: FcmRequest): Promise<ProviderReply> { this.calls.push(request); return this.reply; }
}

test("APNs uses ES256 token auth, fixed sandbox origin, generic alert, permanent/auth/transient classes, and one GOAWAY retry", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const fake = new ApnsFake();
  let now = 1_700_000_000;
  const provider = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: fake, nowSeconds: () => now });
  assert.equal(await provider.deliver(ios, message), "success");
  const first = fake.calls[0]!;
  assert.equal(first.origin, "https://api.sandbox.push.apple.com");
  assert.equal(first.headers["apns-topic"], "com.polyth.app");
  assert.equal(first.headers["apns-priority"], "10");
  assert.match(first.headers.authorization!, /^bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.deepEqual(JSON.parse(first.body), {
    aps: { alert: { title: "Polyth", body: "A task needs permission" }, sound: "default" },
    version: 1,
    subscriptionId: message.subscriptionId,
    notificationId: message.notificationId,
    kind: "permission",
    tag: message.tag,
  });
  const token = first.headers.authorization;
  await provider.deliver(ios, message);
  assert.equal(fake.calls[1]!.headers.authorization, token, "token is cached before one hour");
  now += 56 * 60;
  await provider.deliver(ios, message);
  assert.notEqual(fake.calls[2]!.headers.authorization, token, "token rotates before one hour");
  fake.replies.push({ status: 400, reason: "BadDeviceToken" });
  assert.equal(await provider.deliver(ios, message), "permanent");
  fake.replies.push({ status: 401 });
  assert.equal(await provider.deliver(ios, message), "auth");
  fake.replies.push({ status: 500 });
  assert.equal(await provider.deliver(ios, message), "transient");
  fake.replies.push(new ProviderTransportError("goaway"), { status: 200 });
  const before = fake.calls.length;
  assert.equal(await provider.deliver(ios, message), "success");
  assert.equal(fake.calls.length - before, 2);
});

test("FCM uses HTTP v1 only, caches access tokens, selects stable channels, and classifies provider responses", async () => {
  let tokens = 0;
  const fake = new FcmFake();
  const provider = new FcmProvider({
    project: "polyth-project",
    accessTokenProvider: { async getAccessToken() { tokens++; return { accessToken: "access-token", expiresAt: Date.now() + 3_600_000 }; } },
    transport: fake,
  });
  assert.equal(await provider.deliver(android, message), "success");
  assert.match(fake.calls[0]!.url, /^https:\/\/fcm\.googleapis\.com\/v1\/projects\/polyth-project\/messages:send$/);
  const payload = JSON.parse(fake.calls[0]!.body).message;
  assert.deepEqual(payload.android, {
    ttl: "43200s",
    notification: { channel_id: "polyth_attention", tag: message.tag },
  });
  assert.deepEqual(payload.data, {
    version: "1",
    subscriptionId: message.subscriptionId,
    notificationId: message.notificationId,
    kind: "permission",
    tag: message.tag,
  });
  assert.equal(tokens, 1);
  fake.reply = { status: 404, reason: "UNREGISTERED" };
  assert.equal(await provider.deliver(android, message), "permanent");
  fake.reply = { status: 400, reason: "INVALID_ARGUMENT" };
  assert.equal(await provider.deliver(android, message), "permanent");
  fake.reply = { status: 401, reason: "UNAUTHENTICATED" };
  assert.equal(await provider.deliver(android, message), "auth");
  fake.reply = { status: 429, reason: "RESOURCE_EXHAUSTED" };
  assert.equal(await provider.deliver(android, message), "rate");
  fake.reply = { status: 503, reason: "UNAVAILABLE" };
  assert.equal(await provider.deliver(android, message), "transient");
  assert.equal(tokens, 1, "cached access token avoids repeated OAuth work");
});

test("people's mentions and messages are accepted, alert on the attention channel and live longer", async () => {
  const fcm = new FcmFake();
  const provider = new FcmProvider({
    project: "polyth-project",
    accessTokenProvider: { async getAccessToken() { return { accessToken: "access-token", expiresAt: Date.now() + 3_600_000 }; } },
    transport: fcm,
  });
  for (const [kind, body] of [["message", "New message"], ["mention", "Someone mentioned you"], ["reminder", "Reminder"]] as const) {
    assert.equal(await provider.deliver(android, { ...message, kind }), "success");
    const payload = JSON.parse(fcm.calls.at(-1)!.body).message;
    assert.deepEqual(payload.notification, { title: "Polyth", body });
    assert.deepEqual(payload.android, { ttl: "43200s", notification: { channel_id: "polyth_attention", tag: message.tag } });
  }
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const apns = new ApnsFake();
  const ios = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: apns, nowSeconds: () => 1_000 });
  assert.equal(await ios.deliver(iosDestination, { ...message, kind: "message" }), "success");
  assert.equal(apns.calls[0]!.headers["apns-expiration"], String(1_000 + 43_200));
  assert.deepEqual(JSON.parse(apns.calls[0]!.body).aps.alert, { title: "Polyth", body: "New message" });
});

test("FCM and OAuth retain an unconditional deadline when ingress supplies a live signal", async () => {
  const external = new AbortController();
  const hangingFetch = ((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  })) as typeof fetch;
  const fcmStarted = Date.now();
  await assert.rejects(
    new FetchFcmTransport(20, hangingFetch).send({ url: "https://fcm.googleapis.com/v1/projects/p/messages:send", bearer: "token", body: "{}", signal: external.signal }),
    (error: unknown) => error instanceof ProviderTransportError && error.code === "network",
  );
  assert.ok(Date.now() - fcmStarted < 500);

  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const oauth = new ServiceAccountAccessTokenProvider({
    serviceAccountJson: JSON.stringify({
      client_email: "relay@example.invalid",
      private_key: rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      token_uri: "https://oauth2.googleapis.com/token",
    }),
    fetchFn: hangingFetch,
    timeoutMs: 20,
  });
  const oauthStarted = Date.now();
  await assert.rejects(oauth.getAccessToken(external.signal));
  assert.ok(Date.now() - oauthStarted < 500);
  assert.equal(external.signal.aborted, false, "the independent deadline does not mutate the ingress signal");
});

const SEALED = "c2VhbGVkLWNvbnRlbnQ";

test("APNs adds mutable-content and a top-level sealed only when sealed is present", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const fake = new ApnsFake();
  const provider = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: fake, nowSeconds: () => 1_700_000_000 });
  await provider.deliver(ios, message);
  await provider.deliver(ios, { ...message, sealed: SEALED });
  assert.equal(fake.calls[0]!.body, JSON.stringify({
    aps: { alert: { title: "Polyth", body: "A task needs permission" }, sound: "default" },
    version: 1, subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag,
  }), "unsealed payload is byte-identical to the previous shape");
  assert.deepEqual(JSON.parse(fake.calls[1]!.body), {
    aps: { alert: { title: "Polyth", body: "A task needs permission" }, sound: "default", "mutable-content": 1 },
    version: 1, subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag, sealed: SEALED,
  });
  // Over the 4096-byte provider ceiling the delivery falls back to the generic payload.
  await provider.deliver(ios, { ...message, sealed: "A".repeat(4200) });
  assert.equal("sealed" in JSON.parse(fake.calls[2]!.body), false);
  assert.equal(fake.calls[2]!.body, fake.calls[0]!.body);
});

test("an alert lives as long as it is worth seeing: hours for what a person must act on", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const apns = new ApnsFake();
  const ios = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: apns, nowSeconds: () => 1_000 });
  const expected = { question: 43_200, permission: 43_200, failed: 43_200, mention: 43_200, message: 43_200, completed: 3_600, subagent: 300 } as const;
  for (const [kind, ttl] of Object.entries(expected) as Array<[keyof typeof expected, number]>) {
    assert.equal(pushTtlSeconds(kind), ttl);
    assert.equal(await ios.deliver(iosDestination, { ...message, kind }), "success");
    assert.equal(apns.calls.at(-1)!.headers["apns-expiration"], String(1_000 + ttl), kind);
  }
});

test("FCM sends data-only high-priority with sealed, and the unchanged notification message without", async () => {
  const fake = new FcmFake();
  const provider = new FcmProvider({ project: "proj", accessTokenProvider: { getAccessToken: async () => ({ accessToken: "access-token-abcdefgh", expiresAt: Date.now() + 3_600_000 }) }, transport: fake });
  await provider.deliver(android, message);
  await provider.deliver(android, { ...message, sealed: SEALED });
  assert.deepEqual(JSON.parse(fake.calls[0]!.body), { message: {
    token: android.providerToken,
    notification: { title: "Polyth", body: "A task needs permission" },
    data: { version: "1", subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag },
    android: { ttl: "43200s", notification: { channel_id: "polyth_attention", tag: message.tag } },
  } });
  const sealed = JSON.parse(fake.calls[1]!.body) as { message: Record<string, unknown> };
  assert.deepEqual(sealed.message, {
    token: android.providerToken,
    data: { version: "1", subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag, sealed: SEALED },
    android: { priority: "high", ttl: "43200s" },
  });
  await provider.deliver(android, { ...message, sealed: "A".repeat(4200) });
  assert.equal(fake.calls[2]!.body, fake.calls[0]!.body, "oversize falls back to the generic message");
});

const SOUND = "polyth-cue-0123456789abcdef0123.wav";

test("APNs names the sound in aps only, and keeps it when oversized sealed text is left out", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const fake = new ApnsFake();
  const provider = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: fake, nowSeconds: () => 1_700_000_000 });
  await provider.deliver(ios, { ...message, sound: SOUND });
  await provider.deliver(ios, { ...message, sound: SOUND, sealed: SEALED });
  await provider.deliver(ios, { ...message, sound: SOUND, sealed: "A".repeat(4200) });
  assert.deepEqual(JSON.parse(fake.calls[0]!.body), {
    aps: { alert: { title: "Polyth", body: "A task needs permission" }, sound: SOUND },
    version: 1, subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag,
  });
  assert.deepEqual(JSON.parse(fake.calls[1]!.body).aps, { alert: { title: "Polyth", body: "A task needs permission" }, sound: SOUND, "mutable-content": 1 });
  assert.equal(fake.calls[2]!.body, fake.calls[0]!.body);
});

test("FCM sends a named sound data-only, with or without sealed text", async () => {
  const fake = new FcmFake();
  const provider = new FcmProvider({ project: "proj", accessTokenProvider: { getAccessToken: async () => ({ accessToken: "access-token-abcdefgh", expiresAt: Date.now() + 3_600_000 }) }, transport: fake });
  await provider.deliver(android, { ...message, sound: SOUND });
  await provider.deliver(android, { ...message, sound: SOUND, sealed: SEALED });
  await provider.deliver(android, { ...message, sound: SOUND, sealed: "A".repeat(4200) });
  const data = { version: "1", subscriptionId: message.subscriptionId, notificationId: message.notificationId, kind: "permission", tag: message.tag, sound: SOUND };
  const dataOnly = { token: android.providerToken, data, android: { priority: "high", ttl: "43200s" } };
  assert.deepEqual(JSON.parse(fake.calls[0]!.body), { message: dataOnly });
  assert.deepEqual(JSON.parse(fake.calls[1]!.body), { message: { ...dataOnly, data: { ...data, sealed: SEALED } } });
  assert.equal(fake.calls[2]!.body, fake.calls[0]!.body, "oversize drops the sealed text, not the sound");
});

test("APNs sends a Live Activity as liveactivity on its own topic, by urgency, with reference-date times and no words", async () => {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const fake = new ApnsFake();
  const provider = new ApnsProvider({ teamId: "TEAM123", keyId: "KEY123", p8: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), topic: "com.polyth.app", transport: fake, nowSeconds: () => 1_700_000_000 });
  const activity: Destination = { ...ios, channel: "liveactivity" };
  const update: ActivityInput = {
    event: "update", state: "working", startedAt: 1_699_999_900, waiting: 1, working: 0, staleAt: 1_700_000_600, urgent: false,
  };
  assert.equal(await provider.deliverActivity(activity, update), "success");
  const request = fake.calls[0]!;
  assert.equal(request.path, `/3/device/${ios.providerToken}`);
  assert.equal(request.headers["apns-topic"], "com.polyth.app.push-type.liveactivity");
  assert.equal(request.headers["apns-push-type"], "liveactivity");
  assert.equal(request.headers["apns-priority"], "5", "a heartbeat stays outside the update budget");
  assert.equal(request.headers["apns-collapse-id"], undefined);
  assert.deepEqual(JSON.parse(request.body), {
    aps: {
      timestamp: 1_700_000_000,
      event: "update",
      "content-state": { state: "working", waiting: 1, working: 0, startedAt: 1_699_999_900 - 978_307_200 },
      "stale-date": 1_700_000_600,
    },
  });
  const { startedAt: _startedAt, ...unstarted } = update;
  await provider.deliverActivity(activity, { ...unstarted, event: "end", state: "done", dismissAt: 1_700_000_600, urgent: true });
  const end = fake.calls[1]!;
  assert.equal(end.headers["apns-priority"], "10");
  assert.equal(end.headers["apns-expiration"], String(1_700_000_000 + 3600));
  assert.deepEqual(JSON.parse(end.body).aps["content-state"], { state: "done", waiting: 1, working: 0 });
  assert.equal(JSON.parse(end.body).aps["dismissal-date"], 1_700_000_600);
  // An alert token never receives an activity.
  assert.equal(await provider.deliverActivity(ios, update), "config");
  assert.equal(fake.calls.length, 2);
});
