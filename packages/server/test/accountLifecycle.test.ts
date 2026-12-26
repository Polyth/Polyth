// Who hears that an account was closed or is being removed, and in which order.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAccountLifecycle } from "../src/accountLifecycle.ts";
import { createCanonicalSecurity } from "../src/canonicalSecurity.ts";
import { bindCanonicalSecurity } from "../src/runtimeSecurity.ts";

test("pausing or disabling an account tells what works in the person's name, and nothing of theirs goes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "polyth-account-lifecycle-"));
  const security = createCanonicalSecurity({ dataDir: root, origin: "http://127.0.0.1:4400", localOnly: true });
  const binding = bindCanonicalSecurity(security);
  t.after(() => { binding.dispose(); security.close(); rmSync(root, { recursive: true, force: true }); });
  const { setup, accounts } = security.identity;
  const claim = setup.issueClaim(), browser = "ab".repeat(32);
  setup.bindClaim(claim.token, browser);
  const recovery = setup.prepareRecovery(claim.token, browser);
  const { token } = await setup.complete({
    claimToken: claim.token, browserBinding: browser, name: "Owner", organizationName: "Home",
    login: "owner", password: "owner test passphrase", recoverySetId: recovery.setId, recoveryAcknowledged: true,
  });
  const person = await accounts.createLocal(token, { login: "olia", name: "Olia", password: "olia test passphrase" });

  const { access, removal, dispose } = createAccountLifecycle();
  const heard: string[] = [];
  access.onClosed((userId) => { heard.push(`${userId === person.id ? "olia" : userId} ${access.active(userId)}`); });
  removal.subscribe(() => { heard.push("removed"); });

  assert.equal(access.active(person.id), true);
  const paused = accounts.setStatus(token, person.id, "suspended", person.revision);
  assert.deepEqual(heard, ["olia false"], "the account is closed by the time anybody hears");
  const back = accounts.setStatus(token, person.id, "active", paused.revision);
  assert.equal(access.active(person.id), true);
  assert.equal(heard.length, 1);
  accounts.setStatus(token, person.id, "disabled", back.revision);
  assert.deepEqual(heard, ["olia false", "olia false"]);
  dispose();
});

test("a removal stops what works in the person's name before anything is erased, and the rest hears after", async () => {
  const accounts = createAccountLifecycle();
  const heard: string[] = [];
  accounts.removal.subscribe(({ userId }) => { heard.push(`notes of ${userId}`); });
  accounts.access.onClosed(async (userId) => {
    await new Promise((resolve) => setImmediate(resolve));
    heard.push(`agents of ${userId}`);
  });

  const { failed } = await accounts.remove("u", async () => { heard.push("chats"); return { failed: 0 }; });
  assert.deepEqual(heard, ["agents of u", "chats", "notes of u"]);
  assert.equal(failed, 0);
});

test("everything that could not go is counted, and one failure keeps nobody else from hearing", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const accounts = createAccountLifecycle();
  const heard: string[] = [];
  accounts.access.onClosed(() => { throw new Error("no"); });
  accounts.removal.subscribe(async () => { throw new Error("no"); });
  accounts.removal.subscribe(() => { heard.push("notes"); });
  const gone = accounts.removal.subscribe(() => { heard.push("disposed"); });
  await gone.dispose();

  assert.deepEqual(await accounts.remove("u", async () => ({ failed: 3 })), { failed: 5 });
  assert.deepEqual(heard, ["notes"]);
});
