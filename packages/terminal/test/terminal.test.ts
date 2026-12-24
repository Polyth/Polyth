// Terminal service tests: real long-lived child (`cat`) for I/O roundtrip.
// The suite passes in both process modes — real PTY (optional node-pty) and
// the pipe fallback; mode-specific behavior is tested explicitly below.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { RemoteHost } from "@polyth/contracts";
import { createWindowsPath, useWindowsPathForTest } from "@polyth/kernel/windows-path";
import {
  createReplayBuffer,
  createTerminalService,
  hasRealPty,
  localShellCommand,
  resolveLoginShell,
  systemShellCommand,
  terminalLocaleEnv,
} from "../src/index.ts";

let cwd: string;
const services: ReturnType<typeof createTerminalService>[] = [];
const newService = () => {
  const t = createTerminalService();
  services.push(t);
  return t;
};
test.before(async () => { cwd = await mkdtemp(join(tmpdir(), "polyth-term-")); });
test.after(async () => {
  // close every session so no child keeps the runner alive
  for (const t of services) for (const info of t.list()) await t.close(info.id).catch(() => {});
  await rm(cwd, { recursive: true, force: true });
});

test("local shell defaults are native to the target platform", () => {
  assert.deepEqual(
    localShellCommand(undefined, "win32", {}),
    { file: "cmd.exe", args: [] },
  );
  assert.deepEqual(
    localShellCommand("echo ready", "win32", { COMSPEC: "C:\\Windows\\System32\\cmd.exe" }),
    {
      file: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", "echo ready"],
      commandLine: "/d /s /c \"echo ready\"",
    },
  );
  assert.deepEqual(
    localShellCommand(undefined, "darwin", { SHELL: "/bin/zsh" }),
    { file: "/bin/zsh", args: ["-i"] },
  );
  assert.deepEqual(
    localShellCommand("echo ready", "linux", {}, null),
    { file: "/bin/sh", args: ["-c", "echo ready"] },
  );
});

test("system-shell commands ignore the person's shell and keep cmd.exe quotes verbatim", () => {
  // A harness sign-in line with quoted paths and an environment assignment.
  const windows = "set \"CLAUDE_CONFIG_DIR=C:\\Users\\A B\\acc\" && \"C:\\Users\\A B\\.local\\bin\\claude.exe\" auth login";
  assert.deepEqual(systemShellCommand(windows, "win32", { COMSPEC: "C:\\Windows\\System32\\cmd.exe", SHELL: "/usr/bin/bash" }), {
    file: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/s", "/c", windows],
    // `/s` strips exactly the outer pair; the inner quotes reach cmd.exe as-is.
    commandLine: `/d /s /c "${windows}"`,
  });
  assert.deepEqual(systemShellCommand("CLAUDE_CONFIG_DIR='/x' 'claude' 'auth' 'login'", "linux", { SHELL: "/usr/bin/fish" }), {
    file: "/bin/sh",
    args: ["-c", "CLAUDE_CONFIG_DIR='/x' 'claude' 'auth' 'login'"],
  });
  assert.equal(systemShellCommand("x", "darwin", { SHELL: "/opt/homebrew/bin/nu" }).file, "/bin/sh");
});

test("a harness setup terminal runs locally through /bin/sh with its title and purpose", { skip: process.platform === "win32" }, async () => {
  let remoteAsked = false;
  const t = createTerminalService({
    forcePipe: true,
    remoteHostForProject: async () => { remoteAsked = true; throw new Error("must not be asked"); },
  });
  services.push(t);
  const { id } = await t.create({
    projectId: "p1", cwd, cmd: "printf '%s' \"$POLYTH_SETUP_PROBE\"", systemShell: true, local: true,
    shell: "/definitely/not/a/shell", env: { POLYTH_SETUP_PROBE: "ok" }, title: "Sign in · Claude Code", purpose: "harness-setup",
  });
  // stdout can drain after the exit event; wait for the output itself.
  for (let tries = 0; tries < 100 && !t.replay(id)?.includes("ok"); tries++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(remoteAsked, false);
  assert.equal(t.replay(id), "ok");
  assert.deepEqual(
    { title: t.get(id)?.title, purpose: t.get(id)?.purpose },
    { title: "Sign in · Claude Code", purpose: "harness-setup" },
  );
  await assert.rejects(
    t.create({ projectId: "p1", cwd, cmd: "true", systemShell: true, local: true, env: { POLYTH_SAFE_X: "v" } }),
    /reserved/,
  );
});

test("a desktop launch without SHELL resolves the system login shell", () => {
  // macOS GUI launches start without SHELL; the OS account database decides.
  assert.equal(resolveLoginShell("darwin", {}, "/bin/zsh"), "/bin/zsh");
  assert.deepEqual(
    localShellCommand(undefined, "darwin", {}, "/bin/zsh"),
    { file: "/bin/zsh", args: ["-i"] },
  );
  // Last-resort macOS fallback when even the account database is unavailable.
  assert.equal(resolveLoginShell("darwin", {}, null), "/bin/zsh");
  // An explicit SHELL still wins over the account database.
  assert.equal(resolveLoginShell("darwin", { SHELL: "/bin/bash" }, "/bin/zsh"), "/bin/bash");
  // Non-macOS keeps POSIX sh only when no login shell can be resolved.
  assert.equal(resolveLoginShell("linux", {}, null), "/bin/sh");
  assert.equal(resolveLoginShell("linux", {}, "/usr/bin/fish"), "/usr/bin/fish");
});

test("a macOS launch without a locale gives the shell UTF-8, and a named locale is kept", () => {
  // launchd starts Dock/Finder apps with no LANG or LC_*; zsh would run in C
  // and break multibyte prompt glyphs (wrong widths, `�` from split bytes).
  assert.deepEqual(terminalLocaleEnv({}, "darwin"), { LANG: "en_US.UTF-8" });
  assert.deepEqual(terminalLocaleEnv({ LANG: " ", LC_ALL: "" }, "darwin"), { LANG: "en_US.UTF-8" });
  assert.deepEqual(terminalLocaleEnv({ LANG: "uk_UA.UTF-8" }, "darwin"), {});
  assert.deepEqual(terminalLocaleEnv({ LC_CTYPE: "UTF-8" }, "darwin"), {});
  assert.deepEqual(terminalLocaleEnv({ LC_ALL: "C" }, "darwin"), {});
  // Elsewhere the inherited environment stays exactly as it is.
  assert.deepEqual(terminalLocaleEnv({}, "linux"), {});
  assert.deepEqual(terminalLocaleEnv({}, "win32"), {});
});

test("create + write + read roundtrip through a long-lived child", async () => {
  const t = newService();
  const { id: termId } = await t.create({ projectId: "p", cwd, cmd: "cat" });
  assert.ok(termId, "terminalId returned");

  const echo = new Promise<string>((res, rej) => {
    const timer = setTimeout(() => rej(new Error("no output from cat")), 5000);
    const sub = t.onData((id, data) => {
      if (id !== termId) return;
      if (data.includes("hello, polyth")) { clearTimeout(timer); sub.dispose(); res(data); }
    });
    t.write(termId, "hello, polyth\n");
  });
  assert.match(await echo, /hello, polyth/);

  const info = t.get(termId);
  assert.equal(info?.running, true);
  assert.equal(info?.cwd, cwd);
  assert.equal(info?.title, basename(cwd)); // basename of cwd

  await t.close(termId);
  assert.equal(t.get(termId), undefined, "closed terminal removed");
});

test("list filters by projectId", async () => {
  const t = newService();
  await t.create({ projectId: "proj-a", cwd, cmd: "cat" });
  await t.create({ projectId: "proj-b", cwd, cmd: "cat" });

  const a = t.list("proj-a");
  assert.equal(a.length, 1);
  assert.equal(a[0]!.projectId, "proj-a");
  assert.equal(t.list().length, 2);
});

test("server-owned hidden terminals stay out of tab lists but remain addressable", async () => {
  const t = newService();
  const { id: hiddenId } = await t.create({ projectId: "proj-h", cwd, cmd: "cat", hidden: true });
  const { id: visibleId } = await t.create({ projectId: "proj-h", cwd, cmd: "cat" });
  try {
    assert.deepEqual(t.list("proj-h").map((info) => info.id), [visibleId]);
    assert.equal(t.list().some((info) => info.id === hiddenId), false);
    assert.equal(t.get(hiddenId)?.running, true);
  } finally {
    await t.close(hiddenId);
  }
  assert.equal(t.get(hiddenId), undefined);
});

test("remote projects use an interactive shell on their assigned host", async () => {
  let command = "";
  let interactive = false;
  let output: ((data: string) => void) | undefined;
  let exit: ((code: number | null) => void) | undefined;
  const writes: string[] = [];
  const remote: RemoteHost = {
    label: "dev@build.example",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    async start(nextCommand, opts) {
      command = nextCommand;
      interactive = opts?.interactive === true;
      return {
        onOutput(callback) {
          output = callback;
          return { dispose: () => { output = undefined; } };
        },
        onExit(callback) {
          exit = callback;
          return { dispose: () => { exit = undefined; } };
        },
        async write(data) {
          writes.push(data);
          output?.(`remote: ${data}`);
        },
        async kill() { exit?.(0); },
      };
    },
    async forward() { throw new Error("not used by terminal"); },
  };
  const t = createTerminalService({
    remoteHostForProject: async (projectId) => projectId === "remote" ? remote : undefined,
  });
  services.push(t);
  const { id } = await t.create({ projectId: "remote", cwd: "/srv/work", cols: 97, rows: 41 });

  assert.equal(interactive, true);
  assert.match(command, /^cd -- '\/srv\/work' && \{ stty cols 97 rows 41 2>\/dev\/null \|\| true; \} && TERM=xterm-256color COLORTERM=truecolor exec "\$\{SHELL:-\/bin\/sh\}" -i$/);
  const received = new Promise<string>((resolve) => {
    const sub = t.onData((terminalId, data) => {
      if (terminalId === id) { sub.dispose(); resolve(data); }
    });
  });
  t.write(id, "echo ready\n");
  assert.deepEqual(writes, ["echo ready\n"]);
  assert.equal(await received, "remote: echo ready\n");

  await t.close(id);
  assert.equal(t.get(id), undefined);
});

test("optional terminal limit bounds concurrent child processes", async () => {
  const t = createTerminalService({ maxSessions: 2 });
  services.push(t);
  const first = await t.create({ projectId: "p", cwd, cmd: "cat" });
  await t.create({ projectId: "p", cwd, cmd: "cat" });
  await assert.rejects(
    t.create({ projectId: "p", cwd, cmd: "cat" }),
    /terminal limit reached \(2\)/,
  );
  await t.close(first.id);
  await assert.doesNotReject(t.create({ projectId: "p", cwd, cmd: "cat" }));
});

test("exit is reported when the child exits by itself", async () => {
  const t = newService();
  const { id } = await t.create({ projectId: "p", cwd, cmd: "echo done" }); // exits immediately
  const exit = await new Promise<number | null>((res) => {
    const sub = t.onExit((eid, code) => { if (eid === id) { sub.dispose(); res(code); } });
    setTimeout(() => res("timeout" as unknown as number), 5000).unref();
  });
  assert.equal(exit, 0);
  assert.equal(t.get(id)?.running, false);
});

test("resize + write to a closed terminal are no-ops", async () => {
  const t = newService();
  const { id } = await t.create({ projectId: "p", cwd, cmd: "cat" });
  await t.close(id);
  assert.doesNotThrow(() => { t.resize(id, 120, 40); t.write(id, "x"); });
});

test("run captures bounded command output and removes the short-lived terminal", async () => {
  const t = newService();
  const result = await t.run(
    { projectId: "p", cwd, cmd: "printf 'prefix-'; printf '1234567890'" },
    { timeoutMs: 5_000, maxOutputBytes: 1_024 },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.truncated, false);
  assert.equal(result.output, "prefix-1234567890");
  assert.equal(t.list("p").length, 0);
});

test("run times out a long command", async () => {
  const t = newService();
  const result = await t.run(
    { projectId: "p", cwd, cmd: "sleep 5" },
    { timeoutMs: 100, maxOutputBytes: 1_024 },
  );
  assert.equal(result.timedOut, true);
  assert.equal(t.list("p").length, 0);
});

test("a terminal and a bounded run get the PATH entries Windows gained since the server started", async () => {
  const path = createWindowsPath({
    platform: "win32", env: { SystemRoot: "C:\\Windows" },
    read: async () => "    Path    REG_EXPAND_SZ    %SystemRoot%\\Added",
  });
  await path.refresh();
  const restore = useWindowsPathForTest(path);
  try {
    const t = createTerminalService({ forcePipe: true });
    services.push(t);
    const inherited = await t.run({ projectId: "p", cwd, cmd: 'printf %s "$PATH"' }, { timeoutMs: 5_000, maxOutputBytes: 16_384 });
    // A login shell's own profile may add folders around it.
    assert.ok(inherited.output.includes(";C:\\Windows\\Added"), inherited.output);
  } finally {
    restore();
  }
});

test("checkout cleanup remains blocked after an uncontained shell exits", async () => {
  const terminal = createTerminalService({ forcePipe: true });
  services.push(terminal);
  const { id } = await terminal.create({ projectId: "p", cwd, cmd: "printf done" });
  await new Promise<void>(resolve => {
    if (!terminal.get(id)?.running) { resolve(); return; }
    const subscription = terminal.onExit(exited => { if (exited === id) { subscription.dispose(); resolve(); } });
  });
  await terminal.close(id);
  await assert.rejects(terminal.closeByCwd(cwd), { code: "outcome-unknown" });
});

test("composite cleanup waits for verified descendant release and can retry uncertainty", async () => {
  let mayRelease = false;
  let cleaned = 0;
  const terminal = createTerminalService({ forcePipe: true, processBoundary: () => ({
    launch: (command, args) => ({ command, args: [...args] }),
    launcherExited() {},
    async close() {
      if (!mayRelease) throw Object.assign(new Error("release uncertain"), { code: "outcome-unknown" });
    },
  }) });
  services.push(terminal);
  const { id } = await terminal.create({ projectId: "p", cwd, cmd: "printf done",
    workspaceRoots: [join(cwd, "secondary")], workspaceCleanup: async () => { cleaned += 1; } });
  await new Promise<void>(resolve => {
    if (!terminal.get(id)?.running) { resolve(); return; }
    const subscription = terminal.onExit(exited => { if (exited === id) { subscription.dispose(); resolve(); } });
  });
  await assert.rejects(terminal.closeByCwd(join(cwd, "secondary")), { code: "outcome-unknown" });
  assert.equal(cleaned, 0);
  assert.ok(terminal.get(id), "uncertain ownership is retained");
  mayRelease = true;
  await terminal.closeByCwd(join(cwd, "secondary"));
  assert.equal(cleaned, 1);
  assert.equal(terminal.get(id), undefined);
});

// ------------------------------------------------------------- Replay ring

test("replay buffer is byte-exact under the cap and evicts from the front", () => {
  const rb = createReplayBuffer(10);
  rb.push(Buffer.from("hello"));
  assert.equal(rb.snapshot(), "hello");
  assert.equal(rb.byteLength(), 5);

  rb.push(Buffer.from(" world")); // 11 bytes total -> "h" evicted
  assert.equal(rb.snapshot(), "ello world");
  assert.equal(rb.byteLength(), 10);

  // one chunk bigger than the whole ring keeps only its tail
  rb.push(Buffer.from("0123456789ABCDEF"));
  assert.equal(rb.snapshot(), "6789ABCDEF");

  rb.clear();
  assert.equal(rb.snapshot(), "");
  assert.equal(rb.byteLength(), 0);
});

test("replay buffer never tears UTF-8: split chunks and mid-character eviction", () => {
  // a multi-byte char split ACROSS two pushes reassembles byte-exactly
  const euro = Buffer.from("€"); // e2 82 ac
  const rb = createReplayBuffer(100);
  rb.push(Buffer.from("price: "));
  rb.push(euro.subarray(0, 1));
  rb.push(euro.subarray(1));
  rb.push(Buffer.from("42"));
  assert.equal(rb.snapshot(), "price: €42");

  // eviction that lands INSIDE a multi-byte char skips the torn tail bytes
  const tight = createReplayBuffer(4);
  tight.push(Buffer.from("a€b")); // 61 e2 82 ac 62 -> cap 4 drops 0x61, leaving e2 82 ac 62
  assert.equal(tight.snapshot(), "€b");
  tight.push(Buffer.from("c")); // drops e2, leaving torn 82 ac + "bc"
  assert.equal(tight.snapshot(), "bc"); // orphaned continuation bytes skipped, no garbage
});

test("replay preserves the grid at the retained beginning and subsequent resizes", () => {
  const rb = createReplayBuffer(10);
  rb.resize(120, 32);
  rb.push(Buffer.from("abcdef"));
  rb.resize(65, 24);
  rb.push(Buffer.from("ghijkl"));
  assert.deepEqual(rb.frames(), [
    { type: "resize", cols: 120, rows: 32 },
    { type: "data", data: "cdef" },
    { type: "resize", cols: 65, rows: 24 },
    { type: "data", data: "ghijkl" },
  ]);
  rb.push(Buffer.from("mnop"));
  assert.deepEqual(rb.frames(), [
    { type: "resize", cols: 65, rows: 24 },
    { type: "data", data: "ghijklmnop" },
  ]);
  rb.clear();
  assert.deepEqual(rb.frames(), []);
});

test("replay frames decode split UTF-8 across resizes without emitting torn characters", () => {
  const rb = createReplayBuffer(100);
  const euro = Buffer.from("€");
  rb.resize(80, 24);
  rb.push(Buffer.from("price: "));
  rb.push(euro.subarray(0, 1));
  rb.resize(90, 24);
  assert.deepEqual(rb.frames(), [
    { type: "resize", cols: 80, rows: 24 },
    { type: "data", data: "price: " },
    { type: "resize", cols: 90, rows: 24 },
  ]);
  rb.push(euro.subarray(1));
  assert.deepEqual(rb.frames().at(-1), { type: "data", data: "€" });

  const tight = createReplayBuffer(4);
  tight.resize(80, 24);
  tight.push(Buffer.from("a€bc"));
  assert.deepEqual(tight.frames(), [
    { type: "resize", cols: 80, rows: 24 },
    { type: "data", data: "bc" },
  ]);
});

test("resize metadata stays bounded and retains only output with a known grid", () => {
  const rb = createReplayBuffer(100_000);
  for (let i = 0; i < 2500; i++) {
    rb.resize(80 + i % 2, 24);
    rb.push(Buffer.from("x"));
  }
  const frames = rb.frames();
  assert.equal(frames.filter((frame) => frame.type === "resize").length, 2048);
  assert.ok(frames.length <= 4096);
  assert.equal(rb.byteLength(), 2048);
  assert.equal(frames.filter((frame) => frame.type === "data").map((frame) => frame.data).join(""), rb.snapshot());
  rb.resize(100, 30);
  rb.resize(110, 32); // no intervening output: only the latest grid matters
  assert.deepEqual(rb.frames().at(-1), { type: "resize", cols: 110, rows: 32 });
});

test("live onData decodes UTF-8 split across chunk boundaries via the replay path", async () => {
  const t = newService();
  // printf writes the euro sign bytes in one go; the service must both stream
  // it intact and replay it intact afterwards
  // octal escapes (POSIX printf): é = \303\251, € = \342\202\254
  const { id } = await t.create({ projectId: "p", cwd, cmd: "printf 'caf\\303\\251 \\342\\202\\254'" });
  await new Promise<void>((res) => {
    const sub = t.onExit((eid) => { if (eid === id) { sub.dispose(); res(); } });
  });
  assert.equal(t.replay(id), "café €");
  const info = t.get(id);
  assert.equal(info?.running, false);
  assert.equal(info?.exitCode, 0);
});

// ------------------------------------------------- PTY / pipe process modes

test("pipe mode exports COLUMNS/LINES matching the requested grid", async () => {
  const t = createTerminalService({ forcePipe: true });
  services.push(t);
  const result = await t.run(
    { projectId: "p", cwd, cmd: "printenv COLUMNS LINES", cols: 97, rows: 41 },
    { timeoutMs: 5_000 },
  );
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /97\s+41/);
});

test("pipe-mode resize is a safe no-op signal (stored size clamps)", async () => {
  const t = createTerminalService({ forcePipe: true });
  services.push(t);
  const { id } = await t.create({ projectId: "p", cwd, cmd: "cat" });
  assert.doesNotThrow(() => t.resize(id, 150, 50));
  assert.doesNotThrow(() => t.resize(id, -5, 999999)); // clamped, never throws
  assert.equal(t.get(id)?.running, true);
  await t.close(id);
});

test("real PTY sessions allocate a tty with the requested size", { skip: !hasRealPty() }, async () => {
  const t = newService();
  const result = await t.run(
    { projectId: "p", cwd, cmd: "tty; stty size", cols: 100, rows: 40 },
    { timeoutMs: 10_000 },
  );
  assert.equal(result.exitCode, 0);
  assert.match(result.output, /\/dev\/(pts|tty)/, "stdin is a real tty");
  assert.match(result.output, /40 100/, "PTY carries the requested rows/cols");
});

test("real PTY resize propagates to the child", { skip: !hasRealPty() }, async () => {
  const t = newService();
  const { id } = await t.create({ projectId: "p", cwd, cmd: "sleep 3", cols: 80, rows: 24 });
  assert.doesNotThrow(() => t.resize(id, 132, 43));
  assert.equal(t.get(id)?.running, true);
  await t.close(id);
});

test("rename mutates the title; replay survives socket-free reads; unknown ids are undefined", async () => {
  const t = newService();
  const { id } = await t.create({ projectId: "p", cwd, cmd: "cat" });

  const renamed = t.rename(id, "  build watcher  ");
  assert.equal(renamed?.title, "build watcher");
  assert.equal(t.get(id)?.title, "build watcher");
  // a blank title is ignored, not applied
  assert.equal(t.rename(id, "   ")?.title, "build watcher");

  assert.equal(t.rename("nope", "x"), undefined);
  assert.equal(t.replay("nope"), undefined);

  await t.close(id);
  assert.equal(t.replay(id), undefined, "closed terminals free their ring");
});

test("a run for a person who does not own the installation takes Git and SSH identity from their home", async () => {
  const t = newService();
  const saved = { sock: process.env.SSH_AUTH_SOCK, token: process.env.GH_TOKEN };
  process.env.SSH_AUTH_SOCK = "/run/host-agent";
  process.env.GH_TOKEN = "host-token";
  const probe = "printenv SSH_AUTH_SOCK GH_TOKEN; printf '%s|%s' \"$GIT_CONFIG_GLOBAL\" \"$HOME\"";
  try {
    const host = await t.run({ projectId: "p", cwd, cmd: probe }, { timeoutMs: 5_000, maxOutputBytes: 1_024 });
    assert.match(host.output, /host-agent[\s\S]*host-token/, "without a person home the host environment is untouched");
    const person = await t.run(
      { projectId: "p", cwd, cmd: probe, personHome: "/data/people/usr_bob/home" },
      { timeoutMs: 5_000, maxOutputBytes: 1_024 },
    );
    assert.equal(person.output, `/data/people/usr_bob/home/.gitconfig|${process.env.HOME ?? ""}`);
  } finally {
    for (const [key, value] of [["SSH_AUTH_SOCK", saved.sock], ["GH_TOKEN", saved.token]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("bounded run injects only reserved Credential Vault keys and strips inherited host refs", async () => {
  const t = newService();
  const previous = process.env.POLYTH_SAFE_HOST_LEAK;
  process.env.POLYTH_SAFE_HOST_LEAK = "host-secret";
  try {
    const injected = await t.run(
      {
        projectId: "p",
        cwd,
        cmd: "printf '%s' \"$POLYTH_SAFE_DEPLOY_TOKEN\"; printf '|'; printenv POLYTH_SAFE_HOST_LEAK || true",
        secureEnv: { POLYTH_SAFE_DEPLOY_TOKEN: "vault-secret-value" },
      },
      { timeoutMs: 5_000, maxOutputBytes: 1_024 },
    );
    assert.equal(injected.exitCode, 0);
    assert.equal(injected.output, "vault-secret-value|");
    await assert.rejects(
      t.run({
        projectId: "p",
        cwd,
        cmd: "true",
        secureEnv: { PATH: "/tmp" },
      }),
      (cause: Error & { code?: string }) => cause.code === "invalid-input",
    );
    await assert.rejects(
      () => t.create({
        projectId: "p",
        cwd,
        cmd: "cat",
        ...({ secureEnv: { POLYTH_SAFE_DEPLOY_TOKEN: "vault-secret-value" } } as object),
      } as Parameters<typeof t.create>[0] & { secureEnv: Record<string, string> }),
      (cause: Error & { code?: string }) => cause.code === "unsupported",
    );
  } finally {
    if (previous === undefined) delete process.env.POLYTH_SAFE_HOST_LEAK;
    else process.env.POLYTH_SAFE_HOST_LEAK = previous;
  }
});

test("remote hosts reject Credential Vault injection", async () => {
  const remote: RemoteHost = {
    label: "dev@build.example",
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
    async start() {
      throw new Error("remote start must not run when secureEnv is present");
    },
    async forward() { throw new Error("not used by terminal"); },
  };
  const t = createTerminalService({
    remoteHostForProject: async (projectId) => projectId === "remote" ? remote : undefined,
  });
  services.push(t);
  await assert.rejects(
    t.run({
      projectId: "remote",
      cwd: "/srv/work",
      cmd: "true",
      secureEnv: { POLYTH_SAFE_DEPLOY_TOKEN: "vault-secret-value" },
    }),
    (cause: Error & { code?: string }) => cause.code === "unsupported",
  );
});

test("a run for a separated person starts inside their file sandbox, or not at all", { skip: process.platform !== "linux" }, async (t) => {
  const { probePersonSandbox } = await import("@polyth/kernel/person-sandbox");
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, realpathSync, writeFileSync } = await import("node:fs");
  const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find((path) => spawnSync(path, ["--version"]).status === 0);
  const root = realpathSync(await mkdtemp(join(tmpdir(), "polyth-term-sandbox-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = (...parts: string[]) => { const path = join(root, ...parts); mkdirSync(path, { recursive: true }); return path; };
  const hostHome = dir("host-home");
  const home = dir("data", "people", "usr_bob", "home");
  if (!bwrap || !probePersonSandbox(bwrap, dir("scratch"), hostHome).ok) { t.skip("this host cannot run bubblewrap"); return; }
  writeFileSync(join(hostHome, "host-secret"), "host\n");
  const asked: string[] = [];
  const service = createTerminalService({
    personSandbox: (personHome, projectId) => {
      asked.push(personHome);
      return {
        policy: { enforcer: "bwrap", executable: bwrap, home, hostHome, protected: [dir("data")], launchRoots: [], readOnly: [], readWrite: [] },
        projectRoots: projectId === "p" ? [dir("project"), hostHome] : [],
      };
    },
  });
  services.push(service);
  const project = dir("project");
  const saved = process.env.HOME;
  process.env.HOME = hostHome;
  try {
    const probe = `test -e "$HOME/host-secret" && echo LEAK; echo made > out; cat /proc/1/comm`;
    const person = await service.run({ projectId: "p", cwd: project, cmd: probe, personHome: home }, { timeoutMs: 5_000, maxOutputBytes: 1_024 });
    assert.equal(person.output.trim(), "bwrap", "the host home is the person's, in a process namespace of its own");
    assert.equal(person.exitCode, 0);
    assert.deepEqual(asked, [home]);
    // Without a person's home nothing asks for a sandbox.
    const host = await service.run({ projectId: "p", cwd: project, cmd: `test -e "$HOME/host-secret" && echo HOST` }, { timeoutMs: 5_000, maxOutputBytes: 1_024 });
    assert.equal(host.output.trim(), "HOST");
    assert.equal(asked.length, 1);
    // A project that would expose the host home is refused, not run unsandboxed.
    await assert.rejects(
      service.run({ projectId: "p", cwd: hostHome, cmd: "echo ran", personHome: home }, { timeoutMs: 5_000, maxOutputBytes: 1_024 }),
      { code: "sandbox-refused" },
    );
    // So is a working directory outside the folders the registry names for the project.
    await assert.rejects(
      service.run({ projectId: "other", cwd: project, cmd: "echo ran", personHome: home }, { timeoutMs: 5_000, maxOutputBytes: 1_024 }),
      { code: "sandbox-refused" },
    );
    assert.deepEqual(asked, [home, home, home]);
  } finally {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
  }
});

test("a run that carries secrets uses pipes, sees end of input and keeps its last output", { skip: process.platform === "win32" }, async () => {
  const t = newService();
  const secureEnv = { POLYTH_SAFE_KEY: "fake-value" };
  const run = (cmd: string) => t.run({ projectId: "p", cwd, cmd, secureEnv }, { timeoutMs: 10_000, maxOutputBytes: 512 * 1024 });
  assert.equal((await run("test -t 1 && echo tty || echo pipe; cat; echo done")).output, "pipe\ndone\n");
  // The exit event can precede the last chunks of a pipe; none may be lost.
  assert.equal((await run("head -c 300000 /dev/zero | tr '\\0' x")).output.length, 300_000);
  assert.equal((await run("exit 7")).exitCode, 7);
  // A background child that keeps the pipe open does not hold the run.
  const started = Date.now();
  await run("sleep 8 & echo started");
  assert.ok(Date.now() - started < 5_000);
});

test("a run without secrets still gets a terminal", { skip: !hasRealPty() }, async () => {
  const result = await newService().run({ projectId: "p", cwd, cmd: "test -t 1 && echo tty || echo pipe" }, { timeoutMs: 10_000 });
  assert.equal(result.output, "tty\n");
});

test("a named shell off Windows is refused before anything starts", { skip: process.platform === "win32" }, async () => {
  await assert.rejects(
    newService().run({ projectId: "p", cwd, cmd: "true", shellName: "bash" }),
    (cause: Error & { code?: string }) => cause.code === "invalid-input" && /only on Windows/.test(cause.message),
  );
});
