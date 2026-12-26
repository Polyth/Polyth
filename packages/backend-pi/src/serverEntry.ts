import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentRuntime, HarnessContext, HarnessProvider, HarnessRegistry, RuntimeSessionBinding, SmallModelCompletionRequest } from "@polyth/contracts";
import { agentBetaEnabled, captureCapabilityLaunch, provisioningTarget, releaseHarnessProcessExecution, withLaunchEnv, withLaunchSandboxPaths, harnessRuntimeStateFile } from "@polyth/harness-runtime";
import { brokenInstallProbe, discoverHarnessExecutable, harnessBrokenInstallError, harnessExecutableChildEnv, harnessInstallBrokenOf, queryHarnessCli } from "@polyth/harness-runtime/executable-discovery";
import { npmCliInstallCommand } from "@polyth/harness-runtime/installers";
import { probeRemoteHarness, readRemoteFileBytes, remoteHarnessConfigSource, remoteHarnessLaunch, resolveRemoteHarnessHost, type RemoteProcessHost } from "@polyth/harness-runtime/remote-host";
import { createHarnessAccountFamily, harnessCommandLine, type HarnessAccountStatus, type ResolvedHarnessAccount } from "@polyth/harness-runtime/accounts";
import { localOnlyRemoteAccess, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import { reclaimProcessAuthorityState } from "@polyth/harness-runtime/process-authority";
import { createPiRpc, type PiRpc } from "./rpc.ts";
import { createPiRuntime, PI_CAPABILITIES } from "./runtime.ts";
import { createPiTitleRunner, withPiTitleGeneration } from "./title.ts";
import { createPiSmallModelRunner } from "./smallModel.ts";
import { createPiCapabilitySync } from "./capabilitySync.ts";
import { createFolderSkillManager, nativeSkillFolders } from "@polyth/harness-runtime/native-skills";
import { createPiNativePlugins, piAgentDir, piProjectTrusted } from "./nativePlugins.ts";
import { createPiProvisioner, piOverlays } from "./provisioner.ts";
import { PI_BOOTSTRAP_SOURCE } from "./bootstrapSource.ts";
import { PI_WORKER_SOURCE } from "./workerSource.ts";
import { PI_CACHE_ROUTE_SOURCE } from "./cacheRouteSource.ts";
import { isPiBookkeepingLine, listPiSessions, piTranscriptPath, readPiSession } from "./history.ts";
import { remotePiEnv } from "./remoteConfig.ts";

const windowsShim = (command: string) => process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);

/** Last resolved executable, for the synchronous sign-in command. */
let knownPiCommand: string | undefined;
const resolvePiBinary = async () => {
  const report = await discoverHarnessExecutable(process.env.POLYTH_PI_BIN?.trim() || "pi");
  if (!report.hit) {
    throw Object.assign(new Error(`Pi CLI was not found (${report.searched.slice(0, 8).join(", ") || "no searchable locations"})`), {
      code: "not-installed",
    });
  }
  knownPiCommand = report.hit.launcherPath ?? report.hit.executablePath;
  return report.hit.executablePath;
};

/** `PI_CODING_AGENT_DIR` holds one login's `auth.json`, settings and sessions. */
const accountEnv = (account?: ResolvedHarnessAccount): Record<string, string> =>
  account ? { PI_CODING_AGENT_DIR: account.dir } : {};
const piEnv = async (command: string, account?: ResolvedHarnessAccount): Promise<NodeJS.ProcessEnv> =>
  ({ ...await harnessExecutableChildEnv(command), ...accountEnv(account) });

/** The launch environment with a person's file sandbox applied. Inside it the
 *  host home is the person's own, so this launch's `PI_CODING_AGENT_DIR` is
 *  named: the extra account's, or for the default harness the host's (a
 *  server-wide value, else `~/.pi/agent`). It is read and written (login,
 *  settings, sessions); people who share a login share what is in it. The
 *  generated worker, bootstrap and tool extension are only read. `env` comes
 *  back unchanged without a sandbox. */
export function piSandboxedEnv(
  env: NodeJS.ProcessEnv,
  account: ResolvedHarnessAccount | undefined,
  generated: readonly (string | undefined)[],
): NodeJS.ProcessEnv {
  return withLaunchSandboxPaths(env, {
    readWrite: [account?.dir ?? (env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"))],
    readOnly: generated,
  });
}

/** `pi --list-models` offline is a local catalog report; it runs no turn. */
const piAccountStatus = async (account?: ResolvedHarnessAccount): Promise<HarnessAccountStatus> => {
  const command = await resolvePiBinary();
  const { text, ok } = await queryHarnessCli(windowsShim(command) ? `"${command}"` : command, ["--list-models"], {
    timeout: 30_000,
    maxBuffer: 512 * 1024,
    env: { ...await piEnv(command, account), PI_OFFLINE: "1" },
    shell: windowsShim(command),
  }).then(({ stdout, stderr }) => ({ text: `${stdout}\n${stderr}`, ok: true }), (error: { stdout?: string; stderr?: string }) =>
    {
      // Found but not starting is a broken install: the accounts route maps it.
      const broken = harnessBrokenInstallError(knownPiCommand ?? command, error);
      if (broken) throw broken;
      return { text: `${error.stdout ?? ""}\n${error.stderr ?? ""}`, ok: false };
    });
  if (/no models available/i.test(text)) return { loggedIn: false };
  return ok && text.trim() ? { loggedIn: true } : { loggedIn: "unknown" };
};

const PI_REMOTE_BINARY = "pi";
/** Polyth's upload cap: no prepared attachment is larger. */
const PI_REMOTE_ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

const writeGenerated = async (file: string, content: string): Promise<void> => {
  const current = await readFile(file, "utf8").catch(() => undefined);
  if (current === content) return;
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
};

/**
 * `--append-system-prompt` for Polyth's instructions. Pi reads
 * `APPEND_SYSTEM.md` only when no such flag is given, so the person's own file
 * is passed too, chosen as Pi chooses it: the trusted project's, else the
 * agent directory's. Polyth's text goes first: it is the same in every chat,
 * so it belongs in the cached head of the prompt.
 */
const appendSystemPromptArgs = async (file: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string[]> => {
  const agentDir = piAgentDir(env);
  const project = join(cwd, ".pi", "APPEND_SYSTEM.md");
  const global = join(agentDir, "APPEND_SYSTEM.md");
  const own = existsSync(project) && await piProjectTrusted({ agentDir, cwd, home: env.HOME?.trim() || homedir() })
    ? project
    : existsSync(global) ? global : undefined;
  return ["--append-system-prompt", file, ...(own ? ["--append-system-prompt", own] : [])];
};

type PiConnectOptions = {
  stateFile?: string;
  ephemeral?: boolean;
  workerPath?: string;
  bootstrapPath?: string;
  harnessId?: string;
  account?: ResolvedHarnessAccount;
  remote?: RemoteProcessHost;
  /** The connection allows this machine's Pi configuration on the host. */
  remoteLocalConfig?: boolean;
  /** Launch with the staged prompt projection in the system prompt. */
  systemPromptAddendum?: boolean;
  /** cacheRouteSource.ts, loaded with the addendum: chats sharing it share a route. */
  cacheRouteExtension?: string;
};

/** Everything a local Pi launch for `context` hands the process: decided
 *  here, started by `connectPi`, and compared by the provider's `standby`. */
const planPiLaunch = async (context: HarnessContext, options: PiConnectOptions) => {
  const harnessId = options.harnessId ?? "pi";
  const args = [
    ...(agentBetaEnabled() ? ["--exclude-tools", "bash,powershell,edit,write"] : []),
    ...(options.ephemeral ? ["--no-session"] : []),
  ];
  const command = await resolvePiBinary();
  // The chat's shell gets `polyth-tools` (HarnessContext.launchEnv).
  const launchEnv = withLaunchEnv(await piEnv(command, options.account), context);
  const staged = piOverlays.peek(context, harnessId);
  const toolProjection = staged
    && options.workerPath
    && options.bootstrapPath
    && staged.value.extensionFile
    && staged.value.toolBridge
    ? staged
    : undefined;
  const addendum = options.systemPromptAddendum ? staged?.value.prompt : undefined;
  const launchedPrompt = addendum?.file && existsSync(addendum.file) ? addendum : undefined;
  const cacheRoute = launchedPrompt && context.space ? options.cacheRouteExtension : undefined;
  // Everything this launch reads from Polyth's own storage is named for the sandbox.
  const env = piSandboxedEnv(launchEnv, options.account, [
    ...(toolProjection ? [options.workerPath, options.bootstrapPath, toolProjection.value.extensionFile] : []),
    launchedPrompt?.file,
    cacheRoute,
  ]);
  if (launchedPrompt) {
    args.push(...await appendSystemPromptArgs(launchedPrompt.file!, env, context.cwd));
    if (cacheRoute) {
      args.push("--extension", cacheRoute);
      // Same Space, same instructions, same route; nothing else identifies the chat or person.
      env.POLYTH_PI_CACHE_ROUTE = `polyth-${createHash("sha256")
        .update(`${context.space!.spaceId}\0${launchedPrompt.text}`).digest("hex").slice(0, 32)}`;
    }
  }
  return { command, args, env, toolProjection, launchedPrompt };
};

const connectPi = async (
  context: HarnessContext,
  options: PiConnectOptions = {},
) => {
  const harnessId = options.harnessId ?? "pi";
  const args = [
    ...(agentBetaEnabled() ? ["--exclude-tools", "bash,powershell,edit,write"] : []),
    ...(options.ephemeral ? ["--no-session"] : []),
  ];
  if (options.remote) {
    // Pi on the host, plain RPC mode: the host's own configuration, or this
    // machine's when the connection allows it and the host has no models
    // (remoteConfig.ts). The local tool bridge worker is not projected there.
    const env = options.remoteLocalConfig ? await remotePiEnv(options.remote, { binary: PI_REMOTE_BINARY }) : {};
    const rpc = await createPiRpc({
      command: PI_REMOTE_BINARY,
      cwd: context.cwd,
      launch: remoteHarnessLaunch(options.remote, [PI_REMOTE_BINARY, "--mode", "rpc", ...args], { cwd: context.cwd, env }),
      stateFile: options.stateFile,
      stableAuthority: Boolean(options.stateFile),
    });
    return { rpc: createPiCapabilitySync(context, rpc, harnessId), command: PI_REMOTE_BINARY, env: {} as NodeJS.ProcessEnv };
  }
  const { command, args: localArgs, env, toolProjection, launchedPrompt } = await planPiLaunch(context, options);
  if (toolProjection) {
    captureCapabilityLaunch({
      target: provisioningTarget(context, harnessId),
      desiredRevision: toolProjection.desiredRevision,
    });
  }
  const rpc = await createPiRpc({
    command,
    cwd: context.cwd,
    env,
    args: localArgs,
    ...(toolProjection ? {
      workerPath: options.workerPath,
      bootstrapPath: options.bootstrapPath,
      extensionPath: toolProjection.value.extensionFile!,
      toolBridge: toolProjection.value.toolBridge!,
    } : {}),
    stateFile: options.stateFile,
    stableAuthority: Boolean(options.stateFile),
  });
  return {
    rpc: createPiCapabilitySync(context, rpc, harnessId, launchedPrompt ? { launchedPrompt: launchedPrompt.text } : {}),
    command,
    env,
  };
};

export function createPiProvider(host: ServerPackageHost, account?: ResolvedHarnessAccount): HarnessProvider {
  const harnessId = account ? account.harnessId : "pi";
  const agentDir = account ? account.dir : undefined;
  const generatedPaths = (context: HarnessContext) => {
    if (!context.space) throw Object.assign(new Error("Local Space context required"), { code: "unsupported" });
    const root = join(host.spaceStorage(context.space).packageDir(host.pluginId), "generated");
    return {
      worker: join(root, "pi-worker.mjs"),
      bootstrap: join(root, "pi-bootstrap.mjs"),
      cacheRoute: join(root, "pi-cache-route.ts"),
    };
  };
  const stateFile = (context: HarnessContext) => {
    const key = createHash("sha256")
      .update(JSON.stringify([context.projectId, context.cwd, context.sessionId ?? "catalog"]))
      .digest("hex");
    return harnessRuntimeStateFile(host.spaceStorage(context.space!), harnessId, key);
  };

  // Extra accounts are local `PI_CODING_AGENT_DIR`s; only the default
  // harness runs on a remote host, there on the host's own login.
  const remoteHost = async (context: HarnessContext): Promise<RemoteProcessHost | undefined> => {
    if (!context.remote) return undefined;
    if (account) throw Object.assign(new Error("Extra Pi accounts run on this machine only"), { code: "unsupported" });
    return resolveRemoteHarnessHost(host, context);
  };
  const remoteLaunch = async (context: HarnessContext) => {
    const remote = await remoteHost(context);
    if (!remote) return {};
    return { remote, remoteLocalConfig: await remoteHarnessConfigSource(host, context, harnessId) === "local" };
  };
  /** How a chat's local Pi process is launched; writes Polyth's own launch files. */
  const localLaunchOptions = async (context: HarnessContext): Promise<PiConnectOptions> => {
    const generated = generatedPaths(context);
    await Promise.all([
      writeGenerated(generated.worker, PI_WORKER_SOURCE),
      writeGenerated(generated.bootstrap, PI_BOOTSTRAP_SOURCE),
      writeGenerated(generated.cacheRoute, PI_CACHE_ROUTE_SOURCE),
    ]);
    return {
      stateFile: stateFile(context),
      // A private session is never written to Pi's session directory.
      ephemeral: context.privateSession === true,
      workerPath: generated.worker,
      bootstrapPath: generated.bootstrap,
      harnessId,
      systemPromptAddendum: true,
      cacheRouteExtension: generated.cacheRoute,
      ...(account ? { account } : {}),
    };
  };
  /** The RPC connection of each local runtime this provider created. */
  const localRpc = new WeakMap<AgentRuntime, PiRpc>();
  /**
   * A local Pi process can wait for its chat: nothing in its launch names a
   * model, and `new_session` (which every create sends) makes Pi 1.12 rebuild
   * its model registry, settings and resources from disk, so what a waiting
   * process answers after it is what a process started now would answer. The
   * launch itself (program, arguments, environment, Polyth's staged files) is
   * fixed at start and therefore compared. Linux only: that is where the
   * process authority proves release after a crash.
   */
  const standby: HarnessProvider["standby"] = process.platform !== "linux" ? undefined : {
    async launchIdentity(context) {
      const options = await localLaunchOptions(context);
      const plan = await planPiLaunch(context, options);
      // The installed program by what it is on disk; Polyth's own small files by content.
      const program = await realpath(plan.command).then(async (path) => {
        const info = await stat(path);
        return [path, info.size, info.mtimeMs, info.ino];
      }).catch(() => [plan.command, "missing"]);
      const staged = [
        options.workerPath,
        options.bootstrapPath,
        plan.toolProjection?.value.extensionFile,
        ...plan.args.filter((_arg, index) => index > 0 && ["--append-system-prompt", "--extension"].includes(plan.args[index - 1]!)),
      ].filter((file): file is string => Boolean(file));
      const contents = await Promise.all(staged.map(async (file) => [
        file,
        await readFile(file).then((bytes) => createHash("sha256").update(bytes).digest("hex")).catch(() => "missing"),
      ]));
      return createHash("sha256").update(JSON.stringify([
        program,
        plan.args,
        Object.entries(plan.env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        context.cwd,
        options.stateFile,
        // The bridge by where it points and what it grants. Its token is a
        // per-launch secret Polyth mints again at every reconcile; the one
        // this process holds stays valid for the revision named here.
        plan.toolProjection
          ? [plan.toolProjection.desiredRevision, plan.toolProjection.value.toolBridge!.url, plan.toolProjection.value.toolBridge!.capabilityIds]
          : null,
        contents,
      ])).digest("hex");
    },
    async warm(runtime) {
      await localRpc.get(runtime)!.request({ type: "get_state" }, 60_000);
    },
    onExit: (runtime, listener) => localRpc.get(runtime)?.onClose(listener) ?? { dispose() {} },
    async verify(runtime) {
      const rpc = localRpc.get(runtime);
      if (!rpc) return { state: "unknown" as const };
      // Pi reads its sign-in again; the same question `discover` asks a new process.
      const fresh = await rpc.request<{ cancelled?: boolean }>({ type: "new_session" }, 10_000);
      if (fresh?.cancelled) return { state: "unknown" as const };
      const models = await runtime.models();
      return models.length
        ? { state: "ready" as const, authenticated: true }
        : { state: "auth-required" as const, authenticated: false, message: "Pi is installed but no configured models are available" };
    },
    async reclaim(context) {
      if (!context.space) return false;
      return await reclaimProcessAuthorityState(stateFile(context)) !== "unknown";
    },
  };
  return {
    ...(standby ? { standby } : {}),
    descriptor: {
      id: harnessId,
      name: "Pi",
      integration: "Native RPC",
      autoSelect: false,
      priority: 20,
      setupUrl: "https://github.com/earendil-works/pi/tree/main/packages/coding-agent",
      installCommand: npmCliInstallCommand("@earendil-works/pi-coding-agent", process.platform),
      updateCommand: ["pi", "update", "--self"],
      releaseSource: { kind: "npm", package: "@earendil-works/pi-coding-agent" },
      remoteHost: { binary: PI_REMOTE_BINARY, installCommand: npmCliInstallCommand("@earendil-works/pi-coding-agent"), signInCommand: PI_REMOTE_BINARY, ...(account ? {} : { sessions: true, localConfig: true }) },
      // Private sessions run under `--no-session`.
      privateSessions: true,
      personSandbox: true,
    },
    staticFeatures: PI_CAPABILITIES,
    // A remote leg's session file names a path on its host, which this check
    // cannot find here.
    nativeTranscriptPath: (sessionFile) => piTranscriptPath(sessionFile, agentDir),
    nativeTranscriptBookkeeping: isPiBookkeepingLine,
    async probe(context) {
      if (context.remote) {
        if (account) return { harnessId, installed: false, authenticated: "unknown", healthy: false, message: "Extra Pi accounts run on this machine only" };
        const remote = await remoteHost(context);
        if (remote) return probeRemoteHarness(remote, harnessId, PI_REMOTE_BINARY);
      }
      try {
        const command = await resolvePiBinary();
        const env = await piEnv(command, account);
        const version = await queryHarnessCli(windowsShim(command) ? `"${command}"` : command, ["--version"], {
          timeout: 5_000,
          maxBuffer: 4_096,
          env,
          shell: windowsShim(command),
        }).then(({ stdout, stderr }) => (stdout || stderr).trim()).catch((error: unknown) => {
          // Found but not starting is a broken install; any other failure keeps the version unknown.
          const broken = harnessBrokenInstallError(knownPiCommand ?? command, error);
          if (broken) throw broken;
          return undefined;
        });
        return {
          harnessId,
          installed: true,
          authenticated: "unknown",
          healthy: true,
          state: "unknown",
          ...(version ? { version } : {}),
          message: "Native provider readiness is verified through Pi RPC model discovery",
        };
      } catch (error) {
        const broken = harnessInstallBrokenOf(error);
        if (broken) return brokenInstallProbe(harnessId, "Pi", broken);
        return { harnessId, installed: false, authenticated: "unknown", healthy: false };
      }
    },
    async discover(context) {
      const launch = await remoteLaunch(context);
      const remote = launch.remote;
      const { rpc } = await connectPi(context, { ephemeral: true, harnessId, ...(account ? { account } : {}), ...launch });
      const runtime = createPiRuntime(context, rpc, { harnessId });
      try {
        const [models, capabilities] = await Promise.all([runtime.models(), runtime.capabilities()]);
        return {
          state: models.length ? "ready" as const : "auth-required" as const,
          authenticated: models.length > 0,
          capabilities,
          catalog: { models, agents: [] },
          ...(!models.length ? {
            message: remote
              ? `Pi on ${remote.label} has no configured models; sign in to Pi there or configure Pi on this machine`
              : "Pi is installed but no configured models are available",
          } : {}),
        };
      } finally {
        await runtime.dispose();
      }
    },
    async createRuntime(context) {
      if (!context.space) {
        throw Object.assign(new Error("Local Space context required"), { code: "unsupported" });
      }
      const launch = await remoteLaunch(context);
      if (launch.remote) {
        const { rpc } = await connectPi(context, { stateFile: stateFile(context), ephemeral: context.privateSession === true, harnessId, ...launch });
        // Print-mode title and utility runs are local CLI processes; the
        // remote leg keeps Polyth's emulated title. Release proof covers only
        // this machine, so the runtime offers no release hook. Staged uploads
        // and project images live on the host, so they are read there.
        const remote = launch.remote;
        return createPiRuntime(context, rpc, {
          harnessId,
          readAttachment: (path) => readRemoteFileBytes(remote, path, {
            cwd: context.cwd,
            maxBytes: PI_REMOTE_ATTACHMENT_MAX_BYTES,
          }),
        });
      }
      const { rpc, command, env } = await connectPi(context, await localLaunchOptions(context));
      try {
        const runtime = withPiTitleGeneration(
          context,
          rpc,
          createPiRuntime(context, rpc, { harnessId }),
          createPiTitleRunner({ command, cwd: context.cwd, env }),
        );
        const smallModel = createPiSmallModelRunner({ command, cwd: context.cwd, env });
        localRpc.set(runtime, rpc);
        return Object.assign(runtime, {
          // Stateless utility inference must not open a Pi session or run a
          // turn with tools; the print-mode process answers and exits.
          completeSmallModel: (request: SmallModelCompletionRequest) =>
            smallModel.complete(request),
          releaseExecution: async (binding: RuntimeSessionBinding, operationId: string) => {
            if (!context.space || context.remote) return { kind: "rejected" as const, code: "unsupported", message: "Local Space context required" };
            return releaseHarnessProcessExecution(stateFile(context), binding, operationId);
          },
        });
      } catch (error) {
        await rpc.close().catch(() => undefined);
        throw error;
      }
    },
    async completeUtility(request: SmallModelCompletionRequest) {
      const command = await resolvePiBinary();
      return createPiSmallModelRunner({ command, cwd: request.cwd, env: await piEnv(command, account) }).complete(request);
    },
    async releaseExecution(context, binding, operationId) {
      if (!context.space) {
        return { kind: "rejected", code: "unsupported", message: "Local Space context required" };
      }
      if (context.remote) {
        return { kind: "rejected", code: "unsupported", message: "Crash-safe cross-harness switching is not available on remote hosts; Pi can still be used normally" };
      }
      return releaseHarnessProcessExecution(stateFile(context), binding, operationId);
    },
    provisioner: createPiProvisioner(harnessId),
    plugins: createPiNativePlugins({
      harnessId,
      resolveBinary: async () => {
        const command = await resolvePiBinary();
        return { command, env: await piEnv(command, account) };
      },
    }),
    // Pi loads a project's own skills only once the project is trusted.
    skills: createFolderSkillManager({
      harnessId,
      harnessName: "Pi",
      folders: async (context) => {
        const env = { ...process.env, ...accountEnv(account) };
        const home = env.HOME?.trim() || homedir();
        const piDir = piAgentDir(env);
        const trusted = await piProjectTrusted({ agentDir: piDir, cwd: context.cwd, home }).catch(() => false);
        return nativeSkillFolders(context, {
          ...(trusted ? { project: [join(".pi", "skills"), join(".agents", "skills")] } : {}),
          user: [join(piDir, "skills"), join(home, ".agents", "skills")],
        });
      },
    }),
    source: {
      async list(context) {
        if (context.remote) return [];
        return listPiSessions(context.cwd, agentDir);
      },
      read: (context, ref) => {
        if (context.remote) throw Object.assign(new Error("Local execution only"), { code: "unsupported" });
        return readPiSession(context, ref, agentDir);
      },
    },
  };
}

export default function registerPackage(host: ServerPackageHost) {
  const accounts = createHarnessAccountFamily({
    family: "pi",
    label: "Pi",
    relay: { policy: "unsupported" },
    packageId: "backend-pi",
    storageDir: host.storageDir,
    deployment: host.deployment,
    registry: () => host.services.require(serverServiceKey<HarnessRegistry>("harnesses")),
    createProvider: (account) => createPiProvider(host, account),
    status: piAccountStatus,
    // Pi signs in from its own interactive `/login` command.
    signInCommand: (account) => harnessCommandLine([knownPiCommand ?? "pi"], accountEnv(account)),
  });
  return {
    remoteAccess: localOnlyRemoteAccess(["backend-pi"]),
    routes: accounts.routes,
    onEnable: accounts.onEnable,
    onDisable: accounts.onDisable,
  };
}
