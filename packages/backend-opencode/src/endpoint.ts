import { acknowledgeCapabilityApplication, agentBetaEnabled, captureCapabilityLaunch, createProcessAuthority, releaseCapabilityLaunch, withFreshPath, workspaceUnavailableError } from "@polyth/harness-runtime";
import { trackRuntimeProcess } from "@polyth/harness-runtime/process-activity";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  BorrowedRuntimeEndpointLease,
  OwnedRuntimeEndpointLease,
  RuntimeAuthentication,
  RuntimeConfigAuthority,
  RuntimeEndpoint,
  RuntimeEndpointLease,
  RuntimeLocation,
} from "@polyth/contracts";
import { openCodeChildSearchPath } from "./binaryDiscovery.ts";
import { applyOpenCodeLaunchOverlay, peekOpenCodeLaunchOverlay } from "./provisioner.ts";
import { verifyOpenCodeCapabilities } from "./capabilityDelivery.ts";
import { projectV2ModelVisibility } from "./config.ts";
import {
  applyOpenCodeV2DelegationGuard,
  materializeOpenCodeV2DelegationPlugin,
  OPENCODE_V2_DELEGATION_PLUGIN_FILENAME,
} from "./delegation.ts";
import { isOpenCodeHealth, isOpenCodeInfo } from "./protocol.ts";
import {
  createDurableOwnedRuntimeState,
  ownedRuntimeIdentityKey,
  type OwnedRuntimeIncarnation,
} from "./ownedRuntimeState.ts";
import {
  inspectOpenCodeEngine,
  isOpenCodeV2,
  OPENCODE_UPDATE_DISABLE_ENV,
  prepareOpenCodeRuntime,
  resolveOpenCodeBinary,
  type OpenCodeBinarySource,
  type OpenCodeEngineIdentity,
  type PreparedOpenCodeRuntime,
  type ResolvedOpenCodeBinary,
} from "./runtimeStorage.ts";

const BIND_COLLISION_RE = /EADDRINUSE|address already in use/i;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const unavailable = (message: string): Error =>
  Object.assign(new Error(message), { code: "unavailable" });

const fingerprint = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

const basicAuthentication = (username: string, password: string): RuntimeAuthentication => ({
  kind: "endpoint-headers",
  async resolve() {
    return {
      authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    };
  },
});

interface OwnedLaunchCredential {
  authentication: RuntimeAuthentication;
  environment: Record<string, string>;
}

/** Every owned process gets a new credential. It prevents a healthy listener
 * that predated this launch from satisfying readiness. This never mutates the
 * parent environment or reuses a configured shared password. */
const ownedLaunchCredential = (
  engine: OpenCodeEngineIdentity,
  options: Pick<OwnedLocalEndpointOptions, "usernameEnv" | "passwordEnv">,
): OwnedLaunchCredential => {
  const password = randomUUID();
  if (isOpenCodeV2(engine.version)) {
    return {
      environment: { OPENCODE_PASSWORD: password },
      authentication: basicAuthentication("opencode", password),
    };
  }
  const usernameEnv = options.usernameEnv ?? "OPENCODE_SERVER_USERNAME";
  const passwordEnv = options.passwordEnv ?? "OPENCODE_SERVER_PASSWORD";
  return {
    environment: {
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: password,
      [usernameEnv]: "opencode",
      [passwordEnv]: password,
    },
    authentication: basicAuthentication("opencode", password),
  };
};

const normalizedHeaders = (headers: Readonly<Record<string, string>>): Array<[string, string]> =>
  Object.entries(headers)
    .map(([name, value]): [string, string] => [name.toLowerCase(), value])
    .sort(([left], [right]) => left.localeCompare(right));

const environmentCredentialFingerprint = (
  authentication: RuntimeAuthentication,
): string => {
  if (authentication.kind !== "basic-env") return authentication.kind;
  return fingerprint([
    authentication.usernameEnv,
    process.env[authentication.usernameEnv] ?? "",
    authentication.passwordEnv,
    process.env[authentication.passwordEnv] ?? "",
  ]);
};

export interface ProcessIdentity {
  startIdentity: string;
  executable: string;
  command: string;
}

export type ProcessIdentityReader = (pid: number) => Promise<ProcessIdentity | undefined>;
export type ProcessSignaler = (pid: number, signal: NodeJS.Signals | 0) => void;

/** Linux exposes a stable process start tick alongside the executable and
 * command. If any field cannot be read, the PID is not safe to reap. */
export const readProcessIdentity: ProcessIdentityReader = async (pid) => {
  try {
    const [stat, executable, commandBuffer] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      readlink(`/proc/${pid}/exe`),
      readFile(`/proc/${pid}/cmdline`),
    ]);
    const close = stat.lastIndexOf(")");
    if (close < 0) return undefined;
    const fieldsFromState = stat.slice(close + 2).trim().split(/\s+/);
    const startIdentity = fieldsFromState[19];
    if (!startIdentity) return undefined;
    const command = commandBuffer.toString("utf8").replaceAll("\0", " ").trim();
    if (!command) return undefined;
    return { startIdentity, executable, command };
  } catch {
    return undefined;
  }
};

interface PidRecord {
  version: 1;
  ownerPid: number;
  ownerInstanceToken: string;
  child: {
    pid: number;
    startIdentity: string;
    executable: string;
    command: string;
  };
}

const parsePidRecord = (raw: string): PidRecord | undefined => {
  try {
    const value = JSON.parse(raw) as Partial<PidRecord>;
    const child = value.child;
    if (
      value.version !== 1
      || !Number.isSafeInteger(value.ownerPid)
      || typeof value.ownerInstanceToken !== "string"
      || !value.ownerInstanceToken
      || !child
      || !Number.isSafeInteger(child.pid)
      || child.pid <= 0
      || typeof child.startIdentity !== "string"
      || !child.startIdentity
      || typeof child.executable !== "string"
      || !child.executable
      || typeof child.command !== "string"
      || !child.command
    ) {
      return undefined;
    }
    return value as PidRecord;
  } catch {
    // Legacy numeric PID files are deliberately not trusted.
    return undefined;
  }
};

const processIdentityMatches = (
  expected: PidRecord["child"],
  actual: ProcessIdentity | undefined,
): boolean =>
  actual !== undefined
  && actual.startIdentity === expected.startIdentity
  && actual.executable === expected.executable
  && actual.command === expected.command;

export const pidFileForDirectory = (
  cwd: string,
  projectId?: string,
  runtimeDir?: string,
): string => {
  const digest = createHash("sha256");
  if (projectId) digest.update(projectId).update("\0");
  digest.update(resolve(cwd));
  if (runtimeDir) digest.update("\0").update(resolve(runtimeDir));
  const key = digest.digest("hex").slice(0, 24);
  return join(tmpdir(), "polyth-opencode", `${key}.pid.json`);
};

interface ReapPidFileOptions {
  readIdentity: ProcessIdentityReader;
  signal: ProcessSignaler;
  graceMs: number;
}

const activeLocalInstanceTokens = new Set<string>();

/** Reap only the exact process described by a versioned, identity-complete
 * record. A stale/reused PID is never signalled. */
const reapPidFile = async (
  pidFile: string,
  options: ReapPidFileOptions,
): Promise<void> => {
  let record: PidRecord | undefined;
  try {
    record = parsePidRecord(await readFile(pidFile, "utf8"));
  } catch {
    return;
  }
  if (!record) {
    await rm(pidFile, { force: true });
    return;
  }

  const firstIdentity = await options.readIdentity(record.child.pid);
  if (!processIdentityMatches(record.child, firstIdentity)) {
    await rm(pidFile, { force: true });
    return;
  }
  if (activeLocalInstanceTokens.has(record.ownerInstanceToken)) {
    throw Object.assign(
      new Error(`an owned OpenCode child is already active for ${pidFile}`),
      { code: "already-active" },
    );
  }

  // Reading the private record transfers the orphan's exact instance token to
  // this lease. Re-check identity before every signal so PID reuse during the
  // grace period cannot target a replacement process.
  const adoptedToken = record.ownerInstanceToken;
  if (!adoptedToken) return;
  try {
    options.signal(record.child.pid, "SIGTERM");
  } catch {
    await rm(pidFile, { force: true });
    return;
  }
  await sleep(options.graceMs);
  const identityAfterGrace = await options.readIdentity(record.child.pid);
  if (processIdentityMatches(record.child, identityAfterGrace)) {
    try {
      options.signal(record.child.pid, "SIGKILL");
    } catch {
      // It exited after the final identity check.
    }
  }
  await rm(pidFile, { force: true });
};

const writePidRecord = async (
  pidFile: string,
  ownerInstanceToken: string,
  child: ChildProcess,
  readIdentity: ProcessIdentityReader,
): Promise<void> => {
  if (!child.pid) return;
  const identity = await readIdentity(child.pid);
  if (!identity) return;
  const record: PidRecord = {
    version: 1,
    ownerPid: process.pid,
    ownerInstanceToken,
    child: { pid: child.pid, ...identity },
  };
  await mkdir(dirname(pidFile), { recursive: true });
  const temporary = `${pidFile}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
  await rename(temporary, pidFile);
};

const childExited = (child: ChildProcess): boolean =>
  child.exitCode !== null || child.signalCode !== null;

const isDirectory = (path: string): Promise<boolean> =>
  stat(path).then((info) => info.isDirectory(), () => false);

/** Same classification the Linux process authority gives a vanished cwd, so
 * the pool reclaims the runtime instead of re-driving the spawn. */
const missingWorkingFolder = (cwd: string): Error =>
  workspaceUnavailableError(`working folder does not exist: ${cwd}`);

/** Node names the executable in every failed spawn, including one whose
 * working folder is missing (`spawn …\opencode.exe ENOENT`), which reads as a
 * missing install. Report the path that is actually gone. */
const spawnFailure = async (
  error: NodeJS.ErrnoException,
  executable: string,
  cwd: string,
): Promise<Error> => {
  if (error.code === "ENOENT" && !await isDirectory(cwd)) return missingWorkingFolder(cwd);
  return Object.assign(
    new Error(`could not start OpenCode at ${executable}: ${error.message}`, { cause: error }),
    { code: "unavailable" },
  );
};

const terminateChild = async (
  child: ChildProcess,
  gracefulMs: number,
): Promise<void> => {
  if (childExited(child)) return;
  const exited = new Promise<boolean>((resolveExit) => {
    child.once("exit", () => resolveExit(true));
  });
  child.kill("SIGTERM");
  if (await Promise.race([exited, sleep(gracefulMs).then(() => false)])) return;
  if (!childExited(child)) child.kill("SIGKILL");
  await Promise.race([exited, sleep(Math.min(gracefulMs, 1_000))]);
};

export const pickFreePort = (hostname: string): Promise<number> =>
  new Promise((resolvePort, rejectPort) => {
    const server = createNetServer();
    server.once("error", rejectPort);
    server.listen(0, hostname, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => {
        if (port) resolvePort(port);
        else rejectPort(new Error("no free local port"));
      });
    });
  });

interface StartedOwnedInstance {
  url: string;
  instanceIdentity: string;
  authentication: RuntimeAuthentication;
  /** False after this controller locally stopped the instance. Not a process probe. */
  notStopped(): boolean;
  /** Polyth controller lease. Lost lease fences mutations without claiming the serve is dead. */
  controllerAlive(): boolean;
  /** When false while notStopped, revive() may re-establish transport. */
  transportAlive(): boolean;
  /** Marks the control/forwarding path dead without claiming the serve is dead. */
  markTransportDead(): void;
  /**
   * Reconnect a live serve after transport loss.
   * Returns a URL when the serve is still owned, `undefined` when the serve is
   * proven dead (caller may replace), and throws when ownership is unreachable
   * (do not spawn a second process).
   */
  revive(): Promise<string | undefined>;
  stop(): Promise<void>;
}

const bindOwnedInstance = (partial: {
  url: string;
  instanceIdentity: string;
  authentication: RuntimeAuthentication;
  notStopped?(): boolean;
  controllerAlive?(): boolean;
  transportAlive?(): boolean;
  markTransportDead?(): void;
  revive?(): Promise<string | undefined>;
  stop(): Promise<void>;
}): StartedOwnedInstance => ({
  ...partial,
  notStopped: partial.notStopped ?? (() => true),
  controllerAlive: partial.controllerAlive ?? (() => true),
  transportAlive: partial.transportAlive ?? (() => true),
  markTransportDead: partial.markTransportDead ?? (() => {}),
  revive: partial.revive ?? (async () => partial.url),
});

type OwnedInstanceStart = Parameters<typeof bindOwnedInstance>[0];

interface OwnedLeaseOptions {
  authorityId?: string;
  nextIncarnation?: () => Promise<OwnedRuntimeIncarnation>;
  prepareStart?: () => Promise<void>;
  continuity?: "verified" | "generation-only";
  location: RuntimeLocation;
  config: RuntimeConfigAuthority;
  start(
    instanceToken: string,
    incarnation: OwnedRuntimeIncarnation,
  ): Promise<OwnedInstanceStart>;
}

const createOwnedLease = async (
  options: OwnedLeaseOptions,
): Promise<OwnedRuntimeEndpointLease> => {
  const defaultAuthorityId = options.authorityId ?? `owned:${randomUUID()}`;
  let current:
    | {
        endpoint: RuntimeEndpoint;
        instance: StartedOwnedInstance;
        credentialFingerprint: string;
      }
    | undefined;
  let generation = 0;
  let replacement: Promise<RuntimeEndpoint> | undefined;
  let disposal: Promise<void> | undefined;
  let disposed = false;

  const controllerConflict = (): Error =>
    Object.assign(
      new Error("remote runtime controller lease was lost; refusing concurrent mutation"),
      { code: "conflict" },
    );

  const assertController = (): void => {
    if (current?.instance.controllerAlive() === false) throw controllerConflict();
  };

  const replace = async (): Promise<RuntimeEndpoint> => {
    if (disposed) throw unavailable("runtime endpoint lease is disposed");
    assertController();
    const previous = current;
    current = undefined;
    if (previous) await previous.instance.stop();
    const instanceToken = randomUUID();
    await options.prepareStart?.();
    const incarnation = options.nextIncarnation
      ? await options.nextIncarnation()
      : { authorityId: defaultAuthorityId, generation: generation + 1 };
    if (
      !incarnation.authorityId
      || !Number.isSafeInteger(incarnation.generation)
      || incarnation.generation <= 0
      || (
        previous?.endpoint.authorityId === incarnation.authorityId
        && incarnation.generation <= generation
      )
    ) {
      throw unavailable("owned runtime incarnation did not advance");
    }
    const instance = bindOwnedInstance(await options.start(instanceToken, incarnation));
    if (disposed) {
      await instance.stop();
      throw unavailable("runtime endpoint lease was disposed during startup");
    }
    generation = incarnation.generation;
    const endpoint: RuntimeEndpoint = {
      authorityId: incarnation.authorityId,
      continuity: options.continuity ?? "generation-only",
      generation,
      url: instance.url,
      location: { ...options.location },
      control: { kind: "owned", instanceToken },
      config: options.config,
      authentication: instance.authentication,
    };
    current = {
      endpoint,
      instance,
      credentialFingerprint: environmentCredentialFingerprint(instance.authentication),
    };
    return endpoint;
  };

  const replaceSingleFlight = (): Promise<RuntimeEndpoint> => {
    if (replacement) return replacement;
    replacement = replace().finally(() => {
      replacement = undefined;
    });
    return replacement;
  };

  await replaceSingleFlight();

  type TransportRevive = "current" | "replace" | RuntimeEndpoint;

  const reviveTransport = async (
    active: NonNullable<typeof current>,
    force: boolean,
  ): Promise<TransportRevive> => {
    if (!force && active.instance.transportAlive()) return "current";
    if (force) active.instance.markTransportDead();
    const url = await active.instance.revive();
    if (!url) return "replace";
    active.endpoint = { ...active.endpoint, url };
    return active.endpoint;
  };

  const lease: OwnedRuntimeEndpointLease = {
    get control() {
      if (!current) {
        throw unavailable("owned runtime endpoint has no active instance");
      }
      return current.endpoint.control as { kind: "owned"; instanceToken: string };
    },
    async endpoint() {
      if (disposed) throw unavailable("runtime endpoint lease is disposed");
      assertController();
      if (!current || !current.instance.notStopped()) return replaceSingleFlight();
      const revived = await reviveTransport(current, false);
      if (revived === "replace") return replaceSingleFlight();
      if (revived === "current") return current.endpoint;
      return revived;
    },
    async refresh() {
      if (disposed) throw unavailable("runtime endpoint lease is disposed");
      assertController();
      if (!current) return replaceSingleFlight();
      const credentialsChanged =
        environmentCredentialFingerprint(current.endpoint.authentication)
        !== current.credentialFingerprint;
      if (credentialsChanged) return replaceSingleFlight();
      if (!current.instance.notStopped()) return replaceSingleFlight();
      const revived = await reviveTransport(current, true);
      if (revived === "replace") return replaceSingleFlight();
      if (revived === "current") return current.endpoint;
      return revived;
    },
    restart() {
      return replaceSingleFlight();
    },
    async dispose() {
      if (disposal) return disposal;
      disposed = true;
      disposal = (async () => {
        try {
          await replacement;
        } catch {
          // A failed replacement has no live instance to terminate.
        }
        const owned = current;
        current = undefined;
        if (owned) await owned.instance.stop();
      })();
      return disposal;
    },
  };
  return lease;
};

export interface OwnedLocalEndpointOptions {
  projectId?: string;
  spaceId?: string;
  cwd: string;
  port?: number;
  hostname?: string;
  bin?: string;
  binarySource?: Extract<OpenCodeBinarySource, "bundled" | "configured">;
  configDir?: string;
  /** @deprecated Use configDir. */
  dataDir?: string;
  runtimeDir?: string;
  configTargetId?: string;
  authorityId?: string;
  usernameEnv?: string;
  passwordEnv?: string;
  listenTimeoutMs?: number;
  gracefulStopMs?: number;
  maxBindAttempts?: number;
  pickPort?: (hostname: string) => Promise<number>;
  spawn?: typeof spawn;
  pidFile?: string;
  stateFile?: string;
  readProcessIdentity?: ProcessIdentityReader;
  signalProcess?: ProcessSignaler;
  orphanGraceMs?: number;
  onRuntimeDiagnostic?: (message: string) => void;
  /** Successful physical launch to health readiness; no discovery/config time. */
  onRuntimeSpawnTiming?: (durationMs: number) => void;
  /** Test seam for an already-resolved executable. Production callers omit it. */
  resolveBinary?: (options: {
    bin?: string;
    binarySource?: Extract<OpenCodeBinarySource, "bundled" | "configured">;
  }) => Promise<ResolvedOpenCodeBinary>;
  /** Test seam for a pre-verified binary identity. Production callers omit it. */
  inspectEngine?: (bin: string) => Promise<OpenCodeEngineIdentity>;
}

interface StartedLocalChild {
  child: ChildProcess;
  authority?: Awaited<ReturnType<typeof createProcessAuthority>>;
  port: number;
  hostname: string;
  authentication: RuntimeAuthentication;
}

export const headersForAuthentication = async (
  authentication: RuntimeAuthentication,
): Promise<Record<string, string>> => {
  if (authentication.kind === "none") return {};
  if (authentication.kind === "endpoint-headers") return { ...await authentication.resolve() };
  const password = process.env[authentication.passwordEnv];
  if (!password) return {};
  const username = process.env[authentication.usernameEnv]
    ?? (authentication.usernameEnv === "OPENCODE_SERVER_USERNAME" ? "opencode" : "");
  return username
    ? { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}` }
    : {};
};

const waitForLocalHealth = async (options: {
  hostname: string;
  port: number;
  paths: readonly ("/global/health" | "/api/health" | "/api/info")[];
  child: ChildProcess;
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  output(): string;
  spawnError(): Error | undefined;
}): Promise<void> => {
  const deadlineAt = Date.now() + options.timeoutMs;
  const host = options.hostname === "0.0.0.0" ? "127.0.0.1" : options.hostname;
  let lastError = "";
  while (Date.now() < deadlineAt) {
    // A failed spawn also sets a negative exitCode; report the cause instead.
    const spawnError = options.spawnError();
    if (spawnError) throw spawnError;
    if (childExited(options.child)) {
      // stdio may flush on the turn after the exit notification. Give its
      // final chunk one event-loop turn so EADDRINUSE remains retryable.
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      if (BIND_COLLISION_RE.test(options.output())) {
        throw Object.assign(new Error(`local port ${options.port} is in use`), { code: "port-in-use" });
      }
      throw unavailable(`opencode serve exited before health readiness: ${options.output().slice(-400)}`);
    }
    if (BIND_COLLISION_RE.test(options.output())) {
      throw Object.assign(new Error(`local port ${options.port} is in use`), { code: "port-in-use" });
    }
    for (const path of options.paths) {
      try {
        const response = await fetch(`http://${host}:${options.port}${path}`, {
          headers: options.headers,
          signal: AbortSignal.timeout(Math.max(1, Math.min(250, deadlineAt - Date.now()))),
        });
        const value: unknown = await response.json();
        // An ordinary listener can ignore Basic auth and still look healthy.
        // Require rejected missing and wrong credentials before publishing.
        // This is readiness, not process ownership proof: V2 may supervise the
        // health PID beneath the CLI child.
        if (response.ok && (path === "/api/info" ? isOpenCodeInfo(value) : isOpenCodeHealth(value))) {
          const rejectionStatus = async (headers?: Readonly<Record<string, string>>): Promise<number> => {
            try {
              const challenge = await fetch(`http://${host}:${options.port}${path}`, {
                ...(headers ? { headers } : {}),
                signal: AbortSignal.timeout(Math.max(1, Math.min(250, deadlineAt - Date.now()))),
              });
              return challenge.status;
            } catch {
              return 0;
            }
          };
          const [withoutCredentials, withWrongCredentials] = await Promise.all([
            rejectionStatus(),
            rejectionStatus({ authorization: `Basic ${Buffer.from("opencode:incorrect").toString("base64")}` }),
          ]);
          if (withoutCredentials === 401 && withWrongCredentials === 401) return;
          lastError = `health authentication was not enforced (missing=${withoutCredentials}, wrong=${withWrongCredentials})`;
        } else {
          lastError = `HTTP ${response.status}`;
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadlineAt) break;
    }
    if (Date.now() >= deadlineAt) break;
    await sleep(Math.min(20, Math.max(1, deadlineAt - Date.now())));
  }
  throw unavailable(
    `opencode serve health timeout after ${options.timeoutMs}ms${lastError ? ` (${lastError})` : ""}`,
  );
};

const enforcePolythDelegationPermissions = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  let existing: Record<string, unknown> = {};
  const raw = env.OPENCODE_PERMISSION;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    } catch {
      // Polyth owns this process; malformed ambient policy must never reopen
      // OpenCode's native task/subagent path.
    }
  }
  return {
    ...env,
    OPENCODE_PERMISSION: JSON.stringify({
      ...existing,
      task: "deny",
      ...(agentBetaEnabled() ? { edit: "deny", bash: "deny" } : {}),
    }),
  };
};

const startLocalChildOnce = async (
  options: OwnedLocalEndpointOptions,
  instanceToken: string,
  hostname: string,
  port: number,
  pidFile: string,
  readIdentity: ProcessIdentityReader,
  runtime: PreparedOpenCodeRuntime,
  incarnation: { authorityId: string; generation: number },
  credential: OwnedLaunchCredential,
): Promise<StartedLocalChild> => {
  let env = { ...process.env };
  // OpenCode shells out constantly (git, ripgrep, LSP servers, bun/node for
  // plugins). A server launched from a desktop/systemd/launchd context inherits
  // the same truncated PATH that hid the CLI itself, so the child would start
  // and then fail every tool call. Hand it the widened PATH discovery built.
  env.PATH = await openCodeChildSearchPath(runtime.binary.executablePath);
  // Outside Linux this child does not go through the process authority, which
  // does this for every other harness.
  env = withFreshPath(env);
  const configDir = options.configDir ?? options.dataDir;
  if (configDir) env.OPENCODE_CONFIG_DIR = configDir;
  env.OPENCODE_DB = runtime.dbPath;
  env[OPENCODE_UPDATE_DISABLE_ENV] = "true";
  Object.assign(env, credential.environment);
  const overlay = peekOpenCodeLaunchOverlay({
    cwd: resolve(options.cwd),
    ...(options.spaceId ? { spaceId: options.spaceId } : {}),
    ...(options.projectId ? { projectId: options.projectId } : {}),
  });
  const launchCapture = options.projectId && overlay?.desiredRevision
    ? {
        target: {
          harnessId: "opencode" as const,
          spaceId: options.spaceId ?? "",
          projectId: options.projectId,
          cwd: resolve(options.cwd),
        },
        desiredRevision: overlay.desiredRevision,
      }
    : undefined;
  // Capture before any await: the overlay (and its tool token / secret files)
  // is already the revision this spawn will use.
  if (launchCapture) captureCapabilityLaunch(launchCapture);
  let authority: Awaited<ReturnType<typeof createProcessAuthority>> | undefined;
  let child: ChildProcess;
  let spawnStartedAt: number | undefined;
  let spawnError: NodeJS.ErrnoException | undefined;
  try {
    const v2 = isOpenCodeV2(runtime.engineIdentity.version);
    env = applyOpenCodeLaunchOverlay(
      env,
      overlay,
      v2 ? "v2" : "legacy",
    );
    if (v2) {
      env = await projectV2ModelVisibility(env);
      const delegationPluginPath = join(runtime.runtimeDir, OPENCODE_V2_DELEGATION_PLUGIN_FILENAME);
      await materializeOpenCodeV2DelegationPlugin(delegationPluginPath);
      env = applyOpenCodeV2DelegationGuard(env, delegationPluginPath);
    } else {
      env = enforcePolythDelegationPermissions(env);
    }
    // The token is not an OpenCode credential. It lets child wrappers and
    // diagnostics identify the exact Polyth-owned instance.
    env.POLYTH_OPENCODE_INSTANCE_TOKEN = instanceToken;
    authority = !options.spawn && process.platform === "linux" ? await createProcessAuthority(`${pidFile}.supervisor.json`, false, incarnation) : undefined;
    const spawnProcess = options.spawn ?? (authority ? authority.spawn : spawn);
    spawnStartedAt = performance.now();
    child = spawnProcess(
      runtime.binary.executablePath,
      ["serve", "--hostname", hostname, "--port", String(port)],
      {
        cwd: resolve(options.cwd),
        detached: process.platform === "linux",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    // The process authority records its own child; this one has none.
    if (!options.spawn && !authority) trackRuntimeProcess(incarnation.authorityId, incarnation.generation, child);
    // A failed spawn arrives as an `error` event; unheard, it is an uncaught
    // exception that takes down the server process (or the Electron main).
    // A spawned child has a pid; a later error (a failed kill) is only reported.
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (child.pid === undefined && !spawnError) {
        spawnError = error;
        return;
      }
      (options.onRuntimeDiagnostic ?? ((message: string) => console.warn(`[polyth] ${message}`)))(
        `OpenCode process error: ${error.message}`,
      );
    });
  } catch (error) {
    if (launchCapture) releaseCapabilityLaunch(launchCapture);
    if (authority) await authority.close();
    throw error;
  }

  let buffer = "";
  const listenTimeoutMs = options.listenTimeoutMs ?? 20_000;
  try {
    const actualPort = await (async () => {
      const onChunk = (chunk: Buffer | string) => { buffer += chunk.toString(); };
      child.stdout?.on("data", onChunk);
      child.stderr?.on("data", onChunk);
      try {
        await waitForLocalHealth({
          hostname,
          port,
          paths: isOpenCodeV2(runtime.engineIdentity.version) ? ["/api/info", "/api/health"] : ["/global/health"],
          child,
          headers: await headersForAuthentication(credential.authentication),
          timeoutMs: listenTimeoutMs,
          output: () => buffer,
          spawnError: () => spawnError,
        });
        return port;
      } finally {
        child.stdout?.off("data", onChunk);
        child.stderr?.off("data", onChunk);
      }
    })();
    // Diagnostic callbacks must never turn a healthy launch into a failure.
    if (spawnStartedAt !== undefined) {
      try { options.onRuntimeSpawnTiming?.(Math.max(0, performance.now() - spawnStartedAt)); } catch { /* diagnostic only */ }
    }
    child.stdout?.resume();
    child.stderr?.resume();
    await runtime.secureDatabaseFiles();
    await writePidRecord(pidFile, instanceToken, child, readIdentity);
    if (options.projectId) {
      acknowledgeCapabilityApplication({
        target: {
          harnessId: "opencode",
          spaceId: options.spaceId ?? "",
          projectId: options.projectId,
          cwd: resolve(options.cwd),
          authorityId: incarnation.authorityId,
          generation: incarnation.generation,
        },
        desiredRevision: overlay?.desiredRevision ?? "",
        capabilityIds: overlay?.capabilityIds ?? [],
        outcome: "unverifiable",
        evidence: { stage: "staged", source: "opencode:launch" },
        reason: overlay
          ? "OpenCode process started with the private launch overlay"
          : "OpenCode process started",
      });
      if (overlay) {
        const v2 = isOpenCodeV2(runtime.engineIdentity.version);
        let activation: Promise<void> | undefined;
        const capabilityUrl = (path: string): URL => {
          const url = new URL(path, `http://${hostname === "0.0.0.0" ? "127.0.0.1" : hostname}:${actualPort}`);
          url.searchParams.set(v2 ? "location[directory]" : "directory", resolve(options.cwd));
          return url;
        };
        await verifyOpenCodeCapabilities(overlay, {
          harnessId: "opencode", spaceId: options.spaceId ?? "", projectId: options.projectId,
          cwd: resolve(options.cwd), authorityId: incarnation.authorityId, generation: incarnation.generation,
        }, async (path) => {
          const headers = await headersForAuthentication(credential.authentication);
          if (v2) {
            activation ??= (async () => {
              const response = await fetch(capabilityUrl("/api/plugin/await-activation"), {
                method: "POST", headers, signal: AbortSignal.timeout(listenTimeoutMs),
              });
              if (response.status !== 204 && ![404, 405, 501].includes(response.status)) {
                throw new Error(`OpenCode V2 plugin activation wait failed (HTTP ${response.status})`);
              }
            })();
            await activation;
          }
          const response = await fetch(capabilityUrl(path), { headers, signal: AbortSignal.timeout(5_000) });
          if (!response.ok) throw new Error("OpenCode capability readback unavailable");
          return response.json();
        }, undefined, v2 ? "v2" : "legacy");
      }
    }
    return {
      child,
      port: actualPort,
      hostname,
      authentication: credential.authentication,
      ...(authority ? { authority } : {}),
    };
  } catch (error) {
    if (launchCapture) releaseCapabilityLaunch(launchCapture);
    if (authority) await authority.close();
    else await terminateChild(child, options.gracefulStopMs ?? 3_000);
    if (spawnError && error === spawnError) {
      throw await spawnFailure(spawnError, runtime.binary.executablePath, resolve(options.cwd));
    }
    throw error;
  }
};

/** Owned local mode. Bind collisions discard the failed exact child before a
 * fresh port is selected, so no failed attempt leaks. */
export const createOwnedLocalEndpointLease = async (
  options: OwnedLocalEndpointOptions,
): Promise<OwnedRuntimeEndpointLease> => {
  const cwd = resolve(options.cwd);
  if (!options.runtimeDir) {
    throw unavailable(
      "owned OpenCode runtimeDir is required; refusing to fall back to the global OpenCode DB",
    );
  }
  if (!options.projectId) {
    throw unavailable("owned OpenCode projectId is required for isolated runtime identity");
  }
  if (options.authorityId) {
    throw unavailable(
      "configured authorityId is incompatible with isolated OpenCode engine rotation",
    );
  }
  const hostname = options.hostname ?? "127.0.0.1";
  // Keep process ownership inside the isolated runtime. Two Polyth data
  // directories may legitimately run the same project/worktree concurrently.
  const pidFile = options.pidFile ?? join(resolve(options.runtimeDir), "opencode.pid.json");
  const legacyStateFile = `${pidFile}.lease.json`;
  const stateFile = options.stateFile ?? legacyStateFile;
  const readIdentity = options.readProcessIdentity ?? readProcessIdentity;
  const signal = options.signalProcess ?? ((pid, processSignal) => process.kill(pid, processSignal));
  let firstStart = true;
  let preparedRuntime: PreparedOpenCodeRuntime | undefined;

  const lease = await createOwnedLease({
    async nextIncarnation() {
      const runtime = preparedRuntime;
      if (!runtime) throw unavailable("isolated OpenCode runtime was not prepared");
      return createDurableOwnedRuntimeState(
        stateFile,
        // storageId names the DB the sessions live in and changes whenever
        // prepareOpenCodeRuntime refuses to carry it to the selected engine.
        // Version and digest stay out so a forward upgrade that keeps the DB
        // keeps the authority, and its sessions rebind with native history.
        ownedRuntimeIdentityKey({
          kind: "owned-local",
          directory: cwd,
          projectId: options.projectId,
          engine: runtime.engineIdentity.engine,
          protocolGeneration: runtime.engineIdentity.protocolGeneration,
          storageId: runtime.storageId,
        }),
      ).nextIncarnation();
    },
    async prepareStart() {
      // A moved, deleted or unmounted project folder fails here, before the
      // engine probe, instead of as a spawn ENOENT that blames the binary.
      if (!await isDirectory(cwd)) throw missingWorkingFolder(cwd);
      const binary = await (options.resolveBinary ?? resolveOpenCodeBinary)({
        bin: options.bin,
        binarySource: options.binarySource,
      });
      if (binary.diagnostic) {
        (options.onRuntimeDiagnostic
          ?? ((message: string) => console.warn(`[polyth] ${message}`)))(binary.diagnostic);
      }
      preparedRuntime = await prepareOpenCodeRuntime({
        runtimeDir: options.runtimeDir!,
        projectId: options.projectId!,
        cwd,
        engineIdentity: await (options.inspectEngine ?? inspectOpenCodeEngine)(
          binary.executablePath,
        ),
        binary,
      });
      if (preparedRuntime.diagnostic) {
        (options.onRuntimeDiagnostic
          ?? ((message: string) => console.warn(`[polyth] ${message}`)))(
          preparedRuntime.diagnostic,
        );
      }
      if (!firstStart) return;
      const supervised = await readFile(`${pidFile}.supervisor.json`, "utf8").then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
      if (options.spawn || process.platform !== "linux" || !supervised) await reapPidFile(pidFile, {
        readIdentity,
        signal,
        graceMs: options.orphanGraceMs ?? 250,
      });
      firstStart = false;
    },
    continuity: "verified",
    location: { directory: cwd },
    config: options.configTargetId
      ? { kind: "writable", targetId: options.configTargetId }
      : { kind: "read-only" },
    async start(instanceToken, incarnation) {
      const runtime = preparedRuntime;
      if (!runtime) throw unavailable("isolated OpenCode runtime was not prepared");
      const credential = ownedLaunchCredential(runtime.engineIdentity, options);
      await runtime.recordOpen(incarnation);
      const attempts = Math.max(1, options.maxBindAttempts ?? 4);
      let lastError: unknown;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const port = attempt === 0 && options.port !== undefined && options.port !== 0
          ? options.port
          : await (options.pickPort ?? pickFreePort)(hostname);
        try {
          const started = await startLocalChildOnce(
            { ...options, cwd },
            instanceToken,
            hostname,
            port,
            pidFile,
            readIdentity,
            runtime,
            incarnation,
            credential,
          );
          let stopped = false;
          activeLocalInstanceTokens.add(instanceToken);
          return {
            url: `http://${started.hostname}:${started.port}`,
            instanceIdentity: `${instanceToken}:${started.child.pid ?? "unknown"}`,
            authentication: started.authentication,
            notStopped: () => !stopped && !childExited(started.child),
            async stop() {
              if (stopped) return;
              stopped = true;
              activeLocalInstanceTokens.delete(instanceToken);
              let shouldRemove = true;
              try {
                const record = parsePidRecord(await readFile(pidFile, "utf8"));
                shouldRemove = record?.ownerInstanceToken === instanceToken;
              } catch {
                // Missing record is already clean.
              }
              if (started.authority) await started.authority.close();
              else await terminateChild(started.child, options.gracefulStopMs ?? 3_000);
              // Keep the exact process identity until the containment/release
              // boundary has proved empty. An interrupted shutdown must leave
              // enough evidence for the next Polyth owner to recover safely.
              if (shouldRemove) await rm(pidFile, { force: true });
            },
          };
        } catch (error) {
          lastError = error;
          if ((error as { code?: string }).code !== "port-in-use") throw error;
        }
      }
      throw lastError ?? unavailable("could not bind an OpenCode local endpoint");
    },
  });
  return lease;
};

export interface OwnedSshStorageIdentity {
  connection: string;
  host: string;
  remotePath: string;
  runtimeDir: string;
  engine: "opencode";
  version: string;
  binaryDigest: string;
  protocolGeneration: number;
  storageId: string;
}

type OwnedSshRuntimeIdentity =
  | string
  | OwnedSshStorageIdentity
  | (() => string | OwnedSshStorageIdentity);

/** Connection identity stays in the outer SSH envelope. Storage/engine fields
 * are the shared owned-runtime semantic block; they never include credentials
 * or conversation content. */
export const ownedSshRuntimeIdentityKey = (identity: OwnedSshStorageIdentity): string =>
  ownedRuntimeIdentityKey({
    kind: "owned-ssh",
    connection: identity.connection,
    host: identity.host,
    remotePath: identity.remotePath,
    runtimeDir: identity.runtimeDir,
    engine: identity.engine,
    version: identity.version,
    binaryDigest: identity.binaryDigest,
    protocolGeneration: identity.protocolGeneration,
    storageId: identity.storageId,
  });

const resolveSshRuntimeIdentity = (
  identity: string | OwnedSshStorageIdentity,
  location: RuntimeLocation,
): string =>
  typeof identity === "string"
    ? ownedRuntimeIdentityKey({
        kind: "owned-ssh",
        runtime: identity,
        location,
      })
    : ownedSshRuntimeIdentityKey(identity);

export interface OwnedSshEndpointOptions {
  location: RuntimeLocation;
  start(
    instanceToken: string,
    incarnation: OwnedRuntimeIncarnation,
  ): Promise<{
    url: string;
    instanceIdentity: string;
    notStopped?(): boolean;
    controllerAlive?(): boolean;
    transportAlive?(): boolean;
    revive?(): Promise<string | undefined>;
    markTransportDead?(): void;
    stop(): Promise<void>;
  }>;
  authorityId?: string;
  /** Durable authority/generation fence for this exact remote runtime. */
  stateFile?: string;
  /** Stable connection/host and runtime binding identity. Required with stateFile. */
  runtimeIdentity?: OwnedSshRuntimeIdentity;
  prepareStart?: () => Promise<void>;
  authentication?: RuntimeAuthentication;
}

/** Owned SSH mode controls an exact remote child/forward token but never
 * grants authority over the local OpenCode config. When stateFile is supplied,
 * process restarts retain authority while every replacement consumes a new
 * generation. Forward/remote-child lifecycle remains coupled here. */
export const createOwnedSshEndpointLease = async (
  options: OwnedSshEndpointOptions,
): Promise<OwnedRuntimeEndpointLease> => {
  const authentication = options.authentication ?? {
    kind: "basic-env",
    usernameEnv: "OPENCODE_SERVER_USERNAME",
    passwordEnv: "OPENCODE_SERVER_PASSWORD",
  };
  if (options.stateFile && !options.runtimeIdentity) {
    throw unavailable("durable SSH runtime state requires a runtime identity");
  }
  const durable = options.stateFile && options.runtimeIdentity
    ? {
        nextIncarnation: async () => {
          const resolved = typeof options.runtimeIdentity === "function"
            ? options.runtimeIdentity()
            : options.runtimeIdentity;
          if (!resolved) throw unavailable("durable SSH runtime state requires a runtime identity");
          return createDurableOwnedRuntimeState(
            options.stateFile!,
            resolveSshRuntimeIdentity(resolved, options.location),
            options.authorityId,
          ).nextIncarnation();
        },
      }
    : options.authorityId
      ? { authorityId: options.authorityId }
      : {};
  return createOwnedLease({
    ...durable,
    ...(options.prepareStart ? { prepareStart: options.prepareStart } : {}),
    continuity: options.stateFile && options.runtimeIdentity ? "verified" : "generation-only",
    location: options.location,
    config: { kind: "read-only" },
    async start(instanceToken, incarnation) {
      return { ...await options.start(instanceToken, incarnation), authentication };
    },
  });
};

export interface BorrowedServiceDescriptor {
  url: string;
  authorityId?: string;
  continuity?: "verified" | "generation-only";
  instanceId?: string;
  headers:
    | Readonly<Record<string, string>>
    | (() => Promise<Readonly<Record<string, string>>>);
}

export interface BorrowedServiceEndpointOptions {
  location: RuntimeLocation;
  discover(): Promise<BorrowedServiceDescriptor | undefined>;
  ensure(): Promise<BorrowedServiceDescriptor>;
  authorityId?: string;
}

const resolveDescriptorHeaders = async (
  descriptor: BorrowedServiceDescriptor,
): Promise<Record<string, string>> => ({
  ...(typeof descriptor.headers === "function"
    ? await descriptor.headers()
    : descriptor.headers),
});

/** Borrowed discovered/ensured mode. `ensure` may cause the official service
 * to exist, but does not grant Polyth a stop/restart/config capability. */
export const createBorrowedServiceEndpointLease = async (
  options: BorrowedServiceEndpointOptions,
): Promise<BorrowedRuntimeEndpointLease> => {
  const fallbackAuthorityId = options.authorityId ?? `borrowed-service:${randomUUID()}`;
  let current: RuntimeEndpoint | undefined;
  let currentFingerprint = "";
  let generation = 0;
  let refreshFlight: Promise<RuntimeEndpoint> | undefined;
  let disposed = false;

  const refreshOnce = async (): Promise<RuntimeEndpoint> => {
    if (disposed) throw unavailable("runtime endpoint lease is disposed");
    const descriptor = await options.discover() ?? await options.ensure();
    const headers = await resolveDescriptorHeaders(descriptor);
    const authorityId = descriptor.authorityId ?? fallbackAuthorityId;
    const nextFingerprint = fingerprint([
      descriptor.url,
      authorityId,
      descriptor.instanceId ?? "",
      normalizedHeaders(headers),
    ]);
    if (!current || nextFingerprint !== currentFingerprint) generation += 1;
    currentFingerprint = nextFingerprint;
    const generationHeaders = { ...headers };
    current = {
      authorityId,
      continuity: descriptor.continuity ?? "generation-only",
      generation,
      url: descriptor.url,
      location: { ...options.location },
      control: { kind: "borrowed", source: "shared" },
      config: { kind: "read-only" },
      authentication: {
        kind: "endpoint-headers",
        async resolve() {
          return { ...generationHeaders };
        },
      },
    };
    return current;
  };

  const refresh = (): Promise<RuntimeEndpoint> => {
    if (refreshFlight) return refreshFlight;
    refreshFlight = refreshOnce().finally(() => {
      refreshFlight = undefined;
    });
    return refreshFlight;
  };

  await refresh();
  return {
    control: { kind: "borrowed", source: "shared" },
    async endpoint() {
      if (disposed) throw unavailable("runtime endpoint lease is disposed");
      return current ?? refresh();
    },
    refresh,
    async dispose() {
      // Deliberately no Service.stop(), config mutation, or process signal.
      disposed = true;
      current = undefined;
    },
  };
};

export interface BorrowedExternalEndpointOptions {
  url: string;
  location: RuntimeLocation;
  authorityId?: string;
  usernameEnv?: string;
  passwordEnv?: string;
}

/** Borrowed external mode connects only. Credential values remain in the
 * referenced environment and are used solely to detect refresh generations. */
export const createBorrowedExternalEndpointLease = async (
  options: BorrowedExternalEndpointOptions,
): Promise<BorrowedRuntimeEndpointLease> => {
  const authentication: RuntimeAuthentication = {
    kind: "basic-env",
    usernameEnv: options.usernameEnv ?? "OPENCODE_SERVER_USERNAME",
    passwordEnv: options.passwordEnv ?? "OPENCODE_SERVER_PASSWORD",
  };
  const authorityId = options.authorityId ?? `external:${randomUUID()}`;
  let generation = 0;
  let credentialFingerprint = "";
  let current: RuntimeEndpoint | undefined;
  let disposed = false;
  let refreshFlight: Promise<RuntimeEndpoint> | undefined;

  const refreshOnce = async (): Promise<RuntimeEndpoint> => {
    if (disposed) throw unavailable("runtime endpoint lease is disposed");
    const nextCredentials = environmentCredentialFingerprint(authentication);
    if (!current || nextCredentials !== credentialFingerprint) generation += 1;
    credentialFingerprint = nextCredentials;
    current = {
      authorityId,
      continuity: "generation-only",
      generation,
      url: options.url,
      location: { ...options.location },
      control: { kind: "borrowed", source: "external" },
      config: { kind: "read-only" },
      authentication,
    };
    return current;
  };
  const refresh = (): Promise<RuntimeEndpoint> => {
    if (refreshFlight) return refreshFlight;
    refreshFlight = refreshOnce().finally(() => {
      refreshFlight = undefined;
    });
    return refreshFlight;
  };
  await refresh();
  return {
    control: { kind: "borrowed", source: "external" },
    async endpoint() {
      if (disposed) throw unavailable("runtime endpoint lease is disposed");
      return current ?? refresh();
    },
    refresh,
    async dispose() {
      // Connect-only ownership: detach local references and nothing else.
      disposed = true;
      current = undefined;
    },
  };
};

export const isOwnedEndpointLease = (
  lease: RuntimeEndpointLease,
): lease is OwnedRuntimeEndpointLease => lease.control.kind === "owned";
