import test from "node:test";
import assert from "node:assert/strict";
import { harnessRuntimeStateFile } from "../src/public.ts";

const storage = { path: (relative: string) => `/space/${relative}` };

test("a harness runtime's state file keeps its Space path under runtime/<harnessId>", () => {
  assert.equal(harnessRuntimeStateFile(storage, "codex", "abc"), "/space/runtime/codex/abc.json");
  assert.equal(harnessRuntimeStateFile(storage, "claude:work", "k1"), "/space/runtime/claude:work/k1.json");
});

test("a segment can never name another directory", () => {
  for (const [id, key] of [["", "k"], ["..", "k"], ["a/b", "k"], ["codex", "../x"], ["codex", "a\\b"], ["codex", "."]]) {
    assert.throws(() => harnessRuntimeStateFile(storage, id!, key!), { code: "invalid-input" }, `${id} ${key}`);
  }
});
