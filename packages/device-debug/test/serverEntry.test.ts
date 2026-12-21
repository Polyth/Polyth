import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { once } from "node:events";
import { WebSocket } from "ws";
import type { AuthPrincipal, RequestIngress, RouteRequest } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import registerPackage, {
  DEVICE_DEBUG_REMOTE_ACCESS, attachDeviceDebugWs, deviceDebugRoutes,
} from "../src/serverEntry.ts";
import { principalKeyOf } from "../src/deviceKey.ts";
import { createDeviceDebugHub, type DeviceDebugHub } from "../src/hub.ts";

const SHARE = REMOTE_CAPABILITY.clientDiagnosticsShare;
const ingress: RequestIngress = { kind: "public-http", listenerId: "l", loopback: false, secure: true };
const space = { spaceId: "s1", userId: "u1" };

const ui = (id: string, accountGrants?: string[]): AuthPrincipal => ({
  kind: "ui-session", sessionId: `sess-${id}`, rememberedDeviceId: `dev-${id}`,
  ...(accountGrants ? { accountGrants } : {}),
} as AuthPrincipal);
const paired = (grants: string[]): AuthPrincipal => ({
  kind: "paired-device", deviceId: "pd", deviceEndpointId: "ep1", connectionId: "c1",
  transport: "direct", grants, grantRevision: 1,
});

function world() {
  const people = new Map<string, AuthPrincipal>();
  const who = (req: IncomingMessage) => String(req.headers["x-who"] ?? "");
  const identity = (req: IncomingMessage) => {
    const principal = people.get(who(req));
    return principal ? { authenticated: true, principal } : { authenticated: false, principal: { kind: "anonymous" } as AuthPrincipal };
  };
  return { people, who, identity };
}

function routeServer(handler: ReturnType<typeof deviceDebugRoutes>, w: ReturnType<typeof world>): Server {
  return createServer(async (req, res) => {
    const principal = w.people.get(w.who(req)) ?? ({ kind: "anonymous" } as AuthPrincipal);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const rc = {
      req, res, url: new URL(req.url ?? "/", "http://x"), path: (req.url ?? "").split("?")[0], method: req.method ?? "GET",
      ingress, principal, space,
      body: async () => (text ? JSON.parse(text) : {}),
      json: (code: number, body: unknown) => { res.statusCode = code; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); },
    } as unknown as RouteRequest;
    if (!(await handler(rc))) { res.statusCode = 404; res.end(); }
  });
}

async function listen(server: Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as { port: number }).port;
}
async function post(port: number, path: string, who: string, body: unknown = {}) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "x-who": who }, body: JSON.stringify(body) });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}
function open(port: number, who: string, ticket: string): Promise<{ ws: WebSocket } | { status: number }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/device-debug?ticket=${encodeURIComponent(ticket)}`, { headers: { "x-who": who } });
  return new Promise((resolve) => {
    ws.on("open", () => resolve({ ws }));
    ws.on("unexpected-response", (_req, res) => { resolve({ status: res.statusCode ?? 0 }); ws.terminate(); });
    ws.on("error", () => {});
  });
}
const ticketFor = async (port: number, who: string, tabId = "tab-aaaaaaaa") => {
  const r = await post(port, "/api/device-debug/ticket", who, { tabId, fresh: true });
  assert.equal(r.status, 200);
  return String(r.json.ticket);
};
const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.once("close", (code) => resolve(code)));

async function fullStack() {
  const w = world();
  const hub = createDeviceDebugHub({ now: Date.now });
  const server = routeServer(deviceDebugRoutes({ hub }), w);
  const stop = attachDeviceDebugWs(server, { hub, identity: w.identity, refreshPrincipal: (p) => p });
  const port = await listen(server);
  return { w, hub, server, port, stop };
}

test("upgrade: 403 without the capability (paired and guarded), 101 with it", async () => {
  const { w, hub, server, port } = await fullStack();
  try {
    w.people.set("none", paired([]));
    w.people.set("guarded", ui("g", []));
    w.people.set("share", paired([SHARE]));
    w.people.set("owner", ui("o"));
    // Tickets are issued for a principal that is allowed; a refused one never reaches the ticket step.
    const forgedForPaired = await ticketFor(port, "share");
    assert.deepEqual(await open(port, "none", forgedForPaired), { status: 403 });
    const forgedForGuarded = await ticketFor(port, "share", "tab-bbbbbbbb");
    assert.deepEqual(await open(port, "guarded", forgedForGuarded), { status: 403 });
    const good = await open(port, "share", await ticketFor(port, "share", "tab-cccccccc"));
    assert.ok("ws" in good);
    good.ws.close();
    const unguarded = await open(port, "owner", await ticketFor(port, "owner"));
    assert.ok("ws" in unguarded);
    unguarded.ws.close();
    assert.deepEqual(await open(port, "nobody", "x"), { status: 401 });
    // The capability gate runs before the ticket is touched: a valid ticket for
    // the refused principal is still unspent after the 403.
    for (const [name, principal] of [["none", paired([])], ["guarded", ui("g", [])]] as const) {
      const key = principalKeyOf(principal);
      const issued = hub.issueTicket({ owner: space, deviceKey: "device:x", principalKey: key, tabId: "tab-eeeeeeee", fresh: true });
      assert.ok(issued.ok);
      assert.deepEqual(await open(port, name, issued.ticket), { status: 403 });
      assert.ok(hub.consumeTicket(issued.ticket, key), `${name}: ticket untouched by the capability refusal`);
    }
  } finally { server.close(); server.closeAllConnections(); }
});

test("upgrade: a reused ticket and another principal's ticket are 403", async () => {
  const { w, server, port } = await fullStack();
  try {
    w.people.set("a", ui("a"));
    w.people.set("b", ui("b"));
    const t1 = await ticketFor(port, "a");
    const first = await open(port, "a", t1);
    assert.ok("ws" in first);
    assert.deepEqual(await open(port, "a", t1), { status: 403 });
    first.ws.close();
    const t2 = await ticketFor(port, "a", "tab-dddddddd");
    assert.deepEqual(await open(port, "b", t2), { status: 403 });
    assert.deepEqual(await open(port, "a", t2), { status: 403 }, "a refused attempt burns the ticket");
  } finally { server.close(); server.closeAllConnections(); }
});

test("a successful attach sends welcome with the grant end", async () => {
  const { w, server, port } = await fullStack();
  try {
    w.people.set("a", ui("a"));
    const ticket = await ticketFor(port, "a");
    // The welcome can arrive in the same tick as `open`, so listen from the start.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/device-debug?ticket=${encodeURIComponent(ticket)}`, { headers: { "x-who": "a" } });
    const frame = await new Promise<{ type: string; expiresAt: number }>((resolve, reject) => {
      ws.once("message", (raw) => resolve(JSON.parse(String(raw))));
      ws.once("error", reject);
    });
    assert.equal(frame.type, "welcome");
    const left = frame.expiresAt - Date.now();
    assert.ok(left > 59 * 60_000 && left <= 60 * 60_000, `expiresAt is about one hour away (${left})`);
    ws.close();
  } finally { server.close(); server.closeAllConnections(); }
});

test("frames flow into the hub; a bad frame closes 1003", async () => {
  const { w, hub, server, port } = await fullStack();
  try {
    w.people.set("a", ui("a"));
    const opened = await open(port, "a", await ticketFor(port, "a"));
    assert.ok("ws" in opened);
    const { ws } = opened;
    ws.send(JSON.stringify({ type: "hello", platform: "web", build: "1" }));
    ws.send(JSON.stringify({ type: "events", events: [{ seq: 1, at: 1, kind: "route", name: "go" }] }));
    await new Promise((r) => setTimeout(r, 50));
    const rows = hub.devices(space);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.platform, "web");
    assert.equal(hub.events(space, rows[0]!.streamId)?.events.length, 1);
    const code = closed(ws);
    ws.send(JSON.stringify({ type: "events", events: [{ seq: 1, at: 1, kind: "bogus", name: "x" }] }));
    assert.equal(await code, 1003);
  } finally { server.close(); server.closeAllConnections(); }
});

test("revoke closes the socket: paired-socket registry and the next-frame re-check", async () => {
  const w = world();
  const hub = createDeviceDebugHub({ now: Date.now });
  const clock = { t: Date.now() };
  const live = { ok: true };
  const binds: Array<() => void> = [];
  const server = createServer();
  attachDeviceDebugWs(server, {
    hub, now: () => clock.t, identity: w.identity,
    refreshPrincipal: (p) => live.ok ? p : null,
    pairedSockets: { bind: (_s: object, _p: AuthPrincipal, close: () => void) => { binds.push(close); }, unbind() {} } as never,
  });
  const port = await listen(server);
  const issue = (tabId: string) => {
    const t = hub.issueTicket({ owner: space, deviceKey: "device:ep1", principalKey: "paired-device||ep1", tabId, fresh: true });
    assert.ok(t.ok);
    return t.ticket;
  };
  try {
    w.people.set("p", paired([SHARE]));
    const a = await open(port, "p", issue("tab-aaaaaaaa"));
    assert.ok("ws" in a);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(binds.length, 1);
    const closeA = closed(a.ws);
    binds[0]!();
    assert.equal(await closeA, 4001);

    const b = await open(port, "p", issue("tab-bbbbbbbb"));
    assert.ok("ws" in b);
    live.ok = false;
    clock.t += 6000;
    const closeB = closed(b.ws);
    b.ws.send(JSON.stringify({ type: "stop" }));
    assert.equal(await closeB, 1008);
  } finally { server.close(); server.closeAllConnections(); }
});

test("onDisable closes sockets and clears the hub", async () => {
  const w = world();
  let provided: DeviceDebugHub | undefined;
  let httpCb: ((ctx: never) => void) | undefined;
  const host = {
    services: { provide: (_k: unknown, v: DeviceDebugHub) => { provided = v; } },
    onHttpServer: (cb: (ctx: never) => void) => { httpCb = cb; },
  };
  const pkg = registerPackage(host as never);
  const server = routeServer(async (rc) => (await pkg.routes?.(rc)) ?? false, w);
  httpCb!({ server, listenerId: "l", identity: w.identity, refreshPrincipal: (p: AuthPrincipal) => p, authorize: () => true, pairedSockets: { bind() {}, unbind() {} } } as never);
  await pkg.onEnable?.();
  const port = await listen(server);
  try {
    w.people.set("a", ui("a"));
    const opened = await open(port, "a", await ticketFor(port, "a"));
    assert.ok("ws" in opened);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(provided!.devices(space).length, 1);
    const gone = closed(opened.ws);
    await pkg.onDisable?.();
    await gone;
    assert.deepEqual(provided!.devices(space), []);
    assert.equal((await post(port, "/api/device-debug/ticket", "a", { tabId: "tab-aaaaaaaa" })).status, 404);
  } finally { server.close(); server.closeAllConnections(); }
});

test("ticket route: 429 after 10 per minute, 403 without a stable device key, stop purges", async () => {
  const { w, hub, server, port } = await fullStack();
  try {
    w.people.set("a", ui("a"));
    w.people.set("token", { kind: "access-token", tokenId: "t", tokenKind: "device", grants: [SHARE] } as AuthPrincipal);
    assert.equal((await post(port, "/api/device-debug/ticket", "token", { tabId: "tab-aaaaaaaa" })).status, 403);
    assert.equal((await post(port, "/api/device-debug/ticket", "a", { tabId: "bad tab" })).status, 400);
    for (let i = 0; i < 9; i += 1) assert.equal((await post(port, "/api/device-debug/ticket", "a", { tabId: "tab-aaaaaaaa" })).status, 200);
    const last = await post(port, "/api/device-debug/ticket", "a", { tabId: "tab-aaaaaaaa" });
    assert.equal(last.status, 429);
    const opened = await open(port, "a", String((await post(port, "/api/device-debug/ticket", "a", {})).json.ticket ?? ""));
    assert.ok("status" in opened);
    assert.deepEqual(hub.devices(space), []);
  } finally { server.close(); server.closeAllConnections(); }
});

test("stop route purges this device's streams", async () => {
  const { w, hub, server, port } = await fullStack();
  try {
    w.people.set("a", ui("a"));
    const opened = await open(port, "a", await ticketFor(port, "a"));
    assert.ok("ws" in opened);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hub.devices(space).length, 1);
    const gone = closed(opened.ws);
    assert.equal((await post(port, "/api/device-debug/stop", "a")).status, 200);
    await gone;
    assert.deepEqual(hub.devices(space), []);
  } finally { server.close(); server.closeAllConnections(); }
});

test("remote policy: ticket and stop need the diagnostics capability as mutations", () => {
  for (const rule of DEVICE_DEBUG_REMOTE_ACCESS.http) {
    assert.equal(rule.capability, SHARE);
    assert.equal(rule.mutation, true);
  }
  assert.deepEqual(DEVICE_DEBUG_REMOTE_ACCESS.routeScopes, ["device-debug"]);
  assert.equal(DEVICE_DEBUG_REMOTE_ACCESS.websocket?.[0]?.capability, SHARE);
});

test("ticket route refuses a paired principal without the capability even when the host lets the request through", async () => {
  const w = world();
  const hub = createDeviceDebugHub({ now: Date.now });
  const server = routeServer(deviceDebugRoutes({ hub }), w);
  const port = await listen(server);
  try {
    w.people.set("none", paired([]));
    w.people.set("share", paired([SHARE]));
    assert.equal((await post(port, "/api/device-debug/ticket", "none", { tabId: "tab-aaaaaaaa", fresh: true })).status, 403);
    assert.deepEqual(hub.devices(space), []);
    assert.equal((await post(port, "/api/device-debug/ticket", "share", { tabId: "tab-aaaaaaaa", fresh: true })).status, 200);
    assert.equal((await post(port, "/api/device-debug/stop", "none")).status, 200, "stop only reduces access");
  } finally { server.close(); server.closeAllConnections(); }
});
