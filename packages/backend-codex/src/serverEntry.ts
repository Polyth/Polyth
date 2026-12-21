import { join } from "node:path";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HarnessContext, HarnessProvider, HarnessRegistry, SmallModelCompletionRequest } from "@polyth/contracts";
import { createStdioRpc, releaseHarnessProcessExecution, withLaunchEnv, withLaunchSandboxPaths, harnessRuntimeStateFile } from "@polyth/harness-runtime";
import { discoverHarnessExecutable, harnessExecutableChildEnv } from "@polyth/harness-runtime/executable-discovery";
import { npmCliInstallCommand } from "@polyth/harness-runtime/installers";
import { probeRemoteHarness, remoteHarnessLaunch, resolveRemoteHarnessHost, type RemoteProcessHost } from "@polyth/harness-runtime/remote-host";
import { brokenInstallProbe, harnessBrokenInstallError, harnessInstallBrokenOf } from "@polyth/harness-runtime/executable-discovery";
import { createHarnessAccountFamily, harnessCommandLine, type HarnessAccountStatus, type ResolvedHarnessAccount } from "@polyth/harness-runtime/accounts";
import { localOnlyRemoteAccess, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import { createCodexRuntime, CODEX_CAPABILITIES, type Thread } from "./index.ts";
import { readCodexAccountIdentity } from "./accountIdentity.ts";
import { createFolderSkillManager, nativeSkillFolders } from "@polyth/harness-runtime/native-skills";
import { createCodexNativePlugins } from "./nativePlugins.ts";
import { codexOverlays, createCodexProvisioner } from "./provisioner.ts";
import { createCodexSmallModelRunner } from "./smallModel.ts";
import { withCodexTitleGeneration } from "./title.ts";
const exec = promisify(execFile);
const windowsShim = (command: string) => process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
/** Local report commands. A shim left on `cmd.exe` gets its path quoted: the
 *  shell joins the argv unquoted, so `C:\Users\Jane Doe\…` would split. */
const execCli = (command: string, args: string[], options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => {
    const shell = windowsShim(command);
    return exec(shell ? `"${command}"` : command, args, { ...options, shell, windowsHide: true });
};

/** Last resolved executable, for the synchronous sign-in command. */
let knownCodexCommand: string | undefined;

const resolveCodexBinary = async () => {
    const requested = process.env.POLYTH_CODEX_BIN?.trim() || "codex";
    const report = await discoverHarnessExecutable(requested);
    if (!report.hit) {
        throw Object.assign(new Error(`Codex CLI was not found (${report.searched.slice(0, 8).join(", ") || "no searchable locations"})`), { code: "not-installed" });
    }
    knownCodexCommand = report.hit.launcherPath ?? report.hit.executablePath;
    return report.hit.executablePath;
};

/** `CODEX_HOME` holds one login's `auth.json`, config and native threads. */
const accountEnv = (account?: ResolvedHarnessAccount): Record<string, string> =>
    account ? { CODEX_HOME: account.dir } : {};

/** The `CODEX_HOME` the CLI uses for this login. */
const codexHomeOf = (account?: ResolvedHarnessAccount): string =>
    account?.dir ?? (process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"));

/** A thread id that is safe to look up as part of a file name. */
const THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;
const DAY_MS = 86_400_000;
const two = (value: number) => String(value).padStart(2, "0");

/** Codex keeps a thread as `sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
 * A v7 thread id carries its creation time, so only the day folders around it
 * (local and UTC) are read; any other id is looked for in every day folder. */
export async function findCodexRollout(codexHome: string, threadId: string): Promise<string | undefined> {
    if (!THREAD_ID.test(threadId)) return undefined;
    const root = join(codexHome, "sessions");
    const suffix = `-${threadId}.jsonl`;
    const inDay = async (day: string): Promise<string | undefined> => {
        const names = await readdir(join(root, day)).catch(() => [] as string[]);
        const name = names.find((entry) => entry.startsWith("rollout-") && entry.endsWith(suffix));
        if (!name) return undefined;
        const file = join(root, day, name);
        return await stat(file).then((info) => info.isFile() ? file : undefined, () => undefined);
    };
    const hex = threadId.replace(/-/g, "");
    const created = /^[0-9a-f]{12}7/i.test(hex) ? Number.parseInt(hex.slice(0, 12), 16) : Number.NaN;
    const days = new Set<string>();
    if (Number.isFinite(created)) {
        for (const offset of [0, -1, 1]) {
            const at = new Date(created + offset * DAY_MS);
            days.add(join(String(at.getFullYear()), two(at.getMonth() + 1), two(at.getDate())));
            days.add(join(String(at.getUTCFullYear()), two(at.getUTCMonth() + 1), two(at.getUTCDate())));
        }
    } else {
        const list = async (dir: string) => (await readdir(join(root, dir)).catch(() => [] as string[])).filter((name) => /^\d+$/.test(name)).sort().reverse();
        for (const year of await list("")) for (const month of await list(year)) for (const day of await list(join(year, month))) days.add(join(year, month, day));
    }
    for (const day of days) {
        const hit = await inDay(day);
        if (hit) return hit;
    }
    return undefined;
}

const codexEnv = async (command: string, account?: ResolvedHarnessAccount): Promise<NodeJS.ProcessEnv> =>
    ({ ...await harnessExecutableChildEnv(command), ...accountEnv(account) });

/** The launch environment with a person's file sandbox applied. Inside it the
 *  host home is the person's own, so this launch's `CODEX_HOME` is named: the
 *  extra account's, or for the default harness the host's (a server-wide
 *  `CODEX_HOME`, else `~/.codex`). It is read and written (login, config,
 *  threads); people who share a login share what is in it. The native skills
 *  Polyth staged for the chat are only read. `env` comes back unchanged
 *  without a sandbox. */
export function codexSandboxedEnv(
    env: NodeJS.ProcessEnv,
    account: ResolvedHarnessAccount | undefined,
    skillsRoot: string | undefined,
): NodeJS.ProcessEnv {
    return withLaunchSandboxPaths(env, {
        readWrite: [account?.dir ?? (env.CODEX_HOME?.trim() || join(homedir(), ".codex"))],
        readOnly: [skillsRoot],
    });
}

const CODEX_REMOTE_BINARY = "codex";

/** With `remote`, the App Server runs on that SSH host with its own login. */
export async function connectCodex(context: HarnessContext, stateFile?: string, account?: ResolvedHarnessAccount, remote?: RemoteProcessHost) {
    const launch = remote
        ? remoteHarnessLaunch(remote, [CODEX_REMOTE_BINARY, "app-server"], { cwd: context.cwd })
        : await (async () => {
            const command = await resolveCodexBinary();
            // The chat's shell gets `polyth-tools` (HarnessContext.launchEnv).
            return { command, args: ["app-server"], cwd: context.cwd, env: codexSandboxedEnv(withLaunchEnv(await codexEnv(command, account), context), account, codexOverlays.peek(context, account ? account.harnessId : "codex")?.value.nativeSkills?.root) };
        })();
    const rpc = await createStdioRpc({ ...launch, stateFile, stableAuthority: true });
    try {
        await rpc.request("initialize", { clientInfo: { name: "polyth", title: "Polyth", version: "0.1.0" } });
        rpc.notify("initialized", {});
        return rpc;
    }
    catch (error) {
        await rpc.close();
        throw error;
    }
}

const createManagedCodexRuntime = async (context: HarnessContext, harnessId: string, stateFile?: string, account?: ResolvedHarnessAccount, remote?: RemoteProcessHost) => {
    const rpc = await connectCodex(context, stateFile, account, remote);
    try {
        const runtime = await createCodexRuntime(context, rpc, { harnessId });
        // An ephemeral thread refuses `thread/name/set`, so the hidden title
        // turn would be wasted; a private session keeps Polyth's own title.
        return context.privateSession ? runtime : withCodexTitleGeneration(context, rpc, runtime);
    }
    catch (error) {
        await rpc.close().catch(() => {});
        throw error;
    }
};

/** `codex login status` is a local report (exit 0 signed in, 1 not). */
const codexAccountStatus = async (
    account?: ResolvedHarnessAccount,
    resolved?: { command: string; env: NodeJS.ProcessEnv },
): Promise<HarnessAccountStatus> => {
    const command = resolved?.command ?? await resolveCodexBinary();
    const result = await execCli(command, ["login", "status"], {
        timeout: 10_000,
        maxBuffer: 8192,
        env: resolved?.env ?? await codexEnv(command, account),
    }).then(({ stdout, stderr }) => ({ ok: true, text: `${stdout}\n${stderr}`, broken: undefined }), (error: { code?: unknown; stdout?: string; stderr?: string }) =>
        ({ ok: false, exit: error.code, text: `${error.stdout ?? ""}\n${error.stderr ?? ""}`, broken: harnessBrokenInstallError(command, error) }));
    // A CLI that does not start is a broken install, not an unknown sign-in.
    if (!result.ok && result.broken) throw result.broken;
    if (result.ok && /logged in/i.test(result.text) && !/not logged in/i.test(result.text)) {
        const plan = /using ([^\n]+)/i.exec(result.text)?.[1]?.trim();
        return { loggedIn: true, ...(plan ? { plan } : {}) };
    }
    if (/not logged in/i.test(result.text)) return { loggedIn: false };
    return { loggedIn: "unknown" };
};

/** The accounts list's report: the CLI's sign-in answer, plus the email and
 *  ChatGPT plan of a signed-in login so accounts can be told apart. */
export const codexAccountListStatus = async (account?: ResolvedHarnessAccount): Promise<HarnessAccountStatus> => {
    const status = await codexAccountStatus(account);
    if (status.loggedIn !== true) return status;
    return { ...status, ...await readCodexAccountIdentity(codexHomeOf(account)) };
};

export function createCodexProvider(host: ServerPackageHost, account?: ResolvedHarnessAccount): HarnessProvider {
    const harnessId = account ? account.harnessId : "codex";
    const stateFile = (context: HarnessContext) => {
        const key = createHash("sha256").update(JSON.stringify([context.projectId, context.cwd, context.sessionId ?? "catalog"])).digest("hex");
        return harnessRuntimeStateFile(host.spaceStorage(context.space!), harnessId, key);
    };
    // Extra accounts are local `CODEX_HOME` directories; only the default
    // harness runs on a remote host, there on the host's own login.
    const remoteHost = async (context: HarnessContext): Promise<RemoteProcessHost | undefined> => {
        if (!context.remote) return undefined;
        if (account) throw Object.assign(new Error("Extra Codex accounts run on this machine only"), { code: "unsupported" });
        return resolveRemoteHarnessHost(host, context);
    };
    // Rollouts found so far, re-checked on each use.
    const rollouts = new Map<string, string>();
    return {
        // A remote leg's rollout lives on its host, so it is not found here.
        nativeTranscriptPath: async (threadId) => {
            const known = rollouts.get(threadId);
            if (known && await stat(known).then((info) => info.isFile(), () => false)) return known;
            const found = await findCodexRollout(codexHomeOf(account), threadId);
            if (found) rollouts.set(threadId, found);
            else rollouts.delete(threadId);
            return found;
        },
        descriptor: { id: harnessId, name: "Codex", integration: "App Server", priority: 50, setupUrl: "https://developers.openai.com/codex/cli/", installCommand: npmCliInstallCommand("@openai/codex", process.platform), signInCommand: "codex login", deviceSignInCommand: "codex login --device-auth", updateCommand: ["codex", "update"], releaseSource: { kind: "npm", package: "@openai/codex" }, externalApps: [{ pathIncludes: "\\OpenAI\\Codex\\", name: "Codex" }], remoteHost: { binary: CODEX_REMOTE_BINARY, installCommand: npmCliInstallCommand("@openai/codex"), signInCommand: "codex login --device-auth", ...(account ? {} : { sessions: true }) }, privateSessions: true, personSandbox: true },
        // Polyth now reproduces the Codex client's semantic metadata turn, so
        // canonical sessions can wait briefly for the native thread name event.
        staticFeatures: { ...CODEX_CAPABILITIES, title: "native" },
        async probe(context) {
            if (context.remote) {
                if (account) return { harnessId, installed: false, authenticated: "unknown", healthy: false, message: "Extra Codex accounts run on this machine only" };
                const remote = await remoteHost(context);
                if (remote) return probeRemoteHarness(remote, harnessId, CODEX_REMOTE_BINARY);
            }
            try {
                const command = await resolveCodexBinary();
                const env = await codexEnv(command, account);
                const version = (await execCli(command, ["--version"], { timeout: 5000, maxBuffer: 4096, env })
                    .catch((error) => { throw harnessBrokenInstallError(command, error) ?? error; })).stdout.trim();
                // The cheap probe never starts the App Server. Sign-in is the
                // CLI's own local report (a file read, ~0.1 s) — the same
                // evidence detail discovery trusts. With an API key in the
                // environment the App Server decides, so that stays unknown.
                if (!process.env.OPENAI_API_KEY && !process.env.CODEX_API_KEY) {
                    const status = await codexAccountStatus(account, { command, env }).catch(() => ({ loggedIn: "unknown" as const }));
                    if (status.loggedIn === true)
                        return { harnessId, installed: true, authenticated: true, healthy: true, state: "ready", version };
                    if (status.loggedIn === false) {
                        return {
                            harnessId, installed: true, authenticated: false, healthy: true, state: "auth-required", version,
                            message: account ? `The Codex account “${account.name}” is not signed in` : "Codex is not signed in",
                        };
                    }
                }
                return { harnessId, installed: true, authenticated: "unknown", healthy: true, state: "unknown", version };
            }
            catch (error) {
                const broken = harnessInstallBrokenOf(error);
                if (broken) return brokenInstallProbe(harnessId, "Codex", broken);
                return { harnessId, installed: false, authenticated: "unknown", healthy: false };
            }
        },
        async discover(context) {
            // The App Server lists a catalog even for a signed-out login, so
            // that list is no sign-in evidence. Without an API key in the
            // environment the CLI's own local report decides.
            const remote = await remoteHost(context);
            // A remote host's sign-in is its own; the App Server reports it.
            if (!remote && !process.env.OPENAI_API_KEY && !process.env.CODEX_API_KEY
                && (await codexAccountStatus(account).catch(() => ({ loggedIn: "unknown" as const }))).loggedIn === false) {
                return {
                    state: "auth-required" as const,
                    authenticated: false as const,
                    message: account ? `Sign in to the Codex account “${account.name}” to list its models` : "Sign in to Codex to list its models",
                };
            }
            const runtime = await createManagedCodexRuntime(context, harnessId, undefined, account, remote);
            try {
                const [models, agents, capabilities] = await Promise.all([
                    runtime.models(), runtime.agents(), runtime.capabilities(),
                ]);
                return { state: "ready", authenticated: true, capabilities, catalog: { models, agents } };
            }
            finally {
                await runtime.dispose();
            }
        },
        async createRuntime(context) {
            if (!context.space)
                throw Object.assign(new Error("Local Space context required"), { code: "unsupported" });
            const remote = await remoteHost(context);
            const runtime = await createManagedCodexRuntime(context, harnessId, stateFile(context), account, remote);
            // `codex exec` utility turns are a local CLI run; a remote leg has none.
            if (remote) return runtime;
            // Stateless utility inference (commit messages, auditors) runs one
            // ephemeral `codex exec` instead of a tool-capable native thread.
            const command = await resolveCodexBinary();
            const smallModel = createCodexSmallModelRunner({
                command,
                cwd: context.cwd,
                env: await codexEnv(command, account),
            });
            runtime.completeSmallModel = (request: SmallModelCompletionRequest) => smallModel.complete(request);
            return runtime;
        },
        async completeUtility(request: SmallModelCompletionRequest) {
            const command = await resolveCodexBinary();
            return createCodexSmallModelRunner({ command, cwd: request.cwd, env: await codexEnv(command, account) }).complete(request);
        },
        async releaseExecution(context, binding, operationId) {
            if (!context.space)
                return { kind: "rejected", code: "unsupported", message: "Local Space context required" };
            // Release proof covers this machine's process boundary only.
            if (context.remote)
                return { kind: "rejected", code: "unsupported", message: "Crash-safe cross-harness switching is not available on remote hosts; this Codex runtime can still be used normally" };
            return releaseHarnessProcessExecution(stateFile(context), binding, operationId);
        },
        provisioner: createCodexProvisioner(harnessId),
        plugins: createCodexNativePlugins({ harnessId, connect: (context) => connectCodex(context, undefined, account) }),
        // Read by Codex itself (`skills/list` reports the same roots). The bundled
        // `.system` skills are its own and ship with every install.
        skills: createFolderSkillManager({
            harnessId,
            harnessName: "Codex",
            folders: (context) => {
                const codexHome = codexHomeOf(account);
                return nativeSkillFolders(context, {
                    project: [join(".agents", "skills")],
                    user: [join(codexHome, "skills"), join(homedir(), ".agents", "skills")],
                    bundled: [join(codexHome, "skills", ".system")],
                });
            },
        }),
        source: {
            async list(context) {
                const rpc = await connectCodex(context, undefined, account, await remoteHost(context));
                try {
                    // Polyth runs Codex through its App Server, so native threads
                    // carry `source: "vscode"` (originator "polyth"), not `"cli"`.
                    // Filter by the project cwd instead of a CLI-only source kind,
                    // and never offer spawned/subagent or ephemeral threads.
                    const result = await rpc.request<{
                        data: Thread[];
                    }>("thread/list", { cwd: context.cwd, limit: 100 });
                    return result.data
                        .filter((thread) => thread.cwd === context.cwd && !thread.ephemeral && !thread.parentThreadId)
                        .map((thread) => ({ ref: thread.id, title: thread.name ?? thread.preview ?? "Codex session", updatedAt: (thread.updatedAt ?? 0) * 1000 }));
                }
                finally {
                    await rpc.close();
                }
            },
            async *read(context, ref) {
                const rpc = await connectCodex(context, undefined, account, await remoteHost(context));
                try {
                    const { thread } = await rpc.request<{
                        thread: Thread;
                    }>("thread/read", { threadId: ref, includeTurns: true });
                    if (thread.cwd !== context.cwd || thread.parentThreadId || thread.ephemeral)
                        throw Object.assign(new Error("source not found"), { code: "not-found" });
                    // `historyMode: "paginated"` alone is not proof of truncation on
                    // current Codex builds: the read above returns full turns. Only a
                    // turn that explicitly advertises partial `itemsView` is unsafe.
                    if (thread.turns?.some((turn) => turn.itemsView && turn.itemsView !== "full"))
                        throw Object.assign(new Error("Native history is incomplete"), { code: "unsupported" });
                    for (const turn of thread.turns ?? [])
                        for (const item of turn.items ?? []) {
                            if (item.type === "agentMessage" && item.text)
                                yield { role: "assistant", text: item.text };
                            if (item.type === "userMessage") {
                                const text = (item.content ?? []).filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
                                if (text)
                                    yield { role: "user", text };
                            }
                        }
                }
                finally {
                    await rpc.close();
                }
            },
        },
    };
}

export default function registerPackage(host: ServerPackageHost) {
    const accounts = createHarnessAccountFamily({
        family: "codex",
        label: "Codex",
        relay: { policy: "unsupported" },
        packageId: "backend-codex",
        storageDir: host.storageDir,
        deployment: host.deployment,
        registry: () => host.services.require(serverServiceKey<HarnessRegistry>("harnesses")),
        createProvider: (account) => createCodexProvider(host, account),
        status: codexAccountListStatus,
        signInCommand: (account) => harnessCommandLine([knownCodexCommand ?? "codex", "login"], accountEnv(account)),
        // `codex login` waits for a callback on this machine's localhost:1455;
        // a browser elsewhere can only finish the device-code flow.
        deviceSignInCommand: (account) => harnessCommandLine([knownCodexCommand ?? "codex", "login", "--device-auth"], accountEnv(account)),
        limitsFamily: "codex",
    });
    return {
        remoteAccess: localOnlyRemoteAccess(["backend-codex"]),
        routes: accounts.routes,
        onEnable: accounts.onEnable,
        onDisable: accounts.onDisable,
    };
}
