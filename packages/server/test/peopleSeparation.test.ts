import assert from "node:assert/strict";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { accountLimitSeparated, accountLimitsEmpty, normalizeAccountLimits } from "@polyth/contracts";
import { createPeopleSeparation } from "../src/peopleSeparation.ts";

const SPACE = "spc_alpha";
const fixture = (separated: readonly string[]) => {
  const dataDir = mkdtempSync(join(tmpdir(), "polyth-separation-"));
  const separation = createPeopleSeparation({
    dataDir,
    isInstanceOwner: (userId) => userId === "usr_owner",
    separated: (userId) => separated.includes(userId),
  });
  return { dataDir, separation };
};

test("separated and unseparated people live on one server; only the separated get a private home", () => {
  const { dataDir, separation } = fixture(["usr_bob", "usr_owner"]);
  assert.equal(separation.homeFor("usr_carol", SPACE), undefined, "not separated: the host environment");
  assert.equal(separation.homeFor("usr_owner", SPACE), undefined, "an owner is never bound, even by a stale row");
  assert.equal(separation.homeFor(undefined, SPACE), undefined, "system work has no person");
  assert.equal(separation.homeFor("system:scheduler", SPACE), undefined);
  assert.equal(separation.homeFor("../usr_bob", SPACE), undefined, "a path is not a person id");
  assert.equal(existsSync(join(dataDir, "people")), false, "nobody above caused a directory");

  const home = separation.homeFor("usr_bob", SPACE);
  assert.ok(home?.endsWith(join("people", "usr_bob", "home")), home);
  for (const dir of [home!, join(home!, ".ssh"), join(home!, ".gnupg"), join(home!, ".config")]) {
    assert.equal(statSync(dir).isDirectory(), true, dir);
    if (process.platform !== "win32") assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
  }
  assert.equal(separation.homeFor("usr_bob", SPACE), home, "stable across launches");
});

test("separation is an account limit: present only when on, and enough on its own to be stored", () => {
  const open = normalizeAccountLimits({});
  assert.equal("separated" in open, false, "limits without it keep their shape");
  assert.equal(accountLimitsEmpty(open), true);
  assert.equal(accountLimitSeparated(open), false);
  assert.equal(accountLimitSeparated(null), false);
  for (const off of [false, null, undefined]) {
    assert.equal("separated" in normalizeAccountLimits({ separated: off }), false);
  }
  const kept = normalizeAccountLimits({ separated: true });
  assert.equal(kept.separated, true);
  assert.equal(accountLimitsEmpty(kept), false, "a separated account with no other limit is still stored");
  assert.equal(accountLimitSeparated(kept), true);
  assert.throws(() => normalizeAccountLimits({ separated: "yes" }), { code: "invalid-input" });
});
