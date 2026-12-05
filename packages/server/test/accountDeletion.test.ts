// Deleting an account for good: the instance owner, a recent sign-in, the
// person's data erased first, and then nothing left that signs in, belongs or
// is listed — while the login becomes free again.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RouteRequest } from "@polyth/contracts";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";
import { accountDeletionRoutes } from "../src/routes/accountDeletion.ts";

const ORIGIN = "http://127.0.0.1:4400";
const PASSWORD = "owner test passphrase";
const PERSON_PASSWORD = "olia test passphrase";

async function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "polyth-account-delete-"));
  let clock = 1_800_000_000_000;
  const security = createCanonicalSecurity({ dataDir: root, origin: ORIGIN, localOnly: true, now: () => clock });
  const binding = bindCanonicalSecurity(security);
  t.after(() => { binding.dispose(); security.close(); rmSync(root, { recursive: true, force: true }); });
  const claim = security.identity.setup.issueClaim();
  const browser = "ab".repeat(32);
  security.identity.setup.bindClaim(claim.token, browser);
  const recovery = security.identity.setup.prepareRecovery(claim.token, browser);
  const { token } = await security.identity.setup.complete({
    claimToken: claim.token, browserBinding: browser, name: "Owner", organizationName: "Home",
    login: "owner", password: PASSWORD, recoverySetId: recovery.setId, recoveryAcknowledged: true,
  });
  const person = await security.identity.accounts.createLocal(token, { login: "olia", name: "Оля", password: PERSON_PASSWORD });
  const ownerId = security.identity.sessions.resolve(token)!.userId;
  const homeSpace = "spc_home";
  security.control.transaction(() => {
    const org = security.control.get<{ id: string }>("SELECT id FROM organizations LIMIT 1")!.id;
    security.control.run(
      "INSERT INTO spaces(id,org_id,name,storage_identity,kind,is_default,created_at_ms,updated_at_ms) VALUES(?,?,'Home',?,'shared',1,1,1)",
      homeSpace, org, homeSpace,
    );
    security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,'owner',1)", homeSpace, ownerId);
    security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES(?,?,'member',1)", homeSpace, person.id);
  });
  const erased: string[] = [];
  let eraseFailures = 0;
  const route = accountDeletionRoutes({ erase: async (userId) => { erased.push(userId); return { failed: eraseFailures }; } });
  const cookie = `${security.http.cookieName}=${token}`;
  const call = async (target: string, instanceOwner = true) => {
    let answer: { code: number; body: Record<string, unknown> } | undefined;
    const path = `/api/accounts/${target}/delete`;
    const handled = await route({
      path, method: "POST", url: new URL(`${ORIGIN}${path}`),
      space: { spaceId: homeSpace, userId: ownerId, instanceOwner },
      req: { headers: { cookie, host: "127.0.0.1:4400" }, socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1" } } as unknown as IncomingMessage,
      json: (code: number, body: Record<string, unknown>) => { answer = { code, body }; },
    } as unknown as RouteRequest);
    assert.equal(handled, true);
    return answer;
  };
  const listed = () => security.identity.accounts.list(token).map((account) => account.id);
  const status = (id: string) => security.control.get<{ status: string }>("SELECT status FROM principals WHERE id=?", id)?.status;
  return {
    security, token, ownerId, person, homeSpace, erased, call, listed, status,
    age: (ms: number) => { clock += ms; },
    failErase: (count: number) => { eraseFailures = count; },
  };
}

test("only the instance owner, with a recent sign-in, deletes an account", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.call(f.person.id, false), { code: "forbidden" });
  f.age(6 * 60_000);
  const stale = await f.call(f.person.id);
  assert.equal(stale?.code, 403);
  assert.equal(stale?.body.error, "reauth-required", "the page asks for the password on exactly this");
  assert.deepEqual(f.erased, [], "nothing goes without the password");
  assert.equal(f.status(f.person.id), "active", "nor is the account touched");
});

test("a deleted account is gone: erased, unlisted, signed out, and its login free", async (t) => {
  const f = await fixture(t);
  const session = await f.security.identity.credentials.login({ login: "olia", password: PERSON_PASSWORD });
  assert.deepEqual(await f.call(f.person.id), { code: 200, body: { ok: true } });

  assert.deepEqual(f.erased, [f.person.id], "their data goes first");
  assert.ok(!f.listed().includes(f.person.id), "Settings → Users no longer lists them");
  assert.equal(f.security.identity.sessions.resolve(session.token), null, "their sign-in ended");
  await assert.rejects(f.security.identity.credentials.login({ login: "olia", password: PERSON_PASSWORD }));
  assert.equal(f.security.control.get("SELECT 1 FROM space_memberships WHERE principal_id=?", f.person.id), undefined);
  assert.equal(f.security.control.get("SELECT 1 FROM password_credentials WHERE user_id=?", f.person.id), undefined);
  assert.equal(
    f.security.control.get<{ actor_id: string }>("SELECT actor_id FROM audit_events WHERE action='identity.account-deleted' AND resource_id=?", f.person.id)?.actor_id,
    f.ownerId,
  );
  // The principal and name stay for chats other people can read.
  assert.equal(f.security.control.get<{ name: string }>("SELECT display_name AS name FROM users WHERE id=?", f.person.id)?.name, "Оля");

  const again = await f.security.identity.accounts.createLocal(f.token, { login: "olia", name: "Оля", password: PERSON_PASSWORD });
  assert.notEqual(again.id, f.person.id, "the login belongs to a new account");
  await assert.rejects(f.call(f.person.id), { code: "not-found" }, "a deleted account can't be deleted twice");
  assert.throws(() => f.security.identity.accounts.renameAccount(f.token, f.person.id, "X", f.person.revision + 2), { code: "not-found" });
});

test("an erase that leaves something behind keeps the account, disabled, for another try", async (t) => {
  const f = await fixture(t);
  f.failErase(1);
  const partial = await f.call(f.person.id);
  assert.equal(partial?.code, 500);
  assert.equal(partial?.body.error, "erase-incomplete");
  assert.equal(f.status(f.person.id), "disabled", "nobody signs in while it goes");
  assert.ok(f.listed().includes(f.person.id), "still listed, so the owner can run it again");
  f.failErase(0);
  assert.deepEqual(await f.call(f.person.id), { code: 200, body: { ok: true } });
  assert.ok(!f.listed().includes(f.person.id));
});

test("owners, yourself, and the only owner of a Space are refused", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.call(f.ownerId), { code: "forbidden" });

  const time = 1;
  f.security.control.transaction(() => {
    const org = f.security.control.get<{ id: string }>("SELECT id FROM organizations LIMIT 1")!.id;
    f.security.control.run(
      "INSERT INTO spaces(id,org_id,name,storage_identity,kind,is_default,created_at_ms,updated_at_ms) VALUES('spc_olia',?,'Olia team','spc_olia','shared',0,?,?)",
      org, time, time,
    );
    f.security.control.run("INSERT INTO space_memberships(space_id,principal_id,role,created_at_ms) VALUES('spc_olia',?,'owner',?)", f.person.id, time);
  });
  const refused = await f.call(f.person.id);
  assert.equal(refused?.code, 409);
  assert.equal(refused?.body.error, "last-owner");
  assert.deepEqual(refused?.body.spaces, ["Olia team"], "the page names the Space to hand over");
  assert.deepEqual(f.erased, []);
  assert.equal(f.status(f.person.id), "active", "a refusal changes nothing");
});
