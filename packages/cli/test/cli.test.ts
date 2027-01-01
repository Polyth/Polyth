import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs, seconds, UsageError } from "../src/args.ts";
import { openRequests, operationIdFor, type SessionEvent } from "../src/api.ts";
import { exitCodeFor, PolythError } from "../src/client.ts";
import { diffSession } from "../src/follow.ts";
import { cliVersion, completionScript, main, VERSION } from "../src/main.ts";
import {
  bundleBuild,
  controlSocketPath,
  desktopDataDir,
  normalizeUrl,
  readConfig,
  repoRoot,
  resolveTarget,
  serverBundleRoot,
  serverDataDir,
  writeConfig,
} from "../src/target.ts";

test("argv parser: long/short/clustered flags, --flag=value, --no-x, -- rest, unknown flags", () => {
  const specs = [
    { name: "project", short: "p", value: true },
    { name: "follow", short: "f" },
    { name: "yes", short: "y" },
    { name: "type", value: true, multiple: true },
  ];
  const parsed = parseArgs(["show", "-fy", "-p", "api", "--type=a,b", "--type", "c", "x", "--", "cmd", "--json"], specs);
  assert.deepEqual(parsed.positionals, ["show", "x"]);
  assert.equal(parsed.flags.project, "api");
  assert.equal(parsed.flags.follow, true);
  assert.equal(parsed.flags.yes, true);
  assert.deepEqual(parsed.flags.type, ["a,b", "c"]);
  assert.deepEqual(parsed.rest, ["cmd", "--json"]);
  assert.equal(parseArgs(["--no-follow"], specs).flags.follow, false);
  assert.equal(parseArgs(["-papi"], specs).flags.project, "api");
  assert.throws(() => parseArgs(["--nope"], specs), UsageError);
  assert.throws(() => parseArgs(["--project"], specs), UsageError);
  assert.throws(() => parseArgs(["--follow=1"], specs), UsageError);
  assert.equal(seconds(parseArgs(["--t", "5m"], [{ name: "t", value: true }]), "t", 0), 300);
  assert.equal(seconds(parseArgs(["--t", "2h"], [{ name: "t", value: true }]), "t", 0), 7200);
});

test("control socket path matches the server's derivation on every platform", () => {
  // Server: packages/server/src/indexCore.ts (POLYTH_CONTROL_SOCKET default).
  const server = readFileSync(new URL("../../server/src/indexCore.ts", import.meta.url), "utf8");
  assert.match(server, /\\\\\\\\\.\\\\pipe\\\\polyth-control-\$\{createHash\("sha256"\)\.update\(dataDir\)\.digest\("hex"\)\.slice\(0, 12\)\}/);
  assert.match(server, /join\(dataDir, "control\.sock"\)/);
  assert.equal(controlSocketPath("/srv/polyth/data", "linux"), "/srv/polyth/data/control.sock");
  assert.match(controlSocketPath("C:\\Polyth\\data", "win32"), /^\\\\\.\\pipe\\polyth-control-[a-f0-9]{12}$/);
});

test("desktop data directory follows Electron userData for product Polyth", () => {
  assert.equal(desktopDataDir({ POLYTH_DESKTOP_USER_DATA: "/tmp/ud" }, "linux"), "/tmp/ud/data");
  assert.equal(desktopDataDir({ XDG_CONFIG_HOME: "/x" }, "linux"), "/x/Polyth/data");
  assert.match(desktopDataDir({}, "darwin"), /Library\/Application Support\/Polyth\/data$/);
  assert.match(desktopDataDir({ APPDATA: "C:\\Users\\me\\AppData\\Roaming" }, "win32"), /Polyth[\\/]data$/);
});

test("a packaged server has its own data directory, found before it first runs", async (t) => {
  assert.equal(serverDataDir({ XDG_DATA_HOME: "/x" }, "linux"), "/x/polyth-server/data");
  assert.match(serverDataDir({}, "linux"), /\.local\/share\/polyth-server\/data$/);
  assert.match(serverDataDir({}, "darwin"), /Library\/Application Support\/Polyth Server\/data$/);
  assert.match(serverDataDir({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }, "win32"), /Polyth Server[\\/]data$/);
  assert.notEqual(serverDataDir({}, "linux"), desktopDataDir({}, "linux"), "Desktop and a server can share a machine");
  assert.equal(serverBundleRoot({}), undefined);
  assert.equal(serverBundleRoot({ POLYTH_SERVER_BUNDLE: "rel/polyth" }), resolve("rel/polyth"));

  const checkout = repoRoot();
  if (checkout && existsSync(controlSocketPath(join(checkout, "data")))) {
    t.skip("this checkout's own server is running, and discovery rightly prefers it");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "polyth-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // A running Desktop on the same machine is not this install's server.
  const desktopSocket = process.platform === "win32" ? null : controlSocketPath(join(dir, "desktop", "data"));
  if (desktopSocket) {
    mkdirSync(dirname(desktopSocket), { recursive: true });
    const listener = createServer().listen(desktopSocket);
    t.after(() => { listener.close(); });
    await once(listener, "listening");
  }
  const env = { POLYTH_SERVER_BUNDLE: "/opt/polyth", XDG_DATA_HOME: dir, POLYTH_DESKTOP_USER_DATA: join(dir, "desktop") };
  const found = resolveTarget({ config: { targets: {} }, env, cwd: dir });
  assert.deepEqual(
    found.kind === "socket" && [found.name, found.source, found.dataDir],
    ["local", "this server install", join(dir, "polyth-server", "data")],
  );
  if (desktopSocket) {
    const desktop = resolveTarget({ config: { targets: {} }, env: { POLYTH_DESKTOP_USER_DATA: join(dir, "desktop") }, cwd: dir });
    assert.equal(desktop.kind === "socket" && desktop.name, "desktop", "outside a packaged install, discovery still finds Desktop");
  }
  const nothing = mkdtempSync(join(tmpdir(), "polyth-cli-"));
  t.after(() => rmSync(nothing, { recursive: true, force: true }));
  assert.throws(
    () => resolveTarget({ config: { targets: {} }, env: { POLYTH_DESKTOP_USER_DATA: nothing }, cwd: nothing }),
    /No Polyth found/,
    "without a packaged install there is still nothing to fall back to",
  );
});

test("a packaged server's CLI reports that server's release", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "BUILD.json"), JSON.stringify({ version: "1.2.356", commit: "abc", target: "linux-x64" }));
  assert.equal(cliVersion({ POLYTH_SERVER_BUNDLE: dir }), "1.2.356");
  assert.deepEqual(bundleBuild({ POLYTH_SERVER_BUNDLE: dir }), { version: "1.2.356", commit: "abc", target: "linux-x64" });
  assert.equal(cliVersion({}), VERSION, "outside a packaged install it is the CLI's own version");
  writeFileSync(join(dir, "BUILD.json"), "{not json");
  assert.equal(cliVersion({ POLYTH_SERVER_BUNDLE: dir }), VERSION);
});

test("target resolution: flag > env > saved default > discovery; tokens stay in a 0600 file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "cfg", "cli.json");
  const token = `pth_${"a".repeat(64)}`;
  writeConfig({ current: "home", targets: { home: { url: "https://polyth.example.com/", token }, box: { dataDir: "/srv/data" } } }, file);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const config = readConfig(file);
  assert.equal(config.targets.home?.url, "https://polyth.example.com/");

  const saved = resolveTarget({ config, env: {} });
  assert.deepEqual(saved.kind === "http" && [saved.name, saved.url, saved.token], ["home", "https://polyth.example.com", token]);
  const byFlag = resolveTarget({ config, env: {}, url: "polyth.example.com" });
  assert.equal(byFlag.kind === "http" ? byFlag.token : null, token, "a URL matching a saved target reuses its token");
  const envToken = resolveTarget({ config, env: { POLYTH_URL: "https://other.example", POLYTH_TOKEN: "pth_env" } });
  assert.deepEqual(envToken.kind === "http" && [envToken.url, envToken.token], ["https://other.example", "pth_env"]);
  const socket = resolveTarget({ config, env: {}, target: "box" });
  assert.deepEqual(socket.kind === "socket" && socket.socketPath, controlSocketPath("/srv/data"));
  const dataDir = resolveTarget({ config, env: { POLYTH_DATA_DIR: "rel" }, cwd: dir });
  assert.equal(dataDir.kind === "socket" && dataDir.dataDir, resolve("rel"));
  assert.throws(() => resolveTarget({ config, env: {}, target: "nope" }), /no saved target/);
  assert.throws(() => normalizeUrl("https://user:pw@host"), /credentials/);
  assert.equal(normalizeUrl("polyth.example.com:8443/x"), "https://polyth.example.com:8443");
});

const summary = (over: Record<string, unknown>) => ({
  id: "s1", projectId: "p1", title: "T", status: "idle", createdAt: 1, updatedAt: 1, ...over,
}) as Parameters<typeof diffSession>[1];

test("feed diff: created, started, finished (incl. via waiting), request pending, archived", () => {
  assert.deepEqual(diffSession(undefined, summary({})).map((e) => e.type), ["session.created"]);
  assert.deepEqual(diffSession(summary({}), summary({ status: "working", updatedAt: 2 })).map((e) => e.type), ["turn.started"]);
  assert.deepEqual(diffSession(summary({ status: "working" }), summary({ status: "waiting", updatedAt: 2, attention: { permissions: 1, questions: 0, unread: 0 } })).map((e) => e.type), ["request.pending"]);
  assert.deepEqual(diffSession(summary({ status: "waiting" }), summary({ status: "idle", updatedAt: 3 })).map((e) => e.type), ["turn.finished"]);
  assert.deepEqual(diffSession(summary({ status: "working" }), summary({ status: "archived", updatedAt: 3 })).map((e) => e.type), ["session.archived"]);
  assert.deepEqual(diffSession(summary({}), summary({ updatedAt: 5, title: "renamed" })).map((e) => e.type), ["session.updated"]);
  const finished = diffSession(summary({ status: "working" }), summary({ status: "idle", updatedAt: 9 }))[0]!;
  assert.equal(finished.cursor, 9);
  assert.equal(finished.previousStatus, "working");
});

const ev = (seq: number, type: string, data: Record<string, unknown>): SessionEvent => ({ id: `e${seq}`, sessionId: "s1", seq, time: seq, type, data });

test("open requests are derived from history and close when resolved", () => {
  const open = openRequests([
    ev(1, "permission/requested", { requestId: "p1", permission: "Bash", patterns: ["rm -rf build"] }),
    ev(2, "question/asked", { requestId: "q1", questions: [{ id: "q0", title: "Pick", prompt: "Which?", options: [{ value: "a", label: "A" }] }] }),
    ev(3, "permission/requested", { requestId: "p2", permission: "Edit" }),
    ev(4, "permission/resolved", { requestId: "p2", reply: "once" }),
  ]);
  assert.deepEqual(open.map((r) => [r.kind, r.requestId]), [["permission", "p1"], ["question", "q1"]]);
  assert.equal(open[1]!.questionId, "q0");
  assert.deepEqual(open[1]!.options, [{ value: "a", label: "A" }]);
  assert.equal(openRequests([...[ev(1, "question/asked", { requestId: "q" })], ev(2, "question/answered", { requestId: "q" })]).length, 0);
});

test("idempotency keys map to stable UUIDs", async () => {
  const a = await operationIdFor("job-42");
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(await operationIdFor("job-42"), a);
  assert.notEqual(await operationIdFor("job-43"), a);
});

test("exit codes are stable for scripts", () => {
  assert.equal(exitCodeFor(new UsageError("x")), 2);
  assert.equal(exitCodeFor(new PolythError(401, "unauthorized", "x")), 3);
  assert.equal(exitCodeFor(new PolythError(403, "forbidden", "x")), 3);
  assert.equal(exitCodeFor(new PolythError(404, "not-found", "x")), 4);
  assert.equal(exitCodeFor(new PolythError(0, "unreachable", "x")), 5);
  assert.equal(exitCodeFor(new PolythError(409, "conflict", "x")), 6);
  assert.equal(exitCodeFor(Object.assign(new Error("t"), { code: "timeout" })), 7);
});

test("Polyth Desktop's CLI runs its bundled break-glass on the Desktop data directory", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "polyth-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "cli");
  mkdirSync(cli);
  const record = join(dir, "args.json");
  writeFileSync(join(cli, "break-glass.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), node: process.env.ELECTRON_RUN_AS_NODE }));\n`);
  const saved = { argv1: process.argv[1], env: { ...process.env } };
  t.after(() => {
    process.argv[1] = saved.argv1!;
    for (const key of ["POLYTH_DESKTOP_USER_DATA", "POLYTH_DESKTOP_EXECUTABLE", "ELECTRON_RUN_AS_NODE"]) {
      if (saved.env[key] === undefined) delete process.env[key];
      else process.env[key] = saved.env[key];
    }
  });
  process.env.POLYTH_DESKTOP_USER_DATA = join(dir, "desktop");
  delete process.env.ELECTRON_RUN_AS_NODE;
  // Not the Desktop launcher: no bundled tool to run.
  delete process.env.POLYTH_DESKTOP_EXECUTABLE;
  process.argv[1] = join(cli, "polyth.cjs");
  const errors: string[] = [];
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => { errors.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try {
    assert.equal(await main(["--target", "desktop", "server", "break-glass"]), 2);
  } finally {
    process.stderr.write = originalErr;
  }
  assert.match(errors.join(""), /update Polyth Desktop/);
  process.env.POLYTH_DESKTOP_EXECUTABLE = process.execPath;
  assert.equal(await main(["--target", "desktop", "server", "break-glass", "inspect"]), 0);
  assert.deepEqual(JSON.parse(readFileSync(record, "utf8")), {
    args: ["inspect", "--data-dir", join(dir, "desktop", "data")],
    node: "1",
  });
});

test("help, version and completion run without a server", async () => {
  const writes: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
  try {
    assert.equal(await main(["--version"]), 0);
    assert.equal(await main(["help", "new"]), 0);
    assert.equal(await main(["nope"]), 2);
  } finally {
    process.stdout.write = original;
  }
  assert.match(writes.join(""), /0\.1\.0/);
  assert.match(writes.join(""), /Create a session and send it a prompt/);
  assert.match(completionScript("bash"), /complete -o default -F _polyth polyth/);
  assert.match(completionScript("fish"), /__fish_use_subcommand/);
  assert.match(completionScript("zsh"), /compdef _polyth polyth/);
});

test("a new chat sends its first prompt with the create, and only falls back on an older server", async () => {
  const { newSession } = await import("../src/commands/sessions.ts");
  const run = async (reply: Record<string, unknown>) => {
    const posts: Array<{ path: string; body: Record<string, unknown> }> = [];
    const client = {
      target: { kind: "socket", socketPath: "/tmp/unused.sock", dataDir: "/tmp/unused" },
      request: async () => { throw new Error("unused"); },
      get: async (path: string) => path === "/api/projects" ? [{ id: "p1", name: "P", path: process.cwd() }] : [],
      post: async (path: string, body?: unknown) => {
        posts.push({ path, body: (body ?? {}) as Record<string, unknown> });
        return path === "/api/sessions" ? reply : { ok: true };
      },
    };
    const ctx = {
      o: { json: false, color: false, width: 80, out() {}, err() {}, write() {}, data() {} },
      client: () => client,
    } as unknown as Parameters<typeof newSession.run>[0];
    const args = parseArgs(["hello", "-p", "p1"], newSession.flags ?? []);
    const code = await newSession.run(ctx, args);
    return { code, posts };
  };

  const delivered = await run({ id: "s1", queueId: "q1" });
  assert.equal(delivered.code, 0);
  assert.deepEqual(delivered.posts.map((post) => post.path), ["/api/sessions"]);
  const create = delivered.posts[0]!.body;
  assert.deepEqual(create.start, { firstTurn: { text: "hello" } });
  assert.match(String(create.clientOperationId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  const older = await run({ id: "s1" });
  assert.equal(older.code, 0);
  assert.deepEqual(older.posts.map((post) => post.path), ["/api/sessions", "/api/sessions/s1/message"]);
  assert.equal(older.posts[1]!.body.text, "hello");
});

test("settings are read, found and changed in the words given", async () => {
  const { settings } = await import("../src/commands/admin.ts");
  const asked: unknown[] = [];
  const client = {
    get: async () => [{ id: "p1", name: "P", path: "/elsewhere" }, { id: "p2", name: "Q", path: "/nowhere" }],
    post: async (path: string, body: unknown) => { asked.push([path, body]); return { text: "Done." }; },
  };
  const ctx = { o: { json: false, out() {} }, client: () => client } as unknown as Parameters<typeof settings.run>[0];
  const run = (...argv: string[]) => settings.run(ctx, parseArgs(argv, settings.flags ?? []));
  await run();
  await run("appearance/mode", "-p", "P");
  await run("find", "dark", "theme");
  await run("set", "chat/width", "wide");
  await assert.rejects(run("set"), UsageError);
  await assert.rejects(run("-p", "nowhere"), UsageError);
  assert.deepEqual(asked, [
    { action: "read", path: "" },
    { action: "read", path: "appearance/mode", projectId: "p1" },
    { action: "find", path: "dark theme" },
    { action: "set", path: "chat/width", value: "wide" },
  ].map((body) => ["/api/settings/tree", body]));
});

test("sessions with filters sends one finder line and prints what each row was found with", async () => {
  const { sessions } = await import("../src/commands/sessions.ts");
  const reads: Array<{ path: string; query: Record<string, unknown> }> = [];
  const lines: string[] = [];
  const client = {
    target: { kind: "socket", socketPath: "/tmp/unused.sock", dataDir: "/tmp/unused" },
    request: async () => { throw new Error("unused"); },
    get: async (path: string, options?: { query?: Record<string, unknown> }) => {
      reads.push({ path, query: options?.query ?? {} });
      if (path === "/api/projects") return [{ id: "p1", name: "P", path: "/elsewhere" }];
      return {
        sessions: [{ id: "abcdef12-0000", projectId: "p1", title: "Fix it", status: "idle", createdAt: 0, updatedAt: Date.now(), parentId: "x" }],
        found: { "abcdef12-0000": { isolation: "conflict", labels: ["needs review"], error: "boom" } },
        next: { updatedAt: 5, id: "abcdef12-0000" },
        complete: false,
        revision: 1,
      };
    },
    post: async () => { throw new Error("unused"); },
  };
  const ctx = {
    o: { json: false, color: false, width: 200, out(line: string) { lines.push(line); }, err(line: string) { lines.push(line); }, write() {}, data() {} },
    client: () => client,
  } as unknown as Parameters<typeof sessions.run>[0];
  assert.equal(await sessions.run(ctx, parseArgs(["is:isolated", "is:top", "--archived", "-p", "p1"], sessions.flags ?? [])), undefined);
  const read = reads.find((entry) => entry.path === "/api/sessions/summaries")!;
  assert.equal(read.query.find, "is:isolated is:top is:archived");
  assert.equal("archived" in read.query, false);
  const printed = lines.join("\n");
  assert.match(printed, /abcdef12 .*Fix it .*sub iso:conflict #needs-review error: boom/);
  assert.match(printed, /more: add before:5~abcdef12-0000/);
});
