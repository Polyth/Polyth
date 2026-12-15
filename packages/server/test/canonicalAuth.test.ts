import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControlPlane } from "@polyth/control-plane";
import { createIdentityService, type PasswordService } from "@polyth/identity";
import type { AuthPrincipal } from "@polyth/contracts";
import { createCanonicalAuthGateway } from "../src/canonicalAuth.ts";

const passwords: PasswordService = {
  async hash(password) { return `test:${password}`; },
  async verify(password, encoded) { return { valid: encoded === `test:${password}`, needsRehash: false }; },
  close() {},
};

async function fixture(
  t: test.TestContext,
  options: { debugAgentAccess?: boolean } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-canonical-auth-"));
  const control = openControlPlane({ directory: dir });
  const identity = createIdentityService(control, { passwords });
  t.after(() => { identity.close(); control.close(); rmSync(dir, { recursive: true, force: true }); });
  const claim = identity.setup.issueClaim();
  const binding = "a".repeat(64);
  identity.setup.bindClaim(claim.token, binding);
  const recovery = identity.setup.prepareRecovery(claim.token, binding);
  const owner = await identity.setup.complete({
    claimToken: claim.token, browserBinding: binding, name: "Owner", organizationName: "Local",
    login: "owner", password: "owner test passphrase", recoverySetId: recovery.setId, recoveryAcknowledged: true,
  });
  const cookieName = identity.sessions.cookieName();
  const gateway = createCanonicalAuthGateway({ control, identity, cookieName, ...options });
  const request = (cookie?: string) => ({ headers: { ...(cookie ? { cookie } : {}) }, socket: { remoteAddress: "127.0.0.1" } });
  return { control, identity, owner, cookieName, gateway, request };
}

test("loopback is never account authority; only the canonical session cookie authenticates", async t => {
  const f = await fixture(t);
  const ingress = { kind: "public-http", listenerId: "public", loopback: true, secure: false } as const;
  assert.equal(f.gateway.resolve(f.request(), ingress).authenticated, false);
  const good = f.gateway.resolve(f.request(`${f.cookieName}=${f.owner.token}`), ingress);
  assert.equal(good.authenticated, true);
  assert.equal((good.principal as AuthPrincipal & { userId?: string }).userId, f.owner.userId);
  assert.equal(f.gateway.resolve(f.request(`${f.cookieName}=bad`), ingress).authenticated, false);
  assert.equal(f.gateway.resolve(f.request(`${f.cookieName}=${f.owner.token}; ${f.cookieName}=${f.owner.token}`), ingress).authenticated, false);
});


test("debug agent access is explicit and restricted to direct public loopback ingress", async t => {
  const f = await fixture(t, { debugAgentAccess: true });
  const loopback = { kind: "public-http", listenerId: "public", loopback: true, secure: false } as const;
  const remote = { kind: "public-http", listenerId: "public", loopback: false, secure: false } as const;

  const local = f.gateway.resolve(f.request(), loopback);
  assert.equal(local.authenticated, true);
  assert.equal(local.principal.kind, "local-user");
  assert.equal((local.principal as AuthPrincipal & { userId?: string }).userId, f.owner.userId);
  assert.equal(local.principal.kind === "local-user" ? local.principal.sessionId : undefined, "debug-agent");
  assert.ok(f.gateway.refreshPrincipal(local.principal));
  assert.equal(
    f.gateway.refreshPrincipal({
      kind: "local-user",
      trustedLoopback: true,
      userId: f.owner.userId,
    } as AuthPrincipal),
    null,
  );

  const browser = f.gateway.resolve(f.request(`${f.cookieName}=${f.owner.token}`), loopback);
  assert.equal(browser.authenticated, true);
  assert.equal(browser.principal.kind, "ui-session");

  assert.equal(f.gateway.resolve(f.request(), remote).authenticated, false);
  // A tunnel on this computer the operator never configured: loopback
  // socket, forwarding headers. It relays someone else, never the owner.
  assert.equal(f.gateway.resolve({ ...f.request(), forwarded: true }, loopback).authenticated, false);
  assert.equal(
    f.gateway.resolve(
      f.request(),
      { kind: "polyth-link", connectionId: "debug-must-not-cross-link", transport: "relay" },
    ).authenticated,
    false,
  );

  f.control.transaction(() => {
    f.control.run("INSERT INTO principals(id,kind,status) VALUES('usr_backup','user','active')");
    f.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES('usr_backup','Backup',0,0)");
    f.control.run("INSERT INTO instance_roles(user_id,role) VALUES('usr_backup','owner')");
    f.control.run(
      "UPDATE principals SET status='suspended',auth_epoch=auth_epoch+1 WHERE id=?",
      f.owner.userId,
    );
  });
  assert.equal(f.gateway.refreshPrincipal(local.principal), null);
  const rebound = f.gateway.resolve(f.request(), loopback);
  assert.equal(rebound.authenticated, true);
  assert.equal((rebound.principal as AuthPrincipal & { userId?: string }).userId, "usr_backup");
});

test("bound UI principal is invalidated by logout without caching authority", async t => {
  const f = await fixture(t);
  const ingress = { kind: "public-http", listenerId: "public", loopback: true, secure: false } as const;
  const principal = f.gateway.resolve(f.request(`${f.cookieName}=${f.owner.token}`), ingress).principal;
  assert.ok(f.gateway.refreshPrincipal(principal));
  f.identity.sessions.logout(f.owner.token);
  assert.equal(f.gateway.refreshPrincipal(principal), null);
});

test("paired transport requires both live pairing and active canonical user", async t => {
  const f = await fixture(t);
  const pair = {
    kind: "paired-device", deviceId: "dev", deviceEndpointId: "ep", connectionId: "conn", transport: "direct",
    grants: ["sessions.read"], grantRevision: 1, userId: f.owner.userId,
  } as AuthPrincipal & { userId: string };
  f.gateway.attachPairedDeviceResolver((ingress) => ingress.connectionId === "conn" ? pair : null);
  const ingress = { kind: "polyth-link", connectionId: "conn", transport: "direct" } as const;
  assert.equal(f.gateway.resolve(f.request(), ingress).authenticated, true);
  assert.ok(f.gateway.refreshPrincipal(pair));
  f.control.transaction(() => {
    f.control.run("INSERT INTO principals(id,kind,status) VALUES('usr_backup','user','active')");
    f.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES('usr_backup','Backup',0,0)");
    f.control.run("INSERT INTO instance_roles(user_id,role) VALUES('usr_backup','owner')");
    f.control.run("UPDATE principals SET status='suspended',auth_epoch=auth_epoch+1 WHERE id=?", f.owner.userId);
  });
  assert.equal(f.gateway.resolve(f.request(), ingress).authenticated, false);
  assert.equal(f.gateway.refreshPrincipal(pair), null);
});

test("paired principal without durable user binding is denied", async t => {
  const f = await fixture(t);
  const pair = { kind: "paired-device", deviceId: "dev", deviceEndpointId: "ep", connectionId: "conn", transport: "relay", grants: [], grantRevision: 1 } as const;
  f.gateway.attachPairedDeviceResolver(() => pair);
  const resolution = f.gateway.resolve(f.request(), { kind: "polyth-link", connectionId: "conn", transport: "relay" });
  assert.equal(resolution.authenticated, false);
});

test("a password an owner chose opens nothing but /api/auth until its holder replaces it", async t => {
  const f = await fixture(t);
  const ingress = { kind: "public-http", listenerId: "public", loopback: false, secure: true } as const;
  const created = await f.identity.accounts.createLocal(f.owner.token, { login: "ida", name: "Ida", password: "owner chose this one" });
  const signIn = async (password: string) => (await f.identity.credentials.login({ login: "ida", password, address: "203.0.113.9" })).token;
  const pending = await signIn("owner chose this one");
  const cookie = `${f.cookieName}=${pending}`;

  assert.equal(f.identity.accounts.passwordChangeRequired(created.id), true);
  assert.equal(f.gateway.resolve(f.request(cookie), ingress).authenticated, false);
  assert.deepEqual(f.gateway.gate(f.request(cookie), ingress)?.status, 403);
  assert.equal((f.gateway.gate(f.request(cookie), ingress)?.body as { error?: string }).error, "password-change-required");
  // The owner who set it is not held back.
  assert.equal(f.gateway.gate(f.request(`${f.cookieName}=${f.owner.token}`), ingress), null);
  // A live socket of that session is dropped at its next revalidation.
  const live = f.identity.sessions.resolve(pending)!;
  assert.equal(f.gateway.refreshPrincipal({ kind: "ui-session", sessionId: live.id, rememberedDeviceId: live.id, userId: created.id } as AuthPrincipal), null);

  await f.identity.credentials.changePassword(pending, "ida chose her own");
  assert.equal(f.identity.accounts.passwordChangeRequired(created.id), false);
  const own = await signIn("ida chose her own");
  assert.equal(f.gateway.resolve(f.request(`${f.cookieName}=${own}`), ingress).authenticated, true);

  // An owner reset puts the account back behind the change.
  await f.identity.accounts.resetPassword(f.owner.token, created.id, "owner reset this one");
  const reset = await signIn("owner reset this one");
  assert.equal(f.gateway.resolve(f.request(`${f.cookieName}=${reset}`), ingress).authenticated, false);
  assert.equal(f.gateway.gate(f.request(`${f.cookieName}=${reset}`), ingress)?.status, 403);
  // The owner's own account, set at setup, never is.
  assert.equal(f.identity.accounts.passwordChangeRequired(f.owner.userId), false);
});

test("a companion token authenticates only the watch paths, only over TLS, only while its device lives", async t => {
  const f = await fixture(t);
  const token = `pwc_${"A".repeat(43)}`;
  let live = true;
  const principal = {
    kind: "access-token", tokenId: "companion:dev:tag", tokenKind: "companion",
    grants: ["core.sessions.read"], userId: f.owner.userId,
  } as AuthPrincipal & { userId: string };
  f.gateway.attachCompanionResolver({
    resolve: (presented) => live && presented === token ? principal : null,
    refresh: (id) => live && id === "companion:dev:tag" ? principal : null,
  });
  const secure = { kind: "public-http", listenerId: "public", loopback: false, secure: true, proxied: true } as const;
  const plain = { kind: "public-http", listenerId: "public", loopback: false, secure: false } as const;
  const call = (method: string | undefined, path: string | undefined, bearer = token) => ({
    headers: { authorization: `Bearer ${bearer}` }, socket: { remoteAddress: "10.0.0.2" },
    ...(method ? { method } : {}), ...(path !== undefined ? { path } : {}),
  });

  const ok = f.gateway.resolve(call("GET", "/api/watch/overview"), secure);
  assert.equal(ok.authenticated, true);
  assert.equal(ok.principal.kind === "access-token" && ok.principal.tokenKind, "companion");
  assert.equal(f.gateway.resolve(call("POST", "/api/watch/chats/abc/messages"), secure).authenticated, true);
  assert.equal(f.gateway.resolve(call("GET", "/api/notifications/0b8f0c6e-4d0e-4a7b-9b1e-1f2a3b4c5d6e"), secure).authenticated, true);

  // Anything else, however the grants read: the rest of the API, a WebSocket
  // (no path), traversal, an encoded byte, a write to a notification.
  for (const [method, path] of [
    ["GET", "/api/sessions"], ["GET", "/ws"], [undefined, undefined], ["GET", "/api/watch/../sessions"],
    ["GET", "/api/watch/%2e%2e/sessions"], ["GET", "/api/watch/./overview"], ["GET", "/api/watch"],
    ["DELETE", "/api/watch/overview"], ["POST", "/api/notifications/0b8f0c6e-4d0e-4a7b-9b1e-1f2a3b4c5d6e"],
    ["GET", "/api/notifications/read-all"],
  ] as const) {
    assert.equal(f.gateway.resolve(call(method, path), secure).authenticated, false, `${method} ${path}`);
  }
  assert.equal(f.gateway.resolve(call("GET", "/api/watch/overview"), plain).authenticated, false, "plain HTTP");
  assert.equal(f.gateway.resolve(call("GET", "/api/watch/overview", `pwc_${"B".repeat(43)}`), secure).authenticated, false);
  // Never a fallback to the command-line tokens' store, nor the reverse.
  assert.equal(f.gateway.resolve(call("GET", "/api/watch/overview", `pth_${"A".repeat(43)}`), secure).authenticated, false);

  assert.ok(f.gateway.refreshPrincipal(ok.principal));
  live = false;
  assert.equal(f.gateway.resolve(call("GET", "/api/watch/overview"), secure).authenticated, false);
  assert.equal(f.gateway.refreshPrincipal(ok.principal), null);

  // A suspended account's watch is out as well.
  live = true;
  f.control.transaction(() => {
    f.control.run("INSERT INTO principals(id,kind,status) VALUES('usr_backup','user','active')");
    f.control.run("INSERT INTO users(id,display_name,created_at_ms,updated_at_ms) VALUES('usr_backup','Backup',0,0)");
    f.control.run("INSERT INTO instance_roles(user_id,role) VALUES('usr_backup','owner')");
    f.control.run("UPDATE principals SET status='suspended',auth_epoch=auth_epoch+1 WHERE id=?", f.owner.userId);
  });
  assert.equal(f.gateway.resolve(call("GET", "/api/watch/overview"), secure).authenticated, false);
});
