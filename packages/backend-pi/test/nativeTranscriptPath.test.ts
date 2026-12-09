import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { piSessionDir, piTranscriptPath } from "../src/history.ts";

test("a Pi session file counts only inside its agent directory's sessions folder", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "polyth-pi-agent-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const folder = piSessionDir("/data/projects/demo", agentDir);
  await mkdir(folder, { recursive: true });
  const file = join(folder, "2026-11-30T05-25-29-424Z_01a22aea-52d0-77a0-b323-9e7b865127cc.jsonl");
  await writeFile(file, "{}\n");
  assert.equal(await piTranscriptPath(file, agentDir), file);

  const outside = join(root, "elsewhere.jsonl");
  await writeFile(outside, "{}\n");
  assert.equal(await piTranscriptPath(outside, agentDir), undefined, "a file outside sessions/ is refused");
  const link = join(folder, "escape.jsonl");
  await symlink(outside, link);
  assert.equal(await piTranscriptPath(link, agentDir), undefined, "a link out of sessions/ is refused");
  assert.equal(await piTranscriptPath(join(folder, "gone.jsonl"), agentDir), undefined);
  assert.equal(await piTranscriptPath(join(folder, "notes.txt"), agentDir), undefined);
});

test("Pi's session name is bookkeeping; messages and anything unknown are not", async () => {
  const { isPiBookkeepingLine } = await import("../src/history.ts");
  assert.equal(isPiBookkeepingLine(JSON.stringify({ type: "session_info", name: "x" })), true);
  for (const type of ["message", "model_change", "thinking_level_change", "session", "context_edit", "new-thing"])
    assert.equal(isPiBookkeepingLine(JSON.stringify({ type })), false, type);
  assert.equal(isPiBookkeepingLine("{"), false);
});
