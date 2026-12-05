import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error untyped .mjs script
import { projectDirs, isPresent, concurrency, evaluate, KNOWN_RED } from "../ci/typecheck.mjs";

test("projectDirs maps tsconfig paths to sorted project directories", () => {
  assert.deepEqual(
    projectDirs(["packages/b/tsconfig.json", "tsconfig.json", "apps/web/tsconfig.json", "tsconfig.base.json", "packages/a/tsconfig.json.bak"]),
    [".", "apps/web", "packages/b"],
  );
});

test("a removable package that is absent drops its project; apps and scripts stay", () => {
  const exists = (p: string) => p === "packages/here/package.json";
  assert.equal(isPresent("packages/here", exists), true);
  assert.equal(isPresent("packages/gone", exists), false);
  assert.equal(isPresent("apps/web", exists), true);
  assert.equal(isPresent("scripts", exists), true);
});

test("concurrency honours the override and is bounded by CPUs otherwise", () => {
  assert.equal(concurrency({}, 8), 3);
  assert.equal(concurrency({}, 2), 2);
  assert.equal(concurrency({}, 0), 1);
  assert.equal(concurrency({ POLYTH_TYPECHECK_CONCURRENCY: "5" }, 2), 5);
  assert.equal(concurrency({ POLYTH_TYPECHECK_CONCURRENCY: "0" }, 4), 3);
  assert.equal(concurrency({ POLYTH_TYPECHECK_CONCURRENCY: "x" }, 4), 3);
});

test("evaluate fails unknown reds and ratchets known-red projects that turned green", () => {
  const known = { red: "why" };
  assert.deepEqual(evaluate([{ dir: "a", ok: true }, { dir: "red", ok: false }], known), { failures: [], ratchet: [], stale: [] });
  assert.deepEqual(evaluate([{ dir: "a", ok: false }, { dir: "red", ok: true }], known), { failures: ["a"], ratchet: ["red"], stale: [] });
  assert.deepEqual(evaluate([{ dir: "a", ok: true }], known).stale, ["red"]);
});

test("every KNOWN_RED entry carries a reason", () => {
  for (const [dir, reason] of Object.entries(KNOWN_RED)) assert.ok(String(reason).length > 10, dir);
});
