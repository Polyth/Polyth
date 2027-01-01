import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type {
    AgentCapabilityContribution,
    AgentCapabilityContributionRegistry,
    AgentCapabilityDescriptor,
    Disposable,
    HarnessContext,
    HarnessControlDescriptor,
    HarnessDescriptor,
    HarnessProvider,
    HarnessProvisioningQuery,
    HarnessRegistry,
    HarnessSelection,
    HarnessSnapshot,
    HarnessUpdateStatus,
    HarnessVersionStore,
    JsonValue,
    ModelDescriptor,
    Project,
    RouteHandler,
} from "@polyth/contracts";
import { HARNESS_PERSON_DEFAULTS_SERVICE, harnessUsableByUser, type HarnessAccessRule, type HarnessPersonDefaults, type PersonHarnessDefaultDto, type SpaceContext } from "@polyth/contracts";
import {
    allowedHarnessesFor,
    hasHarnessManagerAuthority,
    hasInstanceOwnerAuthority,
    hasPersonalHarnessAuthority,
    requireHarnessManagerAuthority,
    requireInstanceOwnerAuthority,
} from "@polyth/contracts/instance-authority";
import { atomicWrite, localOnlyRemoteAccess, packageDataDir, SERVER_NATIVE_SKELETONS, SERVER_TURN_STOPPED_BUS, serverServiceKey, type ServerPackageHost } from "@polyth/plugins";
import { createPrivateHistory } from "./privateHistory.ts";
import { createNativeSkeletonRecorder, openFilePaths, readNativeHistoryPolicy, type NativeSkeletonRecorder } from "./nativeSkeletonRecorder.ts";
import { discoverHarnessExecutable, harnessExecutableChildEnv, windowsCmdShimFile, windowsCmdWrapperTarget } from "./executableDiscovery.ts";
import { createHarnessRegistry, type HarnessPreferences, harnessError } from "./index.ts";
import { createNativePluginRoutes } from "./nativePluginRoutes.ts";
import { readNativeSkillPatch } from "./nativeSkills.ts";
import { promptPrefixDiagnostics } from "./promptPrefixDiagnostics.ts";
import { createHarnessInstallJobs, createInstallContainment, installMachineOs, installSources, localInstallLauncher, remoteInstallLauncher, type HarnessInstallJobs, type InstallContainment, type InstallLauncher } from "./installJobs.ts";
import { forgetRemoteHarnessProbes, resolveRemoteHarnessHost } from "./remoteHost.ts";
import { browserOnServer, localSetupEnv, openSetupTerminal, previewSetupTerminal, readSetupAction, REMOTE_SETUP_PATH, requireSetupAuthority, setupCommand, setupTarget, type HarnessSetupTerminals } from "./setupTerminal.ts";
import { createHarnessUpdateChecker, harnessUpdateStatus, type HarnessUpdateChecker } from "./updates.ts";
import { createHarnessAutoUpdater, type AutoUpdateRelease, type HarnessAutoUpdater } from "./autoUpdate.ts";
import { editionUnavailable, workstationEdition } from "./edition.ts";
import { pruneHarnessVersions, type HarnessVersionPrune } from "./versionStore.ts";
import { settingsPage } from "./settingsPage.ts";

const HARNESS_REMOTE_ACCESS = localOnlyRemoteAccess(["harnesses"]);

const MAX_HARNESS_SYSTEM_PROMPT = 64 * 1024;
type StoredHarnessPreference = {
    enabled?: boolean;
    priority?: number;
    systemPrompt?: string;
    /** Advances with every accepted system-prompt save, including a cleared one. */
    systemPromptRevision?: number;
    title?: string;
    color?: string;
    privateSessions?: boolean;
    /** Only on the reserved `LIST_KEY` entry. */
    listRevision?: number;
};
type StoredHarnessPreferences = Record<string, StoredHarnessPreference>;
/** Reserved entry beside the harness ones (an id never starts with "$"). Its
 *  revision advances with every write of the list's enabled flags and order;
 *  system prompts keep their own counter, because the two never write the
 *  same field. */
const LIST_KEY = "$list";
/** The account's OpenCode provider/model toggles ("Providers & Models").
 *  Applied to the catalog a picker receives, never to native discovery: the
 *  full list is still what validates existing routes and presets. */
interface ProviderVisibility {
    filter(models: ModelDescriptor[], opts?: { includeDisconnected?: boolean; userId?: string }): ModelDescriptor[];
}
type HarnessSystemPromptDescriptor = AgentCapabilityDescriptor & { targetHarnessId: string };
type ContextualCapabilityContribution = AgentCapabilityContribution & {
    resolveCapabilities(context: HarnessContext): readonly AgentCapabilityDescriptor[];
};
type HarnessProvisioningDiagnostics = HarnessProvisioningQuery & {
    desired?(context: HarnessContext): Promise<AgentCapabilityDescriptor[]>;
    reconcileSpace?(space: { spaceId: string }): Promise<unknown>;
};

function readHarnessSelection(value: unknown): HarnessSelection {
    if (value && typeof value === "object") {
        const input = value as Record<string, unknown>;
        if (input.mode === "auto")
            return { mode: "auto" };
        if (input.mode === "pinned" && typeof input.harnessId === "string" && /^[a-z][a-z0-9-]*$/.test(input.harnessId))
            return { mode: "pinned", harnessId: input.harnessId };
    }
    throw harnessError("invalid-input", "Choose Auto or a registered harness");
}
export const MAX_HARNESS_TITLE = 48;
/** Validate one harness's title and color; an empty value clears it. */
function readHarnessAppearance(value: unknown): { title?: string; color?: string } {
    const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
    if (input.title !== undefined && input.title !== null && typeof input.title !== "string")
        throw harnessError("invalid-input", "Harness title must be text");
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if ([...title].length > MAX_HARNESS_TITLE || /[\u0000-\u001f\u007f]/.test(title))
        throw harnessError("invalid-input", `Harness title must be one line up to ${MAX_HARNESS_TITLE} characters`);
    if (input.color !== undefined && input.color !== null && input.color !== "" && (typeof input.color !== "string" || !/^#[0-9a-f]{6}$/i.test(input.color)))
        throw harnessError("invalid-input", "Harness color must be a #rrggbb value");
    const color = typeof input.color === "string" && input.color ? input.color.toLowerCase() : "";
    return { ...(title ? { title } : {}), ...(color ? { color } : {}) };
}
async function readPreferences(file: string): Promise<StoredHarnessPreferences> {
    try {
        return JSON.parse(await readFile(file, "utf8")) as StoredHarnessPreferences;
    }
    catch (error) {
        if ((error as {
            code?: string;
        }).code === "ENOENT")
            return {};
        throw error;
    }
}
function readPreferencesSync(file: string): StoredHarnessPreferences {
    try {
        return JSON.parse(readFileSync(file, "utf8")) as StoredHarnessPreferences;
    }
    catch (error) {
        if ((error as { code?: string }).code === "ENOENT")
            return {};
        throw error;
    }
}
/** `preferences` with one harness replaced; an empty entry is removed. */
function withPreference(preferences: StoredHarnessPreferences, harnessId: string, entry: StoredHarnessPreference): StoredHarnessPreferences {
    const { [harnessId]: _previous, ...others } = preferences;
    return Object.keys(entry).length ? { ...others, [harnessId]: entry } : others;
}
const writeQueues = new Map<string, Promise<unknown>>();
/** Run `task` after every earlier task queued under `key` has settled. */
function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (writeQueues.get(key) ?? Promise.resolve()).then(task, task);
    const tail = result.catch(() => undefined);
    writeQueues.set(key, tail);
    void tail.then(() => { if (writeQueues.get(key) === tail) writeQueues.delete(key); });
    return result;
}
/** The `expectedRevision` of a write body; absent means an older client. */
function readExpectedRevision(value: unknown): number | undefined {
    if (value !== undefined && (!Number.isSafeInteger(value) || Number(value) < 0))
        throw harnessError("invalid-input", "expectedRevision must be a non-negative integer");
    return value as number | undefined;
}
/** Revisions of the generic harness controls, one per harness (and project for
 *  a project-scoped control). The values themselves belong to each provider. */
async function readControlRevisions(file: string): Promise<Record<string, number>> {
    try {
        return JSON.parse(await readFile(file, "utf8")) as Record<string, number>;
    }
    catch (error) {
        if ((error as { code?: string }).code === "ENOENT")
            return {};
        throw error;
    }
}
function bumpControlRevision(file: string, key: string): Promise<number> {
    return serialize(file, async () => {
        const revisions = await readControlRevisions(file);
        const next = (revisions[key] ?? 0) + 1;
        await mkdir(dirname(file), { recursive: true });
        await atomicWrite(file, JSON.stringify({ ...revisions, [key]: next }), 0o600);
        return next;
    });
}
type ControlGroup = "harness" | "project";
const controlGroup = (control: Pick<HarnessControlDescriptor, "scope">): ControlGroup =>
    control.scope === "project" ? "project" : "harness";
/** A control holding a persisted value, as opposed to an action or a fact. */
const isValueControl = (control: HarnessControlDescriptor): boolean =>
    control.kind !== "action" && control.applySemantics !== "read-only";
/** A provider refusing a value is the caller's to fix, never a server fault
 *  that a client would retry. */
const controlRefusal = (error: unknown): unknown => {
    const code = (error as { code?: string } | undefined)?.code;
    return code === "invalid-control" || code === "unsupported"
        ? harnessError("invalid-input", (error as Error).message)
        : error;
};
/** One read-modify-write of a preference file at a time, so concurrent saves
 *  neither drop each other's change nor pass the same revision check. A
 *  throwing `change` writes nothing. Resolves to what reached the disk. */
function updatePreferences(file: string, change: (current: StoredHarnessPreferences) => StoredHarnessPreferences): Promise<StoredHarnessPreferences> {
    return serialize(file, async () => {
        const next = change(await readPreferences(file));
        await mkdir(dirname(file), { recursive: true });
        await atomicWrite(file, JSON.stringify(next), 0o600);
        return next;
    });
}
const UPDATE_TIMEOUT_MS = 10 * 60_000;
const UPDATE_OUTPUT_TAIL = 4_000;
type HarnessRuntimeRestart = (space: HarnessContext["space"], harnessId: string) => Promise<{ restarted: number; failed: number }>;
type HarnessRuntimeReleaseIdle = (harnessId: string) => Promise<{ released: number; busy: number }>;

/** Windows cannot replace an executable that a running process has open, so
 *  a CLI's updater or installer fails while any chat still runs it (Grok's
 *  `grok.exe`, an npm shim's native program). Before replacing it, release
 *  this harness's idle chats (their next turn starts the new build) and refuse
 *  while one is still working, rather than run an updater bound to fail.
 *  Other systems replace a running file safely, so nothing is released there. */
export async function freeHarnessExecutable(
    host: Pick<ServerPackageHost, "services">,
    descriptor: Pick<HarnessDescriptor, "id" | "name">,
    platform: NodeJS.Platform = process.platform,
): Promise<{ released: number }> {
    if (platform !== "win32") return { released: 0 };
    const release = host.services.get(serverServiceKey<HarnessRuntimeReleaseIdle>("harness.runtime.releaseIdle"));
    if (!release) return { released: 0 };
    const { released, busy } = await release(descriptor.id);
    if (busy > 0) {
        throw harnessError("conflict", `${descriptor.name} is still working in ${busy === 1 ? "a chat" : `${busy} chats`}. Windows cannot replace a program while it runs; update once they finish.`);
    }
    return { released };
}
/** Run one harness's update the way Settings does (`runHarnessUpdate`, npm
 *  into the prefix an npm-installed CLI lives in), then drop every cached
 *  answer about the harnesses it changed: registry snapshots, the server model
 *  catalog and, after a success, the release lookup. A harness whose updater
 *  can fail where its installer cannot (`updateFallback: "installer"`) falls
 *  back to that installer through `launcher`. */
async function updateHarnessCli(
    host: Pick<ServerPackageHost, "services">,
    provider: Pick<HarnessProvider, "descriptor" | "versionStore">,
    checker: HarnessUpdateChecker,
    harnessIds: readonly string[] = [provider.descriptor.id],
    launcher?: InstallLauncher,
): Promise<HarnessUpdateResult> {
    const { descriptor } = provider;
    if (!descriptor.updateCommand?.length)
        throw harnessError("unsupported", "this harness has no update command");
    const source = descriptor.releaseSource;
    const npmTarget: HarnessUpdateNpmTarget = source?.kind === "npm" ? { npmPackage: source.package, ...(source.bin ? { npmBin: source.bin } : {}), ...(source.distTag ? { npmDistTag: source.distTag } : {}) } : {};
    const installer = launcher && descriptor.updateFallback === "installer" ? descriptor.installCommand?.trim() : undefined;
    const result = await runHarnessUpdate(descriptor.updateCommand, provider.versionStore,
        installer ? { ...npmTarget, fallback: () => runInstallerUpdate(launcher!, installer) } : npmTarget);
    const registry = host.services.get(serverServiceKey<HarnessRegistry>("harnesses"));
    for (const harnessId of harnessIds) registry?.invalidate({ harnessId });
    host.services.get(serverServiceKey<{ invalidateModels(): void }>("runtime.catalog"))?.invalidateModels();
    if (result.ok && source)
        checker.forget(source);
    return result;
}
/** Where this machine's CLI versions are probed for automatic updates: no
 *  Space and no project, like a local install's verification. */
const machineContext = (): HarnessContext => ({ spaceId: "__machine__", projectId: "__default__", cwd: homedir(), remote: false });

/** A Windows `.cmd` launcher over another app's copy, which no updater here can replace. */
async function withExternalCopy(status: HarnessUpdateStatus, descriptor: HarnessDescriptor): Promise<HarnessUpdateStatus> {
    const binary = descriptor.updateCommand?.[0];
    if (status.reason === "remote" || status.reason === "not-installed" || status.reason === "bundled" || !binary || process.platform !== "win32")
        return status;
    const { hit } = await discoverHarnessExecutable(binary);
    const external = hit ? await externalHarnessCopy(hit, descriptor) : undefined;
    return external ? { ...status, external } : status;
}

/** The package's automatic updater: machine-wide settings in the package data
 *  directory, this machine's status as the owner sees it, and the same update
 *  path as Settings (Windows first frees the CLI of every harness on it). */
function harnessAutoUpdater(host: ServerPackageHost, checker: HarnessUpdateChecker, launcher?: InstallLauncher): HarnessAutoUpdater {
    const registry = () => host.services.require(serverServiceKey<HarnessRegistry>("harnesses"));
    return createHarnessAutoUpdater({
        file: () => join(packageDataDir(host), "auto-update.json"),
        harnesses: () => registry().providers(),
        async status(harness) {
            const [snapshot] = await registry().snapshots(machineContext(), { harnessId: harness.descriptor.id });
            const status = await harnessUpdateStatus({ descriptor: harness.descriptor, snapshot, remote: false, owner: true, checker });
            return withExternalCopy(status, harness.descriptor);
        },
        async update(harness, group) {
            for (const member of group) await freeHarnessExecutable(host, member.descriptor);
            const provider = registry().get(harness.descriptor.id) ?? harness;
            return updateHarnessCli(host, provider, checker, group.map((member) => member.descriptor.id), launcher);
        },
        release: () => host.services.get(serverServiceKey<AutoUpdateRelease>("harness.runtime.releaseIdle")),
    });
}
type HarnessUpdateResult = { ok: boolean; exitCode: number | null; output: string; versions?: HarnessVersionPrune };

/** The npm package a harness CLI was installed from, and the command it
 *  installs when the update argv runs a package manager (default: `[0]`). */
type HarnessUpdateNpmTarget = {
    npmPackage?: string;
    npmBin?: string;
    npmDistTag?: string;
    /** The npm to run instead of the one discovery finds. */
    npmCommand?: string;
};
/** Run a harness CLI's own self-update argv: resolved like the harness
 *  executable, no shell, stdin closed, bounded time and output. A CLI that
 *  npm installed (`npmPackage`) is updated by npm instead, into the npm
 *  prefix it lives in (`npm install -g <package>@<tag>`). After
 *  a successful update of a side-by-side install, the old versions no running
 *  process uses are removed (`versionStore`). */
export async function runHarnessUpdate(
    command: readonly string[],
    versionStore?: HarnessVersionStore,
    options: HarnessUpdateNpmTarget & { fallback?: () => Promise<HarnessUpdateResult> } = {},
): Promise<HarnessUpdateResult> {
    const { fallback, ...target } = options;
    const first = await runUpdateCommand(command, target);
    let result = first;
    if (!first.ok && fallback) {
        const retried = await fallback();
        const output = `${first.output}\n\n${command.join(" ")} failed; installed the newest release with the vendor installer instead.\n${retried.output}`;
        result = { ...retried, output: output.trim().slice(-UPDATE_OUTPUT_TAIL) };
    }
    if (!result.ok || !versionStore) return result;
    // The update moved the launcher to the new version; resolve it again.
    const { hit } = await discoverHarnessExecutable(command[0]!);
    const versions: HarnessVersionPrune = hit
        ? await pruneHarnessVersions(versionStore, hit.executablePath).catch((error: unknown) => ({ pruned: false as const, reason: String(error) }))
        : { pruned: false, reason: "the updated CLI was not found" };
    const removed = versions.pruned && versions.removed.length ? `\nRemoved old versions: ${versions.removed.join(", ")}` : "";
    return { ...result, output: `${result.output}${removed}`.slice(-UPDATE_OUTPUT_TAIL), versions };
}
/** Windows reports a crashed program as an NTSTATUS exit code, not a signal. */
const WINDOWS_CRASH_STATUS: Readonly<Record<number, string>> = {
    0xC000001D: "STATUS_ILLEGAL_INSTRUCTION",
    0xC0000005: "STATUS_ACCESS_VIOLATION",
    0xC0000135: "STATUS_DLL_NOT_FOUND",
    0xC0000409: "STATUS_STACK_BUFFER_OVERRUN",
};
/** The crash an update run's exit names, if it was one: a POSIX signal, or a
 *  Windows NTSTATUS such as an old build hitting an illegal instruction. */
export const updateCrashName = (signal: unknown, exitCode: number | null): string | undefined => {
    if (typeof signal === "string" && signal) return signal;
    const status = exitCode === null ? undefined : WINDOWS_CRASH_STATUS[exitCode >>> 0];
    return status ? `${status} (0x${(exitCode! >>> 0).toString(16).toUpperCase()})` : undefined;
};
const isFile = (path: string): Promise<boolean> => stat(path).then((entry) => entry.isFile(), () => false);
/**
 * The npm global prefix a CLI launcher belongs to, when npm installed
 * `packageName` there: `<prefix>\<bin>.cmd` beside `<prefix>\node_modules`
 * on Windows, `<prefix>/bin/<bin>` beside `<prefix>/lib/node_modules`
 * elsewhere. The launcher must lead into that package, so a standalone
 * binary next to a stale npm copy is not mistaken for it.
 */
export async function npmGlobalPrefixOf(
    hit: { executablePath: string; launcherPath?: string },
    packageName: string,
    platform: NodeJS.Platform = process.platform,
    hops = 2,
): Promise<string | undefined> {
    const launcher = hit.launcherPath ?? hit.executablePath;
    const launcherDir = dirname(launcher);
    const prefix = platform === "win32" ? launcherDir : dirname(launcherDir);
    const packageDir = join(prefix, ...(platform === "win32" ? [] : ["lib"]), "node_modules", ...packageName.split("/"));
    if (await isFile(join(packageDir, "package.json"))) {
        // A Windows npm launcher is a `.cmd` shim; follow it to the script it runs.
        const target = platform === "win32" ? await windowsCmdShimFile(launcher) : hit.executablePath;
        const [real, root] = target
            ? await Promise.all([realpath(target).catch(() => undefined), realpath(packageDir).catch(() => undefined)])
            : [];
        if (real && root && real.startsWith(`${root}${sep}`))
            return prefix;
    }
    if (platform !== "win32" || hops <= 0)
        return undefined;
    // Not npm's own shim: a `.cmd` wrapper on PATH (`~\.local\bin\codex.cmd`)
    // that starts the npm copy installed somewhere else. The CLI's updater
    // cannot tell how it was installed from there; the wrapper's target can.
    const target = await windowsCmdWrapperTarget(launcher);
    if (!target)
        return undefined;
    if (/\.(?:cmd|bat)$/i.test(target))
        return npmGlobalPrefixOf({ executablePath: target, launcherPath: target }, packageName, platform, hops - 1);
    // A file inside `<prefix>\node_modules\<package>`: that prefix counts only
    // when npm's shim for the package sits in it (not pnpm's or bun's store).
    const real = await realpath(target).catch(() => target);
    const at = real.indexOf([ "", "node_modules", ...packageName.split("/"), "" ].join(sep));
    if (at <= 0)
        return undefined;
    const candidate = real.slice(0, at);
    for (const entry of await readdir(candidate).catch(() => [] as string[])) {
        if (!/\.cmd$/i.test(entry))
            continue;
        const shim = join(candidate, entry);
        if (await npmGlobalPrefixOf({ executablePath: shim, launcherPath: shim }, packageName, platform, 0) === candidate)
            return candidate;
    }
    return undefined;
}
/** The npm prefix the update must install into, from the CLI's own install. */
async function updateNpmPrefix(hit: { executablePath: string; launcherPath?: string }, target: HarnessUpdateNpmTarget): Promise<string | undefined> {
    if (!target.npmPackage)
        return undefined;
    if (!target.npmBin)
        return npmGlobalPrefixOf(hit, target.npmPackage);
    const { hit: cli } = await discoverHarnessExecutable(target.npmBin);
    return cli ? npmGlobalPrefixOf(cli, target.npmPackage) : undefined;
}
/**
 * A Windows copy no updater here can replace: the launcher is a `.cmd`
 * wrapper that is neither npm's install of the package nor any npm/pnpm shim
 * (a hand-made shim over the Codex desktop app's bundled CLI). Settings then
 * explains who updates it and offers Polyth's own install, which discovery
 * prefers once it exists. Undefined for every copy an updater can handle.
 */
export async function externalHarnessCopy(
    hit: { executablePath: string; launcherPath?: string },
    descriptor: Pick<HarnessDescriptor, "releaseSource" | "externalApps">,
    platform: NodeJS.Platform = process.platform,
    env: NodeJS.ProcessEnv = process.env,
): Promise<HarnessUpdateStatus["external"]> {
    const source = descriptor.releaseSource;
    const launcher = hit.launcherPath ?? hit.executablePath;
    if (platform !== "win32" || source?.kind !== "npm" || source.bin || !/\.(?:cmd|bat)$/i.test(launcher))
        return undefined;
    if (await windowsCmdShimFile(launcher) || await npmGlobalPrefixOf(hit, source.package, platform))
        return undefined;
    const location = await windowsCmdWrapperTarget(launcher, env) ?? await windowsCmdWrapperTarget(launcher, env, "folder");
    const where = (location ?? "").toLowerCase();
    const app = descriptor.externalApps?.find((entry) => where.includes(entry.pathIncludes.toLowerCase()))?.name;
    return { launcher, ...(location ? { location } : {}), ...(app ? { app } : {}) };
}
/**
 * What a failed update says about a Windows `.cmd` wrapper that is not an npm
 * install: the file it starts, or the folder it picks its program from at
 * call time, and that such a copy is updated by whatever installed it.
 */
export async function wrapperNote(launcher: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<string> {
    if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(launcher))
        return "";
    const file = await windowsCmdWrapperTarget(launcher, env);
    const folder = file ? undefined : await windowsCmdWrapperTarget(launcher, env, "folder");
    return [
        "",
        ...(file ? [`It starts: ${file}`] : folder ? [`It starts a program in: ${folder}`] : []),
        "This launcher is a wrapper around a copy that npm did not install, so Polyth cannot update it. Update it with the app that installed it, or remove the wrapper and install the CLI from Polyth.",
    ].join("\n");
}
/** Run a backend's fixed installer as an update, through the launcher a
 *  background install uses, bounded like `runUpdateCommand`. */
export async function runInstallerUpdate(launch: InstallLauncher, command: string, timeoutMs = UPDATE_TIMEOUT_MS): Promise<HarnessUpdateResult> {
    let child: Awaited<ReturnType<InstallLauncher>>;
    try {
        child = await launch(command);
    } catch (error) {
        return { ok: false, exitCode: null, output: error instanceof Error ? error.message : String(error) };
    }
    let output = "";
    child.onOutput((text) => { output = (output + text).slice(-8 * UPDATE_OUTPUT_TAIL); });
    const exitCode = await new Promise<number | null>((resolve) => {
        const timer = setTimeout(() => { void child.kill().finally(() => resolve(null)); }, timeoutMs);
        child.onExit((code) => { clearTimeout(timer); resolve(code); });
    });
    const text = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim().slice(-UPDATE_OUTPUT_TAIL);
    return { ok: exitCode === 0, exitCode, output: text || (exitCode === null ? "The installer did not finish in time" : "") };
}
async function runUpdateCommand(command: readonly string[], target: HarnessUpdateNpmTarget): Promise<HarnessUpdateResult> {
    const [binary, ...ownArgs] = command;
    if (!binary)
        throw harnessError("unsupported", "this harness has no update command");
    const { hit: found } = await discoverHarnessExecutable(binary);
    if (!found)
        throw harnessError("not-found", `${binary} is not installed`);
    // A CLI's self-updater runs `npm install -g`, which installs into npm's
    // configured prefix, not the one the CLI lives in. Polyth installs into
    // its own (`%LOCALAPPDATA%\Polyth\npm`, `~/.local`): Pi then refuses
    // ("not managed by a global npm install") and Codex would install a copy
    // nothing runs; a plain `npm install -g` (DeepSeek's dsh) the same.
    const prefix = await updateNpmPrefix(found, target);
    // A CLI that npm installed is updated the way it was installed: npm
    // itself, into that prefix. Each self-updater has its own idea of how it
    // was installed (Pi asks `npm root -g`, Codex wants its launcher's
    // environment) and refuses when that guess fails; Polyth already knows.
    // (An argv that already runs the package manager, `npmBin`, stays as is.)
    const npm = prefix && target.npmPackage && !target.npmBin ? (await discoverHarnessExecutable(target.npmCommand ?? "npm")).hit : undefined;
    const hit = npm ?? found;
    const args = npm ? ["install", "-g", `${target.npmPackage}@${target.npmDistTag ?? "latest"}`] : ownArgs;
    const env = await harnessExecutableChildEnv(hit.executablePath);
    // Without an npm to run, the self-updater still gets the right prefix.
    if (prefix) {
        for (const key of Object.keys(env))
            if (key.toLowerCase() === "npm_config_prefix")
                delete env[key];
        env.npm_config_prefix = prefix;
    }
    // Which program ran is the first question about a failed update (a CLI
    // found on PATH may not be the copy Polyth installed).
    // A `.cmd` wrapper hides the copy it starts; a failure names that too.
    const launcher = hit.launcherPath ?? hit.executablePath;
    const ran = `Program: ${[launcher, ...(npm ? args : [])].join(" ")}${prefix ? "" : await wrapperNote(launcher)}`;
    // npm installs Windows CLIs as `.cmd` shims, which only start through
    // `cmd.exe`; Node refuses them without a shell (spawn EINVAL). The argv is
    // the descriptor's fixed words; the path is quoted because the shell joins
    // it unquoted and `C:\Users\Jane Doe\…` would split.
    const shell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(hit.executablePath);
    return new Promise((resolve) => {
        try {
            const child = execFile(shell ? `"${hit.executablePath}"` : hit.executablePath, args, { env, shell, windowsHide: true, timeout: UPDATE_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
                const output = `${stdout}${stderr}`.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").trim().slice(-UPDATE_OUTPUT_TAIL);
                const code = (error as { code?: unknown } | null)?.code;
                const exitCode = !error ? 0 : typeof code === "number" ? code : null;
                // A CLI that crashed (an old build hitting SIGILL on this CPU)
                // prints nothing; name the crash so the failure is legible.
                const crash = error ? updateCrashName((error as { signal?: unknown }).signal, exitCode) : undefined;
                const crashed = crash ? `${binary} stopped with ${crash}` : "";
                resolve({ ok: !error, exitCode, output: [output || (error && !crashed ? error.message : ""), crashed, error ? ran : ""].filter(Boolean).join("\n") });
            });
            child.stdin?.end();
        }
        catch (error) {
            // A launch Node refuses up front is a failed update, not a server error.
            resolve({ ok: false, exitCode: null, output: [error instanceof Error ? error.message : String(error), ran].join("\n") });
        }
    });
}
/** One background install per harness and machine: this one, or the SSH
 *  host whose own sign-in a remote project's chats run on. */
const installKey = (descriptor: HarnessDescriptor, project: Pick<Project, "remote"> | undefined): string =>
    setupTarget(descriptor, project) === "remote" && project?.remote?.kind === "ssh"
        ? `ssh:${project.remote.connectionId}:${descriptor.id}`
        : `local:${descriptor.id}`;
const prospectiveCandidate = (snapshot: HarnessSnapshot): boolean => {
    const state = snapshot.availability.state;
    return snapshot.policy.enabled
        && snapshot.policy.autoSelect
        && snapshot.availability.installed
        && snapshot.availability.healthy
        && snapshot.availability.authenticated !== false
        && (state === "ready" || state === "unknown");
};
const PERSON_DEFAULT_FILE = "default-harness.json";
const isPerson = (ctx: Pick<SpaceContext, "userId">): boolean =>
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(ctx.userId);

/**
 * A person's own default harness for new chats that pin none (Spaces §13).
 * Stored with the person (`host.people`), never with a Space or a request, and
 * honoured only while that harness is registered, not turned off in the
 * Space and usable by the person there (private owner, shared allowlists,
 * account limits); otherwise it is kept but ignored.
 */
export function personDefaults(host: ServerPackageHost) {
    const file = (ctx: SpaceContext): string | undefined => host.people && isPerson(ctx)
        ? host.people.storage(ctx.userId, host.pluginId).path(PERSON_DEFAULT_FILE)
        : undefined;
    const stored = async (ctx: SpaceContext): Promise<string | null> => {
        const path = file(ctx);
        if (!path) return null;
        try {
            const value = (JSON.parse(await readFile(path, "utf8")) as { harnessId?: unknown }).harnessId;
            return typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value) ? value : null;
        } catch {
            return null;
        }
    };
    const usable = async (ctx: SpaceContext, harnessId: string): Promise<boolean> => {
        const registry = host.services.get(serverServiceKey<HarnessRegistry>("harnesses"));
        const descriptor = registry?.get(harnessId)?.descriptor;
        if (!descriptor || !harnessUsableByUser(descriptor, ctx.userId, allowedHarnessesFor({ space: ctx }), ctx.spaceId)) return false;
        const preferences = await readPreferences(host.spaceStorage(ctx).path("harnesses/preferences.json")).catch(() => ({} as StoredHarnessPreferences));
        return preferences[harnessId]?.enabled !== false;
    };
    return {
        usable,
        async read(ctx: SpaceContext): Promise<PersonHarnessDefaultDto> {
            const harnessId = await stored(ctx);
            return { harnessId, usable: harnessId !== null && await usable(ctx, harnessId) };
        },
        async write(ctx: SpaceContext, harnessId: string | null): Promise<void> {
            const path = file(ctx);
            if (!path) throw harnessError("unsupported", "Only a signed-in person can choose a default assistant");
            await mkdir(dirname(path), { recursive: true });
            const temporary = `${path}.${randomUUID()}.tmp`;
            await writeFile(temporary, JSON.stringify(harnessId === null ? {} : { harnessId }), { mode: 0o600 });
            await rename(temporary, path);
        },
        /** The session facade's view: the saved default only while usable. */
        async usableDefault(ctx: SpaceContext): Promise<string | undefined> {
            const harnessId = await stored(ctx);
            return harnessId !== null && await usable(ctx, harnessId) ? harnessId : undefined;
        },
    };
}

export function harnessRoutes(
    host: ServerPackageHost,
    installs: HarnessInstallJobs = createHarnessInstallJobs(),
    options: { installContainment?: InstallContainment; updateChecker?: HarnessUpdateChecker; autoUpdates?: HarnessAutoUpdater; nativeHistory?: Pick<NativeSkeletonRecorder, "sweep"> } = {},
): RouteHandler {
    const nativePlugins = createNativePluginRoutes();
    const updateChecker = options.updateChecker ?? createHarnessUpdateChecker();
    const autoUpdates = options.autoUpdates;
    const localLauncher = localInstallLauncher({
        env: () => localSetupEnv(),
        ...(options.installContainment ? { containment: options.installContainment } : {}),
    });
    return async (request) => {
        if (!request.path.startsWith("/api/harnesses"))
            return false;
        const scoped = host.forSpace(request.space);
        const registry = host.services.require(serverServiceKey<HarnessRegistry>("harnesses"));
        const preferenceFile = host.spaceStorage(request.space).path("harnesses/preferences.json");
        // Another user's private account harness, a shared account not open
        // to this caller or Space, and a shared harness outside this account's
        // limits do not exist for this caller.
        const allowedHarnesses = allowedHarnessesFor(request);
        const visible = (descriptor: { id: string } & HarnessAccessRule) =>
            harnessUsableByUser(descriptor, request.space.userId, allowedHarnesses, request.space.spaceId);
        const visibleId = (harnessId: string) => visible(registry.get(harnessId)?.descriptor ?? { id: harnessId });
        const providers = () => registry.providers().filter((provider) => visible(provider.descriptor));
        // A Relay with fewer than two members this caller may use has nothing
        // to rotate, so the harness list and the picker leave it out for them.
        // An exact `harnessId` read (a chat already pinned to it) still answers.
        let unlistedRelays: Promise<ReadonlySet<string>> | undefined;
        const unlisted = () => unlistedRelays ??= (async () => {
            const actor = { userId: request.space.userId, spaceId: request.space.spaceId, allowedHarnesses };
            const hidden = new Set<string>();
            await Promise.all(registry.providers().map(async (provider) => {
                const listed = provider.descriptor.relay && provider.relay?.listed;
                if (listed && !await listed(actor).catch(() => false)) hidden.add(provider.descriptor.id);
            }));
            return hidden;
        })();
        const listed = async <T>(rows: T[], idOf: (row: T) => string): Promise<T[]> => {
            const hidden = await unlisted();
            return hidden.size ? rows.filter((row) => !hidden.has(idOf(row))) : rows;
        };
        // Same account-owned filter as `/api/models`: a provider turned off in
        // Providers & Models is not offered by the picker (the draft/preview
        // catalog comes from this route), even before the physical
        // `opencode.json` mirror is restarted. Only OpenCode uses those ids.
        const openCodeVisibility = host.services.get(serverServiceKey<ProviderVisibility>("models.visibility"));
        const visibleSnapshots = (rows: HarnessSnapshot[]) => rows
            .filter((row) => visibleId(row.identity.id))
            .map((row) => {
                if (row.identity.id !== "opencode" || !openCodeVisibility || !row.catalog?.models)
                    return row;
                return {
                    ...row,
                    catalog: {
                        ...row.catalog,
                        models: openCodeVisibility.filter(row.catalog.models, { userId: request.space.userId }),
                    },
                };
            });
        if (request.path === "/api/harnesses/access" && request.method === "GET") {
            request.json(200, { manage: hasHarnessManagerAuthority(request), personal: hasPersonalHarnessAuthority(request) });
            return true;
        }
        if (request.path === "/api/harnesses/default" && (request.method === "GET" || request.method === "PUT")) {
            const defaults = personDefaults(host);
            if (request.method === "PUT") {
                const input = await request.body();
                const harnessId = input.harnessId;
                if (harnessId !== null && (typeof harnessId !== "string" || !/^[a-z][a-z0-9-]*$/.test(harnessId)))
                    throw harnessError("invalid-input", "Choose a harness or none");
                // Only a harness the person may use in this Space right now.
                if (harnessId !== null && !(await defaults.usable(request.space, harnessId)))
                    throw harnessError("not-found", "harness not found");
                await defaults.write(request.space, harnessId);
            }
            request.json(200, await defaults.read(request.space) satisfies PersonHarnessDefaultDto);
            return true;
        }
        if (request.path === "/api/harnesses/preferences" && (request.method === "GET" || request.method === "PUT")) {
            /** The list as it applies to this caller, defaults filled in. */
            const listState = (preferences: StoredHarnessPreferences, hidden: ReadonlySet<string>) => ({
                revision: preferences[LIST_KEY]?.listRevision ?? 0,
                harnesses: Object.fromEntries(providers()
                    .filter((provider) => !hidden.has(provider.descriptor.id))
                    .map(({ descriptor }) => [descriptor.id, {
                        enabled: preferences[descriptor.id]?.enabled ?? true,
                        priority: preferences[descriptor.id]?.priority ?? descriptor.priority,
                    }])),
            });
            if (request.method === "GET") {
                request.json(200, listState(await readPreferences(preferenceFile), await unlisted()));
                return true;
            }
            requireHarnessManagerAuthority(request);
            const input = await request.body();
            const expected = readExpectedRevision(input.expectedRevision);
            const hidden = await unlisted();
            const preferences = await updatePreferences(preferenceFile, (existing) => {
                const revision = existing[LIST_KEY]?.listRevision ?? 0;
                if (expected !== undefined && expected !== revision)
                    throw harnessError("conflict", "harness list changed elsewhere; refresh and retry");
                // Whatever this write does not name stays as stored: a harness
                // the caller cannot see (or a Relay their lists leave out), one
                // not registered right now, and every other field of a named one.
                const next: StoredHarnessPreferences = { ...existing, [LIST_KEY]: { listRevision: revision + 1 } };
                for (const { descriptor } of providers()) {
                    if (hidden.has(descriptor.id))
                        continue;
                    const value = (input.preferences as HarnessPreferences | undefined)?.[descriptor.id];
                    if (!value)
                        continue;
                    if (typeof value.enabled !== "boolean" || !Number.isInteger(value.priority) || Math.abs(value.priority!) > 10000)
                        throw harnessError("invalid-input", "Invalid harness preferences");
                    next[descriptor.id] = { ...existing[descriptor.id], enabled: value.enabled, priority: value.priority };
                }
                return next;
            });
            registry.invalidate({ spaceId: request.space.spaceId });
            const { [LIST_KEY]: _list, ...entries } = preferences;
            request.json(200, { ...entries, ...listState(preferences, hidden) });
            return true;
        }
        // Only a harness catalog read passes `catalog`: it answers for the
        // people room as for no project. Everything else refuses to name it.
        const contextForRequest = async (catalog = false) => {
            const projectId = request.url.searchParams.get("projectId");
            const named = projectId ? await scoped.projects.get(projectId) : (await scoped.projects.list())[0];
            if (projectId && (!named || (named.people && !catalog)))
                throw harnessError("not-found", "project not found");
            const project = named?.people ? undefined : named;
            return { space: request.space, spaceId: request.space.spaceId, projectId: project?.id ?? "__default__", cwd: project?.path ?? process.cwd(), remote: Boolean(project?.remote) };
        };
        if (request.path === "/api/harnesses/roster" && request.method === "GET") {
            const roster = await registry.roster(await contextForRequest(true));
            request.json(200, await listed(roster.filter((row) => visibleId(row.identity.id)), (row) => row.identity.id));
            return true;
        }
        if (request.path === "/api/harnesses/snapshots" && request.method === "GET") {
            const context = await contextForRequest(true);
            const requested = request.url.searchParams.get("harnessId") ?? undefined;
            let harnessId = requested;
            if (harnessId && !providers().some((provider) => provider.descriptor.id === harnessId))
                throw harnessError("not-found", "harness not found");
            const verify = request.url.searchParams.get("verify") === "1";
            // Verifying is a detail read that waits for the native answer.
            const detail = verify || request.url.searchParams.get("detail") === "1";
            const force = request.url.searchParams.get("force") === "1";
            if (!harnessId && request.url.searchParams.get("auto") === "1") {
                const summaries = visibleSnapshots(await registry.snapshots(context, { force }));
                harnessId = summaries
                    .filter(prospectiveCandidate)
                    .toSorted((left, right) => left.policy.priority - right.policy.priority || left.identity.id.localeCompare(right.identity.id))[0]
                    ?.identity.id;
                if (!harnessId) {
                    request.json(200, []);
                    return true;
                }
            }
            const rows = visibleSnapshots(await registry.snapshots(context, {
                ...(harnessId ? { harnessId } : {}),
                detail,
                force,
                ...(verify ? { verify } : {}),
            }));
            request.json(200, requested ? rows : await listed(rows, (row) => row.identity.id));
            return true;
        }
        if (request.path === "/api/harnesses" && request.method === "GET") {
            const context = await contextForRequest(true);
            const [probes, preferences] = await Promise.all([registry.probe(context), readPreferences(preferenceFile)]);
            request.json(200, (await listed(providers(), (provider) => provider.descriptor.id)).map((provider) => ({ ...provider.descriptor, enabled: preferences[provider.descriptor.id]?.enabled ?? true, priority: preferences[provider.descriptor.id]?.priority ?? provider.descriptor.priority, ...probes.find((p) => p.harnessId === provider.descriptor.id) })));
            return true;
        }
        if (request.path === "/api/harnesses/capabilities" && request.method === "GET") {
            const projectId = request.url.searchParams.get("projectId");
            const project = projectId ? await scoped.projects.get(projectId) : (await scoped.projects.list())[0];
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            const query = host.services.get(serverServiceKey<HarnessProvisioningQuery>("harness.provisioning"));
            if (!query) {
                request.json(200, []);
                return true;
            }
            const context = { space: request.space, spaceId: request.space.spaceId, projectId: project?.id ?? "__default__", cwd: project?.path ?? process.cwd(), remote: Boolean(project?.remote) };
            request.json(200, query.status(context));
            return true;
        }
        if (request.path === "/api/harnesses/prompt-prefix-diagnostics" && request.method === "GET") {
            const requestedProjectId = request.url.searchParams.get("projectId") ?? undefined;
            const sessionId = request.url.searchParams.get("sessionId") ?? undefined;
            const requestedHarnessId = request.url.searchParams.get("harnessId") ?? undefined;
            const session = sessionId ? await scoped.sessions.snapshot(sessionId) : undefined;
            if (requestedProjectId && session && session.projectId !== requestedProjectId)
                throw harnessError("invalid-input", "session does not belong to the requested project");
            const projectId = requestedProjectId ?? session?.projectId;
            const project = projectId ? await scoped.projects.get(projectId) : (await scoped.projects.list())[0];
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            if (session && project && session.projectId !== project.id)
                throw harnessError("not-found", "session project not found in this Space");
            const resolvedHarnessId = session?.resolvedHarnessId
                ?? (session?.harness?.mode === "pinned" ? session.harness.harnessId : undefined);
            if (requestedHarnessId && resolvedHarnessId && requestedHarnessId !== resolvedHarnessId)
                throw harnessError("invalid-input", "requested harness does not match the session runtime");
            const harnessId = requestedHarnessId ?? resolvedHarnessId;
            if (harnessId && !providers().some((provider) => provider.descriptor.id === harnessId))
                throw harnessError("not-found", "harness not found");
            const context: HarnessContext = {
                space: request.space,
                spaceId: request.space.spaceId,
                projectId: project?.id ?? "__default__",
                cwd: session?.worktreePath ?? project?.path ?? process.cwd(),
                remote: Boolean(project?.remote),
                ...(sessionId ? { sessionId } : {}),
            };
            const provisioning = host.services.get(
                serverServiceKey<HarnessProvisioningDiagnostics>("harness.provisioning"),
            );
            if (!provisioning?.desired)
                throw harnessError("unsupported", "prompt prefix diagnostics are unavailable");
            request.json(200, promptPrefixDiagnostics(await provisioning.desired(context), harnessId));
            return true;
        }
        const systemPrompt = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/system-prompt$/);
        if (systemPrompt && (request.method === "GET" || request.method === "PUT")) {
            const harnessId = systemPrompt[1]!;
            if (!providers().some((provider) => provider.descriptor.id === harnessId))
                throw harnessError("not-found", "harness not found");
            const state = (preferences: StoredHarnessPreferences) => ({
                systemPrompt: preferences[harnessId]?.systemPrompt ?? "",
                revision: preferences[harnessId]?.systemPromptRevision ?? 0,
            });
            if (request.method === "GET") {
                request.json(200, state(await readPreferences(preferenceFile)));
                return true;
            }
            requireHarnessManagerAuthority(request);
            const input = await request.body();
            const text = input.systemPrompt;
            if (typeof text !== "string" || text.length > MAX_HARNESS_SYSTEM_PROMPT || text.includes("\0"))
                throw harnessError("invalid-input", `System prompt must be text up to ${MAX_HARNESS_SYSTEM_PROMPT} characters`);
            const expected = readExpectedRevision(input.expectedRevision);
            const saved = state(await updatePreferences(preferenceFile, (preferences) => {
                const { systemPrompt: _systemPrompt, ...rest } = preferences[harnessId] ?? {};
                const revision = rest.systemPromptRevision ?? 0;
                if (expected !== undefined && expected !== revision)
                    throw harnessError("conflict", "harness system prompt changed; refresh and retry");
                return {
                    ...preferences,
                    [harnessId]: { ...rest, ...(text.trim() ? { systemPrompt: text } : {}), systemPromptRevision: revision + 1 },
                };
            }));
            registry.invalidate({ spaceId: request.space.spaceId, harnessId });
            const provisioning = host.services.get(
                serverServiceKey<HarnessProvisioningDiagnostics>("harness.provisioning"),
            );
            if (provisioning?.reconcileSpace) {
                try {
                    await provisioning.reconcileSpace({ spaceId: request.space.spaceId });
                }
                catch (error) {
                    console.warn("[polyth] harness system prompt live reconcile failed", error);
                }
            }
            request.json(200, saved);
            return true;
        }
        const appearance = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/appearance$/);
        if (appearance && request.method === "PUT") {
            requireHarnessManagerAuthority(request);
            const harnessId = appearance[1]!;
            if (!providers().some((provider) => provider.descriptor.id === harnessId))
                throw harnessError("not-found", "harness not found");
            const next = readHarnessAppearance(await request.body());
            await updatePreferences(preferenceFile, (preferences) => {
                const { title: _title, color: _color, ...rest } = preferences[harnessId] ?? {};
                return withPreference(preferences, harnessId, { ...rest, ...next });
            });
            // Presentation only: snapshots take it on read, no re-probe.
            request.json(200, next);
            return true;
        }
        // New conversations on this harness run as private sessions: Polyth
        // keeps them, the harness saves nothing to its own history. Sessions
        // that already exist keep how they started.
        // Remove the harness copies this Space's history policy allows now,
        // instead of at the next scheduled sweep. Reports what it did.
        if (request.path === "/api/harnesses/native-history/sweep" && request.method === "POST") {
            requireHarnessManagerAuthority(request);
            if (!options.nativeHistory)
                throw harnessError("unsupported", "Conversation history cleanup is unavailable");
            request.json(200, await options.nativeHistory.sweep([request.space.spaceId]));
            return true;
        }
        const privateSessions = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/private-sessions$/);
        if (privateSessions && request.method === "PUT") {
            requireHarnessManagerAuthority(request);
            const harnessId = privateSessions[1]!;
            const provider = providers().find((candidate) => candidate.descriptor.id === harnessId);
            if (!provider)
                throw harnessError("not-found", "harness not found");
            if (provider.descriptor.privateSessions !== true)
                throw harnessError("unsupported", `${provider.descriptor.name} can't run private sessions`);
            const input = await request.body();
            if (typeof input.enabled !== "boolean")
                throw harnessError("invalid-input", "Private sessions must be on or off");
            const enabled = input.enabled;
            await updatePreferences(preferenceFile, (preferences) => {
                const { privateSessions: _privateSessions, ...rest } = preferences[harnessId] ?? {};
                return withPreference(preferences, harnessId, enabled ? { ...rest, privateSessions: true } : rest);
            });
            // Read when a conversation starts and overlaid on snapshots: no re-probe.
            request.json(200, { enabled: input.enabled });
            return true;
        }
        if (request.path === "/api/harnesses/updates" && request.method === "GET") {
            const context = await contextForRequest();
            const harnessId = request.url.searchParams.get("harnessId") ?? undefined;
            const targets = providers().filter((provider) => !harnessId || provider.descriptor.id === harnessId);
            if (harnessId && !targets.length)
                throw harnessError("not-found", "harness not found");
            const force = request.url.searchParams.get("force") === "1";
            const owner = hasInstanceOwnerAuthority(request);
            const snapshots = await registry.snapshots(context, harnessId ? { harnessId } : {});
            // Automatic updates concern this machine's CLI; the workstation
            // edition runs no updater at all.
            const auto = autoUpdates && !context.remote && !workstationEdition() ? autoUpdates : undefined;
            request.json(200, await Promise.all(targets.map(async (provider): Promise<HarnessUpdateStatus> => {
                const { descriptor } = provider;
                try {
                    const status = await withExternalCopy(await harnessUpdateStatus({
                        descriptor,
                        snapshot: snapshots.find((row) => row.identity.id === descriptor.id),
                        remote: context.remote,
                        owner,
                        checker: updateChecker,
                        force,
                    }), descriptor);
                    return auto ? { ...status, autoUpdate: await auto.state(provider, owner) } : status;
                }
                catch {
                    return { harnessId: descriptor.id, available: false, reason: "unavailable", canUpdate: false };
                }
            })));
            return true;
        }
        // A host install runs as the connection's SSH identity: only for a
        // person allowed to use that connection (Spaces §14.6), like a chat.
        /** For setup, a remote project whose connection runs this harness on
         *  this machine is a local one: that is where the CLI is installed
         *  and signed in (`SshConnectionDto.harnessPlacement`). */
        const setupProject = <P extends Pick<Project, "remote">>(descriptor: HarnessDescriptor, project: P | undefined): P | undefined => {
            if (project?.remote?.kind !== "ssh" || descriptor.remoteHost?.localPlacement !== true) return project;
            const ssh = host.services.get(serverServiceKey<{ get?(id: string): { harnessPlacement?: Record<string, string> } | undefined }>("ssh"));
            return ssh?.get?.(project.remote.connectionId)?.harnessPlacement?.[descriptor.id] === "local"
                ? { ...project, remote: undefined }
                : project;
        };
        const sshUsable = (connectionId: string): boolean => {
            const ssh = host.services.get(serverServiceKey<{ usable?(id: string, principal: unknown): boolean }>("ssh"));
            return !ssh?.usable || ssh.usable(connectionId, {
                kind: "person", userId: request.space.userId, spaceId: request.space.spaceId, instanceOwner: hasInstanceOwnerAuthority(request),
            });
        };
        // Background installs: the server runs the harness's own installer
        // for this machine (or the project's SSH host) without a terminal.
        // Installs are machine-wide, so local ones are listed for every
        // harness manager; a host's only for projects on that host.
        if (request.path === "/api/harnesses/installs" && request.method === "GET") {
            if (request.space.deployment === "multi-tenant-sandboxed" || !hasHarnessManagerAuthority(request)) {
                request.json(200, []);
                return true;
            }
            const projectId = request.url.searchParams.get("projectId");
            const project = projectId ? await scoped.projects.get(projectId) : undefined;
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            // At most one per harness: the install for where this project
            // would set it up.
            if (project?.remote?.kind === "ssh" && !sshUsable(project.remote.connectionId)) {
                request.json(200, providers().flatMap((provider) => {
                    const key = installKey(provider.descriptor, setupProject(provider.descriptor, project));
                    const job = key.startsWith("local:") ? installs.get(key) : undefined;
                    return job ? [job] : [];
                }));
                return true;
            }
            request.json(200, providers().flatMap((provider) => {
                const job = installs.get(installKey(provider.descriptor, setupProject(provider.descriptor, project)));
                return job ? [job] : [];
            }));
            return true;
        }
        const install = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/install$/);
        if (install && (request.method === "GET" || request.method === "POST" || request.method === "DELETE")) {
            const provider = registry.get(install[1]!);
            if (!provider || !visible(provider.descriptor))
                throw harnessError("not-found", "harness not found");
            const descriptor = provider.descriptor;
            // The workstation edition starts no installer: no Node.js download
            // from nodejs.org and no npm tarball. The preview (GET) still names
            // the exact command so a person can run it themselves.
            if (request.method === "POST" && workstationEdition())
                throw editionUnavailable(`${descriptor.name} installation`);
            const input = request.method === "POST" ? await request.body() : {};
            const projectId = request.method === "POST" ? input.projectId : request.url.searchParams.get("projectId");
            const project = setupProject(descriptor, typeof projectId === "string" && projectId ? await scoped.projects.get(projectId) : undefined);
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            requireSetupAuthority(request, descriptor, "install");
            const target = setupTarget(descriptor, project);
            if (target === "remote" && project?.remote?.kind === "ssh" && !sshUsable(project.remote.connectionId))
                throw harnessError("not-found", "unknown SSH connection");
            const chosen = setupCommand(descriptor, "install", target);
            if (!chosen)
                throw harnessError("unsupported", `${descriptor.name} has no automatic installer for ${target === "remote" ? "this SSH host" : "this machine"}; follow its setup guide`);
            const remote = target === "remote" && project?.remote?.kind === "ssh"
                ? { connectionId: project.remote.connectionId, host: await resolveRemoteHarnessHost(host, { remote: true, projectId: project.id, spaceId: request.space.spaceId, space: request.space }) }
                : undefined;
            if (target === "remote" && !remote?.host)
                throw harnessError("unsupported", "This project's host cannot install harnesses");
            const key = installKey(descriptor, project);
            const preview = {
                harnessId: descriptor.id,
                harnessName: descriptor.name,
                target,
                machine: remote ? { kind: "remote" as const, label: remote.host!.label } : { kind: "local" as const, os: installMachineOs() },
                command: chosen.command,
                sources: installSources(chosen.command),
                browserOnMachine: !remote && browserOnServer(request),
                ...(descriptor.setupUrl ? { setupUrl: descriptor.setupUrl } : {}),
                ...(workstationEdition() ? { manualOnly: true as const } : {}),
            };
            if (request.method === "GET") {
                request.json(200, { preview, job: installs.get(key) ?? null });
                return true;
            }
            if (request.method === "DELETE") {
                request.json(200, await installs.cancel(key) ?? null);
                return true;
            }
            const harnessId = descriptor.id;
            // A local install is checked where it landed (this machine),
            // whatever project is open; a host install in that project.
            const context: HarnessContext = remote && project
                ? { space: request.space, spaceId: request.space.spaceId, projectId: project.id, cwd: project.path, remote: true }
                : { space: request.space, spaceId: request.space.spaceId, projectId: "__default__", cwd: homedir(), remote: false };
            // A reinstall over a CLI that chats still run is the same file swap.
            if (!remote) await freeHarnessExecutable(host, descriptor);
            const launch: InstallLauncher = remote ? remoteInstallLauncher(remote.host!, REMOTE_SETUP_PATH) : localLauncher;
            request.json(200, installs.start({
                key,
                queueKey: remote ? `ssh:${remote.connectionId}` : "local",
                preview,
                launch,
                async verify() {
                    // The CLI is new: every cached answer about it is stale.
                    registry.invalidate({ harnessId });
                    if (remote?.host) forgetRemoteHarnessProbes(remote.host.label);
                    host.services.get(serverServiceKey<{ invalidateModels(): void }>("runtime.catalog"))?.invalidateModels();
                    if (descriptor.releaseSource)
                        updateChecker.forget(descriptor.releaseSource);
                    const [snapshot] = await registry.snapshots(context, { harnessId, force: true });
                    return {
                        installed: snapshot?.availability.installed === true,
                        ...(snapshot?.identity.version ? { version: snapshot.identity.version } : {}),
                        state: snapshot?.availability.state ?? "unknown",
                    };
                },
            }));
            return true;
        }
        const setup = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/setup-terminal$/);
        if (setup && (request.method === "GET" || request.method === "POST")) {
            const provider = registry.get(setup[1]!);
            if (!provider || !visible(provider.descriptor))
                throw harnessError("not-found", "harness not found");
            const input = request.method === "POST" ? await request.body() : {};
            const action = readSetupAction(request.method === "POST" ? input.action : request.url.searchParams.get("action"));
            const projectId = request.method === "POST" ? input.projectId : request.url.searchParams.get("projectId");
            const project = setupProject(provider.descriptor, typeof projectId === "string" && projectId ? await scoped.projects.get(projectId) : undefined);
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            requireSetupAuthority(request, provider.descriptor, action);
            // A sign-in terminal stays; an install terminal would run the same
            // download this edition refuses, so only its preview is offered.
            if (action === "install" && workstationEdition())
                throw editionUnavailable(`${provider.descriptor.name} installation in a terminal`);
            if (request.method === "GET") {
                request.json(200, await previewSetupTerminal({ descriptor: provider.descriptor, action, project, localBrowser: browserOnServer(request) }));
                return true;
            }
            // The terminal lives in a project's Terminal view (and its Space).
            if (!project)
                throw harnessError("invalid-input", "Open a project first: the terminal opens in its Terminal view");
            const result = await openSetupTerminal({
                descriptor: provider.descriptor,
                action,
                project,
                localBrowser: browserOnServer(request),
                terminals: host.services.get(serverServiceKey<HarnessSetupTerminals>("terminal")),
            });
            request.json(200, result);
            return true;
        }
        // Update automatically: machine-wide, so only the instance owner
        // switches it, for a CLI on this machine that has an updater.
        const autoUpdate = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/auto-update$/);
        if (autoUpdate && request.method === "PUT") {
            const provider = registry.get(autoUpdate[1]!);
            if (!provider || !visible(provider.descriptor))
                throw harnessError("not-found", "harness not found");
            requireInstanceOwnerAuthority(request, "automatic harness updates require the instance owner");
            if (workstationEdition())
                throw editionUnavailable(`Updating ${provider.descriptor.name}`);
            if (!autoUpdates)
                throw harnessError("unsupported", "automatic updates are unavailable");
            const input = await request.body();
            if (typeof input.enabled !== "boolean")
                throw harnessError("invalid-input", "enabled must be true or false");
            await autoUpdates.set(provider, input.enabled);
            request.json(200, await autoUpdates.state(provider, true));
            return true;
        }
        const maintenance = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/(restart|update|refresh-models)$/);
        if (maintenance && request.method === "POST") {
            const provider = registry.get(maintenance[1]!);
            if (!provider || !visible(provider.descriptor))
                throw harnessError("not-found", "harness not found");
            const harnessId = provider.descriptor.id;
            // Registry snapshots and the server model catalog both hold model
            // lists; drop them together so pickers cannot re-read a stale half.
            const invalidateModels = () => {
                registry.invalidate({ harnessId });
                host.services.get(serverServiceKey<{ invalidateModels(): void }>("runtime.catalog"))?.invalidateModels();
            };
            if (maintenance[2] === "refresh-models") {
                const context = await contextForRequest();
                invalidateModels();
                // A forced probe also drops adapter-owned discovery caches.
                const [snapshot] = await registry.snapshots(context, { harnessId, detail: true, force: true });
                // Fence a catalog load that raced the probe and read the old cache.
                host.services.get(serverServiceKey<{ invalidateModels(): void }>("runtime.catalog"))?.invalidateModels();
                request.json(200, snapshot ?? null);
                return true;
            }
            requireInstanceOwnerAuthority(request, "harness maintenance requires the instance owner");
            if (maintenance[2] === "restart") {
                const restart = host.services.get(serverServiceKey<HarnessRuntimeRestart>("harness.runtime.restart"));
                if (!restart)
                    throw harnessError("unsupported", "runtime restart is unavailable");
                const result = await restart(request.space, harnessId);
                invalidateModels();
                request.json(200, result);
                return true;
            }
            if (maintenance[2] === "update" && workstationEdition())
                throw editionUnavailable(`Updating ${provider.descriptor.name}`);
            if (!provider.descriptor.updateCommand?.length)
                throw harnessError("unsupported", "this harness has no update command");
            const update = async () => {
                await freeHarnessExecutable(host, provider.descriptor);
                return updateHarnessCli(host, provider, updateChecker, undefined, localLauncher);
            };
            // One update of a CLI at a time, whether Settings or the automatic
            // updater started it.
            request.json(200, autoUpdates ? await autoUpdates.exclusive(provider.descriptor, update) : await update());
            return true;
        }
        // Plugin scopes are written to disk, so the plugin routes never guess a
        // project: no first-project fallback and never the server's own cwd.
        const pluginContext = async () => {
            const projectId = request.url.searchParams.get("projectId");
            const project = projectId ? await scoped.projects.get(projectId) : undefined;
            if (projectId && !project)
                throw harnessError("not-found", "project not found");
            const base = { space: request.space, spaceId: request.space.spaceId };
            if (!project)
                return { ...base, projectId: "__default__", cwd: homedir(), remote: false };
            return {
                ...base,
                projectId: project.id,
                cwd: project.path,
                remote: Boolean(project.remote),
                project: { id: project.id, name: project.name || project.id, path: project.path },
            };
        };
        if (await nativePlugins(request, { registry, context: pluginContext }))
            return true;
        const skills = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/skills$/);
        if (skills && (request.method === "GET" || request.method === "PUT")) {
            const provider = providers().find((candidate) => candidate.descriptor.id === skills[1]);
            if (!provider)
                throw harnessError("not-found", "harness not found");
            if (!provider.skills)
                throw harnessError("unsupported", "this harness has no native skills Polyth can read");
            // Native skills live in the host's own folders, never a tenant's.
            if (request.space.deployment === "multi-tenant-sandboxed")
                throw harnessError("forbidden", "native harness skills are unavailable in a sandboxed deployment");
            const { space, spaceId, projectId, cwd, remote } = await pluginContext();
            const context = { space, spaceId, projectId, cwd, remote };
            if (request.method === "GET") {
                request.json(200, await provider.skills.list(context));
                return true;
            }
            requireInstanceOwnerAuthority(request, "changing which native skills harnesses inherit requires the instance owner");
            request.json(200, await provider.skills.update(context, readNativeSkillPatch(await request.body())));
            registry.invalidate({ harnessId: provider.descriptor.id });
            return true;
        }
        const controlSet = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/controls$/);
        const control = request.path.match(/^\/api\/harnesses\/([a-z][a-z0-9-]*)\/controls\/([^/]+)$/);
        if ((controlSet && (request.method === "GET" || request.method === "PUT")) || (control && request.method === "POST")) {
            if (request.method !== "GET")
                requireHarnessManagerAuthority(request);
            const harnessId = (controlSet ?? control)![1]!;
            const provider = providers().find((candidate) => candidate.descriptor.id === harnessId);
            if (!provider)
                throw harnessError("not-found", "harness not found");
            if (request.method !== "GET" && !provider.applyControl)
                throw harnessError("unsupported", "this harness has no editable generic controls");
            const context = await contextForRequest();
            const revisionFile = host.spaceStorage(request.space).path("harnesses/control-revisions.json");
            const revisionKey = (group: ControlGroup) => group === "project" ? `${harnessId}:${context.projectId}` : harnessId;
            const snapshot = async (force = false) => (await registry.snapshots(context, { harnessId, detail: true, ...(force ? { force } : {}) }))[0];
            const declared = async (force = false): Promise<HarnessControlDescriptor[]> => {
                const configuration = (await snapshot(force))?.configuration;
                // An unreadable harness is not an empty one: a client merging
                // against "no values" would drop what it holds.
                if (!configuration)
                    throw harnessError("runtime-unavailable", "harness settings are unavailable right now");
                return configuration.controls;
            };
            // One compare-and-apply (or read) at a time per revision, so a
            // revision always describes the values returned with it.
            const exclusive = <T>(group: ControlGroup, task: () => Promise<T>) =>
                serialize(`${revisionFile}#${revisionKey(group)}`, task);
            // A harness-wide value is cached under every project that read it.
            const invalidate = () => registry.invalidate({ spaceId: context.spaceId, harnessId });
            const apply = async (controlId: string, value: JsonValue) => {
                try {
                    await provider.applyControl!(context, controlId, value);
                }
                catch (error) {
                    throw controlRefusal(error);
                }
            };
            if (controlSet) {
                const group: ControlGroup = request.url.searchParams.get("scope") === "project" ? "project" : "harness";
                const values = (controls: HarnessControlDescriptor[]) => Object.fromEntries(controls
                    .filter((item) => controlGroup(item) === group && isValueControl(item) && item.value !== undefined)
                    .map((item) => [item.id, item.value!]));
                if (request.method === "GET") {
                    request.json(200, await exclusive(group, async () => ({
                        values: values(await declared()),
                        revision: (await readControlRevisions(revisionFile))[revisionKey(group)] ?? 0,
                    })));
                    return true;
                }
                const input = await request.body();
                const expected = readExpectedRevision(input.expectedRevision);
                const wanted = input.values;
                if (!wanted || typeof wanted !== "object" || Array.isArray(wanted))
                    throw harnessError("invalid-input", "values must map control ids to their values");
                request.json(200, await exclusive(group, async () => {
                    let revision = (await readControlRevisions(revisionFile))[revisionKey(group)] ?? 0;
                    if (expected !== undefined && expected !== revision)
                        throw harnessError("conflict", "harness settings changed elsewhere; refresh and retry");
                    const controls = await declared();
                    // Check every change before applying the first.
                    const changes = Object.entries(wanted as Record<string, JsonValue>).filter(([id, value]) => {
                        const item = controls.find((candidate) => candidate.id === id && controlGroup(candidate) === group);
                        // A control the harness no longer declares here is
                        // dropped, so a client still holding it can save.
                        if (!item || JSON.stringify(item.value) === JSON.stringify(value))
                            return false;
                        if (!isValueControl(item) || item.available === false)
                            throw harnessError("invalid-input", item.unavailableReason ?? "harness control is read-only");
                        return true;
                    });
                    if (!changes.length)
                        return { values: values(controls), revision };
                    // The revision reaches disk first: a crash in between costs
                    // a spare conflict, never a stale writer passing.
                    revision = await bumpControlRevision(revisionFile, revisionKey(group));
                    try {
                        for (const [id, value] of changes)
                            await apply(id, value);
                    }
                    finally {
                        invalidate();
                    }
                    return { values: values(await declared(true)), revision };
                }));
                return true;
            }
            const descriptor = (await snapshot())?.configuration?.controls.find((candidate) => candidate.id === decodeURIComponent(control![2]!));
            if (!descriptor)
                throw harnessError("not-found", "harness control not found");
            if (descriptor.applySemantics === "read-only" || descriptor.available === false)
                throw harnessError("conflict", descriptor.unavailableReason ?? "harness control is read-only");
            const input = await request.body();
            const expected = readExpectedRevision(input.expectedRevision);
            const group = controlGroup(descriptor);
            request.json(200, await exclusive(group, async () => {
                const current = (await readControlRevisions(revisionFile))[revisionKey(group)] ?? 0;
                if (expected !== undefined && expected !== current)
                    throw harnessError("conflict", "harness settings changed elsewhere; refresh and retry");
                const revision = await bumpControlRevision(revisionFile, revisionKey(group));
                try {
                    await apply(descriptor.id, input.value as JsonValue);
                }
                finally {
                    invalidate();
                }
                return { ...await snapshot(true), revision };
            }));
            return true;
        }
        if (request.path === "/api/harnesses/sessions" && request.method === "POST") {
            const input = await request.body();
            const project = typeof input.projectId === "string" ? await scoped.projects.get(input.projectId) : undefined;
            if (!project)
                throw harnessError("not-found", "project not found");
            const ref = await scoped.sessions.create({ projectId: project.id, harness: readHarnessSelection(input.selection) });
            request.json(200, await scoped.sessions.snapshot(ref.id));
            return true;
        }
        const featuresMatch = request.path.match(/^\/api\/harnesses\/sessions\/([^/]+)\/features$/);
        if (featuresMatch && request.method === "GET") {
            const features = scoped.sessions.runtimeFeatures;
            if (!features)
                throw harnessError("unsupported", "runtime features are unavailable");
            request.json(200, await features(featuresMatch[1]!));
            return true;
        }
        const memoryMatch = request.path.match(/^\/api\/harnesses\/sessions\/([^/]+)\/(context-breakdown|memory-shortened)$/);
        if (memoryMatch && request.method === "GET") {
            const read = memoryMatch[2] === "context-breakdown" ? scoped.sessions.contextBreakdown : scoped.sessions.memoryShortened;
            if (!read)
                throw harnessError("unsupported", "context details are unavailable");
            request.json(200, await read(memoryMatch[1]!));
            return true;
        }
        const match = request.path.match(/^\/api\/harnesses\/sessions\/([^/]+)$/);
        if (match && request.method === "POST") {
            const input = await request.body();
            if (!scoped.sessions.switchHarness)
                throw harnessError("unsupported", "harness switching is unavailable");
            if (input.timing !== undefined && input.timing !== "after-turn" && input.timing !== "stop-now")
                throw harnessError("invalid-input", "invalid switch timing");
            request.json(200, await scoped.sessions.switchHarness(match[1]!, readHarnessSelection(input.selection), input.timing as "after-turn" | "stop-now" | undefined));
            return true;
        }
        const cancel = request.path.match(/^\/api\/harnesses\/sessions\/([^/]+)\/cancel$/);
        if (cancel && request.method === "POST") {
            if (!scoped.sessions.cancelHarnessSwitch)
                throw harnessError("unsupported", "harness switch cancellation is unavailable");
            request.json(200, await scoped.sessions.cancelHarnessSwitch(cancel[1]!));
            return true;
        }
        const restart = request.path.match(/^\/api\/harnesses\/sessions\/([^/]+)\/restart$/);
        if (restart && request.method === "POST") {
            if (!scoped.sessions.restartRuntime)
                throw harnessError("unsupported", "runtime restart is unavailable");
            request.json(200, await scoped.sessions.restartRuntime(restart[1]!));
            return true;
        }
        return false;
    };
}

function harnessSystemPromptContribution(
    host: ServerPackageHost,
    registry: HarnessRegistry,
): ContextualCapabilityContribution {
    return {
        descriptor: {
            id: "harness-runtime.system-prompts",
            kind: "instruction",
            owner: "harness-runtime",
            scope: "deployment",
            revision: "1",
            title: "Harness system prompts",
            text: "",
        },
        resolveCapabilities(context: HarnessContext): readonly AgentCapabilityDescriptor[] {
            if (!context.space)
                return [];
            const preferences = readPreferencesSync(host.spaceStorage(context.space).path("harnesses/preferences.json"));
            return registry.providers().flatMap((provider) => {
                const text = preferences[provider.descriptor.id]?.systemPrompt;
                if (typeof text !== "string" || !text.trim() || text.length > MAX_HARNESS_SYSTEM_PROMPT)
                    return [];
                return [{
                    id: `harness-runtime.system-prompt.${provider.descriptor.id}`,
                    kind: "instruction",
                    owner: "harness-runtime",
                    scope: "space",
                    spaceId: context.spaceId,
                    revision: "1",
                    title: `${provider.descriptor.name} system prompt`,
                    text,
                    targetHarnessId: provider.descriptor.id,
                } as HarnessSystemPromptDescriptor];
            });
        },
    };
}

/** How often idle native transcripts are checked against each Space's history policy. */
const NATIVE_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
/** Files of deleted chats are looked for this long after boot. */
const NATIVE_DROP_DELAY_MS = 20 * 1000;
/** The one-time backfill of older chats starts this long after boot and
 *  pauses this long between sessions. */
const NATIVE_BACKFILL_DELAY_MS = 10 * 60 * 1000;
const NATIVE_BACKFILL_PAUSE_MS = 250;

/** Spaces that hold recorded skeletons, kept beside the package's data so a
 *  sweep after a restart still finds them. Ids only, no tenant content. */
function knownSpaceIds(file: () => string) {
    let ids: Set<string> | undefined;
    const load = (): Set<string> => {
        if (ids) return ids;
        let saved: unknown = [];
        try { saved = JSON.parse(readFileSync(file(), "utf8")); } catch { /* none yet */ }
        ids = new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : []);
        return ids;
    };
    return {
        list: (): string[] => [...load()],
        add(spaceId: string) {
            const known = load();
            if (known.has(spaceId)) return;
            known.add(spaceId);
            void writeFile(file(), JSON.stringify([...known])).catch((error: unknown) => console.warn("[polyth] could not save native skeleton Spaces", error));
        },
    };
}

export default function registerPackage(host: ServerPackageHost) {
    let promptContribution: Disposable | undefined;
    const installs = createHarnessInstallJobs();
    const installContainment = createInstallContainment(() => join(packageDataDir(host), "install-executions"));
    const defaults = personDefaults(host);
    const updateChecker = createHarnessUpdateChecker();
    // The automatic updater falls back to a harness installer the same way
    // Settings does, contained like a background install.
    const autoUpdates = harnessAutoUpdater(host, updateChecker,
        localInstallLauncher({ env: () => localSetupEnv(), containment: installContainment }));
    // Answers only while the package is enabled: a disabled package's saved
    // defaults pin nothing.
    let active = false;
    host.services.provide(serverServiceKey<HarnessPersonDefaults>(HARNESS_PERSON_DEFAULTS_SERVICE), {
        usableDefault: async (ctx) => active ? defaults.usableDefault(ctx) : undefined,
    });
    // Native transcript skeletons, recorded beside the harness's own files
    // after every turn (docs/architecture/multi-harness.md#native-transcript-skeletons).
    // Resolved on first use: registration touches no storage.
    const skeletonSpaces = knownSpaceIds(() => join(packageDataDir(host), "native-skeleton-spaces.json"));
    // A pool without the check counts as busy, so nothing is removed.
    const isLive = (sessionId: string) => host.runtimes.hasSessionRuntime?.(sessionId) ?? true;
    const wasDeleted = async (sessionId: string) => await host.store.sessionDeleted?.(sessionId) === true
        && await host.store.projection(sessionId) === undefined;
    const privateHistory = createPrivateHistory({
        storageDir: (spaceId) => join(host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(host.pluginId), "native-private"),
        spaceIds: async () => skeletonSpaces.list(),
        noteSpace: (spaceId) => skeletonSpaces.add(spaceId),
        provider: (harnessId) => host.services.get(serverServiceKey<HarnessRegistry>("harnesses"))?.get(harnessId),
        isLive,
        wasDeleted,
    });
    const skeletons = createNativeSkeletonRecorder({
        projection: (sessionId) => host.store.projection(sessionId),
        events: async (sessionId, types, afterSeq, limit) => host.store.eventsOfTypes
            ? host.store.eventsOfTypes(sessionId, types, afterSeq, Number.MAX_SAFE_INTEGER, limit)
            : (await host.store.events(sessionId, afterSeq)).filter((event) => types.includes(event.type)).slice(0, limit),
        eventsAfter: async (sessionId, afterSeq, limit) => (await host.store.events(sessionId, afterSeq, { direction: "forward", limit })).slice(0, limit),
        transcriptPath: async (harnessId, nativeSessionId, projection) => projection.privateSession
            ? privateHistory.file(projection, harnessId, nativeSessionId)
            : host.services.get(serverServiceKey<HarnessRegistry>("harnesses"))?.get(harnessId)?.nativeTranscriptPath?.(nativeSessionId),
        privatePath: (projection, harnessId, nativeSessionId) => privateHistory.path(projection, harnessId, nativeSessionId),
        bookkeepingLine: (harnessId, line) =>
            host.services.get(serverServiceKey<HarnessRegistry>("harnesses"))?.get(harnessId)?.nativeTranscriptBookkeeping?.(line) === true,
        storageDir: (spaceId) => join(host.spaceStorage(host.systemSpaceContext(spaceId)).packageDir(host.pluginId), "native-skeletons"),
        isLive,
        // Only Polyth's own chats: an imported session is the person's own
        // terminal history, and it is never removed.
        ownsNative: async (projection) => {
            if (projection.historyImport || !host.store.eventsOfTypes) return false;
            return (await host.store.eventsOfTypes(projection.id, ["session/imported"], 0, Number.MAX_SAFE_INTEGER, 1)).length === 0;
        },
        openFiles: openFilePaths,
        spaceIds: async () => skeletonSpaces.list(),
        wasDeleted,
        allProjections: () => host.store.projections(),
        noteSpace: (spaceId) => skeletonSpaces.add(spaceId),
        policy: (spaceId) => readNativeHistoryPolicy(host.spaceStorage(host.systemSpaceContext(spaceId)).path("harnesses/history.json")),
    });
    // Deleting a chat drops its skeletons and its private conversation even
    // while the package is off.
    host.services.provide(SERVER_NATIVE_SKELETONS, {
        forget: async (session) => {
            await skeletons.forget(session);
            await privateHistory.forget(session);
        },
    });
    let turnStops: Disposable | undefined;
    let sweepTimer: ReturnType<typeof setInterval> | undefined;
    let backfillTimer: ReturnType<typeof setTimeout> | undefined;
    let dropTimer: ReturnType<typeof setTimeout> | undefined;
    const dropDeleted = () => void Promise.all([skeletons.dropDeleted(), privateHistory.dropDeleted()]).then((reports) => {
        const removed = reports.reduce((sum, report) => sum + report.removed, 0);
        const failed = reports.reduce((sum, report) => sum + report.failed, 0);
        if (removed > 0 || failed > 0) console.info(`[polyth] native files of deleted chats: ${removed} removed, ${failed} failed`);
    }).catch((error: unknown) => console.warn("[polyth] native skeleton cleanup failed", error));
    return {
        routes: harnessRoutes(host, installs, { installContainment, updateChecker, autoUpdates, nativeHistory: skeletons }),
        remoteAccess: HARNESS_REMOTE_ACCESS,
        settings: settingsPage,
        onEnable() {
            active = true;
            // The workstation edition runs no updater, so it schedules none.
            if (!workstationEdition()) autoUpdates.start();
            // An installer a crashed Polyth left running is released, never adopted.
            void installContainment.recover().catch((error: unknown) => console.warn("[polyth] harness install recovery failed", error));
            turnStops ??= host.services.get(SERVER_TURN_STOPPED_BUS)?.subscribe(({ sessionId }) => { void skeletons.capture(sessionId); });
            // A transcript a sweep removed comes back before a runtime resumes
            // it, and the runtime may continue it only when it checks out.
            const nativeRegistry = host.services.require(serverServiceKey<ReturnType<typeof createHarnessRegistry>>("harnesses"));
            nativeRegistry.configurePrivateHistory((context, harnessId) => privateHistory.open(context.space!.spaceId, context.sessionId!, harnessId));
            nativeRegistry.configureNativeResume(async (projection, harnessId, unwritten) => {
                    // A new chat whose row is not written yet gets what its row will get.
                    if (unwritten) return skeletons.recordsNewChats() ? { verified: true } : undefined;
                    if (projection.backendSessionId) await skeletons.restore(projection.id);
                    const verdict = await skeletons.continuity(projection.id, harnessId);
                    const native = projection.backendSessionId;
                    if (verdict.verified) {
                        return {
                            verified: true,
                            ...(native && projection.privateSession ? {
                                endProof: async () => {
                                    await skeletons.endProof(projection.id, harnessId, native);
                                    console.warn(`[polyth] ${harnessId} did not resume the saved file of private chat ${projection.id}; it goes on from Polyth's history`);
                                },
                            } : {}),
                        };
                    }
                    if (!native) return undefined;
                    if (verdict.reason !== "disabled" && verdict.reason !== "binding-generation-only") {
                        console.info(`[polyth] native session of ${projection.id} starts over in a new process: ${verdict.reason}${verdict.detail ? ` (${verdict.detail})` : ""}`);
                    }
                    return { verified: false, nativeSessionId: native };
                });
            // What a deletion left when the server stopped between its two steps.
            dropTimer ??= setTimeout(() => {
                dropDeleted();
                // What a process that crashed left in the harness's own folder.
                void privateHistory.settle().catch((error: unknown) =>
                    console.warn("[polyth] private chat files were not taken in", (error as { code?: unknown }).code ?? ""));
            }, NATIVE_DROP_DELAY_MS);
            dropTimer.unref?.();
            sweepTimer ??= setInterval(() => {
                dropDeleted();
                void skeletons.sweep().catch((error: unknown) => console.warn("[polyth] native transcript sweep failed", error));
            }, NATIVE_SWEEP_INTERVAL_MS);
            sweepTimer.unref?.();
            // Chats from before recording get their skeletons once, slowly,
            // well after boot; a marker keeps it from running again.
            if (!backfillTimer) {
                backfillTimer = setTimeout(() => {
                    // Resolved here, not at enable: enabling touches no storage.
                    const backfillMarker = join(packageDataDir(host), "native-skeleton-backfill.json");
                    if (existsSync(backfillMarker)) return;
                    void skeletons.backfill({ pauseMs: NATIVE_BACKFILL_PAUSE_MS, shouldStop: () => !active })
                        .then(async (report) => {
                            if (!active) return;
                            await writeFile(backfillMarker, JSON.stringify({ ...report, finishedAt: Date.now() }));
                            console.info(`[polyth] native skeleton backfill: ${report.recorded} recorded, ${report.skipped} skipped`);
                        })
                        .catch((error: unknown) => console.warn("[polyth] native skeleton backfill failed", error));
                }, NATIVE_BACKFILL_DELAY_MS);
                backfillTimer.unref?.();
            }
            if (promptContribution) return;
            const registry = host.services.require(serverServiceKey<ReturnType<typeof createHarnessRegistry>>("harnesses"));
            registry.configurePolicy(async (context) => context.space
                ? readPreferences(host.spaceStorage(context.space).path("harnesses/preferences.json"))
                : {});
            const capabilities = host.services.require(serverServiceKey<AgentCapabilityContributionRegistry>("harness.capabilities"));
            promptContribution = capabilities.register("harness-runtime", harnessSystemPromptContribution(host, registry));
        },
        async onDisable() {
            active = false;
            autoUpdates.stop();
            turnStops?.dispose();
            turnStops = undefined;
            if (sweepTimer) clearInterval(sweepTimer);
            sweepTimer = undefined;
            if (dropTimer) clearTimeout(dropTimer);
            dropTimer = undefined;
            if (backfillTimer) clearTimeout(backfillTimer);
            backfillTimer = undefined;
            const configured = host.services.get(serverServiceKey<ReturnType<typeof createHarnessRegistry>>("harnesses"));
            configured?.configureNativeResume(undefined);
            configured?.configurePrivateHistory(undefined);
            await skeletons.idle();
            // No installer outlives the package that started it.
            await installs.interruptAll();
            const contribution = promptContribution;
            if (contribution) await contribution.dispose();
            promptContribution = undefined;
        },
    };
}
