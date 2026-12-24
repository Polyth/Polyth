import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { claudeProjectDir, findClaudeTranscript } from "../src/history.ts";
import { createClaudeProvider } from "../src/serverEntry.ts";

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

test("the transcript is looked for in the configuration directory the launched Claude Code uses", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-config-"));
    const names = ["CLAUDE_CONFIG_DIR", "POLYTH_CLAUDE_PROJECTS_DIR", "HOME", "USERPROFILE"] as const;
    const saved = names.map((name) => [name, process.env[name]] as const);
    t.after(async () => {
        for (const [name, value] of saved) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
        await rm(root, { recursive: true, force: true });
    });
    const id = "072c7b41-f806-4ae7-98a2-9193e74b3582";
    const put = async (configDir: string) => {
        const folder = claudeProjectDir("/data/projects/demo", join(configDir, "projects"));
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, `${id}.jsonl`), "{}\n");
        return join(folder, `${id}.jsonl`);
    };
    const home = await put(join(root, "home", ".claude"));
    const server = await put(join(root, "server-config"));
    const work = await put(join(root, "account-work"));
    delete process.env.POLYTH_CLAUDE_PROJECTS_DIR;
    delete process.env.CLAUDE_CONFIG_DIR;
    process.env.HOME = process.env.USERPROFILE = join(root, "home");
    const host = { pluginId: "backend-claude" } as unknown as Parameters<typeof createClaudeProvider>[0];
    const account = { id: "work", harnessId: "claude-work", name: "Work", dir: join(root, "account-work") };
    const find = (extra?: typeof account) => createClaudeProvider(host, extra).nativeTranscriptPath!(id);

    assert.equal(await find(), home, "without the variable: ~/.claude");
    // The provider exists before the variable is read, as at a launch.
    const provider = createClaudeProvider(host);
    process.env.CLAUDE_CONFIG_DIR = join(root, "server-config");
    assert.equal(await provider.nativeTranscriptPath!(id), server);
    // An extra account is launched with its own directory, whatever the server has.
    assert.equal(await find(account), work);
    // Never a copy found elsewhere: the launched process does not use it.
    process.env.CLAUDE_CONFIG_DIR = join(root, "empty-config");
    assert.equal(await find(), undefined);
});
