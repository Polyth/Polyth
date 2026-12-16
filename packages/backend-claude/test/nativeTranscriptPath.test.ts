import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeProjectDir, findClaudeTranscript } from "../src/history.ts";

test("a session's transcript is found in whichever project folder holds it", async (t) => {
  const projects = await mkdtemp(join(tmpdir(), "polyth-claude-projects-"));
  t.after(() => rm(projects, { recursive: true, force: true }));
  const folder = claudeProjectDir("/data/projects/demo", projects);
  await mkdir(folder, { recursive: true });
  await mkdir(join(projects, "-another-project"), { recursive: true });
  const file = join(folder, "072c7b41-f806-4ae7-98a2-9193e74b3582.jsonl");
  await writeFile(file, "{}\n");
  assert.equal(await findClaudeTranscript("072c7b41-f806-4ae7-98a2-9193e74b3582", projects), file);
  assert.equal(await findClaudeTranscript("00000000-f806-4ae7-98a2-9193e74b3582", projects), undefined);
  assert.equal(await findClaudeTranscript("../../etc/passwd", projects), undefined);
  assert.equal(await findClaudeTranscript("anything-long", join(projects, "missing")), undefined);
});

test("Claude Code's own bookkeeping lines are told apart from conversation", async () => {
    const { isClaudeBookkeepingLine } = await import("../src/history.ts");
    for (const type of ["last-prompt", "ai-title", "cost-state", "session-owner", "atis-latch", "api-request-route"])
        assert.equal(isClaudeBookkeepingLine(JSON.stringify({ type, sessionId: "s" })), true, type);
    for (const type of ["user", "assistant", "attachment", "system", "api-request", "queue-operation", "something-new"])
        assert.equal(isClaudeBookkeepingLine(JSON.stringify({ type })), false, type);
    assert.equal(isClaudeBookkeepingLine("not json"), false);
});
