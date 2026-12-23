// The reminder notification kind: on by default (also once for a profile saved
// before it existed), drawn like every other kind, accepted from the live
// socket; and a live record with its own clip plays that clip instead of the
// completion ding, which stays the fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { Window } from "happy-dom";
import type { NotificationRecord } from "@polyth/contracts";

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom as unknown as typeof globalThis & Window,
  document: dom.document as unknown as Document,
  location: dom.location,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Node: dom.Node,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (callback: FrameRequestCallback) =>
    setTimeout(() => callback(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
Object.defineProperty(globalThis, "navigator", { value: dom.navigator, configurable: true });
Object.defineProperty(globalThis, "localStorage", { value: dom.localStorage, configurable: true });
let visibility = "visible";
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });

// Two audio paths, told apart by their context: the record's clip plays through
// the cue preview (`globalThis.AudioContext`), the ding through the window's.
const played = { clip: 0, ding: 0 };
function audioContext(kind: keyof typeof played) {
  return class {
    state = "running";
    destination = {};
    createBufferSource() {
      const source = {
        buffer: null as unknown,
        onended: null as (() => void) | null,
        connect() {},
        disconnect() {},
        stop() {},
        start() { played[kind]++; queueMicrotask(() => source.onended?.()); },
      };
      return source;
    }
    decodeAudioData() { return Promise.resolve({ duration: 0.1 }); }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
  };
}
Object.assign(globalThis, { AudioContext: audioContext("clip") });
Object.assign(dom, { AudioContext: audioContext("ding") });

const clip = `polyth-cue-${"a".repeat(20)}.wav`;
const audioRequests: string[] = [];
let audioStatus = 200;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("/notification-sounds/audio/")) {
    audioRequests.push(url);
    return new Response(new Uint8Array(16), { status: audioStatus });
  }
  return Response.json({ updated: 1, unread: 0, items: [] });
}) as typeof fetch;

register("./tsxHooks.mjs", import.meta.url);
const { alertPersonMessage, signalledKinds } = await import("../src/notify.ts");
const { parseUiSettings, setUiSettings, UI_DEFAULTS } = await import("../src/uiPrefs.ts");
const { isSyncInbound } = await import("../src/sync.ts");
const { NOTIFICATION_KIND_LABELS } = await import("../src/notificationCentre.ts");
const { CENTRE_NOTICE_KIND } = await import("../src/components/NotificationCentre.tsx");
const { NOTIFICATION_KIND_ICON } = await import("../src/notify/NotificationGlyph.tsx");
const { DEFAULT_DURATION, resetNotifications } = await import("../src/notify/store.ts");

let rows = 0;
const row = (kind: NotificationRecord["kind"], sound?: string): NotificationRecord => ({
  id: `r${++rows}`, key: `${kind}:${rows}`, kind, sessionId: "chat-a", projectId: "p1",
  title: "Reminder", body: "Water the plants", ts: Date.now(), read: false,
  ...(sound ? { sound } : {}),
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

async function arrive(record: NotificationRecord): Promise<{ clip: number; ding: number; requests: number }> {
  played.clip = 0;
  played.ding = 0;
  audioRequests.length = 0;
  alertPersonMessage(record);
  await settle();
  return { ...played, requests: audioRequests.length };
}

const choose = (notifyKinds: NotificationRecord["kind"][]) => setUiSettings({ notifySound: true, notifyKinds });

test("reminder is on by default and switched on once for an older profile", () => {
  assert.ok(UI_DEFAULTS.notifyKinds.includes("reminder"));
  const older = parseUiSettings(JSON.stringify({ notifyKinds: ["completed"], notifyKindsVersion: 3 }));
  assert.deepEqual(older.notifyKinds, ["completed", "reminder"]);
  const optedOut = parseUiSettings(JSON.stringify({ notifyKinds: ["completed"], notifyKindsVersion: older.notifyKindsVersion }));
  assert.deepEqual(optedOut.notifyKinds, ["completed"]);
});

test("reminder has a label, glyph, duration, centre mapping and passes the socket check", () => {
  assert.ok(NOTIFICATION_KIND_LABELS.reminder.trim());
  assert.ok(NOTIFICATION_KIND_ICON.reminder);
  assert.equal(DEFAULT_DURATION.reminder, DEFAULT_DURATION.message);
  assert.equal(CENTRE_NOTICE_KIND.reminder, "reminder");
  assert.ok(isSyncInbound({ type: "notification/added", notification: row("reminder", clip) }));
});

test("a package project notice (empty sessionId) passes the socket check; a frame naming neither does not", () => {
  const base = row("reminder");
  assert.ok(isSyncInbound({ type: "notification/added", notification: { ...base, sessionId: "" } }));
  assert.ok(!isSyncInbound({ type: "notification/added", notification: { ...base, sessionId: "", projectId: "" } }));
});

test("a record's clip plays once, from the audio route, without the ding", async () => {
  choose(["reminder", "message"]);
  const reminder = row("reminder", clip);
  assert.deepEqual(await arrive(reminder), { clip: 1, ding: 0, requests: 1 });
  assert.deepEqual(await arrive(reminder), { clip: 0, ding: 0, requests: 0 });
  // A person's message would ding; its own clip takes the ding's place.
  resetNotifications();
  assert.deepEqual(await arrive(row("message", clip)), { clip: 1, ding: 0, requests: 1 });
  assert.deepEqual(await arrive(row("message")), { clip: 0, ding: 1, requests: 0 });
});

test("a clip that cannot be fetched falls back to the ding", async () => {
  choose(["reminder"]);
  audioStatus = 404;
  assert.deepEqual(await arrive(row("reminder", clip)), { clip: 0, ding: 1, requests: 1 });
  audioStatus = 200;
});

test("no clip on a hidden page or for a kind the person switched off", async () => {
  choose(["reminder", "message"]);
  visibility = "hidden";
  assert.deepEqual(await arrive(row("reminder", clip)), { clip: 0, ding: 0, requests: 0 });
  visibility = "visible";
  choose(["completed"]);
  assert.deepEqual(await arrive(row("reminder", clip)), { clip: 0, ding: 0, requests: 0 });
});

test("presence tells the server which kinds this page rings for or shows by itself", () => {
  const all: NotificationRecord["kind"][] = ["completed", "failed", "question", "reminder"];
  const holder = globalThis as unknown as { Notification?: unknown };
  const before = holder.Notification;
  try {
    holder.Notification = { permission: "granted" };
    visibility = "visible";
    setUiSettings({ notifySound: false, notifyOnComplete: false, notifyKinds: all });
    assert.deepEqual(signalledKinds(), ["reminder", "mention", "message"], "cards on screen, nothing else");
    setUiSettings({ notifySound: true });
    assert.deepEqual(signalledKinds(), ["completed", "failed", "reminder", "mention", "message"], "the ding counts");
    visibility = "hidden";
    assert.deepEqual(signalledKinds(), ["completed", "failed"], "no card on a hidden page");
    setUiSettings({ notifySound: false, notifyOnComplete: true, notifyOnlyWhenHidden: true });
    assert.deepEqual(signalledKinds(), all, "its own OS notifications");
    visibility = "visible";
    assert.deepEqual(signalledKinds(), ["reminder", "mention", "message"], "OS notifications only while hidden");
    visibility = "hidden";
    holder.Notification = { permission: "denied" };
    assert.deepEqual(signalledKinds(), [], "nothing can show");
  } finally {
    visibility = "visible";
    holder.Notification = before;
    setUiSettings({ notifySound: UI_DEFAULTS.notifySound, notifyOnComplete: UI_DEFAULTS.notifyOnComplete, notifyOnlyWhenHidden: UI_DEFAULTS.notifyOnlyWhenHidden, notifyKinds: UI_DEFAULTS.notifyKinds });
  }
});
