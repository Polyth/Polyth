import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ProjectService, SessionService, SpaceStorage } from "@polyth/contracts";
import { localShellCommand, type TerminalService } from "../src/index.ts";
import { terminalRoutes, TERMINAL_REMOTE_ACCESS } from "../src/serverEntry.ts";
import { listAvailableShells, resolveBoundedShell, type ShellDiscoveryDeps } from "../src/shellSettings.ts";

const installed = new Set(["/bin/bash", "/usr/bin/bash", "/usr/bin/zsh", "/usr/bin/fish", "/bin/sh"]);
const discovery: ShellDiscoveryDeps = {
  platform: "linux",
  env: { PATH: "/usr/bin:/bin" },
  autoShell: "/usr/bin/zsh",
  readShellsFile: async () => "# /etc/shells\n/bin/sh\n/bin/bash\n/usr/bin/bash\n/usr/sbin/nologin\n/usr/bin/fish\n/opt/gone/elvish\n",
  isExecutable: async (path) => installed.has(path),
  realpath: async (path) => path === "/usr/bin/bash" ? "/bin/bash" : path,
};

test("available shells come from /etc/shells and PATH, deduplicated, auto first, placeholders dropped", async () => {
  const shells = await listAvailableShells(discovery);
  assert.deepEqual(shells, [
    { path: "/usr/bin/zsh", name: "zsh" },
    { path: "/bin/sh", name: "sh" },
    { path: "/bin/bash", name: "bash" },
    { path: "/usr/bin/fish", name: "fish" },
  ]);
});

test("an explicit shell overrides the login shell and keeps the right interactive flags", () => {
  assert.deepEqual(localShellCommand(undefined, "linux", { SHELL: "/bin/bash" }, null, "/usr/bin/fish"), { file: "/usr/bin/fish", args: ["-i"] });
  assert.deepEqual(localShellCommand("ls", "linux", { SHELL: "/bin/bash" }, null, "/usr/bin/fish"), { file: "/usr/bin/fish", args: ["-c", "ls"] });
  assert.deepEqual(localShellCommand(undefined, "linux", {}, null, "/usr/bin/elvish"), { file: "/usr/bin/elvish", args: [] });
  assert.deepEqual(localShellCommand(undefined, "win32", {}, null, "C:\\Program Files\\PowerShell\\7\\pwsh.exe"), { file: "C:\\Program Files\\PowerShell\\7\\pwsh.exe", args: ["-NoLogo"] });
  assert.deepEqual(localShellCommand("dir", "win32", {}, null, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe").args, ["-NoLogo", "-Command", "dir"]);
});

function harness(remote = false) {
  const root = mkdtempSync(join(tmpdir(), "polyth-terminal-shell-"));
  const storage: SpaceStorage = { root, packageDir: (id: string) => join(root, id), path: (relative: string) => join(root, relative) } as SpaceStorage;
  const creates: Array<Record<string, unknown>> = [];
  const terminals = {
    onExit: () => ({ dispose() {} }),
    create: async (input: Record<string, unknown>) => { creates.push(input); return { id: "term-1" }; },
  } as unknown as TerminalService;
  const routes = terminalRoutes({
    projects: { get: async (id: string) => ({ id, name: "P", path: root, ...(remote ? { remote: { kind: "ssh", connectionId: "c1" } } : {}) }) } as unknown as ProjectService,
    sessions: {} as SessionService,
    terminals,
    spaceStorage: () => storage,
    shellDiscovery: discovery,
  });
  const call = async (method: string, path: string, input: Record<string, unknown> = {}) => {
    let payload: unknown;
    await routes({ req: {}, res: {}, space: { userId: "u1" }, url: new URL(`http://x${path}`), path, method, body: async () => input, json: (_status: number, data: unknown) => { payload = data; } } as never);
    return payload as Record<string, unknown>;
  };
  return { root, creates, call, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("the shell setting defaults to auto, persists a valid choice and applies it to new local terminals", async () => {
  const h = harness();
  try {
    const initial = await h.call("GET", "/api/terminals/shell");
    assert.equal(initial.shell, "auto");
    assert.equal(initial.effectiveShell, "/usr/bin/zsh");
    await h.call("POST", "/api/terminals", { projectId: "p1" });
    assert.equal(h.creates[0]?.shell, undefined);

    const saved = await h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/fish" });
    assert.equal(saved.shell, "/usr/bin/fish");
    assert.equal(saved.effectiveShell, "/usr/bin/fish");
    assert.deepEqual(JSON.parse(readFileSync(join(h.root, "terminal", "shell.json"), "utf8")), { shell: "/usr/bin/fish", revision: 1 });
    await h.call("POST", "/api/terminals", { projectId: "p1" });
    assert.equal(h.creates[1]?.shell, "/usr/bin/fish");

    await h.call("PUT", "/api/terminals/shell", { shell: "auto" });
    await h.call("POST", "/api/terminals", { projectId: "p1" });
    assert.equal(h.creates[2]?.shell, undefined);
  } finally { h.cleanup(); }
});

test("an unknown shell is rejected and a stale stored one falls back to auto", async () => {
  const h = harness();
  try {
    await assert.rejects(() => h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/python3" }), { code: "invalid-input" });
    await assert.rejects(() => h.call("PUT", "/api/terminals/shell", { shell: "" }), { code: "invalid-input" });
    mkdirSync(join(h.root, "terminal"), { recursive: true });
    writeFileSync(join(h.root, "terminal", "shell.json"), JSON.stringify({ shell: "/opt/gone/elvish" }));
    const snapshot = await h.call("GET", "/api/terminals/shell");
    assert.equal(snapshot.shell, "/opt/gone/elvish");
    assert.equal(snapshot.effectiveShell, "/usr/bin/zsh");
    await h.call("POST", "/api/terminals", { projectId: "p1" });
    assert.equal(h.creates[0]?.shell, undefined);
  } finally { h.cleanup(); }
});

test("a save advances the revision; a stale one writes nothing and an unversioned one still works", async () => {
  const h = harness();
  const file = join(h.root, "terminal", "shell.json");
  try {
    assert.equal((await h.call("GET", "/api/terminals/shell")).revision, 0);
    const saved = await h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/fish", expectedRevision: 0 });
    assert.equal(saved.revision, 1);
    await assert.rejects(
      () => h.call("PUT", "/api/terminals/shell", { shell: "/bin/bash", expectedRevision: 0 }),
      { code: "conflict" },
    );
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { shell: "/usr/bin/fish", revision: 1 });
    for (const expectedRevision of [-1, 1.5, "1", null]) {
      await assert.rejects(
        () => h.call("PUT", "/api/terminals/shell", { shell: "/bin/bash", expectedRevision }),
        { code: "invalid-input" },
      );
    }
    // The shell check holds whatever revision is named.
    await assert.rejects(
      () => h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/python3", expectedRevision: 1 }),
      { code: "invalid-input" },
    );
    assert.equal((await h.call("PUT", "/api/terminals/shell", { shell: "/bin/bash" })).revision, 2);
    // Two saves based on one revision: exactly one passes.
    const both = await Promise.allSettled([
      h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/fish", expectedRevision: 2 }),
      h.call("PUT", "/api/terminals/shell", { shell: "auto", expectedRevision: 2 }),
    ]);
    assert.deepEqual(both.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
    assert.equal((await h.call("GET", "/api/terminals/shell")).revision, 3);
    // A file written before revisions existed reads as revision 0.
    writeFileSync(file, JSON.stringify({ shell: "/usr/bin/fish" }));
    const legacy = await h.call("GET", "/api/terminals/shell");
    assert.deepEqual([legacy.shell, legacy.revision], ["/usr/bin/fish", 0]);
  } finally { h.cleanup(); }
});

test("remote projects ignore the local shell choice", async () => {
  const h = harness(true);
  try {
    await h.call("PUT", "/api/terminals/shell", { shell: "/usr/bin/fish" });
    await h.call("POST", "/api/terminals", { projectId: "p1" });
    assert.equal(h.creates[0]?.shell, undefined);
  } finally { h.cleanup(); }
});

test("paired-device policy covers the shell setting routes", () => {
  const rules = TERMINAL_REMOTE_ACCESS.http.filter((rule) => rule.path === "/api/terminals/shell");
  assert.deepEqual(rules.map((rule) => [rule.methods, rule.mutation]), [[["GET"], false], [["PUT"], true]]);
});

const windowsHost = (files: string[], env: Record<string, string> = {}): ShellDiscoveryDeps => {
  const present = new Set(["C:\\Windows\\System32\\cmd.exe", ...files].map((path) => path.toLowerCase()));
  return {
    platform: "win32",
    env: {
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      PATH: "C:\\Windows\\System32;C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Tools",
      ProgramFiles: "C:\\Program Files",
      LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
      ...env,
    },
    isExecutable: async (path) => present.has(path.toLowerCase()),
    realpath: async (path) => path,
  };
};
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const WSL_BASH = "C:\\Windows\\System32\\bash.exe";
const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

test("a named Windows shell resolves to an installed executable, Git Bash included", async () => {
  const host = windowsHost([POWERSHELL, WSL_BASH, GIT_BASH, "C:\\Tools\\bash.exe"]);
  assert.equal(await resolveBoundedShell("cmd", host), undefined);
  assert.equal(await resolveBoundedShell("powershell", host), POWERSHELL);
  assert.equal(await resolveBoundedShell("bash", host), GIT_BASH);
  assert.deepEqual(localShellCommand("echo $X", "win32", {}, null, GIT_BASH), { file: GIT_BASH, args: ["-c", "echo $X"] });

  const perUser = "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
  assert.equal(await resolveBoundedShell("bash", windowsHost([perUser])), perUser);
  const custom = "D:\\Git\\bin\\bash.exe";
  assert.equal(await resolveBoundedShell("bash", windowsHost([custom, GIT_BASH], { CLAUDE_CODE_GIT_BASH_PATH: custom })), custom);
  assert.ok((await listAvailableShells(windowsHost([GIT_BASH]))).some((shell) => shell.path === GIT_BASH), "the terminal setting offers it too");
});

test("WSL's bash is never used, and a missing shell names the installed ones", async () => {
  const store = "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps";
  const host = windowsHost([POWERSHELL, WSL_BASH, `${store}\\bash.exe`], { CLAUDE_CODE_GIT_BASH_PATH: WSL_BASH });
  host.env = { ...host.env, PATH: `${host.env!.PATH};${store}` };
  for (const name of ["bash", "pwsh"] as const) {
    await assert.rejects(resolveBoundedShell(name, host), (error: Error & { code?: string }) =>
      error.code === "unsupported" && /installed: cmd, powershell$/.test(error.message));
  }
  // A link elsewhere that points at WSL's bash is WSL's bash.
  const linked = { ...windowsHost(["C:\\Tools\\bash.exe"]), realpath: async (path: string) => path === "C:\\Tools\\bash.exe" ? WSL_BASH : path };
  await assert.rejects(resolveBoundedShell("bash", linked), { code: "unsupported" });
  await assert.rejects(resolveBoundedShell("C:\\evil.exe" as never, host), { code: "invalid-input" });
  await assert.rejects(resolveBoundedShell("bash", discovery), { code: "invalid-input" });
});
