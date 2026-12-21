import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ClientDiagnosticEvent, WebNotificationInput, WebPackageHost } from "@polyth/web-sdk";
import { bindNotification } from "../src/web/notification.ts";
import {
  PRIOR_KEY, STORAGE_KEY, TAB_KEY, createStream, splitEvents,
  type StreamDeps, type StreamSocket, type StreamStorage,
} from "../src/web/stream.ts";
import DeviceDiagnosticsPage from "../widgets/DeviceDiagnosticsPage.ts";
import { DEVICE_DEBUG_CATALOGS, deviceDebugStrings } from "../widgets/strings.ts";

class FakeSocket implements StreamSocket {
  readyState = 0;
  sent: Array<Record<string, any>> = [];
  closedWith: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly url: string;
  constructor(url: string) { this.url = url; }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  close(code?: number) { this.readyState = 3; this.closedWith = code ?? 1005; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}

const memory = (): StreamStorage & { map: Map<string, string> } => {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } };
};

const ev = (seq: number, data?: Record<string, string>): ClientDiagnosticEvent =>
  ({ seq, at: 1000 + seq, kind: "route", name: "go", ...(data ? { data } : {}) });

function rig(options: { backlog?: ClientDiagnosticEvent[]; random?: number } = {}) {
  let t = 1_000_000;
  const timers: Array<{ id: number; at: number; fn: () => void; every?: number }> = [];
  let nextId = 1;
  const sockets: FakeSocket[] = [];
  const posts: Array<{ path: string; body: any; at: number }> = [];
  const respond: { ticket: (n: number) => { status: number; json: Record<string, unknown> } } = {
    ticket: (n) => ({ status: 200, json: { ticket: `T${n}`, expiresAt: t + 3_600_000 } }),
  };
  const local = memory();
  const session = memory();
  const listeners = new Set<(event: ClientDiagnosticEvent) => void>();
  let snapshots = 0;
  let visibility: "visible" | "hidden" = "visible";
  const visibilityListeners = new Set<() => void>();
  const pagehide = new Set<() => void>();
  let tickets = 0;
  const deps: StreamDeps = {
    diagnostics: {
      subscribe(listener) {
        listeners.add(listener);
        for (const event of options.backlog ?? []) listener(event);
        return () => { listeners.delete(listener); };
      },
      snapshot: () => ({ at: ++snapshots, build: "b1", platform: "browser" }) as never,
    },
    async post(path, body) {
      posts.push({ path, body, at: t });
      if (path.endsWith("/ticket")) return respond.ticket(++tickets);
      return { status: 200, json: { ok: true } };
    },
    socketUrl: (ticket) => `ws://x/ws/device-debug?ticket=${ticket}`,
    openSocket(url) { const s = new FakeSocket(url); sockets.push(s); return s; },
    local, session,
    now: () => t,
    random: () => options.random ?? 1,
    randomUUID: () => "123e4567-e89b-12d3-a456-426614174000",
    setTimeout(fn, ms) { const id = nextId++; timers.push({ id, at: t + ms, fn }); return id; },
    clearTimeout(handle) { const i = timers.findIndex((x) => x.id === handle); if (i >= 0) timers.splice(i, 1); },
    setInterval(fn, ms) { const id = nextId++; timers.push({ id, at: t + ms, fn, every: ms }); return id; },
    clearInterval(handle) { const i = timers.findIndex((x) => x.id === handle); if (i >= 0) timers.splice(i, 1); },
    visibility: () => visibility,
    onVisibility(l) { visibilityListeners.add(l); return () => { visibilityListeners.delete(l); }; },
    onPageHide(l) { pagehide.add(l); return () => { pagehide.delete(l); }; },
  };
  const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };
  const advance = async (ms: number) => {
    const end = t + ms;
    for (;;) {
      const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      t = due.at;
      if (due.every) due.at += due.every; else timers.splice(timers.indexOf(due), 1);
      due.fn();
      await settle();
    }
    t = end;
    await settle();
  };
  const stream = createStream(deps);
  return {
    stream, sockets, posts, respond, local, session, advance, settle, listeners,
    emit: (event: ClientDiagnosticEvent) => { for (const l of [...listeners]) l(event); },
    setVisibility(v: "visible" | "hidden") { visibility = v; for (const l of [...visibilityListeners]) l(); },
    pagehide: () => { for (const l of [...pagehide]) l(); },
    now: () => t,
    snapshots: () => snapshots,
    /** Start, open the socket and deliver the welcome frame. */
    async connect() {
      stream.start();
      await settle();
      const s = sockets.at(-1)!;
      s.open();
      s.receive({ type: "welcome", expiresAt: t + 3_000_000 });
      return s;
    },
  };
}

test("switch on requests a fresh ticket and opens the socket", async () => {
  const r = rig();
  r.stream.start();
  await r.settle();
  assert.equal(r.posts[0]!.path, "/api/device-debug/ticket");
  assert.equal(r.posts[0]!.body.fresh, true);
  assert.match(r.posts[0]!.body.tabId, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(r.session.map.get(TAB_KEY), r.posts[0]!.body.tabId);
  assert.equal(r.sockets.length, 1);
  assert.equal(r.sockets[0]!.url, "ws://x/ws/device-debug?ticket=T1");
  assert.equal(r.stream.getState().status, "connecting");
  assert.equal(JSON.parse(r.local.map.get(STORAGE_KEY)!).enabled, true);
  r.sockets[0]!.open();
  r.sockets[0]!.receive({ type: "welcome", expiresAt: r.now() + 1000 });
  assert.equal(r.stream.getState().status, "connected");
  r.stream.dispose();
});

test("sends hello, snapshot, prior-page events, then batched events", async () => {
  const r = rig({ backlog: [ev(10), ev(11)] });
  r.local.setItem(STORAGE_KEY, JSON.stringify({ enabled: true, expiresAt: r.now() + 600_000 }));
  r.session.setItem(PRIOR_KEY, JSON.stringify([ev(1), ev(2)]));
  r.stream.boot();
  await r.settle();
  const s = r.sockets[0]!;
  s.open();
  assert.deepEqual(s.sent.map((f) => f.type), ["hello", "snapshot", "events", "events"]);
  assert.equal(s.sent[0]!.platform, "browser");
  assert.equal(s.sent[0]!.build, "b1");
  assert.equal(s.sent[2]!.priorPage, true);
  assert.deepEqual(s.sent[2]!.events.map((e: ClientDiagnosticEvent) => e.seq), [1, 2]);
  assert.equal(s.sent[3]!.priorPage, false);
  assert.deepEqual(s.sent[3]!.events.map((e: ClientDiagnosticEvent) => e.seq), [10, 11]);
  r.emit(ev(12));
  assert.equal(s.sent.length, 4, "batched, not sent at once");
  await r.advance(250);
  assert.equal(s.sent.length, 5);
  assert.deepEqual(s.sent[4]!.events.map((e: ClientDiagnosticEvent) => e.seq), [12]);
  r.stream.dispose();
});

test("splits batches above 200 events or 64 KB", () => {
  const many = Array.from({ length: 450 }, (_, i) => ev(i));
  const counts = splitEvents(many, false).map((f) => JSON.parse(f).events.length);
  assert.deepEqual(counts, [200, 200, 50]);
  const big = Array.from({ length: 40 }, (_, i) => ev(i, { text: "x".repeat(5000) }));
  const frames = splitEvents(big, true);
  assert.ok(frames.length > 1);
  for (const frame of frames) {
    assert.ok(new TextEncoder().encode(frame).length <= 64 * 1024);
    assert.equal(JSON.parse(frame).priorPage, true);
  }
  assert.equal(frames.reduce((n, f) => n + JSON.parse(f).events.length, 0), 40);
});

test("answers snapshot/request with a fresh snapshot", async () => {
  const r = rig();
  const s = await r.connect();
  const before = r.snapshots();
  s.sent.length = 0;
  s.receive({ type: "snapshot/request" });
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]!.type, "snapshot");
  assert.equal(r.snapshots(), before + 1);
  assert.equal(s.sent[0]!.snapshot.at, before + 1);
  r.stream.dispose();
});

test("read blinks the notification", async () => {
  const r = rig();
  const shown: Array<{ input: WebNotificationInput; updates: any[]; dismissed: number }> = [];
  const off = bindNotification(r.stream, {
    notifications: {
      show(input) {
        const entry = { input, updates: [] as any[], dismissed: 0 };
        shown.push(entry);
        return { id: "device-debug", update: (patch) => { entry.updates.push(patch); }, dismiss: () => { entry.dismissed += 1; } };
      },
    },
    copy: { title: (m) => `Agents can see this device · ${m} min`, read: (m) => `Read just now · ${m}`, stop: "Stop", dismiss: "Stop sharing" },
    now: r.now,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as never),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as never),
  });
  assert.equal(shown.length, 0, "nothing while off");
  const s = await r.connect();
  assert.equal(shown.length, 1);
  assert.equal(shown[0]!.input.duration, "sticky");
  assert.match(String(shown[0]!.input.title), /Agents can see this device · 60 min/);
  assert.match(shown[0]!.updates.at(-1).title, /· 50 min/, "the welcome frame sets the real end");
  s.receive({ type: "read" });
  assert.match(shown[0]!.updates.at(-1).title, /^Read just now/);
  assert.equal(shown[0]!.updates.at(-1).data["device-debug-read"], "true");
  await new Promise((resolve) => setTimeout(resolve, 2100));
  const last = shown[0]!.updates.at(-1);
  assert.match(last.title, /^Agents can see/);
  assert.equal(last.data["device-debug-read"], "false");
  // Closing it (the person's own dismissal) stops sharing.
  shown[0]!.input.onDismiss?.("user");
  await r.settle();
  assert.equal(r.posts.at(-1)!.path, "/api/device-debug/stop");
  assert.equal(r.stream.getState().status, "off");
  off();
  r.stream.dispose();
});

test("expired and stopped switch off without reconnecting", async () => {
  for (const type of ["expired", "stopped"] as const) {
    const r = rig();
    const s = await r.connect();
    s.receive({ type });
    assert.equal(r.stream.getState().status, "off", type);
    assert.equal(s.closedWith, 1000);
    assert.equal(r.local.map.has(STORAGE_KEY), false);
    assert.equal(r.listeners.size, 0, "diagnostics unsubscribed");
    const posts = r.posts.length;
    await r.advance(120_000);
    assert.equal(r.posts.length, posts, type);
    assert.equal(r.sockets.length, 1, type);
  }
});

test("reconnects with capped backoff and pauses while hidden", async () => {
  const r = rig({ random: 1 });
  r.respond.ticket = () => ({ status: 500, json: {} });
  r.stream.start();
  await r.settle();
  const t0 = r.now();
  await r.advance(300_000);
  const gaps = r.posts.map((p, i) => i === 0 ? 0 : p.at - r.posts[i - 1]!.at).slice(1, 8);
  assert.deepEqual(gaps, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  // No ticket ever succeeded, so the grant is not started yet: the retries stay fresh.
  assert.ok(r.posts.every((p) => p.body.fresh === true));
  assert.ok(r.posts[0]!.at === t0);
  r.stream.dispose();

  const h = rig({ random: 1 });
  const s = await h.connect();
  h.setVisibility("hidden");
  s.drop();
  assert.equal(h.stream.getState().status, "reconnecting");
  const posts = h.posts.length;
  await h.advance(100_000);
  assert.equal(h.posts.length, posts, "no attempt while hidden");
  h.setVisibility("visible");
  await h.settle();
  assert.equal(h.posts.length, posts + 1);
  assert.equal(h.posts.at(-1)!.body.fresh, false);
  assert.equal(h.sockets.length, 2);
  h.stream.dispose();
});

test("409 expired on reconnect switches off", async () => {
  const r = rig();
  const s = await r.connect();
  r.respond.ticket = () => ({ status: 409, json: { error: "expired" } });
  s.drop();
  await r.advance(1000);
  assert.equal(r.stream.getState().status, "off");
  assert.equal(r.stream.getState().reason, "expired");
  assert.equal(r.local.map.has(STORAGE_KEY), false);
  const posts = r.posts.length;
  await r.advance(120_000);
  assert.equal(r.posts.length, posts);
});

test("stop posts /stop and clears stored state", async () => {
  const r = rig();
  const s = await r.connect();
  r.session.setItem(PRIOR_KEY, "[]");
  await r.stream.stop();
  assert.equal(r.posts.at(-1)!.path, "/api/device-debug/stop");
  assert.equal(r.stream.getState().status, "off");
  assert.equal(s.closedWith, 1000);
  assert.equal(r.local.map.has(STORAGE_KEY), false);
  assert.equal(r.session.map.has(PRIOR_KEY), false);
  await r.advance(120_000);
  assert.equal(r.sockets.length, 1);
});

test("resumes after reload with fresh:false and sends prior events first", async () => {
  const r = rig({ backlog: [ev(50)] });
  r.session.setItem(TAB_KEY, "tab-from-before");
  r.local.setItem(STORAGE_KEY, JSON.stringify({ enabled: true, expiresAt: r.now() + 900_000 }));
  r.session.setItem(PRIOR_KEY, JSON.stringify([ev(1), ev(2), ev(3)]));
  r.stream.boot();
  await r.settle();
  assert.equal(r.posts[0]!.body.fresh, false);
  assert.equal(r.posts[0]!.body.tabId, "tab-from-before");
  const s = r.sockets[0]!;
  s.open();
  const frames = s.sent.filter((f) => f.type === "events");
  assert.equal(frames[0]!.priorPage, true);
  assert.deepEqual(frames[0]!.events.map((e: ClientDiagnosticEvent) => e.seq), [1, 2, 3]);
  assert.equal(frames[1]!.priorPage, false);
  assert.equal(r.session.map.has(PRIOR_KEY), false, "prior events are deleted once sent");
  // pagehide writes the last events for the next load.
  r.emit(ev(51));
  r.pagehide();
  assert.deepEqual(JSON.parse(r.session.map.get(PRIOR_KEY)!).map((e: ClientDiagnosticEvent) => e.seq), [50, 51]);
  r.stream.dispose();
});

test("stale stored state is cleared on boot", async () => {
  const r = rig();
  r.local.setItem(STORAGE_KEY, JSON.stringify({ enabled: true, expiresAt: r.now() - 1 }));
  r.session.setItem(PRIOR_KEY, JSON.stringify([ev(1)]));
  r.stream.boot();
  await r.settle();
  assert.equal(r.posts.length, 0);
  assert.equal(r.sockets.length, 0);
  assert.equal(r.local.map.has(STORAGE_KEY), false);
  assert.equal(r.session.map.has(PRIOR_KEY), false);
  assert.equal(r.stream.getState().status, "off");
});

test("403 shows the not-allowed message and turns the switch off", async () => {
  const r = rig();
  r.respond.ticket = () => ({ status: 403, json: { error: "forbidden" } });
  r.stream.start();
  await r.settle();
  assert.equal(r.stream.getState().status, "off");
  assert.equal(r.stream.getState().reason, "forbidden");
  assert.equal(r.sockets.length, 0);
  assert.equal(r.local.map.has(STORAGE_KEY), false);
  const host = fakeHost();
  const html = renderToStaticMarkup(createElement(DeviceDiagnosticsPage, { host, stream: r.stream }));
  assert.ok(html.includes(deviceDebugStrings("en").forbidden));
  assert.match(html, /aria-checked="false"/);
});

test("no host.diagnostics disables the switch", () => {
  const html = renderToStaticMarkup(createElement(DeviceDiagnosticsPage, { host: fakeHost(), stream: null }));
  assert.match(html, /<button[^>]*role="switch"[^>]*disabled/);
  assert.match(html, /This version of the app can(’|&#x27;)t share diagnostics\./);
});

test("every locale carries every string", () => {
  const keys = Object.keys(deviceDebugStrings("en")).sort();
  assert.equal(Object.keys(DEVICE_DEBUG_CATALOGS).length, 12);
  for (const [locale, catalog] of Object.entries(DEVICE_DEBUG_CATALOGS)) {
    assert.deepEqual(Object.keys(catalog).sort(), keys, locale);
    for (const key of keys) assert.ok((catalog as Record<string, string>)[key]!.length > 0, `${locale}.${key}`);
  }
});

function fakeHost(): WebPackageHost {
  const el = (tag: string) => ({ children, ...props }: Record<string, any>) => createElement(tag, {}, props.label ?? props.title, props.hint, children);
  return {
    ui: {
      locale: { get: () => "en", translate: (key: string) => key },
      components: {
        Button: ({ children }: any) => createElement("button", {}, children),
        Switch: ({ checked, disabled, label }: any) => createElement("button", { role: "switch", "aria-checked": checked, disabled, "aria-label": label }),
        Notice: ({ children }: any) => createElement("div", { role: "note" }, children),
        SettingsRow: el("div"),
        SettingsSection: el("section"),
      },
    },
  } as unknown as WebPackageHost;
}
