import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { ChildProcess, spawn as nodeSpawn } from "node:child_process";
import type {
  OpenCodeTransport,
  ProtocolAdapter,
  RuntimeEndpoint,
} from "@polyth/contracts";
import {
  createOwnedLocalEndpointLease,
  createOwnedSshEndpointLease,
  createRuntimeLifecycle,
  type OwnedLocalEndpointOptions,
  type OpenCodeEngineIdentity,
} from "../src/index.ts";

const engineIdentity = (
  digest = "a".repeat(64),
  version = "1.18.18",
): OpenCodeEngineIdentity => ({
  engine: "opencode",
  version,
  binaryDigest: digest,
  protocolGeneration: 1,
});

const createFakeChild = (pid: number, port: number, password: string): ChildProcess => {
  const emitter = new EventEmitter() as ChildProcess;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const health = createServer((request, response) => {
    if (request.url !== "/global/health") { response.writeHead(404).end(); return; }
    if (request.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`) {
      response.writeHead(401).end(); return;
    }
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ healthy: true, version: "1.18.30" }));
  });
  let signalCode: NodeJS.Signals | null = null;
  Object.assign(emitter, {
    pid,
    stdout,
    stderr,
    stdin: null,
    stdio: [null, stdout, stderr, null, null],
    connected: false,
    spawnargs: [],
    spawnfile: "opencode",
    kill(signal: NodeJS.Signals = "SIGTERM") {
      signalCode = signal;
      health.closeAllConnections();
      health.close();
      queueMicrotask(() => emitter.emit("exit", null, signal));
      return true;
    },
    ref() {},
    unref() {},
    disconnect() {},
    send() { return false; },
  });
  Object.defineProperties(emitter, {
    killed: { get: () => signalCode !== null },
    exitCode: { get: () => null },
    signalCode: { get: () => signalCode },
  });
  setImmediate(() => {
    health.listen(port, "127.0.0.1");
  });
  return emitter;
};

const createLeaseBooter = (
  directory: string,
  options: Pick<
    OwnedLocalEndpointOptions,
    | "authorityId"
    | "bin"
    | "configDir"
    | "dataDir"
    | "inspectEngine"
    | "onRuntimeDiagnostic"
    | "pidFile"
    | "projectId"
    | "resolveBinary"
    | "runtimeDir"
    | "stateFile"
  > = {},
) => {
  let nextPid = 5000;
  return async (port: number) =>
    createOwnedLocalEndpointLease({
      projectId: "project-a",
      cwd: directory,
      runtimeDir: join(directory, "isolated-runtime"),
      resolveBinary: async ({ bin, binarySource }) => ({
        executablePath: resolve("/test-opencode-binaries", bin ?? "opencode"),
        binarySource: binarySource ?? (bin ? "configured" : "path"),
      }),
      inspectEngine: async (bin) =>
        engineIdentity(bin.includes("v2") ? "b".repeat(64) : "a".repeat(64)),
      pidFile: join(directory, "runtime.pid.json"),
      pickPort: async () => port,
      spawn: ((_bin: string, args: readonly string[], spawnOptions: { env?: NodeJS.ProcessEnv }) => {
        const isolatedDb = spawnOptions.env?.OPENCODE_DB;
        assert.ok(isolatedDb);
        writeFileSync(isolatedDb, `opaque database ${nextPid}`, { mode: 0o600 });
        return createFakeChild(nextPid++, Number(args.at(-1)), spawnOptions.env?.OPENCODE_SERVER_PASSWORD ?? "");
      }) as unknown as typeof nodeSpawn,
      readProcessIdentity: async (pid) => ({
        startIdentity: `start-${pid}`,
        executable: "/usr/bin/opencode",
        command: `opencode-${pid}`,
      }),
      gracefulStopMs: 20,
      ...options,
    });
};

const noOpTransport = (): OpenCodeTransport => ({
  async query<T>() { return {} as T; },
  async mutate(request: Parameters<OpenCodeTransport["mutate"]>[0]) {
    return {
      kind: "unknown",
      operationId: request.operationId,
      message: "unused",
    };
  },
  async stream() {},
});

const protocolFor = (
  endpoint: RuntimeEndpoint,
  onEnsure: () => void,
): ProtocolAdapter => ({
  protocol: "legacy",
  async capabilities() {
    return {
      eventReplay: "none",
      pendingSnapshot: "partial",
      idempotentMutations: new Set(),
    };
  },
  async models() { return []; },
  async agents() { return []; },
  async sessions() { return []; },
  async history() { return []; },
  eventStreamPath() { return "/event"; },
  async ensureSession() {
    onEnsure();
    return { kind: "confirmed", value: { backendSessionId: "backend-a" } };
  },
  async resetSession() {
    return { kind: "confirmed", value: { backendSessionId: "backend-reset" } };
  },
  async branchSession() {
    return { kind: "confirmed", value: { backendSessionId: "backend-branch" } };
  },
  async submit() { return { kind: "confirmed", value: {} }; },
  async steer() { return { kind: "confirmed", value: {} }; },
  async abort() { return { kind: "confirmed", value: {} }; },
  async deleteSession() { return { kind: "confirmed", value: {} }; },
  async replyPermission() { return { kind: "confirmed", value: {} }; },
  async replyQuestion() { return { kind: "confirmed", value: {} }; },
  async reconcile(binding) {
    return {
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
      location: endpoint.location,
      backendSessionId: binding.backendSessionId ?? "",
      reconciliationOrdinal: binding.reconciliationOrdinal ?? 1,
      state: { value: "idle" },
      completeness: {
        events: "partial",
        permissions: "partial",
        questions: "partial",
      },
      permissions: [],
      questions: [],
      events: [],
    };
  },
});

test("owned authority is stable and generation advances across Polyth restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-authority-restart-"));
  const bootLease = createLeaseBooter(directory);
  try {
    const firstBoot = await bootLease(44001);
    const persisted = await firstBoot.endpoint();
    const firstMetadata = JSON.parse(
      await readFile(join(directory, "isolated-runtime", "runtime.json"), "utf8"),
    ) as { storageId: string };
    await firstBoot.dispose();

    const secondBoot = await bootLease(44002);
    const restarted = await secondBoot.endpoint();
    const secondMetadata = JSON.parse(
      await readFile(join(directory, "isolated-runtime", "runtime.json"), "utf8"),
    ) as { storageId: string };
    await secondBoot.dispose();

    assert.equal(secondMetadata.storageId, firstMetadata.storageId);
    assert.equal(restarted.authorityId, persisted.authorityId);
    assert.equal(
      restarted.generation,
      persisted.generation + 1,
      "the recovered lease reused a prior-process generation",
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local authority survives deletion of temporary PID state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-authority-durable-"));
  const volatileDirectory = join(directory, "tmp");
  const stateFile = join(directory, "data", "local-runtime.lease.json");
  const pidFile = join(volatileDirectory, "runtime.pid.json");
  await mkdir(volatileDirectory, { recursive: true });
  const bootLease = createLeaseBooter(directory, { pidFile, stateFile });
  try {
    const firstBoot = await bootLease(44011);
    const persisted = await firstBoot.endpoint();
    await firstBoot.dispose();

    await rm(volatileDirectory, { recursive: true, force: true });
    await mkdir(volatileDirectory, { recursive: true });

    const secondBoot = await bootLease(44012);
    const restarted = await secondBoot.endpoint();
    await secondBoot.dispose();

    assert.equal(restarted.authorityId, persisted.authorityId);
    assert.equal(restarted.generation, persisted.generation + 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("configured local authority is rejected because engine rotation must mint authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-configured-authority-"));
  const stateFile = join(directory, "local-runtime.lease.json");
  const authorityId = "owned:configured-local";
  try {
    await assert.rejects(
      () => createLeaseBooter(directory, { authorityId, stateFile })(44021),
      /configured authorityId is incompatible with isolated OpenCode engine rotation/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local binary digest changes rotate authority while config-directory changes do not", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-local-identity-"));
  const stateFile = join(directory, "local-runtime.lease.json");
  try {
    const originalLease = await createLeaseBooter(directory, {
      bin: "opencode-v1",
      dataDir: join(directory, "config-a"),
      stateFile,
    })(44031);
    const original = await originalLease.endpoint();
    await originalLease.dispose();

    const binaryLease = await createLeaseBooter(directory, {
      bin: "opencode-v2",
      dataDir: join(directory, "config-a"),
      stateFile,
    })(44032);
    const binaryChanged = await binaryLease.endpoint();
    await binaryLease.dispose();

    const configLease = await createLeaseBooter(directory, {
      bin: "opencode-v2",
      dataDir: join(directory, "config-b"),
      stateFile,
    })(44033);
    const configChanged = await configLease.endpoint();
    await configLease.dispose();

    assert.notEqual(binaryChanged.authorityId, original.authorityId);
    assert.equal(configChanged.authorityId, binaryChanged.authorityId);
    assert.equal(binaryChanged.generation, 1);
    assert.equal(configChanged.generation, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("in-place binary digest change quarantines DB, mints authority, and rejects old binding", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-local-digest-"));
  const runtimeDir = join(directory, "isolated-runtime");
  const stateFile = join(directory, "local-runtime.lease.json");
  let digest = "a".repeat(64);
  const diagnostics: string[] = [];
  const boot = createLeaseBooter(directory, {
    runtimeDir,
    stateFile,
    bin: "same-opencode-path",
    inspectEngine: async () => engineIdentity(digest),
    onRuntimeDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    const lease = await boot(44051);
    let protocolCalls = 0;
    const runtime = await createRuntimeLifecycle({
      lease,
      createTransport: noOpTransport,
      createProtocol: (_transport, endpoint) =>
        protocolFor(endpoint, () => { protocolCalls += 1; }),
    });
    const original = await runtime.endpoint();
    await writeFile(join(runtimeDir, "opencode.db"), "old opaque db", { mode: 0o600 });

    digest = "b".repeat(64);
    if (runtime.control.kind !== "owned" || !("restart" in runtime)) {
      assert.fail("owned local lifecycle must expose restart");
    }
    const rotated = await runtime.restart("manual");
    assert.notEqual(rotated.authorityId, original.authorityId);
    assert.equal(rotated.generation, 1);
    const quarantineNames = await readdir(join(runtimeDir, "quarantine"));
    assert.equal(quarantineNames.length, 1);
    assert.equal(
      await readFile(join(runtimeDir, "quarantine", quarantineNames[0]!, "opencode.db"), "utf8"),
      "old opaque db",
    );
    const metadata = JSON.parse(
      await readFile(join(runtimeDir, "runtime.json"), "utf8"),
    ) as { binaryDigest: string; runtimeAuthority: string };
    assert.equal(metadata.binaryDigest, digest);
    assert.equal(metadata.runtimeAuthority, rotated.authorityId);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0]!, /runtime\.engine\.rollover/);
    assert.match(diagnostics[0]!, /previous writable runtime DB was quarantined without being opened/i);
    assert.match(diagnostics[0]!, /previous version=1\.18\.18 digest=aaaaaaaaaaaa/);
    assert.match(diagnostics[0]!, /selected version=1\.18\.18 digest=bbbbbbbbbbbb/);
    assert.match(diagnostics[0]!, /new runtime epoch/);
    assert.match(diagnostics[0]!, /POLYTH_OPENCODE_BIN/);

    await assert.rejects(
      () => runtime.ensureSession({
        canonicalSessionId: "canonical-before-digest-change",
        backendSessionId: "backend-before-digest-change",
        authorityId: original.authorityId,
        generation: original.generation,
        continuity: original.continuity,
        location: original.location,
        protocol: "legacy",
      }, "operation-old-authority"),
      (error: Error & { code?: string }) => error.code === "binding-mismatch",
    );
    assert.equal(protocolCalls, 0);
    await runtime.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a forward OpenCode release upgrade keeps the DB, the authority and verified sessions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-local-upgrade-"));
  const runtimeDir = join(directory, "isolated-runtime");
  const stateFile = join(directory, "local-runtime.lease.json");
  let engine = engineIdentity("a".repeat(64), "1.18.18");
  const diagnostics: string[] = [];
  const boot = createLeaseBooter(directory, {
    runtimeDir,
    stateFile,
    bin: "same-opencode-path",
    inspectEngine: async () => engine,
    onRuntimeDiagnostic: (message) => diagnostics.push(message),
  });
  try {
    const lease = await boot(44061);
    let protocolCalls = 0;
    const runtime = await createRuntimeLifecycle({
      lease,
      createTransport: noOpTransport,
      createProtocol: (_transport, endpoint) =>
        protocolFor(endpoint, () => { protocolCalls += 1; }),
    });
    const original = await runtime.endpoint();
    await writeFile(join(runtimeDir, "opencode.db"), "sessions before upgrade", { mode: 0o600 });

    engine = engineIdentity("b".repeat(64), "1.19.0");
    if (runtime.control.kind !== "owned" || !("restart" in runtime)) {
      assert.fail("owned local lifecycle must expose restart");
    }
    const upgraded = await runtime.restart("manual");
    assert.equal(upgraded.authorityId, original.authorityId);
    assert.ok(upgraded.generation > original.generation);
    // The fake child rewrites the DB when it starts; the copy shows what the
    // new engine received, and no rollover entry means it was not rotated.
    const quarantineNames = await readdir(join(runtimeDir, "quarantine"));
    assert.equal(quarantineNames.length, 1);
    assert.match(quarantineNames[0]!, /-pre-upgrade$/);
    assert.equal(
      await readFile(join(runtimeDir, "quarantine", quarantineNames[0]!, "opencode.db"), "utf8"),
      "sessions before upgrade",
    );
    const metadata = JSON.parse(
      await readFile(join(runtimeDir, "runtime.json"), "utf8"),
    ) as { binaryDigest: string; version: string; runtimeAuthority: string };
    assert.equal(metadata.binaryDigest, "b".repeat(64));
    assert.equal(metadata.version, "1.19.0");
    assert.equal(metadata.runtimeAuthority, original.authorityId);
    assert.equal(diagnostics.length, 1);
    assert.match(diagnostics[0]!, /runtime\.engine\.upgrade/);

    assert.equal(
      (await runtime.ensureSession({
        canonicalSessionId: "canonical-before-upgrade",
        backendSessionId: "backend-before-upgrade",
        authorityId: original.authorityId,
        generation: original.generation,
        continuity: original.continuity,
        location: original.location,
        protocol: "legacy",
      }, "operation-before-upgrade")).kind,
      "confirmed",
    );
    assert.equal(protocolCalls, 1);

    // Going back down is not a path OpenCode migrates: it rolls over.
    engine = engineIdentity("a".repeat(64), "1.18.18");
    const downgraded = await runtime.restart("manual");
    assert.notEqual(downgraded.authorityId, original.authorityId);
    assert.match(diagnostics.at(-1)!, /runtime\.engine\.rollover/);
    assert.ok((await readdir(join(runtimeDir, "quarantine"))).some((name) => name.endsWith("-incompatible-engine")));
    await runtime.dispose();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("legacy temporary local authority is not reused for an isolated DB", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-v1-authority-"));
  const pidFile = join(directory, "tmp", "runtime.pid.json");
  const stateFile = join(directory, "data", "local-runtime.lease.json");
  await Promise.all([
    mkdir(join(directory, "tmp"), { recursive: true }),
    mkdir(join(directory, "data"), { recursive: true }),
  ]);
  await writeFile(stateFile, JSON.stringify({
    version: 1,
    authorityId: "owned:from-v1",
    generation: 7,
  }));
  const bootLease = createLeaseBooter(directory, { pidFile, stateFile });
  try {
    const migratedLease = await bootLease(44041);
    const migrated = await migratedLease.endpoint();
    await migratedLease.dispose();

    const restartedLease = await bootLease(44042);
    const restarted = await restartedLease.endpoint();
    await restartedLease.dispose();

    assert.notEqual(migrated.authorityId, "owned:from-v1");
    assert.equal(migrated.generation, 1);
    assert.equal(restarted.authorityId, migrated.authorityId);
    assert.equal(restarted.generation, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("SSH-owned authority is stable and generation advances across Polyth restarts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-ssh-authority-restart-"));
  const stateFile = join(directory, "remote-runtime.lease.json");
  let starts = 0;
  const bootLease = () => createOwnedSshEndpointLease({
    location: { directory: "/srv/remote-project" },
    stateFile,
    runtimeIdentity: "ssh-connection-a:host-a:/srv/remote-project:opencode",
    async start(instanceToken) {
      starts += 1;
      let stopped = false;
      return {
        url: `http://127.0.0.1:${45_000 + starts}`,
        instanceIdentity: `${instanceToken}:remote-${starts}`,
        alive: () => !stopped,
        async stop() {
          stopped = true;
        },
      };
    },
  });

  try {
    const firstBoot = await bootLease();
    const persisted = await firstBoot.endpoint();
    await firstBoot.dispose();

    const secondBoot = await bootLease();
    const restarted = await secondBoot.endpoint();
    await secondBoot.dispose();

    assert.equal(restarted.authorityId, persisted.authorityId);
    assert.equal(restarted.generation, persisted.generation + 1);
    assert.equal(starts, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const durableSshLease = (
  stateFile: string,
  runtimeIdentity: string,
  remotePath: string,
) => createOwnedSshEndpointLease({
  location: { directory: remotePath },
  stateFile,
  runtimeIdentity,
  async start(instanceToken) {
    return {
      url: "http://127.0.0.1:45000",
      instanceIdentity: instanceToken,
      async stop() {},
    };
  },
});

test("same project with a different SSH host rotates authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-ssh-host-identity-"));
  const stateFile = join(directory, "project.lease.json");
  try {
    const hostA = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project",
    );
    const first = await hostA.endpoint();
    await hostA.dispose();

    const hostB = await durableSshLease(
      stateFile,
      "connection-b:host-b:opencode",
      "/srv/project",
    );
    const second = await hostB.endpoint();
    await hostB.dispose();

    assert.notEqual(second.authorityId, first.authorityId);
    assert.equal(second.generation, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("same SSH host with a different remote path rotates authority", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-ssh-path-identity-"));
  const stateFile = join(directory, "project.lease.json");
  try {
    const firstPath = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project-a",
    );
    const first = await firstPath.endpoint();
    await firstPath.dispose();

    const secondPath = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project-b",
    );
    const second = await secondPath.endpoint();
    await secondPath.dispose();

    assert.notEqual(second.authorityId, first.authorityId);
    assert.equal(second.generation, 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("corrupted durable lease state fails closed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-lease-corrupt-"));
  const stateFile = join(directory, "runtime.lease.json");
  try {
    await writeFile(stateFile, "{\"version\":2,\"authorityId\":");
    await assert.rejects(
      () => durableSshLease(
        stateFile,
        "connection-a:host-a:opencode",
        "/srv/project",
      ),
      /owned runtime state is invalid/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const runLeaseWorker = (
  stateFile: string,
): Promise<{ authorityId: string; generation: number }> => {
  const endpointModuleUrl = new URL("../src/endpoint.ts", import.meta.url).href;
  const source = `
    import { createOwnedSshEndpointLease } from ${JSON.stringify(endpointModuleUrl)};
    const lease = await createOwnedSshEndpointLease({
      location: { directory: "/srv/project" },
      stateFile: process.env.LEASE_STATE_FILE,
      runtimeIdentity: "connection-a:host-a:opencode",
      async start(instanceToken) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return {
          url: "http://127.0.0.1:45000",
          instanceIdentity: instanceToken,
          async stop() {},
        };
      },
    });
    const endpoint = await lease.endpoint();
    process.stdout.write(JSON.stringify({
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
    }));
    await lease.dispose();
  `;
  return new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "--eval", source],
      {
        env: { ...process.env, LEASE_STATE_FILE: stateFile },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let errorOutput = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { output += chunk; });
    child.stderr.on("data", (chunk: string) => { errorOutput += chunk; });
    child.once("error", rejectWorker);
    child.once("exit", (code) => {
      if (code !== 0) {
        rejectWorker(new Error(`lease worker exited ${code}: ${errorOutput}`));
        return;
      }
      resolveWorker(JSON.parse(output) as { authorityId: string; generation: number });
    });
  });
};

test("concurrent processes allocate distinct durable generations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-generation-race-"));
  const stateFile = join(directory, "runtime.lease.json");
  try {
    const [left, right] = await Promise.all([
      runLeaseWorker(stateFile),
      runLeaseWorker(stateFile),
    ]);
    assert.equal(left.authorityId, right.authorityId);
    assert.deepEqual(
      [left.generation, right.generation].sort((a, b) => a - b),
      [1, 2],
    );
    const thirdLease = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project",
    );
    const third = await thirdLease.endpoint();
    await thirdLease.dispose();
    assert.equal(third.authorityId, left.authorityId);
    assert.equal(third.generation, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a crashed generation transaction cannot replace committed lease state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-generation-write-"));
  const stateFile = join(directory, "runtime.lease.json");
  try {
    const firstLease = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project",
    );
    const first = await firstLease.endpoint();
    await firstLease.dispose();

    const crashSource = `
      import { DatabaseSync } from "node:sqlite";
      const database = new DatabaseSync(process.env.LEASE_STATE_FILE + ".state.db");
      database.exec("PRAGMA busy_timeout = 10000; BEGIN IMMEDIATE");
      database.prepare(
        "UPDATE owned_runtime_state SET generation = 999 WHERE singleton = 1",
      ).run();
      process.exit(17);
    `;
    await new Promise<void>((resolveCrash, rejectCrash) => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "--eval", crashSource],
        {
          env: { ...process.env, LEASE_STATE_FILE: stateFile },
          stdio: ["ignore", "ignore", "pipe"],
        },
      );
      let errorOutput = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { errorOutput += chunk; });
      child.once("error", rejectCrash);
      child.once("exit", (code) => {
        if (code === 17) resolveCrash();
        else rejectCrash(new Error(`crash worker exited ${code}: ${errorOutput}`));
      });
    });

    const secondLease = await durableSshLease(
      stateFile,
      "connection-a:host-a:opencode",
      "/srv/project",
    );
    const second = await secondLease.endpoint();
    await secondLease.dispose();
    assert.equal(second.authorityId, first.authorityId);
    assert.equal(second.generation, first.generation + 1);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("owned restart rebinds verified sessions while fencing prior callbacks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "polyth-generation-restart-"));
  const bootLease = createLeaseBooter(directory);
  let restartedLease: Awaited<ReturnType<typeof bootLease>> | undefined;
  try {
    const firstBoot = await bootLease(44101);
    const persisted = await firstBoot.endpoint();
    await firstBoot.dispose();

    restartedLease = await bootLease(44102);
    let protocolCalls = 0;
    const runtime = await createRuntimeLifecycle({
      lease: restartedLease,
      createTransport: noOpTransport,
      createProtocol: (_transport, endpoint) =>
        protocolFor(endpoint, () => { protocolCalls += 1; }),
    });
    restartedLease = undefined;
    try {
      const current = await runtime.endpoint();
      assert.equal(current.authorityId, persisted.authorityId);
      assert.ok(current.generation > persisted.generation);

      let oldCallbackAccepted = false;
      assert.equal(
        runtime.acceptGeneration(
          persisted.authorityId,
          persisted.generation,
          () => { oldCallbackAccepted = true; },
        ),
        false,
      );
      assert.equal(oldCallbackAccepted, false);

      assert.equal(
        (await runtime.ensureSession({
          canonicalSessionId: "canonical-a",
          backendSessionId: "backend-a",
          authorityId: persisted.authorityId,
          generation: persisted.generation,
          continuity: persisted.continuity,
          location: persisted.location,
          protocol: "legacy",
        }, "operation-old-generation")).kind,
        "confirmed",
      );
      assert.equal(protocolCalls, 1);
    } finally {
      await runtime.dispose();
    }
  } finally {
    await restartedLease?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
