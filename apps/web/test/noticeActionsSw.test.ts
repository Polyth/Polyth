// Service worker: buttons on package notices (`polyth:notice:<id>`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../sw.js", import.meta.url), "utf8");

interface Ev { action?: string; data?: { json(): unknown }; notification?: { data?: Record<string, unknown>; close(): void }; waitUntil?(p: Promise<unknown>): void }

function harness(opts: { windows?: "none" | "hidden" | "visible"; fetch?: "ok" | "500" | "throw" } = {}) {
  const listeners = new Map<string, (event: Ev) => void>();
  const shown: Array<{ title: string; options: Record<string, unknown> }> = [];
  const opened: string[] = [];
  const posted: unknown[] = [];
  const fetches: Array<{ url: string; method?: string }> = [];
  const win = { visibilityState: opts.windows === "visible" ? "visible" : "hidden", focus: async () => undefined, postMessage: (m: unknown) => posted.push(m) };
  const self = {
    addEventListener: (type: string, l: (e: Ev) => void) => listeners.set(type, l),
    skipWaiting: () => undefined,
    clients: {
      claim: async () => undefined,
      matchAll: async () => (opts.windows && opts.windows !== "none" ? [win] : []),
      openWindow: async (url: string) => { opened.push(url); },
    },
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => { shown.push({ title, options }); },
      getNotifications: async () => [],
    },
  };
  const fetchFn = async (url: string, init: { method?: string } = {}) => {
    fetches.push({ url, method: init.method });
    if (opts.fetch === "throw") throw new Error("offline");
    const status = opts.fetch === "500" ? 500 : 200;
    return { ok: status === 200, status };
  };
  runInNewContext(source, { self, fetch: fetchFn });
  const dispatch = async (type: string, event: Ev) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p) => { work = Promise.resolve(p); } });
    await work;
  };
  return { dispatch, shown, opened, posted, fetches };
}

/** Values built inside the worker's realm compare by structure only after a round trip. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const buttons = [{ id: "done", title: "Done", mode: "background" }, { id: "open", title: "Open it", mode: "open" }];
const noticePayload = { kind: "reminder", sessionId: "", projectId: "p1", title: "T", body: "B", tag: "polyth-reminder-k", notificationId: "n-1", actions: buttons };
const click = (data: Record<string, unknown>, action = "") => ({ action, notification: { data, close: () => undefined } });
const shownData = async (payload: Record<string, unknown>) => {
  const h = harness();
  await h.dispatch("push", { data: { json: () => payload } });
  return { h, note: h.shown[0]! };
};

test("a push with buttons shows them and records what a click needs", async () => {
  const { note } = await shownData(noticePayload);
  assert.deepEqual(plain(note.options.actions), [
    { action: "polyth:notice:done", title: "Done" },
    { action: "polyth:notice:open", title: "Open it" },
  ]);
  const data = note.options.data as Record<string, unknown>;
  assert.equal(data.notificationId, "n-1");
  assert.equal(data.projectId, "p1");
  assert.deepEqual(plain(data.noticeActions), [{ id: "done", mode: "background" }, { id: "open", mode: "open" }]);
});

test("without buttons, or with malformed ones, no notice action is offered", async () => {
  for (const payload of [
    { ...noticePayload, actions: undefined },
    { ...noticePayload, notificationId: undefined },
    { ...noticePayload, actions: [{ id: "Bad Id", title: "X", mode: "open" }, { id: "ok", title: "", mode: "open" }, { id: "ok", title: "X", mode: "later" }] },
  ]) {
    const { note } = await shownData(payload);
    assert.deepEqual(plain(note.options.actions), []);
  }
});

test("permission and question pushes keep their own actions", async () => {
  const { note } = await shownData({ kind: "permission", sessionId: "s1", requestId: "r1", title: "T", body: "B", tag: "t", notificationId: "n-2" });
  assert.deepEqual(plain(note.options.actions), [
    { action: "polyth:permission-once", title: "Allow once" },
    { action: "polyth:permission-reject", title: "Deny" },
  ]);
});

test("a background button posts to the action route and a 200 settles it without opening Polyth", async () => {
  const { h, note } = await shownData(noticePayload);
  await h.dispatch("notificationclick", click(note.options.data as Record<string, unknown>, "polyth:notice:done"));
  assert.deepEqual(plain(h.fetches), [{ url: "/api/notifications/n-1/actions/done", method: "POST" }]);
  assert.deepEqual(plain([h.opened, h.posted]), [[], []]);
});

test("a failed background press opens Polyth at the notification's project", async () => {
  for (const fetch of ["500", "throw"] as const) {
    const h = harness({ fetch, windows: "hidden" });
    await h.dispatch("notificationclick", click({ ...noticePayload, noticeActions: [{ id: "done", mode: "background" }], notificationId: "n-1", projectId: "p1", sessionId: "" }, "polyth:notice:done"));
    assert.deepEqual(plain(h.posted), [{ type: "polyth:open-target", projectId: "p1", notificationId: "n-1" }]);
    const bare = harness({ fetch, windows: "none" });
    await bare.dispatch("notificationclick", click({ notificationId: "n-1", projectId: "p1", sessionId: "", noticeActions: [{ id: "done", mode: "background" }] }, "polyth:notice:done"));
    assert.deepEqual(plain(bare.opened), ["/?project=p1"]);
  }
});

test("an open button tells a window to perform it, or starts Polyth with the notice in the address", async () => {
  const data = { notificationId: "n-1", projectId: "p1", sessionId: "", noticeActions: buttons.map(({ id, mode }) => ({ id, mode })) };
  const live = harness({ windows: "hidden" });
  await live.dispatch("notificationclick", click(data, "polyth:notice:open"));
  assert.deepEqual(plain(live.posted), [{ type: "polyth:notice-action", notificationId: "n-1", actionId: "open" }]);
  assert.deepEqual(plain(live.fetches), []);
  const cold = harness({ windows: "none" });
  await cold.dispatch("notificationclick", click(data, "polyth:notice:open"));
  assert.deepEqual(plain(cold.opened), ["/?notice=n-1&noticeAction=open"]);
  assert.deepEqual(plain(cold.fetches), [], "never a fetch before openWindow");
});

test("an action the notification did not offer is not posted", async () => {
  const h = harness();
  await h.dispatch("notificationclick", click({ notificationId: "n-1", projectId: "p1", noticeActions: [{ id: "done", mode: "background" }] }, "polyth:notice:other"));
  assert.deepEqual(plain(h.fetches), []);
});

test("a body tap: a chat opens as before; a project-only notice opens the project", async () => {
  const chat = harness({ windows: "hidden" });
  await chat.dispatch("notificationclick", click({ sessionId: "s1", projectId: "p1", notificationId: "n-1" }));
  assert.deepEqual(plain(chat.posted), [{ type: "polyth:open-session", sessionId: "s1" }]);
  const project = harness({ windows: "hidden" });
  await project.dispatch("notificationclick", click({ sessionId: "", projectId: "p1", notificationId: "n-1" }));
  assert.deepEqual(plain(project.posted), [{ type: "polyth:open-target", projectId: "p1", notificationId: "n-1" }]);
  const cold = harness({ windows: "none" });
  await cold.dispatch("notificationclick", click({ sessionId: "", projectId: "p1" }));
  assert.deepEqual(plain(cold.opened), ["/?project=p1"]);
  const neither = harness({ windows: "none" });
  await neither.dispatch("notificationclick", click({}));
  assert.deepEqual(plain(neither.opened), ["/"]);
});

test("a body tap with noticeTap performs it through the notice action path, keeps the buttons and opens no fetch before the window", async () => {
  const { note } = await shownData({ ...noticePayload, noticeTap: "peek" });
  const data = plain(note.options.data) as Record<string, unknown>;
  assert.equal(data.noticeTap, "peek");
  assert.deepEqual(plain(note.options.actions), [
    { action: "polyth:notice:done", title: "Done" },
    { action: "polyth:notice:open", title: "Open it" },
  ], "a tap is not drawn as a button");
  const live = harness({ windows: "hidden" });
  await live.dispatch("notificationclick", click(data));
  assert.deepEqual(plain(live.posted), [{ type: "polyth:notice-action", notificationId: "n-1", actionId: "peek" }]);
  assert.deepEqual(plain(live.fetches), [], "no fetch before the window");
  const cold = harness({ windows: "none" });
  await cold.dispatch("notificationclick", click(data));
  assert.deepEqual(plain(cold.opened), ["/?notice=n-1&noticeAction=peek"]);
  assert.deepEqual(plain(cold.fetches), [], "never a fetch before openWindow");
  // A button on the same notification still works after the tap payload.
  await live.dispatch("notificationclick", click(data, "polyth:notice:done"));
  assert.deepEqual(plain(live.fetches), [{ url: "/api/notifications/n-1/actions/done", method: "POST" }]);
});

test("an invalid noticeTap is dropped, so a body tap opens the notice as before", async () => {
  const { h, note } = await shownData({ ...noticePayload, noticeTap: "Bad Id" });
  const data = plain(note.options.data) as Record<string, unknown>;
  assert.equal(data.noticeTap, "");
  await h.dispatch("notificationclick", click(data));
  assert.deepEqual(plain(h.opened), ["/?project=p1"], "the project opens as before");
  assert.deepEqual(plain(h.fetches), []);
});
