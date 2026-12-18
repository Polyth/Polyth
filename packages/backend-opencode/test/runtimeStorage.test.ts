import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  inspectOpenCodeEngine,
  OPEN_CODE_QUARANTINE_TTL_MS,
  OPEN_CODE_RUNTIME_STALE_TTL_MS,
  OPENCODE_UPDATE_DISABLE_ENV,
  POLYTH_OPENCODE_BIN_ENV,
  openCodeEnginesMatch,
  prepareOpenCodeRuntime,
  resolveOpenCodeBinary,
  sweepOpenCodeRuntimes,
} from "../src/index.ts";
import {
  formatEngineRolloverDiagnostic,
  openCodeStorageCarriesForward,
} from "../src/runtimeStorage.ts";

const TEST_ENGINE = {
  engine: "opencode" as const,
  version: "1.18.18",
  binaryDigest: "a".repeat(64),
  protocolGeneration: 1,
};

const TEST_BINARY = {
  executablePath: "/test-opencode-binaries/opencode",
  binarySource: "path" as const,
};

const metadata = (
  projectId: string,
  cwd: string,
  lastOpenedAt: number,
) => ({
  engine: "opencode",
  version: "1.18.18",
  binaryDigest: "a".repeat(64),
  protocolGeneration: 1,
  storageId: "11111111-1111-4111-8111-111111111111",
  runtimeAuthority: `owned:${projectId}`,
  runtimeLocation: { projectId, cwd },
  createdAt: new Date(lastOpenedAt).toISOString(),
  lastOpenedAt: new Date(lastOpenedAt).toISOString(),
});

test("maintenance rejects symlinks, observes cancellation and leaves refused leases untouched", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-maintenance-safety-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, "owned");
  const foreign = join(directory, "foreign");
  await mkdir(root); await mkdir(foreign);
  await writeFile(join(foreign, "preserve"), "fixture");
  await symlink(foreign, join(directory, "linked-root"));
  await assert.rejects(sweepOpenCodeRuntimes(join(directory, "linked-root")), /owned directory/);
  const now = Date.now();
  for (const name of ["one", "two"]) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, "runtime.json"), JSON.stringify(metadata(name, join(directory, "missing"), now - OPEN_CODE_RUNTIME_STALE_TTL_MS - 1)));
  }
  await symlink(foreign, join(root, "symlink"));
  const stop = new AbortController();
  let leases = 0;
  const counts = await sweepOpenCodeRuntimes(root, { now, signal: stop.signal, withRemovalLease: async () => { leases++; stop.abort(); } });
  assert.equal(leases, 1);
  assert.deepEqual(counts, { runtimesRemoved: 0, quarantinesRemoved: 0 });
  assert.equal(await readFile(join(foreign, "preserve"), "utf8"), "fixture");
  assert.ok(await stat(join(root, "one")));
  assert.ok(await stat(join(root, "two")));
});

test("runtime GC requires a lifecycle removal lease, then applies existing TTLs", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-runtime-gc-"));
  t.after(async () => {
    const { rm } = await import("node:fs/promises");
    await rm(directory, { recursive: true, force: true });
  });
  const root = join(directory, "runtimes", "opencode");
  const liveCwd = join(directory, "live-worktree");
  const liveRuntime = join(root, "live");
  const missingRuntime = join(root, "missing");
  const now = Date.UTC(2026, 7, 28);
  const staleOpenedAt = now - OPEN_CODE_RUNTIME_STALE_TTL_MS - 1;
  await mkdir(liveCwd, { recursive: true });
  await Promise.all([
    mkdir(join(liveRuntime, "quarantine", `${now - OPEN_CODE_QUARANTINE_TTL_MS - 1}-old`), {
      recursive: true,
    }),
    mkdir(join(liveRuntime, "quarantine", `${now - OPEN_CODE_QUARANTINE_TTL_MS + 1}-recent`), {
      recursive: true,
    }),
    mkdir(missingRuntime, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      join(liveRuntime, "runtime.json"),
      JSON.stringify(metadata("live", liveCwd, staleOpenedAt)),
    ),
    writeFile(
      join(missingRuntime, "runtime.json"),
      JSON.stringify(metadata("missing", join(directory, "gone"), staleOpenedAt)),
    ),
  ]);

  assert.deepEqual(await sweepOpenCodeRuntimes(root, { now }), { runtimesRemoved: 0, quarantinesRemoved: 0 });
  assert.ok(await stat(missingRuntime), "missing cwd is not proof that the runtime has stopped");
  assert.deepEqual(await sweepOpenCodeRuntimes(root, { now, withRemovalLease: async (_dir, _metadata, remove) => { await remove(); } }), {
    runtimesRemoved: 1,
    quarantinesRemoved: 1,
  });
  assert.equal(JSON.parse(await readFile(join(liveRuntime, "runtime.json"), "utf8")).engine, "opencode");
  assert.equal((await stat(root)).mode & 0o777, 0o700);
  await assert.rejects(
    () => stat(missingRuntime),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  await assert.rejects(
    () => stat(join(liveRuntime, "quarantine", `${now - OPEN_CODE_QUARANTINE_TTL_MS - 1}-old`)),
    (error: NodeJS.ErrnoException) => error.code === "ENOENT",
  );
  assert.ok(await stat(join(liveRuntime, "quarantine", `${now - OPEN_CODE_QUARANTINE_TTL_MS + 1}-recent`)));
});

test("engine version and DB-path probes both use the isolated probe DB", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-engine-probe-env-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const executable = join(directory, "opencode-test");
  const capture = join(directory, "probe-env.txt");
  await writeFile(executable, `#!/bin/sh
printf '%s\\t%s\\t%s\\n' "$1" "$OPENCODE_DB" "$OPENCODE_DISABLE_AUTOUPDATE" >> "$POLYTH_PROBE_CAPTURE"
if [ "$1" = "--version" ]; then
  printf '1.18.18\\n'
elif [ "$1" = "debug" ] && [ "$2" = "paths" ] && [ "$3" = "db" ]; then
  printf '%s\\n' "$OPENCODE_DB"
else
  exit 2
fi
`);
  await chmod(executable, 0o700);

  const previousCapture = process.env.POLYTH_PROBE_CAPTURE;
  process.env.POLYTH_PROBE_CAPTURE = capture;
  try {
    const identity = await inspectOpenCodeEngine(executable);
    assert.equal(identity.version, "1.18.18");
  } finally {
    if (previousCapture === undefined) delete process.env.POLYTH_PROBE_CAPTURE;
    else process.env.POLYTH_PROBE_CAPTURE = previousCapture;
  }

  const invocations = (await readFile(capture, "utf8"))
    .trim()
    .split("\n")
    .map((line) => line.split("\t"));
  assert.deepEqual(
    [...invocations.map(([argument]) => argument)].sort(),
    ["--version", "debug"].sort(),
  );
  assert.ok(invocations[0]![1], "the version probe must receive OPENCODE_DB");
  assert.ok(invocations[1]![1], "the db-path probe must receive OPENCODE_DB");
  assert.match(invocations[0]![1]!, /polyth-opencode-db-probe-.+\/probe\.db$/);
  assert.match(invocations[1]![1]!, /polyth-opencode-db-probe-.+\/probe\.db$/);
  assert.notEqual(
    invocations[0]![1],
    invocations[1]![1],
    "version and db-path probes must not share a probe DB",
  );
  assert.deepEqual(invocations.map((fields) => fields[2]).sort(), ["true", "true"]);
});

test("engine inspect caches identity for an unchanged binary and coalesces in-flight probes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-engine-inspect-cache-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const executable = join(directory, "opencode-test");
  const capture = join(directory, "probe-env.txt");
  await writeFile(executable, `#!/bin/sh
printf '%s\\n' "$1" >> "$POLYTH_PROBE_CAPTURE"
if [ "$1" = "--version" ]; then
  printf '1.18.18\\n'
elif [ "$1" = "debug" ] && [ "$2" = "paths" ] && [ "$3" = "db" ]; then
  printf '%s\\n' "$OPENCODE_DB"
else
  exit 2
fi
`);
  await chmod(executable, 0o700);

  const previousCapture = process.env.POLYTH_PROBE_CAPTURE;
  process.env.POLYTH_PROBE_CAPTURE = capture;
  try {
    const [first, second] = await Promise.all([
      inspectOpenCodeEngine(executable),
      inspectOpenCodeEngine(executable),
    ]);
    assert.deepEqual(first, second);
    const third = await inspectOpenCodeEngine(executable);
    assert.deepEqual(third, first);
  } finally {
    if (previousCapture === undefined) delete process.env.POLYTH_PROBE_CAPTURE;
    else process.env.POLYTH_PROBE_CAPTURE = previousCapture;
  }

  const invocations = (await readFile(capture, "utf8")).trim().split("\n");
  assert.equal(
    invocations.length,
    2,
    "an unchanged binary must not relaunch --version or debug paths db",
  );
});

test("engine DB inspection falls back to legacy db path only when v2 debug paths is unavailable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-engine-legacy-db-probe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const executable = join(directory, "opencode-test");
  const capture = join(directory, "probe-args.txt");
  await writeFile(executable, `#!/bin/sh
printf '%s %s %s\n' "$1" "$2" "$3" >> "$POLYTH_PROBE_CAPTURE"
if [ "$1" = "--version" ]; then
  printf '1.18.30\n'
elif [ "$1" = "debug" ]; then
  exit 2
elif [ "$1" = "db" ] && [ "$2" = "path" ]; then
  printf '%s\n' "$OPENCODE_DB"
else
  exit 2
fi
`);
  await chmod(executable, 0o700);
  const previousCapture = process.env.POLYTH_PROBE_CAPTURE;
  process.env.POLYTH_PROBE_CAPTURE = capture;
  try {
    assert.equal((await inspectOpenCodeEngine(executable)).version, "1.18.30");
  } finally {
    if (previousCapture === undefined) delete process.env.POLYTH_PROBE_CAPTURE;
    else process.env.POLYTH_PROBE_CAPTURE = previousCapture;
  }
  assert.deepEqual(
    (await readFile(capture, "utf8")).trim().split("\n").map((line) => line.split(" ").slice(0, 2)),
    [["--version", ""], ["debug", "paths"], ["db", "path"]],
  );
});

test("binary resolution prefers desktop absolute paths, then override, configured, and PATH", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-binary-resolution-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pathDirectory = join(directory, "path-bin");
  await mkdir(pathDirectory);
  const pathBinary = join(pathDirectory, "opencode");
  const overrideBinary = join(directory, "override-opencode");
  const bundledBinary = join(directory, "bundled-opencode");
  for (const binary of [pathBinary, overrideBinary, bundledBinary]) {
    await writeFile(binary, "#!/bin/sh\nexit 0\n");
    await chmod(binary, 0o700);
  }
  const env = {
    PATH: pathDirectory,
    [POLYTH_OPENCODE_BIN_ENV]: overrideBinary,
  };

  assert.deepEqual(
    await resolveOpenCodeBinary({
      bin: bundledBinary,
      binarySource: "bundled",
      env,
    }),
    {
      executablePath: resolve(bundledBinary),
      binarySource: "bundled",
    },
  );
  assert.deepEqual(
    await resolveOpenCodeBinary({ env }),
    {
      executablePath: resolve(overrideBinary),
      binarySource: "override",
      binaryOverrideEnv: POLYTH_OPENCODE_BIN_ENV,
    },
  );
  assert.deepEqual(
    await resolveOpenCodeBinary({
      bin: "opencode",
      env: { PATH: pathDirectory },
    }),
    {
      executablePath: resolve(pathBinary),
      binarySource: "configured",
    },
  );
  assert.deepEqual(
    await resolveOpenCodeBinary({ env: { PATH: pathDirectory } }),
    {
      executablePath: resolve(pathBinary),
      binarySource: "path",
    },
  );
});

test("override resolution failures name the env and attempted binary", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-binary-missing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const missing = join(directory, "missing-opencode");
  const nonExecutable = join(directory, "non-executable-opencode");
  await writeFile(nonExecutable, "#!/bin/sh\nexit 0\n");
  await chmod(nonExecutable, 0o600);

  for (const attempted of [missing, nonExecutable]) {
    await assert.rejects(
      () => resolveOpenCodeBinary({
        env: {
          PATH: "",
          [POLYTH_OPENCODE_BIN_ENV]: attempted,
        },
      }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, "unavailable");
        assert.match(error.message, new RegExp(POLYTH_OPENCODE_BIN_ENV));
        assert.ok(error.message.includes(attempted));
        return true;
      },
    );
  }
  assert.equal(OPENCODE_UPDATE_DISABLE_ENV, "OPENCODE_DISABLE_AUTOUPDATE");
});

test("prepare refuses a symlink runtimeDir and does not write through it", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-runtime-dir-symlink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const victim = join(directory, "victim");
  const alias = join(directory, "alias");
  await mkdir(victim, { recursive: true, mode: 0o700 });
  await writeFile(join(victim, "opencode.db"), "victim-db", { mode: 0o600 });
  await symlink(victim, alias);

  await assert.rejects(
    () => prepareOpenCodeRuntime({
      runtimeDir: alias,
      projectId: "attacker",
      cwd: join(directory, "cwd"),
      engineIdentity: TEST_ENGINE,
      binary: TEST_BINARY,
    }),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "unavailable");
      assert.match(error.message, /symlink/);
      return true;
    },
  );
  assert.equal(await readFile(join(victim, "opencode.db"), "utf8"), "victim-db");
  await assert.rejects(() => stat(join(victim, "runtime.json")));
});

test("prepare treats a symlink runtime.json as invalid metadata and mints a new storageId", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-runtime-json-symlink-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtimeDir = join(directory, "runtime");
  const cwd = join(directory, "cwd");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true });
  const stolen = metadata("project-a", cwd, Date.now());
  const foreign = join(directory, "stolen-runtime.json");
  await writeFile(foreign, JSON.stringify(stolen));
  await writeFile(join(runtimeDir, "opencode.db"), "current-db", { mode: 0o600 });
  await symlink(foreign, join(runtimeDir, "runtime.json"));

  const prepared = await prepareOpenCodeRuntime({
    runtimeDir,
    projectId: "project-a",
    cwd,
    engineIdentity: TEST_ENGINE,
    binary: TEST_BINARY,
  });
  assert.notEqual(prepared.storageId, stolen.storageId);
  await prepared.recordOpen({ authorityId: "owned:new", generation: 1 });
  assert.equal((await lstat(join(runtimeDir, "runtime.json"))).isSymbolicLink(), false);
  assert.equal(JSON.parse(await readFile(foreign, "utf8")).storageId, stolen.storageId);
});

test("engine identity is digest-based: equal versions with different digests roll over", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-engine-digest-rollover-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtimeDir = join(directory, "runtime");
  const cwd = join(directory, "cwd");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true });
  const previous = metadata("project-a", cwd, Date.now());
  await writeFile(join(runtimeDir, "runtime.json"), JSON.stringify(previous));
  await writeFile(join(runtimeDir, "opencode.db"), "engine-a-db", { mode: 0o600 });
  const engineB = { ...TEST_ENGINE, version: TEST_ENGINE.version, binaryDigest: "b".repeat(64) };
  assert.equal(openCodeEnginesMatch(TEST_ENGINE, { ...TEST_ENGINE, version: "9.9.9" }), true);
  assert.equal(openCodeEnginesMatch(TEST_ENGINE, engineB), false);
  const prepared = await prepareOpenCodeRuntime({
    runtimeDir,
    projectId: "project-a",
    cwd,
    engineIdentity: engineB,
    binary: TEST_BINARY,
  });
  assert.notEqual(prepared.storageId, previous.storageId);
  assert.match(prepared.diagnostic ?? "", /runtime\.engine\.rollover/);
  assert.match(
    formatEngineRolloverDiagnostic(runtimeDir, TEST_ENGINE, engineB),
    /previous writable runtime DB was quarantined/,
  );
  await assert.rejects(() => stat(join(runtimeDir, "opencode.db")));
  const entries = await readdir(join(runtimeDir, "quarantine"));
  assert.ok(entries.some((name) => name.includes("incompatible-engine")));
});

test("only a forward release upgrade in one major version carries the DB", () => {
  const at = (version: string, digest: string, protocolGeneration = 1) => ({
    ...TEST_ENGINE,
    version,
    binaryDigest: digest.repeat(64),
    protocolGeneration,
  });
  const from = at("opencode v2.5.1", "a");
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.5.1", "a")), true);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.5.2", "b")), true);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.6.0", "b")), true);
  assert.equal(openCodeStorageCarriesForward(at("1.18.18", "a"), at("1.19.0", "b")), true);
  // Same version, different bytes: a rebuilt or replaced binary.
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.5.1", "b")), false);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.5.0", "b")), false);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.4.9", "b")), false);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v3.0.0", "b")), false);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.6.0-beta.1", "b")), false);
  assert.equal(openCodeStorageCarriesForward(from, at("opencode v2.6.0", "b", 2)), false);
});

test("a forward upgrade keeps the DB and storage id and leaves a pre-upgrade copy", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-engine-upgrade-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtimeDir = join(directory, "runtime");
  const cwd = join(directory, "cwd");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(cwd, { recursive: true });
  const previous = metadata("project-a", cwd, Date.now());
  await writeFile(join(runtimeDir, "runtime.json"), JSON.stringify(previous));
  await writeFile(join(runtimeDir, "opencode.db"), "engine-a-db", { mode: 0o600 });
  await writeFile(join(runtimeDir, "opencode.db-wal"), "engine-a-wal", { mode: 0o600 });
  const prepared = await prepareOpenCodeRuntime({
    runtimeDir,
    projectId: "project-a",
    cwd,
    engineIdentity: { ...TEST_ENGINE, version: "1.18.19", binaryDigest: "b".repeat(64) },
    binary: TEST_BINARY,
  });
  assert.equal(prepared.storageId, previous.storageId);
  assert.match(prepared.diagnostic ?? "", /runtime\.engine\.upgrade/);
  assert.equal(await readFile(join(runtimeDir, "opencode.db"), "utf8"), "engine-a-db");
  const [backup, ...rest] = await readdir(join(runtimeDir, "quarantine"));
  assert.equal(rest.length, 0);
  assert.match(backup ?? "", /-pre-upgrade$/);
  assert.equal(await readFile(join(runtimeDir, "quarantine", backup!, "opencode.db-wal"), "utf8"), "engine-a-wal");
});
