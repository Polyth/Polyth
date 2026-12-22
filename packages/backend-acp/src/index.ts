export { createAcpProvider, registerAcpProfile } from "./profile.ts";
export { createAcpProvisioner, type AcpMcpServer, type AcpProvisionerOptions } from "./provisioner.ts";
export {
    discoverAcpModels,
    invalidateAcpDiscovery,
    type AcpDiscoveryOptions,
    type AcpDiscoveryResult,
} from "./discovery.ts";
export {
    acpModelDescriptors,
    acpTurnModelRef,
    applyConfigOptionUpdate,
    currentModelId,
    currentThoughtLevel,
    explicitThoughtLevelReset,
    modelControl,
    nativeOptionValue,
    parseSessionConfig,
    type AcpModelControl,
    type AcpModelIdCodec,
    type AcpSessionConfig,
} from "./sessionConfig.ts";
export { acpToolName, type AcpToolCallOptions } from "./acpToolCall.ts";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentRuntime, HarnessAvailabilityLink, HarnessContext, HarnessDescriptor, HarnessProvider, JsonObject, ModelDescriptor, ModelRef, MutationOutcome, RateLimitRetryHint, RuntimeCommandDescriptor, RuntimeErrorCode, RuntimeEvent, RuntimeSnapshot } from "@polyth/contracts";
import { createToolProgressThrottle } from "@polyth/contracts";
import {
    acknowledgeCapabilityApplication,
    attachmentModality,
    captureCapabilityLaunch,
    composeTurnPrompt,
    contextWindowTelemetry,
    createStdioRpc,
    materializeAttachmentText,
    provisioningTarget,
    releaseCapabilityLaunch,
    resolveModelSelection,
    unsupportedAttachmentMessage,
    withLaunchEnv,
    withLaunchSandboxPaths,
    type RpcPeer,
    type SmallModelCliRunner,
} from "@polyth/harness-runtime";
import { acpOverlays, type AcpLaunchOverlay, type AcpMcpServer } from "./provisioner.ts";
/** A stdio entry of {@link AcpMcpServer}. */
export type AcpStdioMcpServer = Extract<AcpMcpServer, { command: string }>;
export const isAcpStdioMcpServer = (server: AcpMcpServer): server is AcpStdioMcpServer =>
    typeof (server as { command?: unknown }).command === "string";
import {
    acpModelDescriptors,
    acpTurnModelRef,
    applyConfigOptionUpdate,
    currentModelId,
    explicitThoughtLevelReset,
    modelControl,
    nativeOptionValue,
    parseSessionConfig,
    type AcpModelIdCodec,
    type AcpSessionConfig,
} from "./sessionConfig.ts";
import { createTodoSnapshotTracker, normalizeTodoItems, todoItemsFromToolInput } from "@polyth/todos";
import { acpToolName, eventsFromAcpToolCallUpdate, type AcpToolCallOptions, type AcpToolCallState } from "./acpToolCall.ts";
export interface AcpProfile {
    descriptor: HarnessDescriptor;
    command: string;
    args: string[];
    /** Exact child environment resolved with the executable. */
    env?: NodeJS.ProcessEnv;
    /** Verified native authentication check; never read credential files. */
    probe: HarnessProvider["probe"];
    /** Disable when native catalog IDs already encode all model variants. */
    probeModelControls?: boolean;
    /** Provider-specific, read-only catalog discovery. Undefined falls back
     * to the standard throwaway `session/new` path. */
    discoverModels?(connection: AcpConnection, context: HarnessContext): Promise<ModelDescriptor[] | undefined>;
    /** Native client extension metadata advertised during `initialize`. */
    initializeClientMeta?: JsonObject;
    /**
     * Optional stateless utility completion over the CLI's print mode. Agents
     * without one keep the session-backed compatibility path. The resolved
     * command is the same executable the ACP session uses, so authentication
     * and PATH widening stay identical.
     */
    utilityCompletion?(input: { command: string; cwd: string; env?: NodeJS.ProcessEnv }): SmallModelCliRunner | undefined;
    /**
     * Optional gate on cold model discovery. Some agent generations cannot
     * answer it, and spawning them to find that out every time is wasted work.
     * The refusal reason is shown to the user, so it must name a real cause.
     */
    supportsModelDiscovery?(probe: Awaited<ReturnType<HarnessProvider["probe"]>>):
        | { ok: true }
        | { ok: false; reason: string };
    /** Launch arguments on an SSH host when they differ from the local ones
     *  (for example a local overlay file path the host does not have). */
    remoteArgs?: string[];
    /** Translation between the agent's model option values and Polyth ids. */
    modelIdCodec?: AcpModelIdCodec;
    /** See {@link AcpRuntimeOptions.classifyPromptFailure}. */
    classifyPromptFailure?: AcpRuntimeOptions["classifyPromptFailure"];
    /** See {@link AcpRuntimeOptions.toolNameFromTitle}. */
    toolNameFromTitle?: boolean;
    /** See {@link AcpRuntimeOptions.settleTurn}. */
    settleTurn?: AcpRuntimeOptions["settleTurn"];
    /** Whether `settleTurn` publishes per-response `usage/recorded`. */
    reportsUsage?: boolean;
    /** See {@link AcpRuntimeOptions.probeAdmission}. */
    probeAdmission?: AcpRuntimeOptions["probeAdmission"];
    /** See {@link AcpRuntimeOptions.mcpServerFailure}. */
    mcpServerFailure?: AcpRuntimeOptions["mcpServerFailure"];
    /** Stdio MCP commands must be absolute paths for this agent. */
    absoluteMcpCommands?: boolean;
    /** Give Polyth's agent tools to the agent as the loopback HTTP MCP
     *  endpoint on every session request instead of the stdio bridge. For an
     *  agent that advertises `mcpCapabilities.http` but takes stdio servers
     *  only at launch: the tools then never depend on the launch file, and a
     *  re-minted grant reaches the next session request. */
    agentToolsOverHttp?: boolean;
    /** See {@link AcpRuntimeOptions.agentNotice}. */
    agentNotice?: AcpRuntimeOptions["agentNotice"];
    /** See {@link AcpRuntimeOptions.nativeToolName}. */
    nativeToolName?: AcpRuntimeOptions["nativeToolName"];
    /** See {@link AcpRuntimeOptions.observeSessionUpdate}. */
    observeSessionUpdate?: AcpRuntimeOptions["observeSessionUpdate"];
    /** See {@link AcpRuntimeOptions.nativeTitles}. */
    nativeTitles?: boolean;
    /**
     * For an agent that takes stdio MCP servers only from its own launch
     * configuration and refuses them on `session/new`. Called before each
     * local launch with the staged stdio servers (possibly none) and a file
     * path private to that runtime; the returned arguments are appended to
     * `args`, and stdio servers are then left out of the session requests.
     * The file is removed when the runtime is disposed.
     */
    launchStdioMcp?(input: { servers: AcpStdioMcpServer[]; file: string }): Promise<string[]>;
    /**
     * Prepares every local launch of the agent (sessions, model discovery and
     * sign-in checks alike) before its process starts. `dir` is an empty
     * directory private to that launch; `env` is the environment and `command`
     * the executable it would get. The returned entries are merged over that
     * environment and the arguments appended to `args`. Once the process is
     * closed, `release` runs (best effort) and the directory is removed.
     * Remote legs are never prepared.
     */
    prepareLaunch?(input: { dir: string; env: NodeJS.ProcessEnv; cwd: string; command: string }): Promise<AcpPreparedLaunch>;
    /**
     * Folders the agent needs beyond the chat's project when it runs inside a
     * separated person's sandbox: its login and state folders, generated files
     * and package assets. `env` is the launch environment (so an account's
     * folder is the one named); `launchDir` is the private directory of
     * {@link prepareLaunch}, which is always shared read-write. Applied once, to
     * every local launch; without a sandbox it changes nothing.
     */
    sandboxPaths?(input: { env: NodeJS.ProcessEnv }): AcpSandboxPaths;
    /**
     * Recognises one stderr line of a starting agent that names something only
     * the person can do (a provider's browser check). Must match an exact,
     * allowlisted shape and return values built from it, never the line itself:
     * stderr may carry credentials. Consulted by model discovery only.
     */
    launchNotice?(stderrLine: string): AcpLaunchNotice | undefined;
}

/** What {@link AcpProfile.launchNotice} recognised. */
export interface AcpLaunchNotice {
    kind: "browser-check";
    /** One sentence for the person, naming what to do. */
    message: string;
    link: HarnessAvailabilityLink;
}

/** How a discovery launch reports its progress (see `connectAcp`). */
export interface AcpLaunchObserver {
    /** The process is spawned and the `initialize` request is sent. */
    initializing?(): void;
    notice?(notice: AcpLaunchNotice): void;
    /** Overrides the RPC's own `initialize` timeout; 0 leaves only `signal`. */
    initializeTimeoutMs?: number;
}

/** Folders {@link AcpProfile.sandboxPaths} names for a person's sandbox. */
export interface AcpSandboxPaths {
    readOnly?: readonly (string | undefined)[];
    readWrite?: readonly (string | undefined)[];
}

/** `env` plus the profile's own folders and the launch directory, for the sandbox. */
export function withAcpSandboxPaths(env: NodeJS.ProcessEnv, profile: AcpProfile, launchDir?: string): NodeJS.ProcessEnv {
    const named = profile.sandboxPaths?.({ env });
    return withLaunchSandboxPaths(env, {
        readOnly: named?.readOnly,
        readWrite: [launchDir, ...(named?.readWrite ?? [])],
    });
}

/** What {@link AcpProfile.prepareLaunch} adds to one local launch. */
export interface AcpPreparedLaunch {
    env?: Record<string, string>;
    args?: string[];
    /** Runs after the launch's process is closed, before its directory goes. */
    release?(): Promise<void>;
}

/** What {@link AcpRuntimeOptions.settleTurn} is told about a finished turn. */
export interface AcpSettleTurnInput {
    backendSessionId: string;
    turnId: string;
    /** The agent's `session/prompt` answer, as sent (absent for a turn that
     *  failed with an error answer). */
    promptResult?: Record<string, unknown>;
    /** The Polyth model id selected in the session when the turn ended. */
    modelId?: string;
}

/** A definite JSON-RPC error answer to `session/prompt`, as the agent sent it. */
export interface AcpPromptError {
    rpcCode?: number;
    /** Sanitized remote message (secrets redacted by the RPC layer). */
    message: string;
    /** Sanitized, bounded JSON-RPC `error.data` (`rpcData`), when the agent sent one. */
    data?: unknown;
}

/** What a profile can prove about a failed prompt from the agent's own words. */
export interface AcpPromptFailure {
    /** The agent ran the turn (and it failed) rather than refusing the prompt. */
    admitted: boolean;
    /** User-facing reason. */
    message: string;
    code?: RuntimeErrorCode;
    retry?: RateLimitRetryHint;
}
/**
 * What a profile makes of an `agent_message_chunk` its CLI wrote itself (a
 * status or failure line) instead of the model.
 */
export type AcpAgentNotice =
    /** Not part of the answer; nothing is shown. */
    | { kind: "drop" }
    /** The turn failed for this reason; the prompt still ends normally. */
    | { kind: "error"; message: string; code?: RuntimeErrorCode; retry?: RateLimitRetryHint };
export interface AcpAgentCapabilities {
    loadSession?: boolean;
    sessionCapabilities?: {
        /** ACP v1 advertises this as `{}`, not `true`. */
        resume?: unknown;
    };
    promptCapabilities?: {
        image?: boolean;
        audio?: boolean;
        /** Whether the agent accepts `resource` blocks carrying file text. */
        embeddedContext?: boolean;
    };
}

/** Native sign-in choices the agent published from `initialize`. */
export interface AcpAuthMethod { id: string; name?: string; description?: string }

const attachmentModalitySupport = (agentCapabilities?: AcpAgentCapabilities) => ({
    image: agentCapabilities?.promptCapabilities?.image === true ? "native" as const : "unsupported" as const,
    audio: agentCapabilities?.promptCapabilities?.audio === true ? "native" as const : "unsupported" as const,
    // With embedded context the file text rides along as an ACP `resource`
    // block; without it the server projects the text into the prompt.
    file: agentCapabilities?.promptCapabilities?.embeddedContext === true
        ? "native" as const
        : "emulated" as const,
    // Baseline ACP requires `resource_link` support in prompts.
    url: "native" as const,
    pdf: "unsupported" as const,
});

/** ACP sessionCapabilities.resume is an empty object when present. */
const acpAdvertised = (value: unknown): boolean =>
    value === true || (typeof value === "object" && value !== null);

const ACP_TEXT_SOURCE_MAX_BYTES = 20 * 1024 * 1024;

const confinedAttachmentPath = async (root: string, candidate: string): Promise<string> => {
    const rootPath = await realpath(root);
    const target = await realpath(isAbsolute(candidate) ? candidate : resolve(rootPath, candidate));
    const rel = relative(rootPath, target);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw Object.assign(new Error("Attachment path escapes the execution root"), { code: "invalid-attachment" });
    }
    return target;
};

const readBoundedTextSource = async (path: string): Promise<Uint8Array> => {
    const handle = await open(path, "r");
    try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > ACP_TEXT_SOURCE_MAX_BYTES) {
            throw Object.assign(new Error("Attachment is not a bounded regular file"), { code: "invalid-attachment" });
        }
        const bytes = new Uint8Array(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
            const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
            if (bytesRead === 0) break;
            offset += bytesRead;
        }
        return bytes.subarray(0, offset);
    } finally {
        await handle.close();
    }
};

export const ACP_STATIC_FEATURES = {
    streaming: true,
    permissions: true,
    questions: false,
    compaction: false,
    subagents: false,
    steering: false,
    usage: false,
    cost: false,
    fork: false,
    mcp: true,
    title: "native" as const,
    // Before any agent has advertised anything: image/audio need a live
    // `promptCapabilities`, a text file can always be projected server-side,
    // and `resource_link` is baseline ACP.
    attachments: { modalities: attachmentModalitySupport() },
    commands: { discovery: "native" as const, invoke: "raw-native-input" as const },
    contextOccupancy: "unknown" as const,
    resume: false,
};
export interface AcpConnection {
    rpc: RpcPeer;
    agentCapabilities?: AcpAgentCapabilities;
    authMethods?: AcpAuthMethod[];
}

export type AcpClientMethodTranslation =
    | { handled: false }
    | { handled: true; events: RuntimeEvent[]; requestResult?: unknown };

export type AcpClientMethodTranslator = {
    translateClientMethod(method: string, params: unknown): AcpClientMethodTranslation;
};

export interface AcpRuntimeOptions {
    /** Maximum silence while a native prompt is active. Activity resets the
     * watchdog; zero disables it for protocol fixtures that own their clock. */
    promptIdleTimeoutMs?: number;
    /** Model-specific controls learned from capability-probed discovery. */
    models?: ModelDescriptor[];
    /** Provider-specific client extension methods translated into RuntimeEvents. */
    clientTranslator?: AcpClientMethodTranslator;
    /** Whether thought chunks prove prompt admission before the first visible chunk. */
    admitOnThought?: boolean;
    /** Translation between the agent's model option values and Polyth ids. */
    modelIdCodec?: AcpModelIdCodec;
    /**
     * Classify a definite error answer to `session/prompt`. Without it every
     * such answer is reported as a generic rejection. `undefined` keeps that
     * generic handling for errors the profile does not recognize.
     */
    classifyPromptFailure?(error: AcpPromptError): AcpPromptFailure | undefined;
    /** The agent puts its own tool name in `title` and a generic `kind`
     *  (`other`), so the title names the tool and full-list todo tools become
     *  task snapshots. */
    toolNameFromTitle?: boolean;
    /**
     * Extra events for a turn the agent finished (completed or failed after
     * admission), read from the agent's own durable record before the turn is
     * closed. Bounded by the runtime; a slow or failing read yields nothing.
     */
    settleTurn?(input: AcpSettleTurnInput): Promise<RuntimeEvent[]>;
    /** Whether `settleTurn` publishes per-response `usage/recorded`. */
    reportsUsage?: boolean;
    /** See {@link AcpToolCallOptions.nativeToolName}. */
    nativeToolName?: AcpToolCallOptions["nativeToolName"];
    /**
     * `false` for an agent whose `session_info_update` title is not a title
     * Polyth should show (for example the raw first prompt, Polyth's own
     * context blocks included). Its titles are ignored and the runtime
     * reports `title: "unsupported"`, so Polyth names the chat itself.
     */
    nativeTitles?: boolean;
    /**
     * Sees every `session/update` the agent sends, keyed by the session it
     * names, before any is translated: also the ones Polyth does not show
     * (`usage_update`, replayed history) and the ones a session sends while
     * `session/new` / `session/load` is still unanswered. For bookkeeping
     * only: it cannot change or drop an update, and a throw is ignored.
     */
    observeSessionUpdate?(input: { backendSessionId: string; update: Record<string, unknown> }): void;
    /**
     * For agents that send only committed messages (no deltas), so a long
     * first model response leaves the wire silent: polled while a sent
     * prompt's admission is unproven, it answers true once the agent's own
     * durable record shows that prompt's turn started after `sentAt`.
     */
    probeAdmission?(input: { backendSessionId: string; turnId: string; sentAt: number }): Promise<boolean>;
    /**
     * For agents that refuse a whole `session/new` / `session/resume` when one
     * MCP server cannot be used: the index (in `servers`) of the server the
     * definite refusal names. That server is left out and the request is sent
     * again — the refusal proves no native session was created — and its
     * capability is recorded as failed. `undefined` keeps the refusal.
     */
    mcpServerFailure?(error: AcpPromptError & { data?: unknown }, servers: readonly AcpMcpServer[]): number | undefined;
    /**
     * For agents that report their own status and failures as ordinary
     * message chunks and then end the prompt with `end_turn`: classify one
     * `agent_message_chunk` update. `undefined` keeps it as assistant text.
     * An `error` notice closes the turn as failed once the prompt returns,
     * unless the turn was cancelled.
     */
    agentNotice?(update: Record<string, unknown>): AcpAgentNotice | undefined;
    /** Stdio MCP servers were given to the agent when it was launched (see
     *  {@link AcpProfile.launchStdioMcp}); session requests carry the rest. */
    stdioMcpAtLaunch?: boolean;
}

const ADMISSION_POLL_MS = 300;
/** Polling stops after this long; the wire's own evidence still counts. */
const ADMISSION_POLL_LIMIT_MS = 120_000;

/** The admission vocabulary for a prompt the agent refused outright. */
const promptRejectionCode = (code: RuntimeErrorCode | undefined): string =>
    code === "auth-expired" ? "auth"
        : code === "unsupported" || code === "invalid-attachment" ? code
            : "runtime-rejected";

/** Upper bound on {@link AcpRuntimeOptions.settleTurn} before a turn closes. */
const SETTLE_TURN_TIMEOUT_MS = 3_000;

const parseAuthMethods = (value: unknown): AcpAuthMethod[] =>
    (Array.isArray(value) ? value : []).flatMap((entry) => {
        const row = entry && typeof entry === "object" ? entry as Record<string, unknown> : undefined;
        const id = row && typeof row.id === "string" && row.id ? row.id : undefined;
        if (!id) return [];
        return [{
            id,
            ...(typeof row!.name === "string" ? { name: row!.name } : {}),
            ...(typeof row!.description === "string" ? { description: row!.description } : {}),
        }];
    });

/**
 * What the person sees when the agent refuses a session request. The agent's
 * own (already sanitized) reason is kept, so "Authentication required" reads
 * as a sign-in problem instead of a bare protocol rejection.
 */
export const acpRejectionMessage = (harnessName: string, error: unknown): string => {
    const reason = (error as { remoteMessage?: unknown })?.remoteMessage;
    const text = typeof reason === "string" ? reason.trim().slice(0, 300) : "";
    if (!text) return "ACP agent rejected the request";
    if (/auth|log ?in|sign[ -]?in|credential|unauthori[sz]ed/i.test(text))
        return `${harnessName} is not signed in (${text}). Sign in from Settings → Harnesses, then try again.`;
    return `ACP agent rejected the request: ${text}`;
};
const LAUNCH_DIR_PREFIX = "polyth-acp-launch-";
/** A temporary launch (model discovery, a sign-in check) lives seconds to minutes. */
export const STALE_LAUNCH_DIR_MS = 60 * 60_000;

/**
 * Removes temporary launch directories a release could not: an agent's
 * descendants still writing as it exits (a Hermes environment build left
 * ~650 MB per discovery launch) or a server stopped mid-launch. Best effort.
 */
export async function sweepStaleLaunchDirs(root = tmpdir(), now = Date.now()): Promise<void> {
    const names = await readdir(root).catch(() => [] as string[]);
    await Promise.all(names.filter((name) => name.startsWith(LAUNCH_DIR_PREFIX)).map(async (name) => {
        const path = join(root, name);
        const info = await lstat(path).catch(() => undefined);
        if (info?.isDirectory() && now - info.mtimeMs > STALE_LAUNCH_DIR_MS)
            await rm(path, { recursive: true, force: true }).catch(() => {});
    }));
}

/** One local launch's private directory, environment and arguments
 *  ({@link AcpProfile.prepareLaunch}); undefined for a profile without the hook. */
async function prepareLocalLaunch(profile: AcpProfile, context: HarnessContext, stateFile?: string) {
    if (!profile.prepareLaunch) return undefined;
    // A runtime's directory sits beside its state file, so the next launch of
    // the same runtime clears what a crashed one left; a launch without state
    // (model discovery, a sign-in check) gets a temporary one.
    let dir: string;
    if (stateFile) {
        dir = `${stateFile.replace(/\.json$/, "")}.launch`;
        await rm(dir, { recursive: true, force: true });
        await mkdir(dir, { recursive: true, mode: 0o700 });
    } else {
        await sweepStaleLaunchDirs();
        dir = await mkdtemp(join(tmpdir(), LAUNCH_DIR_PREFIX));
    }
    const env = withAcpSandboxPaths(withLaunchEnv(profile.env ?? process.env, context), profile, dir);
    let added: AcpPreparedLaunch;
    try {
        added = await profile.prepareLaunch({ dir, env, cwd: context.cwd, command: profile.command });
    } catch (error) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
    let released: Promise<void> | undefined;
    return {
        env: added.env ? { ...env, ...added.env } : env,
        args: [...profile.args, ...(added.args ?? [])],
        release: (): Promise<void> => released ??= (async () => {
            try { await added.release?.(); }
            catch { /* best effort: the directory goes regardless */ }
            // A daemon the agent started may still be writing into the
            // directory as it exits (ENOTEMPTY); retry rather than leave it.
            finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {}); }
        })(),
    };
}

/** How long a launched agent may take to answer `initialize`. A cold start on a
 * busy machine passes the RPC default of 20 s. */
const INITIALIZE_TIMEOUT_MS = 60_000;

/** ACP v1 is deliberately version-pinned. V2 changes prompt admission and
 * session lifecycle; it must not be guessed from a superficially similar API. */
export async function connectAcp(
    profile: AcpProfile,
    context: HarnessContext,
    stateFile?: string,
    signal?: AbortSignal,
    /** Replaces the local launch, e.g. the agent running on a remote host. */
    launch?: { command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv },
    observer?: AcpLaunchObserver,
): Promise<AcpConnection> {
    const prepared = launch ? undefined : await prepareLocalLaunch(profile, context, stateFile);
    const recognise = profile.launchNotice;
    const onNotice = observer?.notice;
    const stderr = recognise && onNotice
        ? { onStderrLine(line: string) { const notice = recognise(line); if (notice) onNotice(notice); } }
        : {};
    let rpc: RpcPeer;
    try {
        rpc = await createStdioRpc(launch
            ? { ...launch, stateFile, ...stderr }
            : {
                ...stderr,
                command: profile.command,
                args: prepared?.args ?? profile.args,
                cwd: context.cwd,
                stateFile,
                // The chat's shell gets `polyth-tools` (HarnessContext.launchEnv).
                ...(prepared
                    ? { env: prepared.env }
                    : profile.env || context.launchEnv ? { env: withAcpSandboxPaths(withLaunchEnv(profile.env ?? process.env, context), profile) } : {}),
            });
    } catch (error) {
        await prepared?.release();
        throw error;
    }
    if (prepared) {
        const close = rpc.close.bind(rpc);
        rpc.close = async () => {
            try { await close(); }
            finally { await prepared.release(); }
        };
    }
    const abort = () => { void rpc.close().catch(() => {}); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
        if (signal?.aborted) throw Object.assign(new Error("ACP connection cancelled"), { code: "discovery-unavailable" });
        observer?.initializing?.();
        const result = await rpc.request<{
            protocolVersion: number;
            agentCapabilities?: AcpAgentCapabilities;
            authMethods?: unknown;
        }>("initialize", {
            protocolVersion: 1,
            clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                terminal: false,
                ...(profile.initializeClientMeta ? { _meta: profile.initializeClientMeta } : {}),
            },
            clientInfo: { name: "polyth", version: "0.1.0" },
        }, observer?.initializeTimeoutMs ?? INITIALIZE_TIMEOUT_MS);
        if (result.protocolVersion !== 1)
            throw new Error("unsupported ACP version");
        const authMethods = parseAuthMethods(result.authMethods);
        return { rpc, agentCapabilities: result.agentCapabilities, ...(authMethods.length ? { authMethods } : {}) };
    }
    catch (error) {
        await rpc.close();
        throw error;
    } finally {
        signal?.removeEventListener("abort", abort);
    }
}
export function createAcpRuntime(
    context: HarnessContext,
    rpc: RpcPeer,
    harnessId = "acp",
    agentCapabilities?: AcpAgentCapabilities,
    /** Display name used in user-facing refusals. */
    descriptorName = harnessId,
    options: AcpRuntimeOptions = {},
): AgentRuntime {
    let nativeId = "";
    let active = false;
    let connected = true;
    let order = 0;
    let createId = "";
    let turnId = "";
    let text = "";
    // ACP `plan` updates replace the agent's whole plan (spec: session/update).
    const planTodos = createTodoSnapshotTracker({ revisionClock: Date.now });
    let messagePartId = "";
    let messagePartOrdinal = 0;
    let resolveAdmission: ((outcome: MutationOutcome<{ admissionId: string }>) => void) | undefined;
    let promptWatchdog: ReturnType<typeof setTimeout> | undefined;
    let lastTitle = "";
    /** A failure the agent announced as a notice during the active turn. */
    let noticedFailure: Extract<AcpAgentNotice, { kind: "error" }> | undefined;
    // The agent's own session controls, as advertised. Selection is
    // session-scoped, so it is re-applied after a load/resume.
    let sessionConfig: AcpSessionConfig = {};
    let desiredModelId: string | undefined;
    let desiredVariant: string | undefined;
    /** The model the admitting turn runs, published with `turn/started`. */
    let admittedModel: ModelRef | undefined;
    /** Model control failure must not erase an independent thought control. */
    let modelSelectionUnavailable = false;
    const thoughtDefaults = new Map<string, string>();
    const rememberThoughtDefault = (allowCurrent: boolean): void => {
        const model = currentModelId(sessionConfig);
        const reset = explicitThoughtLevelReset(sessionConfig)
            ?? (allowCurrent ? sessionConfig.thoughtLevel?.currentValue : undefined);
        if (model && reset) thoughtDefaults.set(model, reset);
    };
    const advertisedModels = (): ModelDescriptor[] => {
        const current = currentModelId(sessionConfig);
        return acpModelDescriptors(sessionConfig, harnessId, options.modelIdCodec).map((model) => {
            const { variants: liveVariants, defaultVariant: _defaultVariant, ...base } = model;
            // Discovery rows are scoped to this ACP profile, but keep the
            // provider and harness identity in the lookup so a same-named model
            // from another runtime cannot supply this session's denominator.
            const modelMatches = options.models?.filter((candidate) => candidate.modelID === model.modelID);
            const providerMatches = modelMatches?.filter((candidate) => candidate.providerID === model.providerID);
            const scopedMatches = modelMatches?.filter((candidate) =>
                !candidate.harnessId || candidate.harnessId === harnessId);
            const known = providerMatches?.find((candidate) => candidate.harnessId === harnessId)
                ?? providerMatches?.find((candidate) => candidate.harnessId === undefined)
                ?? (!providerMatches?.length && scopedMatches?.length === 1 ? scopedMatches[0] : undefined);
            // A generic row is valid for this harness, but a row from another
            // provider must not supply its denominator. Conflicting qualified
            // rows are also ambiguous rather than first-row-wins metadata.
            const contextRows = (providerMatches ?? [])
                .filter((candidate) => candidate.harnessId === harnessId || candidate.harnessId === undefined);
            const contextValues = contextRows
                .map((candidate) => candidate.context)
                .filter((value): value is number =>
                    typeof value === "number" && Number.isFinite(value) && value > 0);
            const contextConflict = contextRows.some((candidate) => candidate.contextStatus === "conflict")
                || new Set(contextValues).size > 1;
            const context = !contextConflict && contextValues.length > 0 ? contextValues[0] : undefined;
            const variants = model.modelID === current ? liveVariants : known?.variants;
            return {
                ...base,
                ...(contextConflict ? { contextStatus: "conflict" as const } : {}),
                ...(context !== undefined ? { context } : {}),
                ...(variants?.length ? { variants } : {}),
            };
        });
    };
    const nativeCommands: RuntimeCommandDescriptor[] = [];
    const acpToolCalls = new Map<string, AcpToolCallState>();
    const toolCallOptions = {
        toolNameFromTitle: options.toolNameFromTitle === true,
        ...(options.nativeToolName ? { nativeToolName: options.nativeToolName } : {}),
    };
    const listeners = new Set<(sid: string, event: RuntimeEvent) => void>();
    // Route events to the canonical session named by the operation. A runtime
    // created for a workspace (no session at creation, e.g. utility work) would
    // otherwise emit to `undefined` and every listener would drop the event.
    let sid = context.sessionId ?? "";
    const lifecycle = new Set<Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0]>();
    const pending = new Map<string, {
        resolve(value: unknown): void;
        options: Array<{
            optionId: string;
            kind: string;
        }>;
        permission: string;
        patterns: string[];
    }>();
    /** Every permission id this runtime has asked. An agent may ask more than
     * once for one tool call (e.g. a file outside the workspace, then the
     * write); reusing the tool call id would hit the first request's settled
     * answer, so the agent would wait forever and every send would conflict. */
    const askedPermissionIds = new Set<string>();
    const permissionRequestId = (toolCallId: unknown): string => {
        if (typeof toolCallId !== "string" || !toolCallId) return randomUUID();
        let requestId = toolCallId;
        for (let n = 2; askedPermissionIds.has(requestId); n++) requestId = `${toolCallId}#${n}`;
        askedPermissionIds.add(requestId);
        return requestId;
    };
    const accepted: NonNullable<RuntimeSnapshot["acceptedOperations"]> = [];
    const endpoint = { authorityId: rpc.authorityId, generation: rpc.generation, continuity: "generation-only" as const, url: "stdio:", location: { directory: context.cwd }, control: { kind: "owned" as const, instanceToken: rpc.authorityId }, config: { kind: "read-only" as const }, authentication: { kind: "none" as const } };
    const emit = (event: RuntimeEvent) => { for (const cb of listeners)
        cb(sid, event); };
    const progressThrottle = createToolProgressThrottle();
    const currentMessagePartId = () => {
        if (!messagePartId) {
            messagePartId = messagePartOrdinal === 0 ? turnId : `${turnId}:${messagePartOrdinal}`;
        }
        return messagePartId;
    };
    const finishMessagePart = () => {
        if (!text || !messagePartId) return;
        emit({ type: "assistant/message", partId: messagePartId, text });
        text = "";
        messagePartId = "";
        messagePartOrdinal++;
    };
    const promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? 2 * 60_000;
    /** Re-armed on every observed update so a probe cannot fail a turn that
     * became active while the probe was in flight. */
    let promptWatchdogEpoch = 0;
    const clearPromptWatchdog = () => {
        if (promptWatchdog) clearTimeout(promptWatchdog);
        promptWatchdog = undefined;
        // Invalidates any probe already in flight for the cleared window.
        promptWatchdogEpoch++;
    };
    const failTimedOutPrompt = (expectedTurnId: string) => {
        if (!active || turnId !== expectedTurnId) return;
        clearPromptWatchdog();
        const pendingAdmission = resolveAdmission;
        resolveAdmission = undefined;
        active = false;
        admittedModel = undefined;
        connected = false;
        order++;
        if (pendingAdmission) {
            pendingAdmission({
                kind: "unknown",
                operationId: expectedTurnId,
                message: "ACP prompt timed out before admission was confirmed",
            });
        } else {
            emit({
                type: "turn/stopped",
                turnId: expectedTurnId,
                reason: "error",
                error: "ACP prompt timed out before a terminal result",
                code: "unknown",
            });
        }
        // The request outcome is uncertain, so this authority must not accept
        // another prompt. Closing it also prevents late output from crossing
        // into a recovered runtime generation.
        try { rpc.notify("session/cancel", { sessionId: nativeId }); } catch { /* best effort */ }
        void rpc.close().catch(() => {});
    };
    const touchPromptWatchdog = () => {
        if (!active || promptIdleTimeoutMs <= 0) return;
        clearPromptWatchdog();
        const expectedTurnId = turnId;
        const epoch = promptWatchdogEpoch;
        promptWatchdog = setTimeout(() => void probePromptLiveness(expectedTurnId, epoch), promptIdleTimeoutMs);
        promptWatchdog.unref?.();
    };
    /**
     * Some agents run nested tools (for example `Task` subagents) without any
     * intermediate `session/update`, so silence past the idle window is not
     * hang evidence. A reply to any request, including a JSON-RPC
     * method-not-found error, proves the process is responsive; only an
     * unanswered probe fails the turn.
     */
    const probePromptLiveness = async (expectedTurnId: string, epoch: number): Promise<void> => {
        let responsive = true;
        try {
            await rpc.request("_polyth/liveness", {}, Math.min(promptIdleTimeoutMs, 20_000));
        } catch (error) {
            responsive = typeof (error as { rpcCode?: unknown }).rpcCode === "number";
        }
        if (!active || turnId !== expectedTurnId || epoch !== promptWatchdogEpoch) return;
        if (responsive) {
            touchPromptWatchdog();
            return;
        }
        failTimedOutPrompt(expectedTurnId);
    };
    const markAccepted = () => { if (resolveAdmission) {
        const done = resolveAdmission;
        resolveAdmission = undefined;
        accepted.push({ operationId: turnId, mutationKind: "turn-submit", receipt: turnId });
        emit({ type: "turn/started", turnId, ...(admittedModel ? { model: admittedModel } : {}) });
        done({ kind: "confirmed", value: { admissionId: turnId }, receipt: turnId });
    } };
    rpc.onClose(() => { connected = false; for (const cb of lifecycle)
        cb({ type: "stream-disconnected", authorityId: rpc.authorityId, generation: rpc.generation }); });
    const applyClientTranslation = (method: string, params: unknown): boolean => {
        const translated = options.clientTranslator?.translateClientMethod(method, params);
        if (!translated?.handled) return false;
        touchPromptWatchdog();
        markAccepted();
        for (const event of translated.events) emit(event);
        return true;
    };
    rpc.onNotification((method, params) => {
        if (method !== "session/update") {
            applyClientTranslation(method, params);
            return;
        }
        // Before the session filter: an agent may report a session it is
        // still creating or loading before it answers with that session's id.
        if (options.observeSessionUpdate && typeof params.sessionId === "string" && params.update && typeof params.update === "object") {
            try { options.observeSessionUpdate({ backendSessionId: params.sessionId, update: params.update as Record<string, unknown> }); } catch { /* bookkeeping only */ }
        }
        if (params.sessionId !== nativeId) return;
        touchPromptWatchdog();
        const update = params.update;
        if (update.sessionUpdate === "config_option_update") {
            sessionConfig = applyConfigOptionUpdate(sessionConfig, update, options.modelIdCodec);
            rememberThoughtDefault(false);
            return;
        }
        if (update.sessionUpdate === "current_mode_update") {
            if (typeof update.currentModeId === "string") sessionConfig = { ...sessionConfig, currentModeId: update.currentModeId };
            return;
        }
        // The older unstable model API reports its selection this way.
        if (update.sessionUpdate === "current_model_update") {
            const modelId = typeof update.modelId === "string" ? update.modelId : undefined;
            if (modelId && sessionConfig.legacyModels) {
                sessionConfig = { ...sessionConfig, legacyModels: { ...sessionConfig.legacyModels, current: modelId } };
            }
            return;
        }
        if (update.sessionUpdate === "available_commands_update") {
            const commands = Array.isArray(update.availableCommands)
                ? update.availableCommands
                : Array.isArray(update.commands) ? update.commands : [];
            nativeCommands.splice(0, nativeCommands.length, ...commands.flatMap((command: unknown) => {
                if (!command || typeof command !== "object") return [];
                const value = command as Record<string, unknown>;
                if (typeof value.name !== "string" || !value.name.trim()) return [];
                return [{
                    id: `native:${harnessId}:${value.name}`,
                    name: value.name,
                    ...(typeof value.description === "string" ? { description: value.description } : {}),
                    owner: "native" as const,
                    harnessId,
                    invocation: "raw-native-input" as const,
                    availability: "session" as const,
                    ...(value.input !== undefined ? { acceptsArguments: true } : {}),
                }];
            }));
            emit({ type: "runtime/commands-changed", commands: [...nativeCommands] });
            return;
        }
        if (update.sessionUpdate === "session_info_update") {
            if (options.nativeTitles === false) return;
            const title = typeof update.title === "string" ? update.title.trim() : "";
            if (title && !/^new session|^untitled|^acp session$/i.test(title)) {
                lastTitle = title;
                emit({ type: "session/title-generated", title });
            }
            return;
        }
        if (update.sessionUpdate === "usage_update") {
            const usedTokens = typeof update.usedTokens === "number"
                ? update.usedTokens
                : typeof update.used === "number" ? update.used : undefined;
            const limitTokens = typeof update.sizeTokens === "number"
                ? update.sizeTokens
                : typeof update.size === "number" ? update.size : undefined;
            if (usedTokens !== undefined || limitTokens !== undefined) {
                emit({ type: "context/updated", ...contextWindowTelemetry({
                    source: "native",
                    usedTokens,
                    limitTokens,
                }) });
            }
            return;
        }
        if (!active) return;
        if (update.sessionUpdate === "agent_thought_chunk") {
            // Private provider reasoning proves admission but is never persisted
            // or rendered as canonical assistant activity.
            markAccepted();
            return;
        }
        if (update.sessionUpdate === "agent_message_chunk") {
            const notice = options.agentNotice?.(update as Record<string, unknown>);
            if (notice) {
                // The agent took the prompt; its own line is not dialogue.
                markAccepted();
                if (notice.kind === "error") noticedFailure = notice;
                return;
            }
            if (update.content?.type === "text") {
                markAccepted();
                const partId = currentMessagePartId();
                text += update.content.text;
                emit({ type: "assistant/chunk", partId, text: update.content.text });
            }
        }
        if (update.sessionUpdate === "plan") {
            markAccepted();
            const items = normalizeTodoItems(update.entries, { fallbackId: (index, content) => `acp-plan:${index}:${content}` });
            const snapshot = items ? planTodos.replace(items) : undefined;
            if (snapshot) emit(snapshot);
            return;
        }
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            markAccepted();
            // ACP exposes visible prose as chunks but has no message-final
            // notification. A new tool call is the observable boundary
            // between the preceding progress prose and any later final
            // answer. Finalize that part before publishing the tool so the
            // timeline can keep the eventual post-tool part as the answer.
            if (update.sessionUpdate === "tool_call") finishMessagePart();
            for (const event of eventsFromAcpToolCallUpdate(acpToolCalls, update as Record<string, unknown>, toolCallOptions)) {
                emit(event);
            }
            // An in-progress update (status or streamed content) proves the call
            // is alive. Ephemeral and throttled; the repeated tool/started above
            // is unchanged. Nothing for a finished call.
            if (update.sessionUpdate === "tool_call_update" && typeof update.toolCallId === "string") {
                const call = acpToolCalls.get(update.toolCallId);
                const hasContent = Array.isArray(update.content) ? update.content.length > 0 : update.rawOutput !== undefined;
                if (active && call && !call.finished && (update.status === "in_progress" || (update.status === undefined && hasContent)) && progressThrottle.take(update.toolCallId)) {
                    const at = Date.now();
                    emit({ type: "tool/progress", callId: update.toolCallId, at });
                }
            }
            // An agent whose todo tool is an ordinary call publishes its list
            // only as that call's input; the list is a full replacement.
            const state = options.toolNameFromTitle && typeof update.toolCallId === "string"
                ? acpToolCalls.get(update.toolCallId)
                : undefined;
            if (state?.rawInput && state.status !== "failed") {
                const items = todoItemsFromToolInput(acpToolName(state, toolCallOptions), state.rawInput, {
                    fallbackId: (index, content) => `acp-todo:${index}:${content}`,
                });
                const snapshot = items ? planTodos.replace(items) : undefined;
                if (snapshot) emit(snapshot);
            }
        }
    });
    rpc.onRequest(async (method, params) => {
        const translated = options.clientTranslator?.translateClientMethod(method, params);
        if (translated?.handled) {
            touchPromptWatchdog();
            markAccepted();
            for (const event of translated.events) emit(event);
            return translated.requestResult;
        }
        if (method !== "session/request_permission" || params.sessionId !== nativeId)
            throw new Error("unsupported request");
        markAccepted();
        const requestId = permissionRequestId(params.toolCall?.toolCallId);
        // Some agents name only the tool call in the request; its kind, title
        // and input were already announced on the `tool_call` update.
        const tracked = typeof params.toolCall?.toolCallId === "string" ? acpToolCalls.get(params.toolCall.toolCallId) : undefined;
        const trackedName = tracked ? acpToolName(tracked, toolCallOptions) : undefined;
        const trackedTarget = tracked?.rawInput
            ? [tracked.rawInput.command, tracked.rawInput.file_path, tracked.rawInput.filePath, tracked.rawInput.path, tracked.rawInput.url]
                .find((value): value is string => typeof value === "string" && value.trim() !== "")
            : undefined;
        // `other` says nothing; the announced call may carry the tool's name.
        const requestKind = typeof params.toolCall?.kind === "string" ? params.toolCall.kind as string : undefined;
        const named = trackedName && trackedName !== "tool" && trackedName !== "other" ? trackedName : undefined;
        const permission = (requestKind && requestKind !== "other" ? requestKind : undefined) ?? named ?? requestKind ?? "tool";
        const patterns = [params.toolCall?.title ?? trackedTarget ?? tracked?.title ?? "Tool execution"];
        return new Promise((resolve) => { pending.set(requestId, { resolve, options: params.options ?? [], permission, patterns }); emit({ type: "permission/requested", requestId, permission, patterns }); });
    });
    const mutate = async <T>(operationId: string, action: () => Promise<T>): Promise<MutationOutcome<T>> => {
        try {
            return { kind: "confirmed", value: await action() };
        }
        catch (error) {
            return (error as {
                code?: string;
            }).code === "runtime-rejected" ? { kind: "rejected", code: "runtime-rejected", message: acpRejectionMessage(descriptorName, error) } : { kind: "unknown", operationId, message: "ACP agent did not confirm the request" };
        }
    };
    /** Send a session request with the staged MCP servers, leaving out each
     * server the agent definitely refused (see `mcpServerFailure`). */
    const sendWithMcpServers = async <T>(
        overlay: AcpLaunchOverlay | undefined,
        failed: Map<string, string>,
        send: (servers: AcpMcpServer[]) => Promise<T>,
    ): Promise<T> => {
        let servers = (overlay?.mcpServers ?? []).filter((server) => !options.stdioMcpAtLaunch || !isAcpStdioMcpServer(server));
        for (;;) {
            try {
                return await send(servers);
            } catch (error) {
                const rejected = (error as { code?: unknown }).code === "runtime-rejected";
                const index = rejected && servers.length ? options.mcpServerFailure?.({
                    ...(typeof (error as { rpcCode?: unknown }).rpcCode === "number" ? { rpcCode: (error as { rpcCode: number }).rpcCode } : {}),
                    message: (error as { remoteMessage?: string }).remoteMessage ?? "",
                    data: (error as { rpcData?: unknown }).rpcData,
                }, servers) : undefined;
                if (index === undefined || !Number.isInteger(index) || index < 0 || index >= servers.length) throw error;
                const reason = (error as { remoteMessage?: string }).remoteMessage;
                failed.set(servers[index]!.name, `${descriptorName} could not use this MCP server${reason ? `: ${reason}` : ""}`);
                servers = servers.filter((_server, position) => position !== index);
            }
        }
    };
    const withLaunchOverlay = async <T>(
        run: (overlay: AcpLaunchOverlay | undefined, failed: Map<string, string>) => Promise<T>,
        reason: string,
    ): Promise<T> => {
        const staged = acpOverlays.peek(context, harnessId);
        const launchTarget = provisioningTarget(context, harnessId);
        if (staged) {
            captureCapabilityLaunch({
                target: launchTarget,
                desiredRevision: staged.desiredRevision,
            });
        }
        /** MCP server name → why the agent refused it. */
        const failed = new Map<string, string>();
        try {
            const result = await run(staged?.value, failed);
            if (staged) {
                acpOverlays.consumeIfRevision(context, harnessId, staged.desiredRevision);
                const failedIds = new Map([...failed].flatMap(([name, why]) => {
                    const id = staged.value.mcpCapabilityIds?.[name];
                    return id ? [[id, why] as const] : [];
                }));
                acknowledgeCapabilityApplication({
                    target: launchTarget,
                    desiredRevision: staged.desiredRevision,
                    capabilityIds: staged.capabilityIds.filter((id) => !failedIds.has(id)),
                    outcome: "unverifiable",
                    reason,
                    evidence: {
                        stage: "staged",
                        source: `${reason}; ACP does not expose authoritative connected or tool invocation evidence`,
                    },
                });
                for (const [id, why] of failedIds) {
                    acknowledgeCapabilityApplication({
                        target: launchTarget,
                        desiredRevision: staged.desiredRevision,
                        capabilityIds: [id],
                        outcome: "failed",
                        reason: why,
                    });
                }
            }
            return result;
        }
        catch (error) {
            if (staged) {
                releaseCapabilityLaunch({
                    target: launchTarget,
                    desiredRevision: staged.desiredRevision,
                });
            }
            throw error;
        }
    };
    const create: NonNullable<AgentRuntime["createSessionOperation"]> = async (_input, operationId) => {
        const outcome = await mutate(operationId, async () => {
            const result = await withLaunchOverlay(async (overlay, failed) => {
                const created = await sendWithMcpServers(overlay, failed, (mcpServers) => rpc.request<{
                    sessionId: string;
                }>("session/new", { cwd: context.cwd, mcpServers }));
                if (typeof created?.sessionId !== "string" || !created.sessionId)
                    throw new Error("Native session receipt is invalid");
                return created;
            }, "ACP session/new accepted mcpServers; native model load is unverifiable");
            sessionConfig = parseSessionConfig(result, options.modelIdCodec);
            rememberThoughtDefault(true);
            nativeId = result.sessionId;
            createId = operationId;
            await rpc.receipt(operationId, nativeId);
            return { backendSessionId: nativeId };
        });
        return outcome.kind === "confirmed" ? { ...outcome, receipt: nativeId } : outcome;
    };
    const resumeSession = async (backendSessionId: string): Promise<void> => {
        const canResume = acpAdvertised(agentCapabilities?.sessionCapabilities?.resume);
        const canLoad = agentCapabilities?.loadSession === true;
        if (!canResume && !canLoad) {
            throw Object.assign(new Error("ACP v1 adapter cannot resume this session"), { code: "unknown-session" });
        }
        const result = await withLaunchOverlay(async (overlay, failed) => sendWithMcpServers(overlay, failed, (mcpServers) => rpc.request(canResume ? "session/resume" : "session/load", {
            sessionId: backendSessionId,
            cwd: context.cwd,
            mcpServers,
        })), canResume
            ? "ACP session/resume accepted mcpServers; native model load is unverifiable"
            : "ACP session/load accepted mcpServers; native model load is unverifiable");
        sessionConfig = parseSessionConfig(result, options.modelIdCodec);
        nativeId = backendSessionId;
        // A reloaded session starts on the agent's own selection, so the
        // conversation's choice has to be asserted again.
        const applied = await applySelection(desiredModelId, desiredVariant);
        if (!applied.ok) throw Object.assign(new Error(applied.message), { code: applied.code });
    };

    /**
     * Push the conversation's model/variant onto the native session. Both
     * protocol generations are accepted; an agent that routes neither call is
     * recorded as having no such control instead of failing every later turn.
     */
    const applySelection = async (
        modelId: string | undefined,
        variant: string | undefined,
        timeoutMs?: number,
    ): Promise<{ ok: true } | { ok: false; code: "unsupported" | "native-failure"; message: string }> => {
        const setOption = async (configId: string, value: string) => {
            const updated = await rpc.request<{ configOptions?: unknown }>("session/set_config_option", {
                sessionId: nativeId,
                configId,
                value: configId === sessionConfig.model?.id ? nativeOptionValue(sessionConfig.model, value) : value,
            }, timeoutMs);
            sessionConfig = applyConfigOptionUpdate(sessionConfig, updated, options.modelIdCodec);
        };
        const methodMissing = (error: unknown): boolean =>
            (error as { rpcCode?: number; code?: unknown }).rpcCode === -32601
            || (error as { code?: unknown }).code === -32601
            || /method not found/i.test((error as { message?: string }).message ?? "");
        let operation: "model" | "thought" = "model";
        try {
            if (modelId && modelId !== currentModelId(sessionConfig)) {
                const control = modelControl(sessionConfig);
                if (control.kind === "config-option") await setOption(control.configId, modelId);
                else if (control.kind === "legacy-set-model") {
                    await rpc.request("session/set_model", { sessionId: nativeId, modelId }, timeoutMs);
                    if (sessionConfig.legacyModels) {
                        sessionConfig = { ...sessionConfig, legacyModels: { ...sessionConfig.legacyModels, current: modelId } };
                    }
                } else {
                    return { ok: false, code: "unsupported", message: "This agent does not expose model selection." };
                }
                rememberThoughtDefault(true);
            }
            operation = "thought";
            const thought = sessionConfig.thoughtLevel;
            if (variant && !thought) {
                return { ok: false, code: "unsupported", message: "This model does not expose thinking-level selection." };
            }
            const target = variant ?? (modelId ? thoughtDefaults.get(modelId) : undefined)
                ?? explicitThoughtLevelReset(sessionConfig);
            if (thought && target && target !== thought.currentValue) {
                await setOption(thought.id, target);
            } else if (thought && variant === undefined && modelId !== undefined && !target) {
                return { ok: false, code: "unsupported", message: "This agent does not expose a native default thinking level to restore." };
            }
            return { ok: true };
        } catch (error) {
            if (methodMissing(error)) {
                if (operation === "model") modelSelectionUnavailable = true;
                return { ok: false, code: "unsupported", message: operation === "model"
                    ? "This agent does not expose model selection."
                    : "This agent does not expose thinking-level selection." };
            }
            return { ok: false, code: "native-failure", message: operation === "model"
                ? "The agent did not accept this model selection."
                : "The agent did not accept this thinking level." };
        }
    };
    const runtime: AgentRuntime = {
        capabilities: async () => ({
            streaming: true, permissions: true, questions: false, compaction: false, subagents: false,
            steering: false, usage: options.reportsUsage === true, cost: false, fork: false, mcp: true,
            title: options.nativeTitles === false ? "unsupported" : "native",
            attachments: { modalities: attachmentModalitySupport(agentCapabilities) },
            commands: { discovery: "native", invoke: "raw-native-input" },
            contextOccupancy: "unknown",
            resume: acpAdvertised(agentCapabilities?.sessionCapabilities?.resume)
                || agentCapabilities?.loadSession === true,
        }),
        commands: async () => [...nativeCommands],
        // Only what the agent advertised for this session. An agent that
        // exposes no model control reports an empty catalog, truthfully.
        models: async () => modelSelectionUnavailable ? [] : advertisedModels(),
        agents: async () => [],
        ensureSession: async (input) => {
            if (input.sessionId) sid = input.sessionId;
            if (input.backendSessionId === nativeId && nativeId) return nativeId;
            if (!input.backendSessionId) {
                throw Object.assign(new Error("ACP v1 adapter requires fresh canonical continuity"), { code: "unknown-session" });
            }
            await resumeSession(input.backendSessionId);
            return nativeId;
        },
        createSessionOperation: create, resetSessionOperation: create,
        sessions: async () => Object.entries(rpc.receipts).map(([operationId, id]) => ({ id, operationId, title: lastTitle || "New session", createdAt: 0, updatedAt: 0 })), history: async () => [],
        async startTurnOperation(request, operationId) {
            if (request.sessionId) sid = request.sessionId;
            if (!connected)
                return { kind: "unknown", operationId, message: "ACP runtime is disconnected and requires recovery" };
            if (active)
                return { kind: "rejected", code: "unsupported", message: "ACP adapter supports idle text turns" };
            const catalog: ModelDescriptor[] = modelSelectionUnavailable
                ? []
                : advertisedModels();
            if (request.model && (modelSelectionUnavailable || modelControl(sessionConfig).kind === "none")) {
                return { kind: "rejected", code: "unsupported", message: "This agent does not expose model selection." };
            }
            const selection = resolveModelSelection(catalog, request.model, harnessId);
            if (!selection.ok) return { kind: "rejected", code: selection.code, message: selection.message };
            const delivered = composeTurnPrompt(request.text, request.attachments);
            const prompt: Array<Record<string, unknown>> = [];
            const absolute = (path: string) => isAbsolute(path) ? path : join(context.cwd, path);
            const readBytes = (path: string) => readFile(absolute(path));
            if (delivered.images.length && agentCapabilities?.promptCapabilities?.image !== true) {
                return { kind: "rejected", code: "unsupported", message: unsupportedAttachmentMessage("image", descriptorName) };
            }
            for (const image of delivered.images) {
                try {
                    const data = await readBytes(image.localPath);
                    prompt.push({ type: "image", data: data.toString("base64"), mimeType: image.mime });
                } catch {
                    return { kind: "rejected", code: "invalid-attachment", message: "ACP image attachment could not be read" };
                }
            }
            for (const ref of request.attachments ?? []) {
                if (ref.kind === "browser-context") continue;
                const modality = attachmentModality(ref);
                if ((modality === "url" || /^https?:\/\//i.test(ref.url ?? "")) && ref.url) {
                    prompt.push({
                        type: "resource_link",
                        uri: ref.url,
                        name: ref.name,
                        ...(ref.mime ? { mimeType: ref.mime } : {}),
                    });
                    continue;
                }
                // A text file rides along as an embedded `resource` block only
                // when the agent advertises embeddedContext; otherwise the
                // server has already projected it into the prompt text.
                if (modality === "file" && agentCapabilities?.promptCapabilities?.embeddedContext === true) {
                    if (!ref.path) {
                        return { kind: "rejected", code: "invalid-attachment", message: `${ref.name} could not be read.` };
                    }
                    try {
                        const path = await confinedAttachmentPath(context.cwd, ref.path);
                        // Not text (an archive, a binary, anything too big to
                        // embed): every ACP agent takes a resource_link, so
                        // name the file instead of refusing it.
                        const link = () => prompt.push({
                            type: "resource_link",
                            uri: pathToFileURL(path).href,
                            name: ref.name,
                            ...(ref.mime ? { mimeType: ref.mime } : {}),
                            ...(typeof ref.size === "number" ? { size: ref.size } : {}),
                        });
                        if (ref.kind !== "range" && (await stat(path)).size > ACP_TEXT_SOURCE_MAX_BYTES) {
                            link();
                            continue;
                        }
                        const data = await readBoundedTextSource(path);
                        const materialized = materializeAttachmentText({
                            path: ref.path,
                            ...(ref.kind === "range" && ref.range ? { range: ref.range } : {}),
                            bytes: data,
                        });
                        if (!materialized.ok) {
                            if (ref.kind === "range") {
                                return { kind: "rejected", code: materialized.code, message: materialized.reason };
                            }
                            link();
                            continue;
                        }
                        const resourceText = materialized.truncatedBytes > 0
                            ? `${materialized.content}\n[truncated ${materialized.truncatedBytes} bytes]`
                            : materialized.content;
                        prompt.push({
                            type: "resource",
                            resource: {
                                uri: pathToFileURL(path).href,
                                ...(ref.mime ? { mimeType: ref.mime } : {}),
                                text: resourceText,
                            },
                        });
                    } catch {
                        return { kind: "rejected", code: "invalid-attachment", message: `${ref.name} could not be read.` };
                    }
                    continue;
                }
                const contentType = modality === "image" ? "image" : modality === "audio" ? "audio" : undefined;
                if (!contentType) {
                    return { kind: "rejected", code: "unsupported", message: unsupportedAttachmentMessage(modality, descriptorName) };
                }
                if (agentCapabilities?.promptCapabilities?.[contentType] !== true) {
                    return { kind: "rejected", code: "unsupported", message: unsupportedAttachmentMessage(modality, descriptorName) };
                }
                if (!ref.path) {
                    return { kind: "rejected", code: "invalid-attachment", message: `${ref.name} could not be read.` };
                }
                try {
                    const data = await readBytes(ref.path);
                    prompt.push({ type: contentType, data: data.toString("base64"), mimeType: ref.mime });
                } catch {
                    return { kind: "rejected", code: "invalid-attachment", message: `${ref.name} could not be read.` };
                }
            }
            prompt.push({ type: "text", text: delivered.text });
            // A selection saved under an alias the agent resolves itself is
            // applied as the row it names, so the agent's current value matches
            // and the change is not re-sent every turn.
            const selectedModelId = request.model ? selection.descriptor?.modelID ?? request.model.modelID : undefined;
            // ACP announces its model once per session, not per turn, so the
            // canonical turn has to publish the one that actually runs: without
            // it the live dock and the answer footer fall back to "Auto" for
            // every ACP harness even while a concrete model and level are set.
            const turnModel = () => acpTurnModelRef(harnessId, sessionConfig, request.model && selectedModelId
                ? {
                    providerID: request.model.providerID,
                    modelID: selectedModelId,
                    ...(selection.variant ? { variant: selection.variant } : {}),
                }
                : undefined);
            admittedModel = turnModel();
            active = true;
            turnId = operationId;
            progressThrottle.clear();
            text = "";
            messagePartId = "";
            messagePartOrdinal = 0;
            noticedFailure = undefined;
            order++;
            return new Promise((resolve) => {
                resolveAdmission = resolve;
                touchPromptWatchdog();
                const backendSessionId = nativeId;
                /** The agent's own record of a finished turn, bounded so a
                 * slow read cannot hold the turn open. */
                const settled = async (promptResult?: Record<string, unknown>): Promise<RuntimeEvent[]> => {
                    if (!options.settleTurn) return [];
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    const modelId = currentModelId(sessionConfig);
                    try {
                        return await Promise.race([
                            options.settleTurn({
                                backendSessionId,
                                turnId: operationId,
                                ...(promptResult ? { promptResult } : {}),
                                ...(modelId ? { modelId } : {}),
                            }).catch(() => []),
                            new Promise<RuntimeEvent[]>((resolve) => { timer = setTimeout(() => resolve([]), SETTLE_TURN_TIMEOUT_MS); timer.unref?.(); }),
                        ]);
                    } finally {
                        if (timer) clearTimeout(timer);
                    }
                };
                // The model is pushed inside the admission, not before it: an
                // agent may ask the person to confirm the switch (Hermes's
                // "Large Context Switch Warning") and hold the reply until they
                // answer. That request admits the turn, which frees the session
                // for the permission card; asked before admission, the card
                // could not be shown until a fixed request timeout failed the
                // turn. No fixed timeout here: the prompt watchdog's liveness
                // probe ends a turn whose agent stops answering.
                const sendPrompt = () => {
                    const sentAt = Date.now();
                    if (options.probeAdmission) {
                        const probe = options.probeAdmission;
                        // Read through a function: the admission resolver changes
                        // under the awaits below.
                        const unproven = () => resolveAdmission !== undefined && active && turnId === operationId;
                        void (async () => {
                            while (unproven() && Date.now() - sentAt < ADMISSION_POLL_LIMIT_MS) {
                                await new Promise((resolve) => setTimeout(resolve, ADMISSION_POLL_MS));
                                if (!unproven()) return;
                                const admitted = await probe({ backendSessionId, turnId: operationId, sentAt }).catch(() => false);
                                if (admitted && unproven()) {
                                    touchPromptWatchdog();
                                    markAccepted();
                                    return;
                                }
                            }
                        })();
                    }
                    void rpc.request<{
                        stopReason: string;
                    }>("session/prompt", { sessionId: nativeId, prompt }, 0).then(async (result) => {
                        if (!active || turnId !== operationId) return;
                        clearPromptWatchdog();
                        markAccepted();
                        finishMessagePart();
                        const extra = await settled(result && typeof result === "object" ? result as unknown as Record<string, unknown> : undefined);
                        if (!active || turnId !== operationId) return;
                        for (const event of extra) emit(event);
                        active = false;
                        admittedModel = undefined;
                        order++;
                        const failed = result.stopReason === "cancelled" ? undefined : noticedFailure;
                        noticedFailure = undefined;
                        emit(failed
                            ? {
                                type: "turn/stopped",
                                turnId,
                                reason: "error",
                                error: failed.message,
                                ...(failed.code ? { code: failed.code } : {}),
                                ...(failed.retry ? { retry: failed.retry } : {}),
                            }
                            : { type: "turn/stopped", turnId, reason: result.stopReason === "cancelled" ? "aborted" : "completed", ...(result.stopReason === "max_tokens" ? { outputLimit: true as const } : {}) });
                        for (const cb of lifecycle)
                            cb({ type: "stream-connected", authorityId: rpc.authorityId, generation: rpc.generation });
                    }, async (error) => {
                        if (!active || turnId !== operationId) return;
                        clearPromptWatchdog();
                        const rejected = (error as {
                            code?: string;
                        }).code === "runtime-rejected";
                        const failure = rejected ? options.classifyPromptFailure?.({
                            ...(typeof (error as { rpcCode?: unknown }).rpcCode === "number" ? { rpcCode: (error as { rpcCode: number }).rpcCode } : {}),
                            message: (error as { remoteMessage?: string }).remoteMessage ?? "",
                            ...((error as { rpcData?: unknown }).rpcData === undefined ? {} : { data: (error as { rpcData?: unknown }).rpcData }),
                        }) : undefined;
                        // A turn the agent ran and then failed is an admitted turn
                        // with an error ending, not a refused prompt.
                        if (failure?.admitted) {
                            markAccepted();
                            finishMessagePart();
                            const extra = await settled();
                            if (!active || turnId !== operationId) return;
                            for (const event of extra) emit(event);
                        }
                        const pendingAdmission = resolveAdmission;
                        resolveAdmission = undefined;
                        if (pendingAdmission) {
                            pendingAdmission(failure
                                ? { kind: "rejected", code: promptRejectionCode(failure.code), message: failure.message }
                                : rejected ? { kind: "rejected", code: "runtime-rejected", message: "ACP rejected the prompt" } : { kind: "unknown", operationId, message: "ACP response was lost" });
                        }
                        active = false;
                        admittedModel = undefined;
                        order++;
                        // Once admission was observed, every failed prompt must
                        // close the canonical turn even when the native outcome is
                        // unknown. Before admission, the durable operation records
                        // rejection/uncertainty instead.
                        if (!pendingAdmission) {
                            emit({
                                type: "turn/stopped",
                                turnId,
                                reason: "error",
                                error: failure?.message ?? (rejected ? "ACP rejected the prompt" : "ACP response was lost before a terminal result"),
                                ...(failure?.code ? { code: failure.code } : !rejected ? { code: "unknown" as const } : {}),
                                ...(failure?.retry ? { retry: failure.retry } : {}),
                            });
                        }
                    });
                };
                if (!selectedModelId) {
                    sendPrompt();
                    return;
                }
                void applySelection(selectedModelId, selection.variant, 0).then((applied) => {
                    if (!active || turnId !== operationId) return;
                    if (applied.ok) {
                        desiredModelId = selectedModelId;
                        desiredVariant = selection.variant;
                        admittedModel = turnModel();
                        sendPrompt();
                        return;
                    }
                    clearPromptWatchdog();
                    const pendingAdmission = resolveAdmission;
                    resolveAdmission = undefined;
                    active = false;
                    admittedModel = undefined;
                    order++;
                    if (pendingAdmission) pendingAdmission({ kind: "rejected", code: applied.code, message: applied.message });
                    else emit({ type: "turn/stopped", turnId: operationId, reason: "error", error: applied.message });
                });
            });
        },
        startTurn: async () => { throw new Error("operation-aware admission required"); },
        async abort() { rpc.notify("session/cancel", { sessionId: nativeId }); for (const request of pending.values())
            request.resolve({ outcome: { outcome: "cancelled" } }); pending.clear(); },
        async abortOperation(_sid, operationId) { await runtime.abort(context.sessionId!); return { kind: "unknown", operationId, message: "ACP cancellation has no acknowledgement; waiting for the prompt result" }; },
        async replyPermission(_sid, requestId, reply) {
            const request = pending.get(requestId);
            if (!request)
                throw Object.assign(new Error("permission not found"), { code: "not-found" });
            const kind = reply === "reject" ? "reject_once" : reply === "always" ? "allow_always" : "allow_once";
            const option = request.options.find((option) => option.kind === kind);
            if (!option && reply !== "reject")
                throw Object.assign(new Error("The agent does not offer this permission choice"), { code: "runtime-rejected" });
            pending.delete(requestId);
            request.resolve(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } });
        },
        // `pending` is the agent's own open request; without it nothing waits
        // for this answer, so say so instead of leaving the request unknown
        // (an unknown answer is never retried and blocks every later send).
        replyPermissionOperation: async (_sid, requestId, reply, operationId) => !pending.has(requestId)
            ? { kind: "rejected", code: "not-found", message: "The agent is no longer waiting for this permission" }
            : mutate(operationId, async () => { await runtime.replyPermission(context.sessionId!, requestId, reply); return {}; }),
        replyQuestion: async () => { throw Object.assign(new Error("questions unsupported"), { code: "unsupported" }); },
        endpoint: async () => endpoint, protocol: async () => "legacy",
        reconcile: async (binding) => ({ ...endpoint, backendSessionId: binding.backendSessionId!, reconciliationOrdinal: binding.reconciliationOrdinal ?? 0,
            state: { value: !connected || binding.backendSessionId !== nativeId ? "unknown" : active ? "running" : "idle", comparison: { domain: rpc.authorityId, order: ++order }, ...(createId && !accepted.length ? { causalOperationId: createId } : {}) },
            completeness: { events: "partial", permissions: connected ? "complete" : "unverifiable", questions: "complete" },
            events: [], permissions: [...pending].map(([requestId, p]) => ({ requestId, permission: p.permission, patterns: p.patterns })), questions: [], acceptedOperations: accepted,
        }),
        releaseExecution: (binding, operationId) => mutate(operationId, async () => { if ((binding.authorityId !== rpc.authorityId || binding.generation !== rpc.generation) && !rpc.releasedAuthorities.some((proof) => proof.authorityId === binding.authorityId && proof.generation === binding.generation))
            throw new Error("authority mismatch"); if (!binding.backendSessionId || binding.backendSessionId !== nativeId)
            throw Object.assign(new Error("release requires the native backend session"), { code: "unknown-session" }); await rpc.close(); return { authorityId: binding.authorityId, generation: binding.generation, backendSessionId: binding.backendSessionId }; }),
        onEvent: (cb) => { listeners.add(cb); return { dispose: () => { listeners.delete(cb); } }; },
        onLifecycle: (cb) => { lifecycle.add(cb); return { dispose: () => { lifecycle.delete(cb); } }; },
        dispose: () => { clearPromptWatchdog(); return rpc.close(); },
    };
    return runtime;
}
