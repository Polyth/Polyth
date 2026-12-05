import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthPrincipal, RouteRequest, SpaceContext } from "@polyth/contracts";
import { createTunnelStore } from "../src/index.ts";
import { TunnelEventBus } from "../src/events.ts";
import { tunnelRoutes } from "../src/serverEntry.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "polyth-tunnel-routes-"));

const SPACE: SpaceContext = {
  spaceId: "spc_test",
  spaceSlug: "test",
  userId: "usr_test",
  role: "owner",
  deployment: "local-trusted",
  storageDir: "/tmp/polyth-tunnel-test-space",
};

const request = (opts: {
  path: string;
  method?: string;
  principal: AuthPrincipal;
  body?: Record<string, unknown>;
  loopback?: boolean;
  ingressKind?: "public-http" | "polyth-link" | "internal";
  space?: SpaceContext;
}): { rc: RouteRequest; codes: number[]; bodies: unknown[] } => {
  const codes: number[] = [];
  const bodies: unknown[] = [];
  const loopback = opts.loopback ?? true;
  const ingress = opts.ingressKind === "polyth-link"
    ? { kind: "polyth-link" as const, connectionId: "c1", transport: "direct" as const }
    : opts.ingressKind === "internal"
      ? { kind: "internal" as const, serviceId: "other" }
      : { kind: "public-http" as const, listenerId: "public", loopback, secure: false };
  const rc: RouteRequest = {
    req: {} as never,
    res: {} as never,
    url: new URL(`http://polyth.test${opts.path}`),
    path: opts.path.split("?")[0]!,
    method: opts.method ?? "GET",
    ingress,
    principal: opts.principal,
    space: opts.space ?? SPACE,
    requireCapability() {},
    body: async () => opts.body ?? {},
    json(code, body) { codes.push(code); bodies.push(body); },
  };
  return { rc, codes, bodies };
};

test("pairing and identity rotation stay local-admin; paired devices only reach status/diagnostics", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const events = new TunnelEventBus();
  let recoveryAttempts = 0;
  const routes = tunnelRoutes({
    store,
    events,
    host: () => null,
    ensureHost: async () => { recoveryAttempts++; return null; },
    connections: new Map(),
    status: async () => ({ hostFingerprint: "abcd", identityAvailable: false, pairingAvailable: false }),
    diagnostics: async () => ({ packageStatus: "host-binary-missing", recentErrors: [] }),
    closeDeviceSockets() {},
  });

  const paired: AuthPrincipal = {
    kind: "paired-device",
    deviceId: "dev-1",
    deviceEndpointId: "ep",
    connectionId: "c1",
    transport: "direct",
    grants: ["tunnel.status.read"],
    grantRevision: 1,
  };

  const status = request({ path: "/api/tunnel/status", principal: paired });
  assert.equal(await routes(status.rc), true);
  assert.deepEqual(status.codes, [200]);

  const diagnostics = request({ path: "/api/tunnel/diagnostics", principal: paired });
  assert.equal(await routes(diagnostics.rc), true);
  assert.deepEqual(diagnostics.codes, [200]);

  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/pairing", method: "POST", principal: paired, body: { profile: "interact" } }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );
  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/identity/rotate", method: "POST", principal: paired }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );
  await assert.rejects(
    () => routes(request({
      path: "/api/tunnel/pairing",
      method: "POST",
      principal: { kind: "anonymous" },
      body: { profile: "full-remote" },
    }).rc),
    (error: Error & { code?: string }) => error.code === "unauthorized",
  );

  const local = request({
    path: "/api/tunnel/pairing",
    method: "POST",
    principal: { kind: "local-user", trustedLoopback: true },
    body: { profile: "interact" },
  });
  assert.equal(recoveryAttempts, 0, "unauthorized callers must not start host recovery");
  assert.equal(await routes(local.rc), true);
  assert.deepEqual(local.codes, [503]);
  assert.equal(recoveryAttempts, 1);
  store.close();
});

test("pairing and paired-device administration are scoped to the active account", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const events = new TunnelEventBus();
  const host = {
    available: true,
    request: async (method: string) => method === "pairing.create"
      ? { pairing: { id: "pair-user" } }
      : { ok: true },
  } as never;
  const routes = tunnelRoutes({
    store,
    events,
    host: () => host,
    connections: new Map(),
    status: async () => ({}),
    diagnostics: async () => ({}),
    closeDeviceSockets() {},
  });
  const local: AuthPrincipal = { kind: "local-user", trustedLoopback: true };
  const created = request({
    path: "/api/tunnel/pairing",
    method: "POST",
    principal: local,
    body: { profile: "interact" },
  });
  assert.equal(await routes(created.rc), true);
  assert.deepEqual(created.codes, [200]);
  assert.equal(store.pairingOwner("pair-user"), "usr_test");

  const pending = store.prepareDevice({
    pairingId: "pair-user",
    endpointId: "ab".repeat(32),
    label: "Test phone",
    grants: [],
    pairedVia: "polyth-link",
  });
  store.markHostAcknowledged("pair-user");
  const device = store.activatePairing("pair-user");
  assert.equal(device.ownerUserId, "usr_test");
  assert.equal(pending.id, device.id);

  const otherSpace: SpaceContext = {
    ...SPACE,
    spaceId: "spc_other",
    spaceSlug: "other",
    userId: "usr_other",
    storageDir: "/tmp/polyth-tunnel-other-space",
  };
  await assert.rejects(
    () => routes(request({
      path: `/api/tunnel/devices/${device.id}`,
      principal: local,
      space: otherSpace,
    }).rc),
    (error: Error & { code?: string }) => error.code === "not-found",
  );
  const otherList = request({ path: "/api/tunnel/devices", principal: local, space: otherSpace });
  assert.equal(await routes(otherList.rc), true);
  assert.deepEqual(otherList.bodies, [[]]);

  events.emit("tunnel/device-updated", { id: device.id }, "usr_test");
  assert.equal(events.snapshot(0, "usr_test").events.length > 0, true);
  assert.deepEqual(events.snapshot(0, "usr_other").events, []);
  store.close();
});

test("authenticated UI sessions can administer the tunnel remotely; paired devices cannot", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const events = new TunnelEventBus();
  const routes = tunnelRoutes({
    store,
    events,
    host: () => null,
    connections: new Map(),
    status: async () => ({ pairingAvailable: false }),
    diagnostics: async () => ({ packageStatus: "host-binary-missing" }),
    closeDeviceSockets() {},
  });
  const session: AuthPrincipal = { kind: "ui-session", sessionId: "s1", rememberedDeviceId: "s1" };
  const pairingReq = request({
    path: "/api/tunnel/pairing",
    method: "POST",
    principal: session,
    loopback: false,
    body: { profile: "interact" },
  });
  assert.equal(await routes(pairingReq.rc), true);
  assert.deepEqual(pairingReq.codes, [503]);

  const devicesReq = request({
    path: "/api/tunnel/devices",
    method: "GET",
    principal: session,
    loopback: false,
  });
  assert.equal(await routes(devicesReq.rc), true);
  assert.deepEqual(devicesReq.codes, [200]);

  // local-user is already a trusted-loopback identity; the remote ingress is
  // what must make this administration attempt fail closed.
  const nonLoopLocal: AuthPrincipal = { kind: "local-user", trustedLoopback: true };
  await assert.rejects(
    () => routes(request({
      path: "/api/tunnel/pairing",
      method: "POST",
      principal: nonLoopLocal,
      loopback: false,
      body: { profile: "interact" },
    }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );
  const paired: AuthPrincipal = {
    kind: "paired-device",
    deviceId: "dev-1",
    deviceEndpointId: "ep",
    connectionId: "c1",
    transport: "direct",
    grants: [
      "tunnel.status.read",
      "tunnel.pairing.manage",
      "tunnel.devices.manage",
      "tunnel.grants.manage",
      "server.identity.rotate",
    ],
    grantRevision: 1,
  };
  for (const path of [
    "/api/tunnel/pairing",
    "/api/tunnel/devices",
    "/api/tunnel/identity/rotate",
  ]) {
    await assert.rejects(
      () => routes(request({ path, method: "POST", principal: paired }).rc),
      (error: Error & { code?: string }) => error.code === "forbidden",
    );
  }
  await assert.rejects(
    () => routes(request({
      path: "/api/tunnel/pairing",
      method: "POST",
      principal: { kind: "internal-service", serviceId: "not-allowlisted" },
      ingressKind: "internal",
    }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );
  store.close();
});

test("pairing creation unpacks the host's bit-packed QR modules and never leaks the packed field", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const events = new TunnelEventBus();
  // A 3x3 checkerboard packed MSB-first, one bit per module, matching the
  // Rust host's pack_qr_modules layout (see crates/polyth-link-core/src/qr.rs).
  const expected = [
    [true, false, true],
    [false, true, false],
    [true, false, true],
  ];
  const host = {
    available: true,
    request: async (method: string) => method === "pairing.create"
      ? {
          pairing: { id: "pair-qr" },
          qrModulesPacked: { size: 3, bits: Buffer.from([0b10101010, 0b10000000]).toString("base64") },
        }
      : { ok: true },
  } as never;
  const routes = tunnelRoutes({
    store,
    events,
    host: () => host,
    connections: new Map(),
    status: async () => ({}),
    diagnostics: async () => ({}),
    closeDeviceSockets() {},
  });
  const created = request({
    path: "/api/tunnel/pairing",
    method: "POST",
    principal: { kind: "local-user", trustedLoopback: true },
    body: { profile: "interact" },
  });
  assert.equal(await routes(created.rc), true);
  assert.deepEqual(created.codes, [200]);
  const body = created.bodies[0] as { qrModules?: boolean[][]; qrModulesPacked?: unknown };
  assert.deepEqual(body.qrModules, expected);
  assert.equal("qrModulesPacked" in body, false);
  store.close();
});

test("event snapshot is monotonic and local-admin catch-up is bounded", () => {
  const events = new TunnelEventBus();
  events.emit("tunnel/pairing-created", { id: "a" });
  events.emit("tunnel/pairing-updated", { id: "a" });
  const snap = events.snapshot(1);
  assert.equal(snap.revision, 2);
  assert.equal(snap.events.length, 1);
  assert.equal(snap.events[0]?.type, "tunnel/pairing-updated");
});

test("trust changes during initialization wait and reach the ready host", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const device = store.commitDevice({ endpointId: "cc".repeat(32), ownerUserId: SPACE.userId, label: "Phone", grants: [], pairedVia: "test" });
  let ready!: () => void;
  const initialized = new Promise<void>((resolve) => { ready = resolve; });
  const calls: string[] = [];
  const routes = tunnelRoutes({
    store, events: new TunnelEventBus(), host: () => null,
    ensureHost: async () => {
      await initialized;
      return { available: true, request: async (method: string) => { calls.push(method); return {}; } } as never;
    },
    connections: new Map(), status: async () => ({}), diagnostics: async () => ({}), closeDeviceSockets() {},
  });
  const update = request({ path: `/api/tunnel/devices/${device.id}/grants`, method: "PUT", principal: { kind: "local-user", trustedLoopback: true }, body: { grants: ["core.sessions.read"] } });
  const updating = routes(update.rc);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(update.codes, []);
  ready();
  await updating;
  assert.deepEqual(update.codes, [200]);
  assert.deepEqual(calls, ["trust.update_grants"]);
  store.close();
});

test("device grants save against their revision, and a retry after a failed host update reaches the host", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const device = store.commitDevice({ endpointId: "dd".repeat(32), ownerUserId: SPACE.userId, label: "Phone", grants: [], pairedVia: "test" });
  let hostDown = true;
  const pushed: unknown[] = [];
  const routes = tunnelRoutes({
    store, events: new TunnelEventBus(), host: () => null,
    ensureHost: async () => ({
      available: true,
      request: async (method: string, params: Record<string, unknown>) => {
        if (hostDown) throw new Error("host unreachable");
        pushed.push({ method, grants: params.grants });
        return {};
      },
    }) as never,
    connections: new Map(), status: async () => ({}), diagnostics: async () => ({}), closeDeviceSockets() {},
  });
  const local: AuthPrincipal = { kind: "local-user", trustedLoopback: true };
  const put = (body: Record<string, unknown>) =>
    request({ path: `/api/tunnel/devices/${device.id}/grants`, method: "PUT", principal: local, body });
  const base = device.grantRevision;

  // The store takes it, the host does not: 503 "partial".
  const first = put({ grants: ["core.sessions.read"], expectedRevision: base });
  await routes(first.rc);
  assert.deepEqual(first.codes, [503]);
  assert.equal(store.device(device.id)?.grantRevision, base + 1);

  // The autosave retry still carries the old revision. The same grants are
  // not a conflict: nothing is written, and they go to the host again.
  hostDown = false;
  const retry = put({ grants: ["core.sessions.read"], expectedRevision: base });
  await routes(retry.rc);
  assert.deepEqual(retry.codes, [200]);
  assert.equal(store.device(device.id)?.grantRevision, base + 1);
  assert.deepEqual(pushed, [{ method: "trust.update_grants", grants: ["core.sessions.read"] }]);

  // Different grants against a stale revision: refused, nothing written.
  await assert.rejects(
    () => routes(put({ grants: [], expectedRevision: base }).rc),
    (error: Error & { code?: string }) => error.code === "conflict",
  );
  assert.deepEqual(store.device(device.id)?.grants, ["core.sessions.read"]);
  const current = put({ grants: [], expectedRevision: base + 1 });
  await routes(current.rc);
  assert.deepEqual(current.codes, [200]);
  assert.deepEqual(store.device(device.id)?.grants, []);
  store.close();
});

test("the owner names the server for new pairings and connected phones; members only read it", async () => {
  const store = createTunnelStore(join(tmp(), "tunnel.db"));
  const events = new TunnelEventBus();
  const created: Array<Record<string, unknown>> = [];
  const published: string[] = [];
  const host = {
    available: true,
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === "pairing.create") created.push(params);
      return method === "pairing.create" ? { pairing: { id: `pair-${created.length}` } } : { ok: true };
    },
  } as never;
  const routes = tunnelRoutes({
    store, events, host: () => host, connections: new Map(),
    status: async () => ({}), diagnostics: async () => ({}), closeDeviceSockets() {},
    fallbackServerName: "studio",
    publishServerName: async (name) => { published.push(name); },
  });
  const local: AuthPrincipal = { kind: "local-user", trustedLoopback: true };
  // A canonical install's instance owner has an ordinary account id: the
  // marker decides, not the legacy `usr_owner`.
  const owner = { ...SPACE, userId: "usr_alice", instanceOwner: true } as SpaceContext;
  const memberSpace = { ...SPACE, userId: "usr_member", instanceOwner: false } as SpaceContext;

  const initial = request({ path: "/api/tunnel/server-name", principal: local, space: owner });
  assert.equal(await routes(initial.rc), true);
  assert.deepEqual(initial.bodies, [{ name: "", fallback: "studio", editable: true, revision: 0 }]);
  await routes(request({ path: "/api/tunnel/pairing", method: "POST", principal: local, space: owner }).rc);
  assert.equal(created[0]?.label, "studio");

  const renamed = request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: owner, body: { name: "  Home\nstudio " } });
  assert.equal(await routes(renamed.rc), true);
  assert.deepEqual(renamed.bodies, [{ name: "Home studio", fallback: "studio", editable: true, revision: 1 }]);
  assert.deepEqual(published, ["Home studio"]);
  assert.equal(events.snapshot(0, "usr_test").events.at(-1)?.type, "tunnel/server-name-changed");
  await routes(request({ path: "/api/tunnel/pairing", method: "POST", principal: local, space: owner }).rc);
  assert.equal(created[1]?.label, "Home studio");

  const member = request({ path: "/api/tunnel/server-name", principal: local, space: memberSpace });
  assert.equal(await routes(member.rc), true);
  assert.deepEqual(member.bodies, [{ name: "Home studio", fallback: "studio", editable: false, revision: 1 }]);
  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: memberSpace, body: { name: "Mine" } }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );
  const paired: AuthPrincipal = {
    kind: "paired-device", deviceId: "dev-1", deviceEndpointId: "ep", connectionId: "c1",
    transport: "direct", grants: ["tunnel.status.read"], grantRevision: 1,
  };
  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/server-name", method: "PUT", principal: paired, space: owner, body: { name: "x" } }).rc),
    (error: Error & { code?: string }) => error.code === "forbidden",
  );

  // Settings autosave: a stale revision changes nothing; the name it already
  // has is not a change (nothing published, no event, no new revision).
  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: owner, body: { name: "Other", expectedRevision: 0 } }).rc),
    (error: Error & { code?: string }) => error.code === "conflict",
  );
  assert.equal(store.serverName(), "Home studio");
  const eventsBefore = events.snapshot(0, "usr_test").events.length;
  const same = request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: owner, body: { name: "Home studio", expectedRevision: 0 } });
  await routes(same.rc);
  assert.deepEqual(same.bodies, [{ name: "Home studio", fallback: "studio", editable: true, revision: 1 }]);
  assert.equal(events.snapshot(0, "usr_test").events.length, eventsBefore);
  await assert.rejects(
    () => routes(request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: owner, body: { name: "x", expectedRevision: -1 } }).rc),
    (error: Error & { code?: string }) => error.code === "invalid-input",
  );

  const cleared = request({ path: "/api/tunnel/server-name", method: "PUT", principal: local, space: owner, body: { name: " ", expectedRevision: 1 } });
  await routes(cleared.rc);
  assert.deepEqual(cleared.bodies, [{ name: "", fallback: "studio", editable: true, revision: 2 }]);
  assert.deepEqual(published, ["Home studio", "studio"]);
  assert.equal(store.serverName(), "");
  store.close();
});
