import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HarnessRegistry, RuntimeEvent, TokenUsage } from "@polyth/contracts";
import { createAcpProvider, type AcpLaunchNotice } from "@polyth/backend-acp";
import type { RegisteredAcpProfile } from "@polyth/backend-acp/profile";
import { createHarnessAccountFamily, harnessCommandLine, type HarnessAccountStatus, type ResolvedHarnessAccount } from "@polyth/harness-runtime/accounts";
import { brokenInstallProbe, discoverHarnessExecutable, harnessBrokenInstallError, harnessExecutableChildEnv, harnessInstallBrokenOf } from "@polyth/harness-runtime/executable-discovery";
import { vendorScriptInstallCommand } from "@polyth/harness-runtime/installers";
import { createFolderSkillManager, nativeSkillFolders } from "@polyth/harness-runtime/native-skills";
import { localOnlyRemoteAccess, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import { environmentSignIn, readHermesSignIn, resolveHermesHome } from "./signIn.ts";
import { createHermesOverlay, hermesRealHome } from "./overlay.ts";
const exec = promisify(execFile);

/** Nous Research's own installers (`README.md:40`, `:52`): a source install
 *  under `$HERMES_HOME/hermes-agent` that publishes `~/.local/bin/hermes`
 *  (`scripts/install.sh:109,1123`; `hermes_cli/venv_sync.py:92-97`). */
export const HERMES_INSTALLER = {
    posix: "https://hermes-agent.nousresearch.com/install.sh",
    windowsPowerShell: "https://hermes-agent.nousresearch.com/install.ps1",
} as const;
const HERMES_INSTALL = vendorScriptInstallCommand(HERMES_INSTALLER, process.platform);

/** `hermes acp` is Hermes' own ACP stdio server (`hermes_cli/subcommands/acp.py:10-16`).
 *  No `--accept-hooks`: Polyth is the approval authority, and the flag would
 *  auto-approve unseen shell hooks instead of asking. */
export const HERMES_ACP_ARGS = ["acp"] as const;

/**
 * Hermes has no GitHub-release source kind in the descriptor; the nearest
 * existing one is `page`, reading the release API text. The tag is the
 * version the installer publishes (`v1.0.0`).
 */
export const HERMES_RELEASE_SOURCE = {
    kind: "page" as const,
    url: "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest",
    pattern: "\"tag_name\"\\s*:\\s*\"v?([0-9]+\\.[0-9]+\\.[0-9]+(?:[-.+]?[0-9A-Za-z]+(?:\\.[0-9A-Za-z]+)*)?)\"",
};

const windowsShim = (command: string) => process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
const run = (command: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) =>
    exec(windowsShim(command) ? `"${command}"` : command, args, { timeout, maxBuffer: 64 * 1024, env, shell: windowsShim(command) });

/**
 * `hermes --version` prints the banner label and the install directory
 * (`hermes_cli/_startup_fast.py:227,238`; variants: `Hermes Agent v1.0.0
 * (2026-12-08)`, `Hermes Agent v1.0.0 · stable`, `… · commit-build · <sha>`).
 * A git checkout's version carries its distance suffix (`1.0.0+12.gabc1234`).
 */
export const parseHermesVersion = (output: string): string | undefined =>
    /^Hermes Agent v([0-9][0-9A-Za-z.+-]*)/m.exec(output)?.[1];

/**
 * Directories `install.sh` leaves the command in when it is not on PATH: the
 * shell-path line it registers (`scripts/install.sh:1123`), the vendored
 * command directory Hermes itself searches (`hermes_platform/resolver/known_dirs.py:33-34`),
 * and the source install's own launcher (`hermes_cli/venv_sync.py:92`).
 */
export const hermesInstallDirectories = (home = resolveHermesHome()): string[] => [
    join(homedir(), ".local", "bin"),
    join(home, "bin"),
    join(home, "hermes-agent", ".hermes", "bin"),
];

/** Last resolved executable, for the synchronous sign-in command. */
let knownHermesCommand: string | undefined;
/** Executables already proven to be Hermes Agent, by path. */
const verified = new Map<string, string>();
const VERSION_TTL_MS = 60_000;
let versionReadAt = 0;

export const resolveHermesBinary = async (): Promise<{ command: string; version: string; env: NodeJS.ProcessEnv }> => {
    const configured = process.env.POLYTH_HERMES_BIN?.trim();
    let report = await discoverHarnessExecutable(configured || "hermes");
    if (!report.hit && !configured) {
        const additionalDirectories = hermesInstallDirectories();
        if (additionalDirectories.length) report = await discoverHarnessExecutable("hermes", { additionalDirectories, loginShellProbe: false });
    }
    if (!report.hit) throw Object.assign(new Error("Hermes Agent was not found"), { code: "not-installed" });
    const command = report.hit.executablePath;
    const env = await harnessExecutableChildEnv(command);
    const known = verified.get(command);
    if (known && Date.now() - versionReadAt < VERSION_TTL_MS) {
        knownHermesCommand = report.hit.launcherPath ?? command;
        return { command, version: known, env };
    }
    const launcher = report.hit.launcherPath ?? command;
    const output = await run(command, ["--version"], env, 10_000).then(({ stdout, stderr }) => `${stdout}\n${stderr}`, (error: unknown) => {
        verified.delete(command);
        // Found but not starting (a launcher left pointing at a removed
        // install) is a broken install, which reinstalling repairs.
        throw harnessBrokenInstallError(launcher, error) ?? error;
    });
    const version = parseHermesVersion(output);
    if (!version) throw Object.assign(new Error(`${command} is not Hermes Agent`), { code: "not-installed" });
    verified.set(command, version);
    versionReadAt = Date.now();
    knownHermesCommand = report.hit.launcherPath ?? command;
    return { command, version, env };
};

/**
 * `HERMES_HOME` holds one login's `config.yaml`, `auth.json`, `.env`, skills
 * and native sessions (`hermes_constants.py:211,267-271`; `cli-config.yaml.example:2281`).
 * Polyth never reads `auth.json` or `.env`, only points the account at its own.
 */
const accountEnv = (account?: ResolvedHarnessAccount): Record<string, string> =>
    account ? { HERMES_HOME: account.dir } : {};

/** Child environment for a Hermes run: an added account signs in and keeps
 *  its skills and sessions in its own `HERMES_HOME`. The default harness keeps
 *  the inherited environment (and the person's own `~/.hermes`). */
export const accountChildEnv = (base: NodeJS.ProcessEnv, account?: ResolvedHarnessAccount): NodeJS.ProcessEnv =>
    account ? { ...base, HERMES_HOME: account.dir } : base;

const tokenCount = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;

/**
 * The turn usage Hermes sends as `PromptResponse.usage` (`acp_adapter/server.py:1098-1106`,
 * fields `input_tokens`/`output_tokens`/`thought_tokens`/`cached_read_tokens`,
 * serialized by ACP in camelCase). Absent when the provider reported none.
 */
export function hermesTurnUsage(promptResult: Record<string, unknown> | undefined): TokenUsage | undefined {
    const usage = promptResult?.usage;
    if (!usage || typeof usage !== "object") return undefined;
    const row = usage as Record<string, unknown>;
    const read = (...keys: string[]): number | undefined => {
        for (const key of keys) {
            const value = tokenCount(row[key]);
            if (value !== undefined) return value;
        }
        return undefined;
    };
    const input = read("inputTokens", "input_tokens");
    const output = read("outputTokens", "output_tokens");
    if (input === undefined && output === undefined) return undefined;
    const reasoning = read("thoughtTokens", "thought_tokens");
    const cacheRead = read("cachedReadTokens", "cached_read_tokens");
    return {
        input: input ?? 0,
        output: output ?? 0,
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(cacheRead !== undefined ? { cacheRead } : {}),
    };
}

/** The browser check Nous's account service may ask of the anonymous free
 *  tier before `initialize` answers: Hermes prints this link on stderr and
 *  polls it for 120 s (`hermes_cli/anon_challenge.py`). Only this exact
 *  origin, path and single `code` parameter is recognised; the notice is
 *  built from the parsed URL, never from the line. */
const NOUS_CHALLENGE = /https:\/\/portal\.nousresearch\.com\/challenge\?code=[A-Za-z0-9_-]{8,256}(?![A-Za-z0-9_\-&=%#])/;

export function hermesBrowserCheck(stderrLine: string): AcpLaunchNotice | undefined {
    const match = NOUS_CHALLENGE.exec(stderrLine);
    if (!match) return undefined;
    const url = new URL(match[0]);
    if (url.origin !== "https://portal.nousresearch.com" || url.pathname !== "/challenge"
        || [...url.searchParams.keys()].join() !== "code") return undefined;
    return {
        kind: "browser-check",
        message: "Hermes Agent is waiting for Nous's browser check before it can list models. Open the check and finish it, then press Reconnect.",
        link: { url: url.href, label: "Open the Nous check" },
    };
}

/** A signed-in answer is kept longer than one a sign-in is about to change. */
const SIGNED_IN_TTL_MS = 30_000;
const SIGNED_OUT_TTL_MS = 5_000;

export function createHermesProfile(account?: ResolvedHarnessAccount): RegisteredAcpProfile {
    const harnessId = account ? account.harnessId : "hermes";
    const profile: RegisteredAcpProfile = {
        descriptor: {
            id: harnessId,
            name: "Hermes Agent",
            integration: "ACP v1",
            autoSelect: false,
            priority: 55,
            setupUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/installation",
            ...(HERMES_INSTALL ? { installCommand: HERMES_INSTALL } : {}),
            // The CLI's own updater, whichever way it was installed.
            updateCommand: ["hermes", "update"],
            releaseSource: HERMES_RELEASE_SOURCE,
            remoteHost: { binary: "hermes", installCommand: vendorScriptInstallCommand(HERMES_INSTALLER), signInCommand: "hermes setup" },
            personSandbox: true,
        },
        // The overlay home links into the login's real home (auth, config,
        // skills, memories), so that home is shared read-write; the launch
        // directory holding the overlay itself is named by the adapter. A
        // policy folder an inherited override names is only read.
        sandboxPaths: ({ env }) => ({ readWrite: [hermesRealHome(env)], readOnly: [env.HERMES_MANAGED_DIR?.trim()] }),
        command: process.env.POLYTH_HERMES_BIN?.trim() || "hermes",
        args: [...HERMES_ACP_ARGS],
        launchNotice: hermesBrowserCheck,
        ...(account ? { env: accountChildEnv(process.env, account) } : {}),
        // Every local launch gets a private HERMES_HOME: `hermes acp` only
        // attaches to (or auto-starts) a gateway daemon keyed by that home, and
        // an ambient daemon would own work Polyth cannot stop (see overlay.ts).
        async prepareLaunch({ dir, env, command }) {
            const notes: string[] = [];
            // `command` is the executable this launch runs (a sign-in check
            // launches a resolved copy of the profile), so the release's
            // `gateway stop` reaches the same Hermes.
            const overlay = await createHermesOverlay({ dir, env, command, notes });
            for (const note of notes) console.warn(`[hermes] ${note}`);
            return { env: overlay.env, release: overlay.release };
        },
        // Hermes takes stdio, HTTP and SSE MCP servers on `session/new`
        // (`acp_adapter/server.py:675-699`, `:211-214`) and keys client servers
        // as `mcp-<name>` toolsets (`acp_adapter/session.py:109-114`), so the
        // shared stdio bridge needs no launch-file workaround.
        // Its tool kinds come from a built-in-name map that defaults to `other`
        // (`acp_adapter/tools.py:59-61`) while the title is the tool's own name
        // when no preview applies (`:189-194`).
        toolNameFromTitle: true,
        reportsUsage: true,
        async settleTurn({ turnId, promptResult, modelId }) {
            const tokens = hermesTurnUsage(promptResult);
            if (!tokens || !modelId) return [];
            const event: RuntimeEvent = {
                type: "usage/recorded",
                model: { providerID: harnessId, modelID: modelId },
                tokens,
                turnId,
                harnessId,
                agentKind: "main",
                quality: "exact",
                // One prompt result: the turn's own requests summed by Hermes.
                aggregate: true,
            };
            return [event];
        },
        async probe(context) {
            if (context.remote)
                return { harnessId, installed: false, authenticated: "unknown", healthy: false, message: "Local execution only" };
            try {
                const { command, version, env: baseEnv } = await resolveHermesBinary();
                const env = accountChildEnv(baseEnv, account);
                profile.command = command;
                profile.env = env;
                // Starting the agent for every probe costs seconds; the launch
                // environment is free to read, and the Accounts list asks
                // `initialize` for the real answer (see signIn.ts).
                const signIn = environmentSignIn(env);
                return {
                    harnessId,
                    installed: true,
                    authenticated: signIn ? true : "unknown",
                    healthy: true,
                    version,
                    ...(signIn ? {} : { message: "Hermes sign-in is verified when the agent answers initialize" }),
                };
            }
            catch (error) {
                const broken = harnessInstallBrokenOf(error);
                if (broken) return brokenInstallProbe(harnessId, "Hermes Agent", broken);
                return { harnessId, installed: false, authenticated: "unknown", healthy: false };
            }
        },
    };
    return profile;
}

/** One sign-in read per login at a time, remembered briefly: the Accounts
 *  list asks for every row whenever it is shown. */
const signIns = new Map<string, { until: number; status: Promise<HarnessAccountStatus> }>();
const hermesAccountStatus = async (account?: ResolvedHarnessAccount): Promise<HarnessAccountStatus> => {
    const key = account?.harnessId ?? "hermes";
    const cached = signIns.get(key);
    if (cached && Date.now() < cached.until) return cached.status;
    const status = (async () => {
        const { command, env } = await resolveHermesBinary();
        const profile = createHermesProfile(account);
        return readHermesSignIn({ ...profile, command, env: accountChildEnv(env, account) });
    })();
    const entry = { until: Number.POSITIVE_INFINITY, status };
    signIns.set(key, entry);
    status.then((value) => {
        entry.until = Date.now() + (value.loggedIn === true ? SIGNED_IN_TTL_MS : SIGNED_OUT_TTL_MS);
    }, () => {
        // A failed read (CLI missing) is not remembered.
        if (signIns.get(key) === entry) signIns.delete(key);
    });
    return status;
};

export default function registerPackage(host: ServerPackageHost) {
    const accounts = createHarnessAccountFamily({
        family: "hermes",
        label: "Hermes Agent",
        relay: { policy: "unsupported" },
        packageId: "backend-hermes",
        storageDir: host.storageDir,
        deployment: host.deployment,
        registry: () => host.services.require(serverServiceKey<HarnessRegistry>("harnesses")),
        createProvider: (account) => {
            const provider = createAcpProvider(host, createHermesProfile(account));
            // Hermes' own skill roots: the trusted project folders
            // (`agent/skill_utils.py:511`) and the local home's `skills`
            // (`agent/skill_utils.py:417-428`, `scripts/install.sh:1196`).
            provider.skills = createFolderSkillManager({
                harnessId: provider.descriptor.id,
                harnessName: "Hermes Agent",
                folders: (context) => nativeSkillFolders(context, {
                    project: [join(".hermes", "skills"), join(".agents", "skills")],
                    user: [
                        join(account?.dir ?? resolveHermesHome(), "skills"),
                        join(homedir(), ".agents", "skills"),
                    ],
                }),
            });
            return provider;
        },
        status: hermesAccountStatus,
        // `hermes setup` is Hermes' interactive provider/model sign-in
        // (`hermes_cli/main.py:2212-2216`); it is terminal-only, so Polyth opens
        // it in a terminal for the person and never runs it itself.
        signInCommand: (account) => harnessCommandLine([knownHermesCommand ?? "hermes", "setup"], accountEnv(account)),
    });
    return {
        remoteAccess: localOnlyRemoteAccess(["backend-hermes"]),
        routes: accounts.routes,
        onEnable: accounts.onEnable,
        onDisable: accounts.onDisable,
    };
}
