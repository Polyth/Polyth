// Buttons on package notices: `ServerVoiceNotices.deliver({ actions })`,
// `onAction` and `POST /api/notifications/:id/actions/:actionId`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REMOTE_CAPABILITY, type AuthPrincipal, type NotificationRecord, type SessionProjection } from "@polyth/contracts";
import { createDevicePresence } from "../src/devicePresence.ts";
import { createNotificationStore, createRecipientDelivery, type NotificationAccount } from "../src/notifications.ts";
import type { PushPayload } from "../src/push.ts";
import type { RouteRequest } from "../src/http.ts";
import { notificationRoutes } from "../src/routes/notifications.ts";
import { createNoticeActionHandlers, createVoiceNotices, type NoticeActionHandler } from "../src/voiceNotices.ts";

const home = "spc_home00000001";
const work = "spc_work00000002";
const alice = { userId: "usr_alice", spaceId: home };
const aliceWork = { userId: "usr_alice", spaceId: work };
const bob = { userId: "usr_bob", spaceId: home };
const isMember = ({ userId, spaceId }: NotificationAccount) =>
  (spaceId === home && (userId === "usr_alice" || userId === "usr_bob")) || (spaceId === work && userId === "usr_alice");
const chats = new Map<string, SessionProjection>([
  ["s-own", { id: "s-own", projectId: "p-open", spaceId: home } as SessionProjection],
  ["s-hidden", { id: "s-hidden", projectId: "p-open", spaceId: home } as SessionProjection],
  ["s-foreign", { id: "s-foreign", projectId: "p-open", spaceId: work } as SessionProjection],
]);
const buttons = [
  { id: "done", title: "Done", mode: "background" as const },
  { id: "open", title: "Open it", mode: "open" as const },
];
const local: AuthPrincipal = { kind: "local-user" } as AuthPrincipal;
const paired = (grants: string[]): AuthPrincipal => ({ kind: "paired-device", deviceId: "dev_1", grants } as unknown as AuthPrincipal);

function rig(clock: { now: number } = { now: 1_000_000 }) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-notice-actions-"));
  const store = createNotificationStore({ file: join(dir, "notifications.json"), hasAccess: isMember, now: () => clock.now });
  const handlers = createNoticeActionHandlers({
    chat: async (id) => chats.get(id),
    mayRead: (_account, chat) => chat.id !== "s-hidden",
    projects: async () => new Set(["p-open"]),
  });
  const frames: Array<{ record: NotificationRecord; recipient: NotificationAccount }> = [];
  const pushes: PushPayload[] = [];
  const natives: Array<Record<string, unknown>> = [];
  const delivery = createRecipientDelivery({
    store, presence: createDevicePresence(),
    push: { send: (async (_account: NotificationAccount, payload: PushPayload) => { pushes.push(payload); return { sent: 1, dropped: 0, failed: 0, droppedEndpoints: [] }; }) as never },
    nativePush: { send: (async (input: Record<string, unknown>) => { natives.push(input); return { sent: 0 }; }) as never },
    broadcast: (record, recipient) => frames.push({ record, recipient }), now: () => clock.now,
  });
  const notices = createVoiceNotices({
    sounds: { prepareOneShot: () => "" as never }, soundsChanged: () => undefined,
    member: isMember, chat: async (id) => chats.get(id), mayRead: (_a, chat) => chat.id !== "s-hidden",
    projects: async () => new Set(["p-open"]), deliver: delivery.deliver, actions: handlers, now: () => clock.now,
    inbox: store, broadcast: (record, recipient) => frames.push({ record, recipient }),
  });
  const routes = notificationRoutes(store, undefined, {
    handlers, member: isMember, now: () => clock.now,
    broadcast: (record, recipient) => frames.push({ record, recipient }),
  });
  const press = async (account: NotificationAccount, id: string, actionId: string, principal: AuthPrincipal = local) => {
    let status = 0;
    let payload: Record<string, unknown> = {};
    const url = new URL(`http://x/api/notifications/${id}/actions/${actionId}`);
    const rc = {
      url, path: url.pathname, method: "POST", principal, space: account, body: async () => ({}),
      json: (code: number, body: Record<string, unknown>) => { status = code; payload = body; },
    } as unknown as RouteRequest;
    assert.equal(await routes(rc), true);
    return { status, payload };
  };
  const filed = async (account = alice) => (await store.list(account)).items.at(-1)!;
  return { dir, store, handlers, frames, pushes, natives, delivery: delivery.deliver, notices, press, filed, clock, done: () => { delivery.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const ok: NoticeActionHandler = async () => ({ status: "done", message: "Logged" });

test("deliver keeps valid buttons only when the namespace has a handler, and clamps expiry", async () => {
  const t = rig();
  try {
    await t.notices.deliver(alice, { key: "coach:a", title: "T", body: "B", actions: buttons });
    assert.equal((await t.filed()).actions, undefined, "no handler yet: no buttons");
    const off = t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { key: "coach:b", title: "T", body: "B", actions: buttons });
    let row = await t.filed();
    assert.deepEqual(row.actions, buttons);
    assert.equal(row.actionsExpireAt, t.clock.now + 24 * 3_600_000, "default 24 h");
    t.clock.now += 1;
    await t.notices.deliver(alice, { key: "coach:c", title: "T", body: "B", actions: buttons, expiresAt: t.clock.now + 5 });
    assert.equal((await t.filed()).actionsExpireAt, t.clock.now + 60_000, "min 60 s");
    t.clock.now += 1;
    await t.notices.deliver(alice, { key: "coach:d", title: "T", body: "B", actions: buttons, expiresAt: t.clock.now + 99 * 24 * 3_600_000 });
    assert.equal((await t.filed()).actionsExpireAt, t.clock.now + 7 * 24 * 3_600_000, "max 7 d");
    const bad: unknown[] = [
      [], [buttons[0], buttons[1], { id: "x", title: "X", mode: "open" }], [buttons[0], buttons[0]],
      [{ id: "Bad Id", title: "X", mode: "open" }], [{ id: "ok", title: "   ", mode: "open" }],
      [{ id: "ok", title: "x".repeat(25), mode: "open" }], [{ id: "ok", title: "X", mode: "later" }], "nope",
    ];
    for (const actions of bad) {
      t.clock.now += 1;
      await t.notices.deliver(alice, { key: "coach:e", title: "T", body: "B", actions: actions as never });
      row = await t.filed();
      assert.equal(row.actions, undefined, JSON.stringify(actions));
      assert.equal(row.title, "T", "the notice itself still goes out");
    }
    off();
    t.clock.now += 1;
    await t.notices.deliver(alice, { key: "coach:f", title: "T", body: "B", actions: buttons });
    assert.equal((await t.filed()).actions, undefined, "a removed handler leaves no buttons");
  } finally { t.done(); }
});

test("onAction validates the namespace, allows one handler and its disposer is its own", () => {
  const t = rig();
  try {
    for (const bad of ["", "Coach", "-x", "a:b", "x".repeat(65)]) assert.throws(() => t.notices.onAction(bad, ok), { code: "invalid-input" });
    const first = t.notices.onAction("coach", ok);
    assert.throws(() => t.notices.onAction("coach", ok), { code: "invalid-input" });
    first();
    const second = t.notices.onAction("coach", async () => ({ status: "done" }));
    first();
    assert.equal(t.handlers.has("coach:k"), true, "a stale disposer removes nothing of the new registration");
    second();
    assert.equal(t.handlers.has("coach:k"), false);
  } finally { t.done(); }
});

test("the push payload names the row and carries unexpired buttons", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { key: "coach:p", title: "T", body: "B", actions: buttons });
    const row = await t.filed();
    assert.equal(t.pushes[0]!.notificationId, row.id);
    assert.deepEqual(t.pushes[0]!.actions, buttons);
    await t.notices.deliver(alice, { key: "plain", title: "T", body: "B" });
    assert.equal(t.pushes[1]!.notificationId, (await t.filed()).id);
    assert.equal(t.pushes[1]!.actions, undefined);
  } finally { t.done(); }
});

test("the native push leg receives the record's buttons and expiry; an acted record passes `acted`", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { key: "coach:n", title: "T", body: "B", actions: buttons });
    const row = await t.filed();
    assert.deepEqual(t.natives[0]!.actions, buttons);
    assert.equal(t.natives[0]!.actionsExpireAt, row.actionsExpireAt);
    assert.equal(t.natives[0]!.notificationId, row.id);
    assert.equal("acted" in t.natives[0]!, false);
    await t.notices.deliver(alice, { key: "plain-n", title: "T", body: "B" });
    assert.equal("actions" in t.natives[1]!, false);
    const acted = { actionId: "open", at: t.clock.now };
    await t.delivery(alice, { kind: "completed", sessionId: "s-open", projectId: "p-open", key: "k-acted", title: "T", body: "B" } as never,
      { actions: buttons, actionsExpireAt: t.clock.now + 60_000, acted } as never);
    assert.deepEqual(t.natives[2]!.acted, acted);
  } finally { t.done(); }
});

test("buttons survive a restart; an old row without them loads unchanged", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { key: "coach:r", title: "T", body: "B", actions: buttons });
    await t.press(alice, (await t.filed()).id, "done");
    const again = createNotificationStore({ file: join(t.dir, "notifications.json"), hasAccess: isMember });
    const [row] = (await again.list(alice)).items;
    assert.deepEqual(row!.actions, buttons);
    assert.equal(row!.acted?.actionId, "done");
    assert.equal(row!.read, true);
  } finally { t.done(); }
});

test("pressing: done stamps, reads, broadcasts and answers the second press without dispatching", async () => {
  const t = rig();
  try {
    let calls = 0;
    t.notices.onAction("coach", async (input) => {
      calls++;
      assert.deepEqual(input.account, alice);
      assert.equal(input.actionId, "done");
      return { status: "done", message: "Logged", open: { projectId: "p-open", sessionId: "s-own", intent: "practice:1" } };
    });
    await t.notices.deliver(alice, { key: "coach:d1", title: "T", body: "B", projectId: "p-open", actions: buttons });
    const id = (await t.filed()).id;
    t.frames.length = 0;
    const first = await t.press(alice, id, "done");
    assert.deepEqual(first, { status: 200, payload: { status: "done", actionId: "done", message: "Logged", open: { projectId: "p-open", sessionId: "s-own", packageId: "coach", intent: "practice:1" } } });
    const row = await t.filed();
    assert.deepEqual([row.read, row.acted?.actionId, row.acted?.message], [true, "done", "Logged"]);
    assert.deepEqual(t.frames.map((f) => [f.record.id, f.record.acted?.actionId, f.recipient]), [[id, "done", alice]]);
    const second = await t.press(alice, id, "open");
    assert.deepEqual(second, { status: 200, payload: { status: "answered", actionId: "done", message: "Logged" } });
    assert.equal(calls, 1);
  } finally { t.done(); }
});

test("a foreign project, an unreadable chat and an oversized intent are dropped from `open`", async () => {
  const t = rig();
  try {
    const answers: Array<Awaited<ReturnType<NoticeActionHandler>>["open"]> = [
      { projectId: "p-foreign", sessionId: "s-own", intent: "x" },
      { projectId: "p-open", sessionId: "s-hidden", intent: "x".repeat(201) },
      { projectId: "p-open", sessionId: "s-foreign" },
    ];
    let n = 0;
    t.notices.onAction("coach", async () => ({ status: "stale", open: answers[n++] }));
    const seen: unknown[] = [];
    for (let i = 0; i < answers.length; i++) {
      t.clock.now += 1;
      await t.notices.deliver(alice, { key: `coach:o${i}`, title: "T", body: "B", actions: buttons });
      seen.push((await t.press(alice, (await t.filed()).id, "open")).payload.open);
    }
    assert.deepEqual(seen, [undefined, { projectId: "p-open", packageId: "coach" }, { projectId: "p-open", packageId: "coach" }]);
  } finally { t.done(); }
});

test("stale stamps the row; unavailable and expired do not", async () => {
  const t = rig();
  try {
    const off = t.notices.onAction("coach", async () => ({ status: "stale", message: "Gone" }));
    await t.notices.deliver(alice, { key: "coach:s", title: "T", body: "B", actions: buttons, expiresAt: t.clock.now + 120_000 });
    const id = (await t.filed()).id;
    off();
    assert.deepEqual((await t.press(alice, id, "done")).payload, { status: "unavailable", actionId: "done" });
    assert.equal((await t.filed()).acted, undefined);
    t.notices.onAction("coach", async () => ({ status: "stale", message: "Gone" }));
    assert.equal((await t.press(alice, id, "done")).payload.status, "stale");
    assert.equal((await t.filed()).acted?.actionId, "done");

    await t.notices.deliver(alice, { key: "coach:x", title: "T", body: "B", actions: buttons, expiresAt: t.clock.now + 60_000 });
    const old = (await t.filed()).id;
    t.clock.now += 60_000;
    assert.deepEqual((await t.press(alice, old, "done")).payload, { status: "expired", actionId: "done" });
    assert.equal((await t.filed()).acted, undefined);
  } finally { t.done(); }
});

test("a record of another user or Space, and an unknown action, are 404", async () => {
  const t = rig();
  try {
    let calls = 0;
    t.notices.onAction("coach", async () => { calls++; return { status: "done" }; });
    await t.notices.deliver(alice, { key: "coach:t", title: "T", body: "B", actions: buttons });
    const id = (await t.filed()).id;
    const gone = { error: "not-found", message: "notification not found" };
    assert.deepEqual(await t.press(bob, id, "done"), { status: 404, payload: gone });
    assert.deepEqual(await t.press(aliceWork, id, "done"), { status: 404, payload: gone }, "a valid id from another Space");
    assert.deepEqual(await t.press(alice, id, "nope"), { status: 404, payload: gone });
    assert.deepEqual(await t.press(alice, "no-such-id", "done"), { status: 404, payload: gone });
    assert.deepEqual(await t.press({ userId: "usr_eve", spaceId: home }, id, "done"), { status: 404, payload: gone }, "not a member");
    assert.equal(calls, 0);
  } finally { t.done(); }
});

test("concurrent presses dispatch once and share the outcome", async () => {
  const t = rig();
  try {
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    t.notices.onAction("coach", async () => { calls++; await gate; return { status: "done", message: "Once" }; });
    await t.notices.deliver(alice, { key: "coach:c", title: "T", body: "B", actions: buttons });
    const id = (await t.filed()).id;
    const both = Promise.all([t.press(alice, id, "done"), t.press(alice, id, "open")]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const [a, b] = await both;
    assert.equal(calls, 1);
    assert.deepEqual([a.payload.status, b.payload.status, a.payload.message, b.payload.message], ["done", "done", "Once", "Once"]);
  } finally { t.done(); }
});

test("a throwing handler is 500, leaves the row unstamped and a retry dispatches again", async () => {
  const t = rig();
  try {
    let calls = 0;
    t.notices.onAction("coach", async () => { if (++calls === 1) throw new Error("boom with the title"); return { status: "done" }; });
    await t.notices.deliver(alice, { key: "coach:f", title: "T", body: "B", actions: buttons });
    const id = (await t.filed()).id;
    const failed = await t.press(alice, id, "done");
    assert.equal(failed.status, 500);
    assert.equal(failed.payload.error, "action-failed");
    assert.equal((await t.filed()).acted, undefined);
    assert.equal((await t.filed()).read, false);
    assert.equal((await t.press(alice, id, "done")).payload.status, "done");
    assert.equal(calls, 2);
  } finally { t.done(); }
});

test("remote principals need full access; local and full-access devices pass", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", ok);
    const press = async (principal: AuthPrincipal) => {
      t.clock.now += 1;
      await t.notices.deliver(alice, { key: `coach:${t.clock.now}`, title: "T", body: "B", actions: buttons });
      return (await t.press(alice, (await t.filed()).id, "done", principal)).status;
    };
    assert.equal(await press(paired([REMOTE_CAPABILITY.coreRequestsRespond])), 403);
    assert.equal(await press({ kind: "access-token", grants: [REMOTE_CAPABILITY.coreRequestsRespond] } as unknown as AuthPrincipal), 403);
    assert.equal(await press(paired([REMOTE_CAPABILITY.deviceFullAccess])), 200);
    assert.equal(await press(local), 200);
    assert.equal(await press({ kind: "ui-session" } as unknown as AuthPrincipal), 200, "the signed-in browser session is the user");
    assert.equal((await t.store.list(alice)).items.filter((row) => row.acted).length, 3, "a refused press stamps nothing");
  } finally { t.done(); }
});

test("an `answered` handler result stamps and returns the earlier action id", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", async () => ({ status: "answered", actionId: "done", message: "Already logged" }));
    await t.notices.deliver(alice, { key: "coach:d3", title: "T", body: "B", projectId: "p-open", actions: buttons });
    const id = (await t.filed()).id;
    const res = await t.press(alice, id, "open");
    assert.deepEqual(res, { status: 200, payload: { status: "answered", actionId: "done", message: "Already logged" } });
    assert.equal((await t.filed()).acted?.actionId, "done");
  } finally { t.done(); }
});

test("an `answered` result without a valid earlier id falls back to the pressed one", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", async () => ({ status: "answered", actionId: "NOT VALID" }));
    await t.notices.deliver(alice, { key: "coach:d4", title: "T", body: "B", projectId: "p-open", actions: buttons });
    const res = await t.press(alice, (await t.filed()).id, "open");
    assert.equal(res.payload.actionId, "open");
    assert.equal((await t.filed()).acted?.actionId, "open");
  } finally { t.done(); }
});

test("resolve stamps only that recipient's unacted rows with the key, saves and broadcasts them", async () => {
  const t = rig();
  try {
    t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { key: "coach:r1", title: "T", body: "B", projectId: "p-open", actions: buttons });
    const mine = await t.filed(alice);
    await t.notices.deliver(bob, { key: "coach:r1", title: "T", body: "B", projectId: "p-open", actions: buttons });
    await t.notices.deliver(aliceWork, { key: "coach:r1", title: "T", body: "B", actions: buttons });
    await t.notices.deliver(alice, { key: "coach:other", title: "T", body: "B", projectId: "p-open", actions: buttons });
    t.frames.length = 0;
    await t.notices.resolve!(alice, "coach:r1", { actionId: "done", message: "Logged" });
    const rows = await t.store.list(alice);
    const stamped = rows.items.find((r) => r.id === mine.id)!;
    assert.deepEqual([stamped.read, stamped.acted?.actionId, stamped.acted?.message], [true, "done", "Logged"]);
    assert.equal(rows.items.find((r) => r.key === "coach:other")!.acted, undefined);
    assert.equal((await t.store.list(bob)).items[0]!.acted, undefined);
    assert.equal((await t.store.list(aliceWork)).items[0]!.acted, undefined);
    assert.deepEqual(t.frames.map((f) => [f.record.id, f.recipient]), [[mine.id, alice]]);
    // The press that follows is told it was answered; nothing stamps twice.
    t.frames.length = 0;
    await t.notices.resolve!(alice, "coach:r1", { actionId: "open" });
    assert.equal(t.frames.length, 0);
    assert.equal((await t.store.list(alice)).items.find((r) => r.id === mine.id)!.acted?.actionId, "done");
    // A non-member is ignored.
    await t.notices.resolve!({ userId: "usr_eve", spaceId: home }, "coach:r1", { actionId: "done" });
  } finally { t.done(); }
});

test("deliver keeps a tap only when valid and handled; a tap alone carries expiry and travels the push legs", async () => {
  const t = rig();
  try {
    const base = { key: "coach:tp", title: "T", body: "B", projectId: "p-open" };
    await t.notices.deliver(alice, { ...base, tap: "peek" });
    assert.equal((await t.filed()).noticeTap, undefined, "no handler yet: no tap");
    const off = t.notices.onAction("coach", ok);
    await t.notices.deliver(alice, { ...base, key: "coach:tp2", tap: "Bad Id" });
    assert.equal((await t.filed()).noticeTap, undefined, "an invalid id is dropped");
    await t.notices.deliver(alice, { ...base, key: "coach:tp3", tap: "peek" });
    const row = await t.filed();
    assert.equal(row.noticeTap, "peek");
    assert.equal(row.actions, undefined);
    assert.equal(row.actionsExpireAt, t.clock.now + 24 * 3_600_000, "tap alone still has the button expiry");
    assert.equal(t.pushes.at(-1)!.noticeTap, "peek");
    assert.equal(t.natives.at(-1)!.noticeTap, "peek");
    off();
    await t.notices.deliver(alice, { ...base, key: "coach:tp4", tap: "peek" });
    assert.equal((await t.filed()).noticeTap, undefined, "a removed handler leaves no tap");
  } finally { t.done(); }
});

test("a body tap performs the stored noticeTap without stamping, keeps buttons, marks read and falls back after expiry, answer or refusal", async () => {
  const t = rig();
  try {
    let calls = 0;
    t.notices.onAction("coach", async ({ actionId }) => {
      calls++;
      if (actionId === "peek") return { status: "done", open: { projectId: "p-open", intent: "peek" } };
      return { status: "done", message: "Logged" };
    });
    await t.notices.deliver(alice, { key: "coach:tap1", title: "T", body: "B", projectId: "p-open", actions: buttons, tap: "peek" });
    const row = await t.filed();
    assert.deepEqual(row.actions, buttons);
    assert.equal(row.noticeTap, "peek");
    assert.deepEqual([t.pushes[0]!.noticeTap, t.natives[0]!.noticeTap], ["peek", "peek"]);
    t.frames.length = 0;
    const tapped = await t.press(alice, row.id, "peek");
    assert.deepEqual(tapped, { status: 200, payload: { status: "done", actionId: "peek", open: { projectId: "p-open", packageId: "coach", intent: "peek" } } });
    let after = (await t.store.get(alice, row.id))!;
    assert.equal(after.acted, undefined, "a tap is no answer");
    assert.deepEqual(after.actions, buttons, "the buttons stay");
    assert.equal(after.read, true, "the row is read as opening is");
    assert.equal(t.frames.length, 0, "a tap broadcasts no press");
    // A button still works after a tap and stamps the row.
    const pressed = await t.press(alice, row.id, "done");
    assert.deepEqual(pressed.payload, { status: "done", actionId: "done", message: "Logged" });
    after = (await t.store.get(alice, row.id))!;
    assert.equal(after.acted?.actionId, "done");
    // An answered tap falls back to its chat/project, without the earlier message.
    const answered = await t.press(alice, row.id, "peek");
    assert.deepEqual(answered.payload, { status: "answered", actionId: "done", open: { projectId: "p-open" } });
    // Another person, another Space and a foreign id are refused.
    const before = calls;
    assert.equal((await t.press(bob, row.id, "peek")).status, 404);
    assert.equal((await t.press(aliceWork, row.id, "peek")).status, 404);
    assert.equal((await t.press(alice, row.id, "nope")).status, 404);
    assert.equal(calls, before);
    // Expired: the route answers expired and the client falls back.
    await t.notices.deliver(alice, { key: "coach:tap2", title: "T", body: "B", projectId: "p-open", actions: buttons, tap: "peek" });
    const oldId = (await t.filed()).id;
    t.clock.now += 24 * 3_600_000;
    assert.deepEqual((await t.press(alice, oldId, "peek")).payload, { status: "expired", actionId: "peek" });
    // Remote principals need full access for a tap as for a button.
    t.clock.now += 1;
    await t.notices.deliver(alice, { key: "coach:tap3", title: "T", body: "B", projectId: "p-open", actions: buttons, tap: "peek" });
    assert.equal((await t.press(alice, (await t.filed()).id, "peek", paired([REMOTE_CAPABILITY.coreRequestsRespond]))).status, 403);
  } finally { t.done(); }
});
