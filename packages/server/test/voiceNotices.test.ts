// `server.voice-notices`: a one-off clip and a `reminder` notice for one
// person, over the real inbox, sound store, native push and /ws fan-out.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { REMOTE_CAPABILITY, type AuthPrincipal, type NotificationRecord, type SessionProjection, type SessionService } from "@polyth/contracts";
import type { DeliveryInput, Destination } from "@polyth/push-relay";
import { spaceStorageDir } from "@polyth/tenancy";
import { createDevicePresence } from "../src/devicePresence.ts";
import { createNativePushService, type PushSender, type SendResult } from "../src/nativePush.ts";
import { createNotificationStore, createRecipientDelivery, shownNotificationProjects, type NotificationAccount } from "../src/notifications.ts";
import { createNotificationSounds } from "../src/notificationSounds.ts";
import type { PushPayload } from "../src/push.ts";
import { notificationRoutes } from "../src/routes/notifications.ts";
import { createVoiceNotices } from "../src/voiceNotices.ts";
import { createWsGateway } from "../src/ws.ts";

const home = { id: "spc_home00000001", slug: "home" };
const alice = { userId: "usr_alice", spaceId: home.id };
const members = new Set(["usr_alice", "usr_bob"]);
const isMember = ({ userId, spaceId }: NotificationAccount) => spaceId === home.id && members.has(userId);

/** A short silent 16-bit mono clip; `fill` makes its bytes distinct. */
const wav = (fill = 0): Buffer => {
  const data = Buffer.alloc(3_200, fill);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(16_000, 24);
  head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
};

const row = (id: string, projectId: string, spaceId = home.id) => ({ id, projectId, spaceId }) as SessionProjection;
const chats = new Map([
  ["s-own", row("s-own", "p-open")],
  ["s-private", row("s-private", "p-open")],
  ["s-hidden", row("s-hidden", "p-hidden")],
  ["s-foreign", row("s-foreign", "p-open", "spc_work00000002")],
]);

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "polyth-voice-notices-"));
  const store = createNotificationStore({ file: join(dir, "notifications.json"), hasAccess: isMember });
  const sounds = createNotificationSounds({ dataDir: dir, spaceOf: (account) => isMember(account) ? home : undefined });
  const alerts: DeliveryInput[] = [];
  const sender: PushSender = {
    async deliver(_to: Destination, input: DeliveryInput): Promise<SendResult> { alerts.push(input); return "success"; },
    async deliverActivity(): Promise<SendResult> { return "success"; },
  };
  const nativePush = createNativePushService({
    file: join(dir, "native-push.json"), relay: sender, soundFor: sounds.soundFor,
    authority: () => ({ hostEndpointId: async () => "host", validate: async () => true }),
  });
  await nativePush.register({
    ...alice, deviceId: "dev_alice", deviceEndpointId: "end_alice",
    subscriptionId: `sub_${"a".repeat(22)}`, providerToken: "ab".repeat(32), environment: "production",
  });
  const webPush: Array<{ account: NotificationAccount; payload: PushPayload }> = [];
  const frames: Array<{ record: NotificationRecord; recipient: NotificationAccount }> = [];
  const changed: NotificationAccount[] = [];
  const delivery = createRecipientDelivery({
    store, nativePush, presence: createDevicePresence(),
    push: { send: (async (account: NotificationAccount, payload: PushPayload) => { webPush.push({ account, payload }); return { sent: 1, dropped: 0, failed: 0, droppedEndpoints: [] }; }) as never },
    broadcast: (record, recipient) => frames.push({ record, recipient }),
  });
  let sent: Promise<unknown> = Promise.resolve();
  const notices = createVoiceNotices({
    sounds,
    soundsChanged: (account) => changed.push(account),
    member: isMember,
    chat: async (id) => chats.get(id),
    mayRead: (_account, chat) => chat.id !== "s-private",
    projects: async () => new Set(["p-open"]),
    deliver: async (...args) => { const filed = await delivery.deliver(...args); sent = filed?.sent ?? sent; return filed; },
  });
  return {
    dir, store, sounds, notices, alerts, webPush, frames, changed,
    settled: () => sent,
    done: () => { delivery.close(); nativePush.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("preparing a clip keeps it for that person and asks their open apps to install it", async () => {
  const t = await rig();
  try {
    const sound = t.notices.prepare(alice, { wav: wav(), expiresAt: Date.now() + 60_000 });
    assert.deepEqual(t.changed, [alice]);
    assert.deepEqual(t.sounds.oneShots({ userId: alice.userId, storageDir: spaceStorageDir(t.dir, home) }).map((clip) => clip.sound), [sound]);
    assert.throws(() => t.notices.prepare(alice, { wav: wav(), expiresAt: 1 }), { code: "invalid" });
    assert.throws(() => t.notices.prepare({ userId: "usr_eve", spaceId: home.id }, { wav: wav(), expiresAt: Date.now() + 60_000 }), { code: "forbidden" });
    assert.deepEqual(t.changed, [alice], "a refused clip announces nothing");
  } finally { t.done(); }
});

test("a delivered reminder is an inbox row, a live frame and pushes carrying its own clip", async () => {
  const t = await rig();
  try {
    const sound = t.notices.prepare(alice, { wav: wav(1), expiresAt: Date.now() + 60_000 });
    await t.notices.deliver(alice, { key: "r1", title: "Reminder", body: "Stand up", sound, sessionId: "s-own" });
    await t.settled();
    const { items } = await t.store.list(alice);
    assert.equal(items.length, 1);
    const { id, ts: _ts, ...filed } = items[0]!;
    assert.deepEqual(filed, { key: "r1", kind: "reminder", sessionId: "s-own", projectId: "p-open", title: "Reminder", body: "Stand up", read: false, sound });
    assert.deepEqual(t.frames, [{ record: items[0], recipient: alice }]);
    assert.deepEqual(t.alerts.map((alert) => [alert.kind, alert.notificationId, alert.sound]), [["reminder", id, sound]]);
    assert.deepEqual(t.webPush.map((call) => [call.account, call.payload.kind, call.payload.tag]), [[alice, "reminder", "polyth-reminder-r1"]]);

    // The row keeps its clip across a restart.
    const restarted = createNotificationStore({ file: join(t.dir, "notifications.json"), hasAccess: isMember });
    assert.deepEqual((await restarted.list(alice)).items, items);
  } finally { t.done(); }
});

test("a reminder's clip beats the person's cue; without one the cue plays", async () => {
  const t = await rig();
  try {
    const cue = t.sounds.put({ userId: alice.userId, storageDir: spaceStorageDir(t.dir, home) }, "reminder", { text: "Reminder", wav: wav(2) });
    const own = t.notices.prepare(alice, { wav: wav(3), expiresAt: Date.now() + 60_000 });
    await t.notices.deliver(alice, { key: "a", title: "T", body: "B", sound: own });
    await t.settled();
    await t.notices.deliver(alice, { key: "b", title: "T", body: "B" });
    await t.settled();
    await t.notices.deliver(alice, { key: "c", title: "T", body: "B", sound: "../not-a-sound.wav" });
    await t.settled();
    assert.deepEqual(t.alerts.map((alert) => alert.sound), [own, cue.sound, cue.sound]);
    assert.deepEqual((await t.store.list(alice)).items.map((item) => item.sound), [own, undefined, undefined]);
  } finally { t.done(); }
});

test("a reminder names only a chat or project its person can open in that Space", async () => {
  const t = await rig();
  try {
    const cases: Array<[{ sessionId?: string; projectId?: string }, [string, string]]> = [
      [{}, ["", ""]],
      [{ sessionId: "s-own", projectId: "p-foreign" }, ["s-own", "p-open"]],
      [{ sessionId: "s-foreign", projectId: "p-foreign" }, ["", ""]],
      [{ sessionId: "s-foreign" }, ["", ""]],
      [{ sessionId: "s-private" }, ["", ""]],
      [{ sessionId: "s-hidden", projectId: "p-hidden" }, ["", ""]],
      [{ sessionId: "s-gone", projectId: "p-open" }, ["", "p-open"]],
      [{ projectId: "p-open" }, ["", "p-open"]],
    ];
    for (const [index, [from]] of cases.entries()) await t.notices.deliver(alice, { key: `k${index}`, title: "T", body: "B", ...from });
    const { items } = await t.store.list(alice);
    assert.deepEqual(items.map((item) => [item.sessionId, item.projectId]), cases.map(([, ids]) => ids));

    // The inbox shows every one of them, those from no chat included.
    let body: { items: NotificationRecord[]; unread: number } | undefined;
    await notificationRoutes(t.store, async () => shownNotificationProjects(["p-open"]))({
      path: "/api/notifications", method: "GET", space: alice, url: new URL("http://x/api/notifications"),
      json: (_status: number, value: typeof body) => { body = value; },
    } as never);
    assert.equal(body!.items.length, cases.length);
    assert.equal(body!.unread, cases.length);
  } finally { t.done(); }
});

test("a later reminder with the same key replaces the earlier one, and only that person's", async () => {
  const t = await rig();
  try {
    const bob = { userId: "usr_bob", spaceId: home.id };
    await t.notices.deliver(alice, { key: "daily", title: "T", body: "first" });
    await t.notices.deliver(bob, { key: "daily", title: "T", body: "bob" });
    await t.notices.deliver(alice, { key: "daily", title: "T", body: "second" });
    assert.deepEqual((await t.store.list(alice)).items.map((item) => item.body), ["second"]);
    assert.deepEqual((await t.store.list(bob)).items.map((item) => item.body), ["bob"]);
  } finally { t.done(); }
});

test("someone outside the Space gets nothing", async () => {
  const t = await rig();
  try {
    for (const outsider of [{ userId: "usr_eve", spaceId: home.id }, { userId: alice.userId, spaceId: "spc_work00000002" }]) {
      await t.notices.deliver(outsider, { key: "r", title: "T", body: "B", sessionId: "s-own" });
      assert.deepEqual((await t.store.list(outsider)).items, []);
    }
    assert.deepEqual([t.frames, t.alerts, t.webPush], [[], [], []]);
  } finally { t.done(); }
});

test("/ws tells only that person's pages in that Space about their sounds and chatless reminders", async () => {
  const accounts: Record<string, NotificationAccount> = {
    mine: alice,
    second: alice,
    otherSpace: { userId: alice.userId, spaceId: "spc_work00000002" },
    bob: { userId: "usr_bob", spaceId: home.id },
    restricted: alice,
  };
  const sessions = { list: async () => [], events: async () => [] } as unknown as SessionService;
  const spaces = {
    resolve: (principal: { deviceEndpointId: string }) => accounts[principal.deviceEndpointId]!,
    services: () => ({ sessions }),
    guard: { assertProject: () => { throw new Error("no such project"); } },
    cookieName: "polyth_space",
  };
  const server = createServer((_req, res) => { res.statusCode = 404; res.end(); });
  const gateway = createWsGateway(sessions, undefined, undefined, spaces as never);
  gateway.attach(server, {
    identity: (req) => {
      const endpoint = String(req.headers["x-endpoint"]);
      const grants = endpoint === "restricted" ? [REMOTE_CAPABILITY.coreSessionsRead] : [REMOTE_CAPABILITY.coreSessionsRead, REMOTE_CAPABILITY.coreNotificationsRead];
      return {
        authenticated: true,
        principal: { kind: "paired-device", deviceId: `dev-${endpoint}`, deviceEndpointId: endpoint, connectionId: `c-${endpoint}`, transport: "direct", grants, grantRevision: 1 } as AuthPrincipal,
      };
    },
  });
  server.listen(0);
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const open: WebSocket[] = [];
  try {
    const heard: Record<string, string[]> = {};
    for (const endpoint of Object.keys(accounts)) {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-endpoint": endpoint } });
      open.push(ws);
      heard[endpoint] = [];
      ws.on("message", (raw) => {
        const { type } = JSON.parse(String(raw)) as { type: string };
        if (type.startsWith("notification")) heard[endpoint]!.push(type);
      });
      await once(ws, "open");
    }
    gateway.notificationSoundsChanged(alice);
    gateway.notification!({ id: "n", key: "r", kind: "reminder", sessionId: "", projectId: "", title: "T", body: "B", ts: 1, read: false }, alice);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const both = ["notification-sounds/changed", "notification/added"];
    assert.deepEqual(heard, { mine: both, second: both, otherSpace: [], bob: [], restricted: [] });
  } finally {
    for (const ws of open) ws.close();
    gateway.close();
    server.close();
  }
});
