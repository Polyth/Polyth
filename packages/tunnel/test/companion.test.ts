import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthPrincipal, RouteRequest, SpaceContext } from "@polyth/contracts";
import { REMOTE_CAPABILITY, WATCH_COMPANION_GRANTS } from "@polyth/contracts";
import { createTunnelStore, grantsForProfile } from "../src/index.ts";
import { TunnelEventBus } from "../src/events.ts";
import { companionGrants, companionResolver, tunnelRoutes, TUNNEL_REMOTE_ACCESS } from "../src/serverEntry.ts";

const SPACE = { spaceId: "spc_a", spaceSlug: "a", userId: "usr_a", role: "owner", deployment: "local-trusted", storageDir: "/x" } as SpaceContext;

function rig(t: test.TestContext, origin: string | null = "https://polyth.example.com") {
  const dir = mkdtempSync(join(tmpdir(), "polyth-tunnel-companion-"));
  const store = createTunnelStore(join(dir, "tunnel.db"));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let publicOrigin = origin;
  const routes = tunnelRoutes({
    store, events: new TunnelEventBus(), host: () => null, connections: new Map(),
    status: async () => ({}), diagnostics: async () => ({}), closeDeviceSockets() {},
    publicOrigin: () => publicOrigin,
  });
  const device = (endpointId: string, grants = grantsForProfile("interact"), ownerUserId = "usr_a") =>
    store.commitDevice({ endpointId, ownerUserId, label: "Phone", grants, pairedVia: "qr" });
  const paired = (deviceId: string, userId = "usr_a") => ({
    kind: "paired-device", deviceId, deviceEndpointId: "ep", connectionId: "c1", transport: "relay",
    grants: [], grantRevision: 1, userId,
  }) as AuthPrincipal;
  const ask = async (principal: AuthPrincipal, ingress: RouteRequest["ingress"] = { kind: "polyth-link", connectionId: "c1", transport: "relay" }) => {
    let status = 0; let body: Record<string, unknown> = {};
    const rc = {
      req: {} as never, res: {} as never, url: new URL("http://x/api/tunnel/companion"), path: "/api/tunnel/companion",
      method: "POST", ingress, principal, space: SPACE, requireCapability() {}, body: async () => ({}),
      json(code: number, value: Record<string, unknown>) { status = code; body = value; },
    } as unknown as RouteRequest;
    assert.equal(await routes(rc), true);
    return { status, body };
  };
  return { store, device, paired, ask, setOrigin: (value: string | null) => { publicOrigin = value; } };
}

test("the route is declared for paired devices, mutating and bounded", () => {
  const rule = TUNNEL_REMOTE_ACCESS.http.find((entry) => entry.path === "/api/tunnel/companion");
  assert.deepEqual(rule?.methods, ["POST"]);
  assert.equal(rule?.mutation, true);
  assert.ok(rule!.maxBodyBytes! <= 1024);
});

const idOf = (principal: AuthPrincipal | null): string => principal?.kind === "access-token" ? principal.tokenId : "";

test("a paired phone gets its watch's origin and token; the first use of a newer token ends the one before it", async (t) => {
  const r = rig(t);
  const phone = r.device("ep-phone");
  const first = await r.ask(r.paired(phone.id));
  assert.equal(first.status, 200);
  assert.equal(first.body.origin, "https://polyth.example.com");
  assert.match(String(first.body.token), /^pwc_[A-Za-z0-9_-]{43}$/);
  const resolver = companionResolver(r.store);
  const principal = resolver.resolve(String(first.body.token));
  assert.equal(principal?.kind, "access-token");
  assert.equal(principal?.kind === "access-token" && principal.tokenKind, "companion");
  assert.equal((principal as { userId?: string }).userId, "usr_a");
  assert.ok(resolver.refresh(idOf(principal)));

  // Still on its way to a watch that is out of reach: what the watch holds
  // keeps working, however many new ones the phone asks for meanwhile.
  const lost = await r.ask(r.paired(phone.id));
  const second = await r.ask(r.paired(phone.id));
  assert.notEqual(second.body.token, first.body.token);
  assert.ok(resolver.resolve(String(first.body.token)));
  assert.ok(resolver.refresh(idOf(principal)));
  assert.equal(resolver.resolve(String(lost.body.token)), null, "only the newest replaces it");

  const renewed = resolver.resolve(String(second.body.token));
  assert.ok(resolver.refresh(idOf(renewed)));
  assert.equal(resolver.resolve(String(first.body.token)), null, "the old token is gone");
  assert.equal(resolver.refresh(idOf(principal)), null, "and so is its principal");
});

test("only a paired device over its own link may ask, and only for its own device", async (t) => {
  const r = rig(t);
  const phone = r.device("ep-phone");
  const forbidden = (error: Error & { code?: string }) => error.code === "forbidden";
  await assert.rejects(() => r.ask(r.paired(phone.id), { kind: "public-http", listenerId: "public", loopback: false, secure: true }), forbidden);
  await assert.rejects(() => r.ask({ kind: "ui-session", sessionId: "s", rememberedDeviceId: "s", userId: "usr_a" } as AuthPrincipal), forbidden);
  await assert.rejects(() => r.ask({ kind: "access-token", tokenId: "companion:x:y", tokenKind: "companion", grants: [], userId: "usr_a" } as AuthPrincipal), forbidden);
  await assert.rejects(() => r.ask(r.paired(phone.id, "usr_b")), forbidden);
  r.store.revoke(phone.id);
  await assert.rejects(() => r.ask(r.paired(phone.id)), forbidden);
});

test("revoking, failing or forgetting the phone ends its watch's tokens; restoring does not revive them", async (t) => {
  const r = rig(t);
  const resolver = companionResolver(r.store);
  const phone = r.device("ep-phone");
  const token = String((await r.ask(r.paired(phone.id))).body.token);
  assert.ok(resolver.resolve(token));
  const next = String((await r.ask(r.paired(phone.id))).body.token);
  r.store.revoke(phone.id);
  assert.equal(resolver.resolve(token), null);
  assert.equal(resolver.resolve(next), null);
  r.store.restore(phone.id);
  assert.equal(resolver.resolve(token), null);

  const again = String((await r.ask(r.paired(phone.id))).body.token);
  r.store.revoke(phone.id);
  r.store.forget(phone.id);
  assert.equal(resolver.resolve(again), null);
});

test("without a public origin the phone keeps relaying and a token left from before is dropped", async (t) => {
  const r = rig(t);
  const resolver = companionResolver(r.store);
  const phone = r.device("ep-phone");
  const token = String((await r.ask(r.paired(phone.id))).body.token);
  r.setOrigin(null);
  const answer = await r.ask(r.paired(phone.id));
  assert.deepEqual(answer.body, { origin: null });
  assert.equal(resolver.resolve(token), null);
});

function grantsOf(principal: AuthPrincipal | null): readonly string[] {
  assert.ok(principal && "grants" in principal, "a companion token resolves to a principal with grants");
  return principal.grants;
}

test("a watch token carries the watch's capabilities, never more than its phone holds", (t) => {
  const r = rig(t);
  const observe = companionGrants({ grants: grantsForProfile("observe") });
  assert.ok(observe.includes(REMOTE_CAPABILITY.coreSessionsRead));
  assert.ok(!observe.includes(REMOTE_CAPABILITY.coreSessionsMessage));
  assert.deepEqual(companionGrants({ grants: [REMOTE_CAPABILITY.deviceFullAccess] }), [...WATCH_COMPANION_GRANTS]);
  assert.ok(!companionGrants({ grants: [REMOTE_CAPABILITY.deviceFullAccess] }).includes(REMOTE_CAPABILITY.deviceFullAccess));
  assert.deepEqual(companionGrants({ grants: [REMOTE_CAPABILITY.filesWrite, REMOTE_CAPABILITY.terminalOpen] }), []);

  // A narrowed phone narrows its watch on the next request.
  const phone = r.device("ep-phone", grantsForProfile("interact"));
  const token = r.store.issueCompanion(phone.id);
  const resolver = companionResolver(r.store);
  assert.ok(grantsOf(resolver.resolve(token)).includes(REMOTE_CAPABILITY.coreSessionsMessage));
  r.store.setGrants(phone.id, [REMOTE_CAPABILITY.coreSessionsRead]);
  assert.deepEqual(grantsOf(resolver.resolve(token)), [REMOTE_CAPABILITY.coreSessionsRead]);
});

test("malformed or unknown tokens resolve to nothing", (t) => {
  const r = rig(t);
  const resolver = companionResolver(r.store);
  for (const value of ["", "pwc_", "pwc_short", `pth_${"A".repeat(43)}`, `pwc_${"A".repeat(43)}`, `pwc_${"A".repeat(42)}!`]) {
    assert.equal(resolver.resolve(value), null, value);
  }
  assert.equal(resolver.refresh("companion:nope"), null);
});
