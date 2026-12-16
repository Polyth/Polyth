import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openControlPlane } from "@polyth/control-plane";
import { createIdentityService, type PasswordService } from "@polyth/identity";
import {
  CLI_ACCESS_PROFILES, JOINED_SERVER_ACCESS_PROFILE, JOINED_SERVER_TOKEN_GRANTABLE,
  normalizeCliTokenGrants, normalizeJoinedServerTokenGrants,
  type RequestIngress,
} from "@polyth/contracts";
import { liveWsPrincipal } from "@polyth/plugins";
import type { AuthRequestLike } from "../src/auth.ts";
import { createCanonicalAuthGateway } from "../src/canonicalAuth.ts";
import { mayOpenWebSocket, refreshWebSocketPrincipal } from "../src/wsAccess.ts";

// The `/ws` rule of the public listener (indexCore.ts `wsAuthorize` and
// `refreshPrincipal` call these two functions). The seam stops at the
// principal: a real socket's close-on-revoke is `currentPrincipal` in ws.ts,
// which closes a subscriber whenever `liveWsPrincipal` answers null, so the
// last test drives exactly that call.
const passwords: PasswordService = {
  async hash(password) { return `test:${password}`; },
  async verify(password, encoded) { return { valid: encoded === `test:${password}`, needsRehash: false }; },
  close() {},
};

async function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "polyth-joined-ws-"));
  const control = openControlPlane({ directory: dir });
  const identity = createIdentityService(control, {
    passwords,
    accessTokens: {
      normalizeGrants: normalizeCliTokenGrants,
      profiles: CLI_ACCESS_PROFILES,
      joinedServer: {
        profile: JOINED_SERVER_ACCESS_PROFILE,
        grants: JOINED_SERVER_TOKEN_GRANTABLE,
        normalizeGrants: normalizeJoinedServerTokenGrants,
      },
    },
  });
  t.after(() => { identity.close(); control.close(); rmSync(dir, { recursive: true, force: true }); });
  const claim = identity.setup.issueClaim();
  const binding = "a".repeat(64);
  identity.setup.bindClaim(claim.token, binding);
  const recovery = identity.setup.prepareRecovery(claim.token, binding);
  const owner = await identity.setup.complete({
    claimToken: claim.token, browserBinding: binding, name: "Owner", organizationName: "Local",
    login: "owner", password: "owner test passphrase", recoverySetId: recovery.setId, recoveryAcknowledged: true,
  });
  const gateway = createCanonicalAuthGateway({ control, identity, cookieName: identity.sessions.cookieName() });
  return { identity, owner, gateway };
}

const secure: RequestIngress = { kind: "public-http", listenerId: "public", loopback: false, secure: true, proxied: true };
const plain: RequestIngress = { kind: "public-http", listenerId: "public", loopback: false, secure: false };
const request = (token: string): AuthRequestLike =>
  ({ headers: { authorization: `Bearer ${token}` }, socket: { remoteAddress: "203.0.113.7" } });

function deviceToken(f: Awaited<ReturnType<typeof fixture>>, profile: string): string {
  const start = f.identity.accessTokens.device.start({ label: "A server", profile });
  f.identity.accessTokens.device.decide(f.owner.token, start.userCode, true);
  const issued = f.identity.accessTokens.device.redeem(start.deviceCode);
  assert.equal(issued.status, "issued");
  return issued.status === "issued" ? issued.token : "";
}

test("a joined-server bearer may open /ws over a secure ingress; device and automation bearers may not", async (t) => {
  const f = await fixture(t);
  const joined = deviceToken(f, JOINED_SERVER_ACCESS_PROFILE);
  const device = deviceToken(f, "control");
  const automation = f.identity.accessTokens.create(f.owner.token, { label: "ci", profile: "read" }).token;

  const joinedResolution = f.gateway.resolve(request(joined), secure);
  assert.equal(joinedResolution.principal.kind === "access-token" && joinedResolution.principal.tokenKind, "joined-server");
  assert.equal(mayOpenWebSocket(joinedResolution), true);

  for (const [label, token, kind] of [["device", device, "device"], ["automation", automation, "automation"]] as const) {
    const resolution = f.gateway.resolve(request(token), secure);
    assert.equal(resolution.principal.kind === "access-token" && resolution.principal.tokenKind, kind, label);
    assert.equal(mayOpenWebSocket(resolution), false, `${label} bearer is HTTP-only`);
  }

  // Over plain http from a remote address a bearer is not even authenticated.
  assert.equal(mayOpenWebSocket(f.gateway.resolve(request(joined), plain)), false);
  assert.equal(mayOpenWebSocket(f.gateway.resolve({ headers: {}, socket: { remoteAddress: "203.0.113.7" } }, secure)), false);
});

test("after the joined-server token is revoked the socket's principal is gone at the next delivery", async (t) => {
  const f = await fixture(t);
  const joined = deviceToken(f, JOINED_SERVER_ACCESS_PROFILE);
  const principal = f.gateway.resolve(request(joined), secure).principal;
  const refresh = (p: typeof principal) => refreshWebSocketPrincipal(f.gateway, p);
  assert.ok(liveWsPrincipal(principal, refresh), "live while the token stands");

  const row = f.identity.accessTokens.list(f.owner.token).find((entry) => entry.kind === "joined-server")!;
  f.identity.accessTokens.revoke(f.owner.token, row.id, row.revision);
  // ws.ts closes a subscriber when this is null (`currentPrincipal`).
  assert.equal(liveWsPrincipal(principal, refresh), null);
  assert.equal(mayOpenWebSocket(f.gateway.resolve(request(joined), secure)), false, "and a new upgrade is refused");
});
