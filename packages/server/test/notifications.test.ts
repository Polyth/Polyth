// NTF-01 notification store: versioned JSON inbox with strictly increasing
// timestamps, a 200-row FIFO cap, idempotent read/read-all/clear, fail-closed
// loading, and atomic serialized writes. Stable keys are deliberately NOT the
// primary key — a repeated transition keeps both rows under fresh ids.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NotificationRecord } from "@polyth/contracts";
import {
  createNotificationStore, createRecipientDelivery, NOTIFICATION_CAP, notificationRoomProjects, sessionNoticeOrigin,
  shownNotificationProjects, type NotificationStore,
} from "../src/notifications.ts";
import { notificationRoutes } from "../src/routes/notifications.ts";
import type { RouteRequest } from "../src/http.ts";

const tmpFile = (): string => join(mkdtempSync(join(tmpdir(), "polyth-ntf-")), "notifications.json");

const input = (n: number, over: Partial<Omit<NotificationRecord, "id" | "ts" | "read">> = {}) => ({
  key: `ses_a:turn:idle`,
  kind: "completed" as const,
  sessionId: "ses_a",
  projectId: "p1",
  title: `Polyth — Task ${n}`,
  body: `Task ${n} — finished`,
  ...over,
});

test("first boot: missing file yields an empty inbox and list is read-only", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  assert.deepEqual(await store.list(), { items: [], unread: 0 });
  assert.equal(existsSync(file), false, "a pure read must not create the file");
});

test("malformed JSON, unsupported version, invalid rows, and duplicate ids fail closed", async () => {
  const file = tmpFile();
  writeFileSync(file, "{ not json");
  assert.deepEqual(await createNotificationStore({ file }).list(), { items: [], unread: 0 });

  writeFileSync(file, JSON.stringify({ version: 1, items: [input(1)] }));
  assert.deepEqual(await createNotificationStore({ file }).list(), { items: [], unread: 0 });

  const good: NotificationRecord = {
    id: "id-1", key: "s:turn:idle", kind: "completed", sessionId: "s", projectId: "p",
    title: "t", body: "b", ts: 5, read: false,
  };
  writeFileSync(file, JSON.stringify({
    version: 2,
    items: [
      { record: good, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "id-1" }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "id-2", kind: "explosion" }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "id-3", ts: "soon" }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "id-3b", ts: 5.5 }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "" }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      "garbage",                                     // non-object → discarded
      { record: { ...good, id: "id-out-of-order", ts: 4 }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
      { record: { ...good, id: "id-4", ts: 6, read: true }, recipient: { userId: "__isolated_test__", spaceId: "__isolated_test__" } },
    ],
    recipients: [],
  }));
  const loaded = await createNotificationStore({ file }).list();
  assert.deepEqual(loaded.items.map((r) => r.id), ["id-1", "id-4"]);
  assert.equal(loaded.unread, 1);
});

test("timestamps are strictly increasing under a fixed clock; 250 adds retain the newest 200 FIFO", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file, now: () => 1_000 }); // frozen clock
  let first: NotificationRecord | null = null;
  for (let i = 0; i < 250; i++) {
    const rec = await store.add(input(i, { key: `ses_a:question:${i}`, kind: "question" }));
    first ??= rec;
  }
  const { items, unread } = await store.list();
  assert.equal(items.length, NOTIFICATION_CAP);
  assert.equal(unread, NOTIFICATION_CAP);
  assert.ok(!items.some((r) => r.id === first!.id), "oldest row evicted regardless of read state");
  for (let i = 1; i < items.length; i++) {
    assert.ok(items[i]!.ts > items[i - 1]!.ts, "ts must be strictly increasing");
  }

  // Disk and reload retain exactly the newest 200 in oldest-first order.
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as { version: number; items: Array<{ record: NotificationRecord }> };
  assert.equal(onDisk.version, 2);
  assert.deepEqual(onDisk.items.map((r) => r.record.id), items.map((r) => r.id));
  const reloaded = await createNotificationStore({ file }).list();
  assert.deepEqual(reloaded.items.map((r) => r.id), items.map((r) => r.id));

  // Restart keeps the cursor monotonic even with the same frozen clock.
  const again = createNotificationStore({ file, now: () => 1_000 });
  const next = await again.add(input(999));
  assert.ok(next.ts > items[items.length - 1]!.ts);
});

test("two records with the same stable key keep distinct ids and both stay in history", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const a = await store.add(input(1));
  const b = await store.add(input(2)); // same key "ses_a:turn:idle"
  assert.equal(a.key, b.key);
  assert.notEqual(a.id, b.id);
  const { items } = await store.list();
  assert.deepEqual(items.map((r) => r.id), [a.id, b.id]);
});

test("a people row keeps its author and chat through a reload; malformed ones are dropped", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const row = await store.add(input(1, {
    key: "person-message:ses_a:7:message", kind: "message", title: "Ann · Weekend", body: "hike?",
    author: { userId: "usr_ann", name: "Ann" }, chat: "Weekend",
  }));
  assert.deepEqual(row.author, { userId: "usr_ann", name: "Ann" });
  assert.equal(row.chat, "Weekend");
  const bare = await store.add(input(2, {
    key: "person-message:ses_a:8:message", kind: "message",
    author: { userId: "", name: "Nobody" }, chat: 7 as never,
  }));
  assert.equal("author" in bare, false);
  assert.equal("chat" in bare, false);
  const agent = await store.add(input(3));
  assert.equal("author" in agent, false);

  const reloaded = (await createNotificationStore({ file }).list()).items;
  assert.deepEqual(reloaded[0]!.author, { userId: "usr_ann", name: "Ann" });
  assert.equal(reloaded[0]!.chat, "Weekend");
  assert.equal("author" in reloaded[1]!, false);
});

test("an agent's row keeps the automation it is about through a reload; a malformed one is dropped", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const row = await store.add(input(1, { origin: { source: "watcher", label: "  Night\nwatch  " } }));
  // Single-line and trimmed, like the session's own origin label.
  assert.deepEqual(row.origin, { source: "watcher", label: "Night watch" });
  for (const origin of [{ source: "Not An Id", label: "x" }, { source: "watcher", label: "   " }, "watcher"]) {
    assert.equal("origin" in await store.add(input(2, { origin: origin as never })), false);
  }
  assert.equal("origin" in await store.add(input(3)), false, "a person's chat carries none");

  const reloaded = (await createNotificationStore({ file }).list()).items;
  assert.deepEqual(reloaded.map((item) => item.origin), [{ source: "watcher", label: "Night watch" }, undefined, undefined, undefined, undefined]);
});

test("a notice about an automation's session reaches the inbox, the socket and nothing else with its origin", async () => {
  // A person's chat says nothing; an agent's session says whose it is, without its wake.
  assert.equal(sessionNoticeOrigin({}), undefined);
  assert.deepEqual(
    sessionNoticeOrigin({ origin: { source: "watcher", wake: "schedule", label: "Night watch" } }),
    { origin: { source: "watcher", label: "Night watch" } },
  );

  const store = createNotificationStore({ file: tmpFile() });
  const account = { userId: "usr_ann", spaceId: "spc_1" };
  const broadcast: NotificationRecord[] = [];
  const pushed: Array<Record<string, unknown>> = [];
  const delivery = createRecipientDelivery({
    store,
    broadcast: (record) => { broadcast.push(record); },
    push: { send: async (_account, payload) => { pushed.push(payload); } } as never,
    nativePush: { send: async () => {} } as never,
    presence: { activeUse: () => undefined, subscribe: () => () => {} } as never,
  });
  try {
    const sent = await delivery.deliver(account, {
      kind: "completed", sessionId: "ses_a", title: "Polyth — Night watch", body: "Night watch — Disk 91%",
      tag: "polyth-ses_a:report:run-1", key: "ses_a:report:run-1", projectId: "p1",
    }, sessionNoticeOrigin({ origin: { source: "watcher", wake: "alert", label: "Night watch" } }));
    await sent?.sent;
    assert.deepEqual(broadcast.map((record) => record.origin), [{ source: "watcher", label: "Night watch" }]);
    assert.deepEqual((await store.list(account)).items.map((record) => record.origin), [{ source: "watcher", label: "Night watch" }]);
    // The push text is unchanged: the mark is the inbox row's.
    assert.equal(pushed.length, 1);
    assert.equal("origin" in pushed[0]!, false);
  } finally {
    delivery.close();
  }
});

test("add validates its input with typed errors", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  await assert.rejects(store.add(input(1, { key: "" })), (e: Error & { code?: string }) => e.code === "invalid-input");
  await assert.rejects(store.add(input(1, { sessionId: "" })), (e: Error & { code?: string }) => e.code === "invalid-input");
  await assert.rejects(store.add(input(1, { projectId: "" })), (e: Error & { code?: string }) => e.code === "invalid-input");
  await assert.rejects(
    store.add({ ...input(1), kind: "explosion" as never }),
    (e: Error & { code?: string }) => e.code === "invalid-input",
  );
});

test("read is idempotent for duplicate, unknown, and already-read ids; no-ops never write", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const a = await store.add(input(1));
  const b = await store.add(input(2));

  assert.deepEqual(await store.read([a.id, a.id, "ghost"]), { updated: 1, unread: 1 });
  assert.deepEqual(await store.read([a.id]), { updated: 0, unread: 1 });

  // An unchanged read/read-all/clear must not touch disk: delete the file and
  // verify no-op mutations do not recreate it.
  assert.deepEqual(await store.read([b.id]), { updated: 1, unread: 0 });
  unlinkSync(file);
  assert.deepEqual(await store.read([a.id, b.id]), { updated: 0, unread: 0 });
  assert.deepEqual(await store.readAll(), { updated: 0, unread: 0 });
  assert.equal(existsSync(file), false, "idempotent no-ops never rewrite the file");
});

test("read-all and clear are idempotent", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  await store.add(input(1));
  await store.add(input(2));
  await store.add(input(3));

  assert.deepEqual(await store.readAll(), { updated: 3, unread: 0 });
  assert.deepEqual(await store.readAll(), { updated: 0, unread: 0 });
  assert.deepEqual(await store.clear(), { cleared: 3, unread: 0 });
  assert.deepEqual(await store.clear(), { cleared: 0, unread: 0 });
  assert.deepEqual(await store.list(), { items: [], unread: 0 });
});

test("list(after) returns only ts > after while unread covers the whole inbox", async () => {
  const store = createNotificationStore({ file: tmpFile(), now: () => 100 });
  const a = await store.add(input(1));
  const b = await store.add(input(2));
  const c = await store.add(input(3));
  await store.read([c.id]);

  const all = await store.list(0);
  assert.deepEqual(all.items.map((r) => r.id), [a.id, b.id, c.id]);
  assert.equal(all.unread, 2);

  const after = await store.list(a.ts);
  assert.deepEqual(after.items.map((r) => r.id), [b.id, c.id]);
  assert.equal(after.unread, 2, "unread stays global under a cursor");

  assert.deepEqual((await store.list(c.ts)).items, []);
});

test("concurrent add/read/clear serialize without resurrecting an older snapshot", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const seed = await store.add(input(0));
  await Promise.all([
    store.add(input(1)),
    store.read([seed.id]),
    store.add(input(2)),
    store.clear(),
    store.add(input(3)),
  ]);
  // The chain runs in call order: add, read, add, clear, add → one row left.
  const { items, unread } = await store.list();
  assert.equal(items.length, 1);
  assert.equal(unread, 1);
  const onDisk = JSON.parse(readFileSync(file, "utf8")) as { items: Array<{ record: NotificationRecord }> };
  assert.deepEqual(onDisk.items.map((r) => r.record.id), items.map((r) => r.id));
});

test("failed persistence never publishes a non-durable add, read, or clear in memory", async () => {
  const blockedDir = mkdtempSync(join(tmpdir(), "polyth-ntf-blocked-"));
  const blockedParent = join(blockedDir, "not-a-directory");
  writeFileSync(blockedParent, "x");
  const addStore = createNotificationStore({ file: join(blockedParent, "notifications.json") });
  await assert.rejects(addStore.add(input(1)));
  assert.deepEqual(await addStore.list(), { items: [], unread: 0 });

  const readFile = tmpFile();
  const readStore = createNotificationStore({ file: readFile });
  const unread = await readStore.add(input(2));
  unlinkSync(readFile);
  mkdirSync(readFile);
  await assert.rejects(readStore.read([unread.id]));
  assert.deepEqual(
    (await readStore.list()).items.map((row) => [row.id, row.read]),
    [[unread.id, false]],
  );

  const clearFile = tmpFile();
  const clearStore = createNotificationStore({ file: clearFile });
  const retained = await clearStore.add(input(3));
  unlinkSync(clearFile);
  mkdirSync(clearFile);
  await assert.rejects(clearStore.clear());
  assert.deepEqual((await clearStore.list()).items.map((row) => row.id), [retained.id]);
});

test("restart retains rows and read state exactly", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const a = await store.add(input(1, { kind: "permission", key: "ses_a:permission:1" }));
  await store.add(input(2, { kind: "failed", key: "ses_a:turn:failed" }));
  await store.read([a.id]);

  const reloaded = createNotificationStore({ file });
  const { items, unread } = await reloaded.list();
  assert.equal(items.length, 2);
  assert.equal(unread, 1);
  assert.deepEqual(items.map((r) => [r.kind, r.read]), [["permission", true], ["failed", false]]);
});

// ---- routes ------------------------------------------------------------------

function routeHarness(store: NotificationStore, visibleProjects?: () => ReadonlySet<string>) {
  const routes = notificationRoutes(store, visibleProjects && (async () => visibleProjects()));
  const call = async (method: string, path: string, body: Record<string, unknown> = {}) => {
    let status = 0;
    let payload: unknown;
    const url = new URL(`http://x${path}`);
    const rc = {
      req: {}, res: {},
      url,
      path: url.pathname, method,
      body: async () => body,
      space: { userId: "__isolated_test__", spaceId: "__isolated_test__" },
      json: (code: number, b: unknown) => { status = code; payload = b; },
    } as unknown as RouteRequest;
    const handled = await routes(rc);
    return { handled, status, payload };
  };
  return { call };
}

test("GET /api/notifications lists oldest-first with a global unread count; after cursor filters", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const a = await store.add(input(1));
  const b = await store.add(input(2, { kind: "question", key: "ses_a:question:1" }));
  await store.read([b.id]);
  const { call } = routeHarness(store);

  const all = await call("GET", "/api/notifications");
  assert.equal(all.status, 200);
  const listed = all.payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(listed.items.map((r) => r.id), [a.id, b.id]);
  assert.equal(listed.unread, 1);

  const after = await call("GET", `/api/notifications?after=${a.ts}`);
  const filtered = after.payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(filtered.items.map((r) => r.id), [b.id]);
  assert.equal(filtered.unread, 1, "unread stays global under a cursor");
});

test("read/read-all/clear routes respond with typed counters", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const a = await store.add(input(1));
  await store.add(input(2));
  const { call } = routeHarness(store);

  const read = await call("POST", "/api/notifications/read", { ids: [a.id, a.id, "ghost"] });
  assert.deepEqual(read.payload, { updated: 1, unread: 1 });

  const emptyNoop = await call("POST", "/api/notifications/read", { ids: [] });
  assert.deepEqual(emptyNoop.payload, { updated: 0, unread: 1 });

  const readAll = await call("POST", "/api/notifications/read-all");
  assert.deepEqual(readAll.payload, { updated: 1, unread: 0 });
  assert.deepEqual((await call("POST", "/api/notifications/read-all")).payload, { updated: 0, unread: 0 });

  const cleared = await call("POST", "/api/notifications/clear");
  assert.deepEqual(cleared.payload, { cleared: 2, unread: 0 });
  assert.deepEqual((await call("POST", "/api/notifications/clear")).payload, { cleared: 0, unread: 0 });
});

test("rows from a project the caller cannot open are neither listed nor counted", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const mine = await store.add(input(1, { sessionId: "ses_mine", projectId: "p_mine" }));
  const gone = await store.add(input(2, { sessionId: "ses_gone", projectId: "p_gone" }));
  let projects = new Set(["p_mine"]);
  const { call } = routeHarness(store, () => projects);

  const listed = (await call("GET", "/api/notifications")).payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(listed.items.map((r) => r.id), [mine.id]);
  assert.equal(listed.unread, 1);
  const cursor = (await call("GET", `/api/notifications?after=${mine.ts}`)).payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(cursor, { items: [], unread: 1 });
  assert.equal((await call("GET", `/api/notifications/${gone.id}`)).status, 404);
  assert.deepEqual((await call("POST", "/api/notifications/read", { ids: [mine.id] })).payload, { updated: 1, unread: 0 });

  // Hidden, not deleted: regaining the project brings the row back.
  projects = new Set(["p_mine", "p_gone"]);
  const back = (await call("GET", "/api/notifications")).payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(back.items.map((r) => r.id), [mine.id, gone.id]);
  assert.equal(back.unread, 1);
});

test("invalid after and malformed/oversized ids raise typed invalid-input with a field", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const { call } = routeHarness(store);
  const isInvalid = (field: string) => (e: Error & { code?: string; field?: string }) =>
    e.code === "invalid-input" && e.field === field;

  await assert.rejects(call("GET", "/api/notifications?after=soon"), isInvalid("after"));
  await assert.rejects(call("GET", "/api/notifications?after=-1"), isInvalid("after"));
  await assert.rejects(call("GET", "/api/notifications?after=1.5"), isInvalid("after"));

  await assert.rejects(call("POST", "/api/notifications/read", {}), isInvalid("ids"));
  await assert.rejects(call("POST", "/api/notifications/read", { ids: "x" }), isInvalid("ids"));
  await assert.rejects(call("POST", "/api/notifications/read", { ids: [""] }), isInvalid("ids"));
  await assert.rejects(call("POST", "/api/notifications/read", { ids: [42] }), isInvalid("ids"));
  await assert.rejects(call("POST", "/api/notifications/read", { ids: ["x".repeat(129)] }), isInvalid("ids"));
  await assert.rejects(
    call("POST", "/api/notifications/read", { ids: Array.from({ length: 201 }, (_, i) => `id-${i}`) }),
    isInvalid("ids"),
  );
});

test("mutation bodies cannot select a project or session scope", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const mine = await store.add(input(1, { sessionId: "ses_mine", projectId: "p_mine" }));
  const other = await store.add(input(2, { sessionId: "ses_other", projectId: "p_other" }));
  const { call } = routeHarness(store);

  // Extra scope fields in the body are ignored: only the opaque ids matter,
  // and they can never widen a mutation to another project's rows.
  const r = await call("POST", "/api/notifications/read", {
    ids: [mine.id], projectId: "p_other", sessionId: "ses_other",
  });
  assert.deepEqual(r.payload, { updated: 1, unread: 1 });
  const { items } = await store.list();
  assert.deepEqual(
    items.map((row) => [row.id, row.read]),
    [[mine.id, true], [other.id, false]],
  );
});

test("unmatched paths and methods fall through to the next handler", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  const { call } = routeHarness(store);
  assert.equal((await call("DELETE", "/api/notifications")).handled, false);
  assert.equal((await call("GET", "/api/notifications/read")).handled, false);
  assert.equal((await call("POST", "/api/notifications")).handled, false);
  assert.equal((await call("GET", "/api/other")).handled, false);
});

test("records, ids, recipient policies, and revocation are account/Space scoped", async () => {
  const allowed = new Set(["usr_a\0sp_a", "usr_b\0sp_b"]);
  const store = createNotificationStore({
    file: tmpFile(),
    hasAccess: (account) => allowed.has(`${account.userId}\0${account.spaceId}`),
  });
  const a = { userId: "usr_a", spaceId: "sp_a" };
  const b = { userId: "usr_b", spaceId: "sp_b" };
  const one = await store.add(a, input(1, { sessionId: "ses_same", projectId: "prj_same" }));
  const two = await store.add(b, input(2, { sessionId: "ses_same", projectId: "prj_same" }));
  assert.ok(one && two);
  assert.deepEqual((await store.list(a)).items.map((row) => row.id), [one.id]);
  assert.deepEqual((await store.list(b)).items.map((row) => row.id), [two.id]);
  assert.equal(await store.get(b, one.id), undefined);
  assert.deepEqual(await store.read(b, [one.id]), { updated: 0, unread: 1 });
  assert.deepEqual(await store.read(a, [two.id]), { updated: 0, unread: 1 });
  assert.deepEqual(await store.clear(a), { cleared: 1, unread: 0 });
  assert.deepEqual((await store.list(b)).items.map((row) => row.id), [two.id]);
  assert.deepEqual(await store.readAll(a), { updated: 0, unread: 0 });
  assert.deepEqual(await store.readAll(b), { updated: 1, unread: 0 });
  assert.equal(await store.registerSessionRecipient("ses_same", a), true);
  assert.equal(await store.registerSessionRecipient("ses_same", b), true);
  assert.deepEqual(await store.recipientForSession("ses_same", { spaceId: "sp_a" }), a);
  assert.deepEqual(await store.recipientForSession("ses_same", { spaceId: "sp_b" }), b);
  allowed.delete("usr_a\0sp_a");
  assert.deepEqual(await store.list(a), { items: [], unread: 0 });
  assert.equal(await store.get(a, one.id), undefined);
  assert.equal(await store.recipientForSession("ses_same", { spaceId: "sp_a" }), undefined);

  assert.deepEqual(await store.removeAccount(b.userId), { cleared: 1, recipients: 1 });
  assert.deepEqual(await store.list(b), { items: [], unread: 0 });
  assert.equal(await store.recipientForSession("ses_same", { spaceId: "sp_b" }), undefined);
});

test("forgetSession drops only that session's recipients, writes once, and no-ops for an unknown session", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const a = { userId: "u1", spaceId: "s1" };
  const b = { userId: "u2", spaceId: "s2" };
  await store.registerSessionRecipient("ses_gone", a);
  await store.registerSessionRecipient("ses_gone", b);
  await store.registerSessionRecipient("ses_kept", a);
  await store.add(a, input(1, { sessionId: "ses_gone" }));
  const ino = () => statSync(file, { bigint: true }).ino;
  const before = ino();
  assert.equal(await store.forgetSession("ses_gone"), 2);
  assert.notEqual(ino(), before, "one write");
  const written = ino();
  assert.equal(await store.recipientForSession("ses_gone", a), undefined);
  assert.equal(await store.recipientForSession("ses_gone", b), undefined);
  assert.deepEqual(await store.recipientForSession("ses_kept", a), a);
  assert.equal((await store.list(a)).items.length, 1, "inbox items are untouched");
  assert.equal(await store.forgetSession("ses_unknown"), 0);
  assert.equal(ino(), written, "an unknown session does not write");
  const reopened = createNotificationStore({ file });
  assert.equal(await reopened.recipientForSession("ses_gone", a), undefined);
  assert.deepEqual(await reopened.recipientForSession("ses_kept", a), a);
});

test("notifications are written compact and a pretty-printed file still loads", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const acct = { userId: "u1", spaceId: "s1" };
  await store.registerSessionRecipient("ses_a", acct);
  const text = readFileSync(file, "utf8");
  assert.equal(text.trimEnd().includes("\n"), false);
  assert.equal(text.endsWith("\n"), true);
  writeFileSync(file, `${JSON.stringify(JSON.parse(text), null, 2)}\n`);
  assert.deepEqual(await createNotificationStore({ file }).recipientForSession("ses_a", acct), acct);
});

test("a joined Space's notice names the other server's project and still lists; an ordinary row from that project does not", async () => {
  const store = createNotificationStore({ file: tmpFile() });
  await store.add(input(1, { projectId: "prj_remote" }));
  const joined = await store.deliverPerson("__isolated_test__", {
    ...input(2, { projectId: "prj_remote", key: "rmt:conn-1:ses_x:mention:1" }),
    id: "remote-id", ts: 1, read: false,
    joinedSpace: { id: "rmt_0123456789abcdef01234567", name: "Design", serverLabel: "Studio" },
  } as never);
  assert.ok(joined, "the person's notice is filed");
  const { call } = routeHarness(store, () => new Set<string>());
  const listed = (await call("GET", "/api/notifications")).payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(listed.items.map((r) => r.joinedSpace?.serverLabel ?? "local"), ["Studio"]);
  assert.equal(listed.unread, 1);
});

test("a notice about this server has no chat: it keeps its Settings target, reloads and is never hidden by project", async () => {
  const file = tmpFile();
  const store = createNotificationStore({ file });
  const joined = await store.add(input(1, {
    key: "tunnel-invitation-used:pair-1", kind: "message", sessionId: "", projectId: "",
    title: "Pat joined Polyth", body: "Accepted your invitation",
    author: { userId: "usr_pat", name: "Pat" }, settings: { pageId: "users", itemId: "usr_pat" },
  }));
  assert.deepEqual(joined.settings, { pageId: "users", itemId: "usr_pat" });
  assert.equal(joined.sessionId, "");
  // Without a target the empty chat is still refused, and a malformed target is no target.
  await assert.rejects(() => store.add(input(2, { sessionId: "", projectId: "" })), (error: { code?: string }) => error.code === "invalid-input");
  await assert.rejects(() => store.add(input(3, { sessionId: "", projectId: "", settings: { pageId: "" } })), (error: { code?: string }) => error.code === "invalid-input");
  const chat = await store.add(input(4, { settings: { pageId: "users" } }));
  assert.equal(chat.sessionId, "", "a Settings notice never also names a chat");

  const reloaded = (await createNotificationStore({ file }).list()).items;
  assert.deepEqual(reloaded.map((row) => row.settings), [{ pageId: "users", itemId: "usr_pat" }, { pageId: "users" }]);

  const { call } = routeHarness(store, () => new Set(["p1"]));
  const listed = (await call("GET", "/api/notifications")).payload as { items: NotificationRecord[]; unread: number };
  assert.deepEqual(listed.items.map((row) => row.id), [joined.id, chat.id]);
  assert.equal(listed.unread, 2);
});

test("a notice from the caller's own private room or the people room keeps its inbox row", async () => {
  // A tapped phone notification reads its row by id; a row hidden here left
  // the app on the chat it had restored instead of the private chat.
  const store = createNotificationStore({ file: tmpFile() });
  const own = await store.add(input(1, { projectId: "room-mine", key: "ses_a:completed:1" }));
  const people = await store.add(input(2, { projectId: "people", key: "ses_b:completed:2" }));
  const foreign = await store.add(input(3, { projectId: "room-theirs", key: "ses_c:completed:3" }));
  const registry = {
    privateRoom: (spaceId: string, parentId: string, ownerId: string) =>
      spaceId === "__isolated_test__" && parentId === "proj" && ownerId === "__isolated_test__" ? { id: "room-mine" } : undefined,
    peopleProject: (spaceId: string) => spaceId === "__isolated_test__" ? { id: "people" } : undefined,
  };
  const account = { userId: "__isolated_test__", spaceId: "__isolated_test__" };
  assert.deepEqual(notificationRoomProjects(registry, account, ["proj"]), ["room-mine", "people"]);
  assert.deepEqual(notificationRoomProjects(registry, account, []), ["people"], "a room follows its project off the list");
  assert.deepEqual(notificationRoomProjects(registry, { ...account, spaceId: "other" }, ["proj"]), []);

  const { call } = routeHarness(store, () =>
    shownNotificationProjects(["proj", ...notificationRoomProjects(registry, account, ["proj"])]));
  assert.equal((await call("GET", `/api/notifications/${own.id}`)).status, 200);
  assert.equal((await call("GET", `/api/notifications/${people.id}`)).status, 200);
  assert.equal((await call("GET", `/api/notifications/${foreign.id}`)).status, 404);
  const listed = (await call("GET", "/api/notifications")).payload as { items: NotificationRecord[] };
  assert.deepEqual(listed.items.map((r) => r.id), [own.id, people.id]);
});
