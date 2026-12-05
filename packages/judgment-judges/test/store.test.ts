import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJudge, deleteJudge, readJudges, updateJudge } from "../src/store.ts";

test("a failed judges write changes nothing and the old revision still saves", { skip: process.getuid?.() === 0 }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "judges-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "judges.json");
  const input = {
    name: "Scope creep", enabled: true, trigger: "turn-completed", filters: {},
    evidence: [{ pick: "changed-files", maxChars: 600 }], question: { type: "noul", text: "Did it touch unrelated files?" },
    fire: { threshold: 0.7, margin: 0.2 }, effects: [{ kind: "timeline-marker" }], dailyCap: 40,
  };
  const { store: first, judge } = createJudge(file, 0, input, 1);
  chmodSync(root, 0o500);
  try {
    assert.throws(() => updateJudge(file, 1, judge.id, { ...input, name: "Next" }, 2));
    assert.throws(() => deleteJudge(file, 1, judge.id));
    assert.deepEqual(readJudges(file), first);
  } finally {
    chmodSync(root, 0o700);
  }
  assert.equal(updateJudge(file, 1, judge.id, { ...input, name: "Next" }, 2).revision, 2);
  assert.throws(() => deleteJudge(file, 1, judge.id), { code: "conflict" });
});
