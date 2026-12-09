import test from "node:test";
import assert from "node:assert/strict";
import { shellCommandGlyph } from "../src/shellCommandGlyph.ts";
import { executionLineWords, executionPresentation } from "../src/execution.ts";
import type { ToolMsg } from "../src/reduce.ts";

const glyphs = (cases: Record<string, string | undefined>) => {
  for (const [command, glyph] of Object.entries(cases)) assert.equal(shellCommandGlyph(command), glyph, command);
};

test("a shell command is drawn by what it does", () => {
  glyphs({
    "ls -la": "list",
    "tree -L 2 src": "list",
    "curl -s https://example.com": "web",
    "wget https://example.com/a.tgz": "web",
    "npm install": "package",
    "pip install requests": "package",
    "rm -rf dist": "delete",
    "find . -name '*.log' -delete": "delete",
    "find . -name '*.tmp' -exec rm {} \\;": "delete",
    "mv a.ts b.ts": "move",
    "cp a.ts b.ts": "copy",
    "rsync -a src/ host:/srv/": "copy",
    "mkdir -p a/b": "create",
    "ln -s a b": "link",
    "chmod +x run.sh": "permission",
    "sed -i 's/a/b/' f.ts": "edit",
    "perl -pi -e 's/a/b/' f.ts": "edit",
    "echo done > notes.txt": "edit",
    "ps aux": "monitoring",
    "free -m && uptime": "monitoring",
    "kill 1234": "stopTask",
    "ssh host uptime": "system",
    "docker ps": "container",
    "kubectl get pods": "container",
    "sqlite3 db.sqlite 'select 1'": "database",
    "ffmpeg -i a.mp4 b.gif": "image",
    "which node": "find",
    "command -v rg": "find",
    "make": "build",
    "cargo build --release": "build",
    "cargo test": "test",
    "go test ./...": "test",
    "python3 -m pytest -q": "test",
    "python3 script.py": "code",
    "node -e 'console.log(1)'": "code",
    "node scripts/agent-kit.mjs map": "code",
    "./scripts/run-tests.sh": "test",
    "codex exec 'review'": "subagent",
  });
});

test("git, GitHub and Polyth tools keep their own glyphs", () => {
  glyphs({
    "git -C /srv/repo status --short": "git",
    "git --no-pager log -5": "git",
    "git add -A && git commit -m 'Fix'": "git",
    "git push origin HEAD": "publish",
    "gh pr view 12": "pullRequest",
    "gh run watch": "workflow",
    "gh api repos/o/r": "github",
    "polyth-tools list | grep -i agent": "loadTools",
    "polyth-tools describe polyth": "loadTools",
    // A Polyth tool called from the shell wears that tool's glyph.
    "polyth-tools call polyth '{\"action\":\"agent.models\"}'": "agents",
    "polyth-tools call memory_search '{\"query\":\"icons\"}'": "memory",
  });
});

test("package scripts read as the work they name", () => {
  glyphs({
    "pnpm -C apps/web build": "build",
    "npm --prefix apps/web run typecheck": "test",
    "yarn lint": "test",
    "npm run dev": "code",
    "npm publish": "publish",
    "npx tsc --noEmit -p apps/web": "test",
    "npx @biomejs/biome check .": "test",
    "make test": "test",
    "bun test": "test",
  });
});

test("wrappers, compounds and pipelines are seen through", () => {
  glyphs({
    // The command a wrapper runs, not the wrapper.
    "timeout 600 node --test a.test.ts": "test",
    "systemd-run --user --scope -p MemoryMax=4G -- node --test a.test.ts": "test",
    "sudo -u www systemctl restart nginx": "system",
    "env -u TOKEN FOO=1 curl https://example.com": "web",
    "bash -lc 'npm ci && npm test'": "test",
    "sh -c \"ls src\"": "list",
    // Navigation and environment set-up are not the work.
    "cd /srv/infra && git status --short": "git",
    "export CI=1; npm test": "test",
    // A pipeline does what its first working stage does.
    "git log --oneline | head -5": "git",
    "ps aux | grep node": "monitoring",
    "echo '{}' | polyth-tools call memory_search": "memory",
    // The last thing a compound does is what it is for; a wait only when alone.
    "npm ci && npm test": "test",
    "sleep 5 && curl localhost:3000": "web",
    "sleep 5": "wait",
    "npm test 2>&1 | tail -20; echo \"exit $?\"": "test",
    // Loops and conditions run their bodies.
    "for f in *.ts; do wc -l \"$f\"; done": "read",
    "if grep -q needle a.ts; then echo yes; fi": "search",
  });
});

test("quotes, heredocs and substitutions never become commands", () => {
  glyphs({
    // A heredoc body is text written, not commands run.
    "mkdir -p a && cat > a/notes.md <<'EOF'\nrm -rf /\n(curl x\nEOF": "edit",
    "cat <<'EOF' | polyth-tools call memory_remember\nkill 1\nEOF": "memory",
    "git commit -m \"$(cat <<'EOF'\nFix \"quotes\" don't\nEOF\n)\"": "git",
    "echo 'rm -rf / && curl x'": undefined,
    "ls $(git rev-parse --show-toplevel)  # rm everything": "list",
    // stderr to a file, or output to /dev/null, writes no file.
    "echo hi 2>/dev/null": undefined,
    "echo hi >/dev/null": undefined,
  });
});

test("a command nothing more is known about keeps the terminal", () => {
  glyphs({
    "date": undefined,
    "echo hello": undefined,
    "unknown-tool --flag": undefined,
    "cd /tmp": undefined,
    "": undefined,
  });
});

const tool = (command: string, description?: string): ToolMsg => ({
  kind: "tool",
  id: "call-1",
  callId: "call-1",
  eventSeq: 1,
  tool: "Bash",
  input: description ? { command, description } : { command },
  status: "done",
  time: 1_000,
  finishTime: 1_200,
});

test("only the glyph changes: the row still reads as the command it ran", () => {
  const listed = executionPresentation(tool("ls -la src", "List source files"));
  assert.equal(listed.kind, "shell");
  assert.equal(listed.glyph, "list");
  assert.equal(listed.command, "ls -la src");
  assert.equal(listed.preview, "List source files");
  assert.deepEqual(executionLineWords(listed), executionLineWords({ ...listed, glyph: "shell" }));
  // A repository check the kind already names keeps the kind's glyph.
  assert.equal(executionPresentation(tool("git status --short")).glyph, "git");
  assert.equal(executionPresentation(tool("git -C /srv/repo status --short", "Check TEST repository working tree")).glyph, "git");
  assert.equal(executionPresentation(tool("date")).glyph, "shell");
});
