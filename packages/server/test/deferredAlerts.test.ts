import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createDeferredAlerts } from "../src/deferredAlerts.ts";
import { createDevicePresence, type DeviceUse } from "../src/devicePresence.ts";
import { createNotificationStore, createRecipientDelivery, type NotificationAccount } from "../src/notifications.ts";
import { buildPushPayload, type PushPayload } from "../src/push.ts";

const a = { userId: "usr_a", spaceId: "sp_a" };
const b = { userId: "usr_b", spaceId: "sp_a" };

function rig() {
  let clock = 1_000_000;
  const use = new Map<string, DeviceUse | undefined>();
  const read = new Set<string>();
  const sent: Array<{ user: string; alert: string; except: string }> = [];
  const alerts = createDeferredAlerts<string>({
    activeUse: (account) => use.get(account.userId),
    unread: async (_account, id) => !read.has(id),
    deliver: async (account, alert, exceptDevice) => { sent.push({ user: account.userId, alert, except: exceptDevice }); },
    now: () => clock,
    unreadMs: 120_000, quietMs: 20_000, maxMs: 900_000,
  });
  return {
    alerts, sent, read,
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    setUse: (userId: string, value: DeviceUse | undefined) => { use.set(userId, value); },
  };
}
const visible = (device: string, touchedAt: number): DeviceUse => ({ device, hidden: false, touchedAt });
const hidden = (device: string, touchedAt: number): DeviceUse => ({ device, hidden: true, touchedAt });

test("an unread alert goes to the other devices once the device in use has stayed quiet", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.advance(600_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [], "a device on screen and in use keeps it to itself");
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [], "a socket that just dropped is not the person leaving");
  r.advance(20_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [{ user: "usr_a", alert: "done", except: "browser:one" }]);
  r.advance(600_000);
  await r.alerts.flush();
  assert.equal(r.sent.length, 1, "sent on once");
  r.alerts.close();
});

test("a device that is back within the quiet wait keeps the alert held", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  r.advance(5_000);
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.alerts.presenceChanged(a);
  r.advance(60_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, []);
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  r.advance(19_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [], "the quiet wait started over");
  r.advance(1_000);
  await r.alerts.flush();
  assert.equal(r.sent.length, 1);
  r.alerts.close();
});

test("a read alert is never sent on", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.read.add("n1");
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  r.advance(20_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, []);
  r.alerts.close();
});

test("a hidden page's alert is sent on when unread two minutes after it and after the person left", async () => {
  const r = rig();
  const left = r.now();
  r.setUse("usr_a", hidden("browser:one", left));
  r.advance(30_000);
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.advance(119_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [], "not yet two minutes after the alert");
  r.advance(1_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [{ user: "usr_a", alert: "done", except: "browser:one" }]);
  r.alerts.close();
});

test("a page hidden after the alert waits two minutes from the leaving, and a read row stays put", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.alerts.hold(a, "n2", "asked", "browser:one");
  r.advance(100_000);
  r.setUse("usr_a", hidden("browser:one", r.now()));
  r.advance(20_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [], "two minutes after the alert, but only 20 s after leaving");
  r.read.add("n2");
  r.advance(100_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [{ user: "usr_a", alert: "done", except: "browser:one" }]);
  r.alerts.close();
});

test("a device that went quiet while the alert was being sent is noticed when it is held", async () => {
  const r = rig();
  const told = r.now();
  r.advance(3_000);
  r.alerts.hold(a, "n1", "done", "browser:one", told);
  r.advance(20_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [{ user: "usr_a", alert: "done", except: "browser:one" }]);
  r.alerts.close();
});

test("moving to another device drops the held alert: that device shows the inbox", async () => {
  const r = rig();
  r.setUse("usr_a", hidden("browser:one", r.now()));
  r.alerts.hold(a, "n1", "done", "browser:one");
  r.setUse("usr_a", visible("device:phone", r.now()));
  r.alerts.presenceChanged(a);
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  r.advance(600_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent, []);
  r.alerts.close();
});

test("an alert older than the limit is dropped, and accounts are separate", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  r.setUse("usr_b", visible("browser:two", r.now()));
  r.alerts.hold(a, "n1", "old", "browser:one");
  r.advance(880_000);
  r.alerts.hold(b, "n2", "fresh", "browser:two");
  r.setUse("usr_b", undefined);
  r.alerts.presenceChanged(b);
  r.advance(21_000);
  r.setUse("usr_a", undefined);
  await r.alerts.flush();
  assert.deepEqual(r.sent, [{ user: "usr_b", alert: "fresh", except: "browser:two" }], "usr_a's alert passed 15 minutes");
  r.alerts.close();
});

test("only the newest twenty alerts of an account are held; close forgets them", async () => {
  const r = rig();
  r.setUse("usr_a", visible("browser:one", r.now()));
  for (let i = 0; i < 25; i++) r.alerts.hold(a, `n${i}`, `alert ${i}`, "browser:one");
  r.setUse("usr_a", undefined);
  r.alerts.presenceChanged(a);
  r.advance(20_000);
  await r.alerts.flush();
  assert.deepEqual(r.sent.map((item) => item.alert), Array.from({ length: 20 }, (_, i) => `alert ${i + 5}`));
  r.alerts.hold(a, "late", "late", "browser:one");
  r.alerts.close();
  await r.alerts.flush();
  assert.equal(r.sent.length, 20);
});

/** The whole delivery leg over a mocked clock: which alerts reached the device
 *  in use, and which were sent on to the person's other devices (`except`). */
function deliveryRig(t: TestContext, over: Partial<Parameters<typeof createRecipientDelivery>[0]> = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const dir = mkdtempSync(join(tmpdir(), "polyth-deferred-read-"));
  const presence = createDevicePresence();
  const store = createNotificationStore({ file: join(dir, "notifications.json"), hasAccess: () => true });
  const sends: Array<{ session: string; except?: string; payload: PushPayload }> = [];
  const legs = { web: 0, native: 0 };
  const delivery = createRecipientDelivery({
    store, presence,
    push: { send: (async (_account: NotificationAccount, payload: PushPayload, opts?: { exceptDevice?: string }) => {
      sends.push({ session: payload.sessionId, payload, ...(opts?.exceptDevice ? { except: opts.exceptDevice } : {}) });
      return { sent: legs.web, dropped: 0, failed: 0, droppedEndpoints: [] };
    }) as never },
    nativePush: { send: (async () => ({ sent: legs.native })) as never },
    broadcast: () => undefined,
    ...over,
  });
  t.after(() => {
    delivery.close();
    presence.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return {
    presence, store, sends, legs, settle,
    deliver: async (payload: PushPayload) => { await (await delivery.deliver(a, payload))!.sent; await settle(); },
    /** Lets time pass in steps, as the timers would see it. */
    pass: async (ms: number) => { for (let left = ms; left > 0; left -= 5_000) { t.mock.timers.tick(Math.min(5_000, left)); await settle(); } },
    sentOn: () => sends.filter((s) => s.except !== undefined).map((s) => s.session),
  };
}
const question = (sessionId: string, n = 1): PushPayload =>
  buildPushPayload("question", { sessionId, sessionTitle: sessionId, key: `${sessionId}:question:${n}`, projectId: "p", requestId: `req-${n}` });

test("delivery: a question shown on the computer and answered there never reaches the phone later", async (t) => {
  const r = deliveryRig(t);
  const desk = {};
  // Polyth is behind another window; the browser's push shows the question.
  r.presence.report(desk, a, "browser:desk", true, 0, true);
  r.legs.web = 1;
  await r.deliver(question("asked"));
  assert.equal(r.sends.length, 1);
  // They open Polyth, answer, work on and switch away. The inbox row stays unread.
  await r.pass(30_000);
  r.presence.report(desk, a, "browser:desk", true, 0, false);
  await r.pass(60_000);
  r.presence.report(desk, a, "browser:desk", true, 0, true);
  assert.equal((await r.store.list(a)).items[0]!.read, false);
  await r.pass(130_000);
  r.presence.drop(desk);
  await r.pass(15 * 60_000);
  assert.deepEqual(r.sentOn(), []);
});

test("delivery: an alert the device in use has shown is never sent on, even if nobody reacted", async (t) => {
  const r = deliveryRig(t);
  const desk = {};
  r.presence.report(desk, a, "browser:desk", true, 0, true);
  r.legs.web = 1;
  await r.deliver(question("asked"));
  await r.pass(130_000);
  r.presence.drop(desk);
  await r.pass(15 * 60_000);
  assert.deepEqual(r.sentOn(), []);
});

test("delivery: an alert that showed nowhere goes on once, unless the person gave it attention", async (t) => {
  let open = true;
  const r = deliveryRig(t, {
    readCursor: (_account, sessionId) => sessionId === "read" ? 20 : 0,
    requestOpen: async (sessionId) => sessionId !== "answered" || open,
  });
  const desk = {};
  // A hidden page with OS notifications off: nothing shows there.
  r.presence.report(desk, a, "browser:desk", true, 0, true, []);
  const turnEnd = (sessionId: string): PushPayload =>
    buildPushPayload("completed", { sessionId, sessionTitle: sessionId, key: `${sessionId}:turn:idle`, projectId: "p", subjectSeq: 20 });
  await r.pass(5_000);
  await r.deliver(question("answered", 1));
  await r.deliver(question("missed", 2));
  await r.deliver(turnEnd("read"));
  await r.deliver(turnEnd("unread"));
  await r.deliver(turnEnd("row-read"));
  assert.ok(r.sends.every((s) => !("subjectSeq" in s.payload)), "the seq stays on the server");
  await r.store.read(a, (await r.store.list(a)).items.filter((row) => row.sessionId === "row-read").map((row) => row.id));
  open = false;
  await r.pass(130_000);
  assert.deepEqual(r.sentOn().sort(), ["missed", "unread"]);
  r.presence.drop(desk);
  await r.pass(15 * 60_000);
  assert.equal(r.sentOn().length, 2, "once");
});

test("delivery: touching Polyth after the alert is attention, on any device and even if the page then closes", async (t) => {
  const r = deliveryRig(t);
  const desk = {};
  r.presence.report(desk, a, "browser:desk", true, 0, true, []);
  await r.pass(5_000);
  await r.deliver(question("asked"));
  await r.pass(20_000);
  r.presence.report(desk, a, "browser:desk", true, 0, false, []);
  await r.pass(5_000);
  r.presence.drop(desk);
  await r.pass(15 * 60_000);
  assert.deepEqual(r.sentOn(), []);
});

test("delivery: a person who left a silent page on screen is still told on the phone; one whose page rang is not", async (t) => {
  const r = deliveryRig(t);
  const desk = {};
  r.presence.report(desk, a, "browser:desk", true, 0, false, ["completed"]);
  await r.pass(5_000);
  await r.deliver(question("asked"));
  await r.deliver(buildPushPayload("completed", { sessionId: "rang", sessionTitle: "rang", key: "rang:turn:idle", projectId: "p" }));
  // Nobody touches the page again and it goes idle.
  r.presence.report(desk, a, "browser:desk", false, 300_000, false, ["completed"]);
  await r.pass(25_000);
  assert.deepEqual(r.sentOn(), ["asked"]);
});

test("delivery: a phone push waiting for its retry counts as told", async (t) => {
  const r = deliveryRig(t, { nativePush: { send: (async () => ({ sent: 0, queued: 1 })) as never } });
  const phone = {};
  r.presence.report(phone, a, "device:phone", true, 0, true, []);
  await r.deliver(question("queued"));
  await r.pass(16 * 60_000);
  assert.deepEqual(r.sentOn(), []);
});
