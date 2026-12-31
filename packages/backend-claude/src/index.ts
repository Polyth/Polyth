import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRuntime, HarnessContext, JsonObject, ModelDescriptor, ModelRef, MutationOutcome, RateLimitRetryHint, RuntimeBackgroundTask, RuntimeCommandDescriptor, RuntimeEvent, RuntimeObservation, RuntimeSnapshot, TokenUsage, WorkspaceContext } from "@polyth/contracts";
import { boundToolError, createToolProgressThrottle, runtimeEventHasTurnContent } from "@polyth/contracts";
import { createTodoToolTracker } from "@polyth/todos";
import { redactSecrets } from "@polyth/plugins";
import { claudeForkPoint } from "./history.ts";
import { agentBetaEnabled, attachmentModality, recordedNativeContinuity, composeTurnPrompt, contextWindowTelemetry, createProcessAuthority, deltaCost, deltaTokenUsage, isPlaceholderTitle, normalizeTokenUsage, resolveModelSelection, unsupportedAttachmentMessage, withLaunchEnv, withLaunchSandboxPaths } from "@polyth/harness-runtime";
import type { AccountInfo, EffortLevel, SDKUserMessage, Query, PermissionResult, Settings, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import {
    acknowledgeCapabilityApplication,
    captureCapabilityLaunch,
    provisioningTarget,
    releaseCapabilityLaunch,
} from "@polyth/harness-runtime";
import { claudeConfigDir } from "./preferences.ts";
import { dropPrivateClaudeFile, privateClaudeFile, refusedClaudeResume, refusedPrivateFile, returnClaudeSideFiles, startPrivateClaudeFile, takeClaudeSideFiles } from "./privateHistory.ts";
import {claudeAuthFingerprint, claudeCliVersion, claudeMcpServersDelivery, claudeModelDescriptors, claudePluginDelivery, discoverClaudeModels, invalidateClaudeModelCache, peekClaudeModels, CLAUDE_ULTRACODE_VARIANT} from "./discovery.ts";
import { countsWithoutBilling, createContextBreakdownCache, groupClaudeContext, usesCustomEndpoint } from "./contextBreakdown.ts";
import { claudeOverlays, removeClaudeMcpConfigFiles, writeClaudeMcpConfigFile } from "./provisioner.ts";
import type { RemoteHandsSession } from "./remoteHands.ts";
import { withTurnNotices } from "./turnNotices.ts";
import { CLAUDE_QUESTION_DISMISSED, CLAUDE_QUESTION_TOOL, CLAUDE_QUESTION_UNREADABLE, claudeQuestionAnswers, claudeQuestionItems, parseClaudeQuestions, type ClaudeQuestion } from "./questions.ts";

/** How many unadmitted model events may pass before the native loop is
 *  interrupted. Bounded so a stray loop cannot spend a provider turn budget
 *  while Polyth refuses to own it. */
const UNADMITTED_INTERRUPT_AFTER = 25;
/** How long a turn waits for an interrupted unadmitted loop to finish. */
const UNADMITTED_SETTLE_MS = 10_000;
/** A firing `ScheduleWakeup` is a plain queued prompt with no task notification
 *  to hand off as a Polyth wake, so its loop is refused and interrupted while
 *  the agent waits for it. The cron tools make the same promise of a later
 *  prompt and go with it. */
const NATIVE_SCHEDULING_TOOLS = ["ScheduleWakeup", "CronCreate", "CronDelete", "CronList"];
/** Claude Code (2.1.3xx) leaves TodoWrite/TaskCreate out for current models
 *  (Opus/Sonnet 5.x, Fable) unless this is set. Polyth renders those native
 *  todos in the timeline, status and island, and its todo rule names them, so
 *  without the opt-in the agent has to ToolSearch for the deferred
 *  `polyth_todo` MCP tool first. An operator's explicit value wins. */
export function claudeChildEnv(
    env: Record<string, string | undefined>,
    launch: { claudeAiConnectors?: boolean; reminders?: boolean } = {},
): Record<string, string | undefined> {
    return {
        ...env,
        ...(env.CLAUDE_CODE_ENABLE_TODO_TOOLS === undefined ? { CLAUDE_CODE_ENABLE_TODO_TOOLS: "true" } : {}),
        // Claude Code's own auto-memory (a MEMORY.md index loaded into every
        // first request, plus its "# Memory" instructions) duplicates Polyth
        // project memory, which every harness shares; with it on, a long
        // index cost ~4k tokens per Claude start. An operator's explicit
        // value wins.
        ...(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY === undefined ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } : {}),
        // Claude Code fetches the account's claude.ai connectors itself and
        // lists every one of their tools; this is its documented per-session
        // opt-out. An operator's explicit value wins.
        ...(launch.claudeAiConnectors === false && env.ENABLE_CLAUDEAI_MCP_SERVERS === undefined
            ? { ENABLE_CLAUDEAI_MCP_SERVERS: "false" }
            : {}),
        // The notes the CLI adds to the conversation by itself: "the task
        // tools haven't been used recently" and "the user hasn't heard from
        // you in a while". Both variables are undocumented; the values come
        // from the CLI's own schema (`baseline`/`off`, and a boolean) and were
        // checked against 2.1.351 and 2.1.358. An operator's explicit value wins.
        ...(launch.reminders === false && env.CLAUDE_CODE_TODO_REMINDER_MODE === undefined
            ? { CLAUDE_CODE_TODO_REMINDER_MODE: "off" }
            : {}),
        ...(launch.reminders === false && env.CLAUDE_CODE_SILENT_TURN_REMINDER === undefined
            ? { CLAUDE_CODE_SILENT_TURN_REMINDER: "0" }
            : {}),
    };
}
/** Inside a person's file sandbox the host home is the person's own, so the
 *  folder with this launch's login has to be named: the extra account's
 *  `CLAUDE_CONFIG_DIR`, or for the default harness the host's own (a
 *  server-wide `CLAUDE_CONFIG_DIR`, else `~/.claude`). It is read and written
 *  (login, settings, transcripts); people who share a login share what is in
 *  it. The `~/.claude.json` beside the default folder is replaced by rename and
 *  cannot be shared as a file: the person gets their own. The plugin Polyth
 *  materialized and the MCP config files it wrote are only read. No-op without
 *  a sandbox. */
export function claudeSandboxedEnv(
    env: NodeJS.ProcessEnv,
    accountDir: string | undefined,
    plugins: ReadonlyArray<{ path: string }> | undefined,
    mcpConfigFiles: Iterable<string>,
    /** Where Polyth keeps this one private chat; never the folder above it. */
    privateHistoryDir?: string,
): NodeJS.ProcessEnv {
    return withLaunchSandboxPaths(env, {
        readWrite: [accountDir ?? (env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), ".claude")), privateHistoryDir],
        readOnly: [...(plugins ?? []).map((plugin) => plugin.path), ...mcpConfigFiles],
    });
}
/** A `/compact` reports its outcome in a status message; the CLI's closing
 *  `result` normally follows at once. Stop waiting for it after this long. */
const COMPACTION_RESULT_GRACE_MS = 5_000;
/** Claude Code's fixed opening of the user message that carries its summary. */
const COMPACT_SUMMARY_PREFIX = "This session is being continued from a previous conversation";
const MAX_COMPACT_SUMMARY_CHARS = 8_000;

/** The summary part of Claude Code's post-compaction user message. */
export function claudeCompactSummary(content: unknown): string | undefined {
    const text = typeof content === "string"
        ? content
        : Array.isArray(content)
            ? content.map((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text"
                ? String((block as { text?: unknown }).text ?? "")
                : "").join("\n")
            : "";
    if (!text.trimStart().startsWith(COMPACT_SUMMARY_PREFIX)) return undefined;
    const marker = text.indexOf("Summary:");
    const summary = (marker >= 0 ? text.slice(marker + "Summary:".length) : text).trim();
    if (!summary) return undefined;
    return summary.length > MAX_COMPACT_SUMMARY_CHARS
        ? `${summary.slice(0, MAX_COMPACT_SUMMARY_CHARS - 1).trimEnd()}…`
        : summary;
}
type TaskNotification = {
    uuid: string;
    task_id: string;
    status: string;
    summary?: string;
    output_file?: string;
    skip_transcript?: boolean;
    ambient?: boolean;
};
/** The background-task frames of Claude Code's stream this adapter reads. */
type BackgroundTaskFrame = {
    uuid: string;
    subtype: string;
    task_id?: string;
    description?: string;
    task_type?: string;
    is_backgrounded?: boolean;
    ambient?: boolean;
    skip_transcript?: boolean;
    patch?: { status?: string; is_backgrounded?: boolean };
    tasks?: Array<{ task_id?: unknown; task_type?: unknown; description?: unknown; ambient?: unknown }>;
};
const BACKGROUND_TASK_ENDED = new Set(["completed", "failed", "killed"]);
/** The prompt Polyth sends for background work that settled while idle. */
const backgroundTaskWakeText = (note: TaskNotification): string => [
    "A background task you started has finished while no turn was running.",
    `Task: ${note.task_id}`,
    `Status: ${note.status}`,
    ...(note.summary ? [`Summary: ${note.summary}`] : []),
    ...(note.output_file ? [`Output file: ${note.output_file}`] : []),
    "",
    "Read its result and continue your task.",
].join("\n");
export { claudeOverlays, createClaudeProvisioner } from "./provisioner.ts";
export { claudeAuthFingerprint, claudeModelDescriptors, discoverClaudeModels, invalidateClaudeModelCache } from "./discovery.ts";
type Sdk = Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "query" | "getSessionInfo" | "forkSession">;
const claudeExecutable = (): string => process.env.POLYTH_CLAUDE_BIN ?? "claude";
/** How much of a Claude Code process's stderr is kept for a start failure. */
const STDERR_TAIL_CHARS = 2_048;
/** How long a private chat's file may take to open in a new process. Below the
 *  server's own 60 s, so a slow start is reported as one that did not happen. */
const KEPT_RESUME_TIMEOUT_MS = 45_000;
/** A process that failed may still be writing down why. */
const STDERR_DRAIN_MS = 1_000;
/** `work`, or a rejection made by `late` after `ms`. */
const within = async <T>(work: Promise<T>, ms: number, late: () => Error): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([work, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(late()), ms); })]);
    }
    finally { clearTimeout(timer); }
};
const TOOL_USE_ERROR_OPEN = "<tool_use_error>";
const TOOL_USE_ERROR_CLOSE = "</tool_use_error>";
/** Why a tool call failed, from its `tool_result` content: a string or blocks.
 *  The CLI wraps its own refusals in `<tool_use_error>`. */
function toolFailureText(content: unknown): string {
    let text = (typeof content === "string"
        ? content
        : Array.isArray(content)
            ? content.flatMap((part) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n")
            : "").trim();
    if (text.startsWith(TOOL_USE_ERROR_OPEN)) {
        text = text.slice(TOOL_USE_ERROR_OPEN.length);
        if (text.endsWith(TOOL_USE_ERROR_CLOSE)) text = text.slice(0, -TOOL_USE_ERROR_CLOSE.length);
    }
    return boundToolError(text) || "Tool failed";
}

/**
 * A start failure in Claude Code's own words. The SDK reports only "process
 * exited with code 1"; the reason (a refused gateway, a bad setting, a missing
 * login) is on stderr. Its last lines join the message on one line, redacted,
 * so the ledger and the person's "Copy error" report can name it.
 */
export const claudeStartFailureReason = (message: string, stderr: string): string => {
    const tail = redactSecrets(stderr).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-3).join(" · ");
    return tail ? `${message} (stderr: ${tail.slice(-300)})` : message;
};
const protectClaudeMcpConfigArgs = (
    context: HarnessContext,
    args: readonly string[],
    protectedFiles: Set<string>,
): string[] => {
    const protectedArgs = [...args];
    const protect = (value: string): string => {
        const trimmed = value.trim();
        if (!trimmed.startsWith("{")) return value;
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
        } catch {
            throw new Error("Claude SDK produced an invalid MCP configuration");
        }
        const path = writeClaudeMcpConfigFile(context, trimmed);
        protectedFiles.add(path);
        return path;
    };
    for (let index = 0; index < protectedArgs.length; index++) {
        const arg = protectedArgs[index]!;
        if (arg === "--mcp-config" && index + 1 < protectedArgs.length) {
            protectedArgs[index + 1] = protect(protectedArgs[index + 1]!);
            index++;
        } else if (arg.startsWith("--mcp-config=")) {
            protectedArgs[index] = `--mcp-config=${protect(arg.slice("--mcp-config=".length))}`;
        }
    }
    return protectedArgs;
};
export const CLAUDE_CAPABILITIES = {
    streaming: true, permissions: true, questions: true, compaction: true, autoCompactionSwitch: true, subagents: false,
    steering: false, resume: true, usage: true, cost: true, fork: false, mcp: true,
    title: "native" as const,
    attachments: { modalities: {
        image: "native" as const,
        pdf: "native" as const,
        // The SDK's user content blocks cover image and document (PDF) only, so
        // a text file is delivered by the server's prompt projection.
        file: "emulated" as const,
        audio: "unsupported" as const,
        url: "unsupported" as const,
    } },
    commands: { discovery: "native" as const, invoke: "raw-native-input" as const },
    contextOccupancy: "native" as const,
    promptSuggestions: true,
};
const usageFromModelUsage = (usage: Record<string, { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number }>): TokenUsage => {
    let input = 0; let output = 0; let cacheRead = 0; let cacheWrite = 0;
    for (const row of Object.values(usage)) {
        input += row.inputTokens ?? 0;
        output += row.outputTokens ?? 0;
        cacheRead += row.cacheReadInputTokens ?? 0;
        cacheWrite += row.cacheCreationInputTokens ?? 0;
    }
    return normalizeTokenUsage({ input, output, cacheRead, cacheWrite });
};
/** Anthropic `input_tokens` excludes cache reads and writes, so the four
 * counters are independent and a running query total only ever grows. */
const usageRegressed = (current: TokenUsage, previous: TokenUsage): boolean =>
    current.input < previous.input
    || current.output < previous.output
    || (current.cacheRead ?? 0) < (previous.cacheRead ?? 0)
    || (current.cacheWrite ?? 0) < (previous.cacheWrite ?? 0);
const usageIsEmpty = (usage: TokenUsage): boolean =>
    !usage.input && !usage.output && !usage.cacheRead && !usage.cacheWrite;
const addUsage = (a: TokenUsage | undefined, b: TokenUsage): TokenUsage => normalizeTokenUsage({
    input: (a?.input ?? 0) + b.input,
    output: (a?.output ?? 0) + b.output,
    cacheRead: (a?.cacheRead ?? 0) + (b.cacheRead ?? 0),
    cacheWrite: (a?.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
});
/** Anthropic stream usage: `message_start` carries the request's input side,
 *  `message_delta` the final (cumulative) counters, and may repeat input ones. */
type StreamUsage = {
    input_tokens?: number | null;
    output_tokens?: number | null;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
    /** Which cache lifetime the write went to. Claude Code writes 1 hour on a
     *  subscription within its limits and 5 minutes on an API key. */
    cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
};
/** Lifetime of the cache a request wrote; undefined when it wrote none. The
 *  shorter tier wins when one request wrote both: it lapses first. */
const requestCacheTtlMs = (start: StreamUsage | undefined, end: StreamUsage | undefined): number | undefined => {
    const split = end?.cache_creation ?? start?.cache_creation;
    if ((split?.ephemeral_5m_input_tokens ?? 0) > 0) return 5 * 60_000;
    if ((split?.ephemeral_1h_input_tokens ?? 0) > 0) return 60 * 60_000;
    return undefined;
};
const requestUsage =(start: StreamUsage | undefined, end: StreamUsage | undefined): TokenUsage => normalizeTokenUsage({
    input: end?.input_tokens ?? start?.input_tokens,
    output: end?.output_tokens ?? start?.output_tokens,
    cacheRead: end?.cache_read_input_tokens ?? start?.cache_read_input_tokens,
    cacheWrite: end?.cache_creation_input_tokens ?? start?.cache_creation_input_tokens,
});
/** The CLI labels its own locally generated messages (API errors, rate-limit
 *  notices) with this model id. It names no model the session runs on. */
const SYNTHETIC_MODEL_ID = "<synthetic>";
const anthropicModel = (modelID: unknown): ModelRef | undefined =>
    typeof modelID === "string" && modelID && modelID !== SYNTHETIC_MODEL_ID
        ? { providerID: "anthropic", modelID }
        : undefined;
/** Mid-turn context probes are answered locally by the CLI (`summary` detail
 *  makes no token-count calls), but one per request is still more than the
 *  gauge needs during a long tool loop. */
const CONTEXT_PROBE_INTERVAL_MS = 10_000;
/** The context card shows the total alone when the count takes longer. */
const CONTEXT_BREAKDOWN_TIMEOUT_MS = 15_000;
const toNativeCommands = (
    harnessId: string,
    commands: Array<{ name: string; description?: string; argumentHint?: string }>,
    skillAliases?: ReadonlyMap<string, string>,
): RuntimeCommandDescriptor[] =>
    commands.map((cmd) => {
        const alias = skillAliases?.get(cmd.name);
        return {
            id: `native:${harnessId}:${cmd.name}`,
            name: cmd.name,
            ...(alias && alias !== cmd.name ? { aliases: [alias] } : {}),
            ...(cmd.description ? { description: cmd.description } : {}),
            ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint, acceptsArguments: true } : {}),
            owner: "native",
            harnessId,
            invocation: "raw-native-input",
            availability: "session",
        };
    });
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Resolve the canonical workspace membership into Claude's native directory
 * allowlist. Public turn input never supplies paths: these rows are already
 * server-resolved and must belong to this exact project/session. */
export function claudeWorkspaceDirectories(context: HarnessContext, workspace: WorkspaceContext | undefined, canonicalSessionId: string = context.sessionId ?? ""):
    { ok: true; additionalDirectories: string[] } | { ok: false; message: string } {
    if (!workspace) return { ok: true, additionalDirectories: [] };
    if (workspace.projectId !== context.projectId || workspace.sessionId !== canonicalSessionId || (context.sessionId !== undefined && context.sessionId !== canonicalSessionId)) {
        return { ok: false, message: "Claude workspace does not belong to this project or session" };
    }
    if (workspace.repositories.length > 128) return { ok: false, message: "Claude workspace contains too many repository roots" };
    if (!isAbsolute(context.cwd) || context.cwd.includes("\0")) return { ok: false, message: "Claude execution root must be absolute and NUL-free" };
    const cwd = resolve(context.cwd);
    const roots = new Set<string>();
    let hasExecutionRoot = false;
    for (const repository of workspace.repositories) {
        if (repository.path.includes("\0")) return { ok: false, message: "Claude workspace contains a NUL path" };
        if (repository.state !== "ready") continue;
        if (!isAbsolute(repository.path)) return { ok: false, message: "Claude workspace contains a non-absolute repository root" };
        const root = resolve(repository.path);
        roots.add(root);
        if (root === cwd) hasExecutionRoot = true;
        if (roots.size > 128) return { ok: false, message: "Claude workspace contains too many repository roots" };
    }
    if (!hasExecutionRoot) return { ok: false, message: "Claude workspace does not authorize its execution root" };
    roots.delete(cwd);
    return { ok: true, additionalDirectories: [...roots] };
}
/** Claude Code waits up to ~2s for an in-flight OAuth refresh on shutdown; the
 * SDK keeps a matching 2s grace before it signals the transport. Wait a little
 * longer than that before the process authority's containment release. */
const CLAUDE_SHUTDOWN_GRACE_MS = 4_000;
/** The shared ~/.claude refresh lock stays contended for its 60s staleness
 * window after the holder dies. The CLI's own guidance is to retry in a minute. */
const CLAUDE_OAUTH_REFRESH_LOCK_RE = /Failed to refresh OAuth token: another Claude Code process/i;
/** A model request that died on the wire (the CLI's Bun fetch reports e.g.
 * "ECONNRESET: The socket connection was closed unexpectedly") once Claude
 * Code's own retries gave up. Tools run locally and finish before the next
 * request, so only a model call was lost: a bounded resend is safe. */
/** The CLI's refusal once a conversation no longer fits. With its own compaction
 *  on it compacts instead, when the next message no longer fits (not at the
 *  threshold getContextUsage reports). With it off it refuses from about 88% of a
 *  200k window, and every later message too, until a compaction. Measured on Haiku 4.5. */
const CLAUDE_CONTEXT_FULL_RE = /\bprompt is too long\b/i;
const CLAUDE_TRANSPORT_FAILURE_RE = /\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET)\b|socket connection was closed unexpectedly|socket hang up|\bfetch failed\b|\bConnection error\b|\bRequest timed out\b/i;
/** The provider is briefly at capacity. Claude Code retries a 529 itself a few
 *  times; once it gives up, its own line is the only evidence left ("API Error:
 *  529 Overloaded. This is a server-side issue, usually temporary — try again in
 *  a moment."). Nothing about this conversation is broken and the refused
 *  request reached no model, so the server's capacity ladder resends it. */
const CLAUDE_OVERLOADED_RE = /\b(?:503|529|overloaded_error)\b|\boverload(?:ed)?\b|at capacity|server is busy|temporarily unable to process/i;
/** The SDK owns its protocol; Polyth owns the SDK's native child process and
 * records only public dialogue/tool outcomes. It never consumes thinking. */
export interface ClaudeRuntimeOptions {
    /** Harness id this runtime serves; each Claude account is its own harness. */
    harnessId?: string;
    /** Model-cache identity of the account's credential source. */
    authFingerprint?: string;
    /** Space preferences read when a native query starts. Absent means
     * Polyth's defaults: suggestions on, no inherited native skills. */
    launchPreferences?: () => Promise<ClaudeLaunchPreferences>;
    /** The project is on an SSH host while this runtime runs here: Claude Code
     *  works in a local placeholder directory and reaches the project through
     *  Polyth's remote workspace tools (remoteHands.ts). */
    remoteWorkspace?: ClaudeRemoteWorkspace;
    /** The extra account's `CLAUDE_CONFIG_DIR`: its login, settings and
     *  transcripts. Absent for the default harness, which uses the host's. */
    accountDir?: string;
    /** Replaces KEPT_RESUME_TIMEOUT_MS; a test's seam. */
    resumeTimeoutMs?: number;
    /** Takes the notices waiting for a chat whose turn is running, to add them
     *  after its current step (turnNotices.ts). */
    takeNotices?: (sessionId: string) => Promise<string | undefined>;
}
export interface ClaudeRemoteWorkspace {
    /** Local, empty directory the CLI runs in; its transcripts key on it. */
    localCwd: string;
    /** Opens the host tools, policy and delivery bridge for one native
     *  session; `resume` tells the project's SessionStart hooks which it is. */
    open(nativeSessionId: string, start: { resume: boolean }): Promise<RemoteHandsSession>;
    /** A project file's bytes on the host (attachments live there). */
    readFile(path: string): Promise<Uint8Array>;
}
export interface ClaudeLaunchPreferences {
    /** Ask Claude Code for a predicted next prompt after each turn. */
    promptSuggestions: boolean;
    /** Offer Claude Code's own (user, project and plugin) skills. */
    inheritSkills: boolean;
    /** Inherited skills that stay hidden from the model and the slash menu. */
    mutedSkills: readonly string[];
    /** Let Claude Code fetch the account's claude.ai connectors. Absent means yes. */
    claudeAiConnectors?: boolean;
    /** Let Claude Code add its own reminders to the conversation. Absent means yes. */
    reminders?: boolean;
}
export const DEFAULT_CLAUDE_LAUNCH_PREFERENCES: ClaudeLaunchPreferences = { promptSuggestions: true, inheritSkills: false, mutedSkills: [], claudeAiConnectors: true, reminders: true };

/** The pinned Agent SDK's Settings type predates Claude Code's session-scoped
 * `ultracode` flag. The CLI accepts it through the same settings layer, so the
 * augmentation stays local rather than widening every SDK settings object. */
type ClaudeLaunchSettings = Settings & { ultracode?: boolean };
type ClaudeFlagSettings = Parameters<Query["applyFlagSettings"]>[0] & { ultracode?: boolean | null };
/** `null` clears the session's override, back to the person's own Claude Code setting. */
type ClaudeAutoCompactFlag = Omit<ClaudeFlagSettings, "autoCompactEnabled"> & { autoCompactEnabled: boolean | null };

/** Map a picker variant to the SDK's effort and ultracode flags. Ultracode is
 * a separate session setting, not an effort level; selecting it runs at xhigh. */
const claudeVariantFlags = (variant: string | undefined): { effort?: EffortLevel; ultracode: boolean } =>
    variant === CLAUDE_ULTRACODE_VARIANT
        ? { effort: "xhigh", ultracode: true }
        : { effort: variant as EffortLevel | undefined, ultracode: false };
/** Native skill options for one launch. Without inheritance an explicit
 * allowlist keeps unrelated user/global skills out of this Space-private
 * session; with it every discovered skill loads except the muted ones. */
export function claudeSkillLaunchOptions(
    preferences: Pick<ClaudeLaunchPreferences, "inheritSkills" | "mutedSkills">,
    polythSkills: readonly string[],
): { skills: string[] | "all"; settings?: { skillOverrides: Record<string, "off"> } } {
    if (!preferences.inheritSkills) return { skills: [...polythSkills] };
    const muted = preferences.mutedSkills.filter((name) => !polythSkills.includes(name));
    return {
        skills: "all",
        ...(muted.length ? { settings: { skillOverrides: Object.fromEntries(muted.map((name) => [name, "off" as const])) } } : {}),
    };
}
export async function createClaudeRuntime(context: HarnessContext, sdk: Sdk, authority: Awaited<ReturnType<typeof createProcessAuthority>>, options: ClaudeRuntimeOptions = {}): Promise<AgentRuntime> {
    const runtimeOptions = options;
    const harnessId = options.harnessId ?? "claude";
    const authFingerprint = options.authFingerprint ?? claudeAuthFingerprint();
    /** Where the CLI itself runs: the project, or its local placeholder when
     *  the project is on an SSH host. */
    const sdkCwd = options.remoteWorkspace?.localCwd ?? context.cwd;
    let remoteHands: RemoteHandsSession | undefined;
    let query: Query | undefined;
    const protectedMcpConfigFiles = new Set<string>();
    let nativeId = "";
    let active = "";
    let nativeModel: ModelRef | undefined;
    let connected = true;
    let order = 0;
    let createId = "";
    let reconciliationOrdinal = 0;
    let wake: (() => void) | undefined;
    const inputs: SDKUserMessage[] = [];
    let admission: (() => void) | undefined;
    /** Model output the SDK produced with no Polyth turn behind it: a leg that
     *  is still looping after its turn closed, a resumed native thread Polyth
     *  never re-admitted, or a loop the SDK started on its own. It is never
     *  reported as session content. */
    let unadmittedEvents = 0;
    /** A native loop with no Polyth turn behind it is running right now. A turn
     *  submitted meanwhile waits for it to settle, or the loop's events and its
     *  result would be attributed to (and close) the newly admitted turn. */
    let unadmittedLoop: { settled: Promise<void>; settle(): void } | undefined;
    /** Background work settled while idle and was handed to Polyth as a wake
     *  request; the CLI's own loop for it is redundant and is stopped at once. */
    let wakeHandedOff = false;
    /** This process's live background work that will report back (ambient
     *  watchers excluded). Polyth keeps it durably: if the process ends first
     *  the work can never report, and Polyth wakes the session to say so. */
    const backgroundTasks = new Map<string, RuntimeBackgroundTask>();
    /** The CLI sends the full set (`background_tasks_changed`); once seen it
     *  is the only source. Older CLIs only send the start/settle edges. */
    let backgroundLevelSeen = false;
    const startedTasks = new Map<string, RuntimeBackgroundTask>();
    let backgroundRevision = 0;
    /** A `/compact` Polyth asked for. It is not a turn: what the CLI streams
     *  while it summarizes is never session content. `confirm` answers the
     *  operation until Claude reports that it started compacting. */
    let compaction: {
        operationId: string;
        confirm?: (outcome: MutationOutcome<{ completion?: "pending" }>) => void;
        outcome?: "success" | "failed";
        boundary?: boolean;
    } | undefined;
    /** A native compaction boundary waiting for its summary message. */
    let pendingBoundary: string | undefined;
    const noteUnadmittedLoop = () => {
        if (!unadmittedLoop) {
            let settle!: () => void;
            const settled = new Promise<void>((resolve) => { settle = resolve; });
            unadmittedLoop = { settled, settle };
        }
        if (wakeHandedOff) {
            wakeHandedOff = false;
            void query?.interrupt().catch(() => {});
        }
    };
    const settleUnadmittedLoop = () => {
        const loop = unadmittedLoop;
        unadmittedLoop = undefined;
        loop?.settle();
    };
    const accepted: NonNullable<RuntimeSnapshot["acceptedOperations"]> = [];
    const events: RuntimeSnapshot["events"] = [];
    const listeners = new Set<(sid: string, event: RuntimeEvent) => void>();
    // Route events to the canonical session named by the operation. A runtime
    // created for a workspace (no session at creation, e.g. utility work) would
    // otherwise emit to `undefined` and every listener would drop the event.
    let sid = context.sessionId ?? "";
    const observations = new Set<(sid: string, event: RuntimeObservation) => void>();
    const lifecycle = new Set<Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0]>();
    let lastUsage: TokenUsage | undefined;
    let lastCost: number | undefined;
    let lastResultId = "";
    /** One usage sample per completed main-thread API request, reported while
     *  the turn runs. The result's cumulative `modelUsage` then contributes only
     *  what these samples did not cover (side models, unstreamed requests). */
    let requestStartUsage: StreamUsage | undefined;
    let requestEndUsage: StreamUsage | undefined;
    let requestModel: ModelRef | undefined;
    let requestOrdinal = -1;
    let streamedUsage: TokenUsage | undefined;
    let contextProbeSeq = 0;
    let contextProbeInFlight = false;
    let lastContextProbeAt = 0;
    let lastTitle = "";
    let titleProbeInFlight = false;
    let titleProbeAgain = false;
    let pendingRetry: RateLimitRetryHint | undefined;
    /** The last rejection the CLI reported. It sends `rate_limit_event` only
     *  when the limit state changes, so a later turn that runs into the same
     *  limit gets just the `rate_limit` synthetic message; this supplies its
     *  reset time. */
    let rejectedLimit: RateLimitRetryHint | undefined;
    /** Text the CLI wrote itself (`<synthetic>` model), held until the turn's
     *  result: a provider-limit stop shows the resume notice instead of this
     *  "You've hit your limit" line; any other outcome publishes it as before. */
    let syntheticNotices: Array<{ key: string; text: string }> = [];
    /** The CLI's "conversation is full" line: the stop reports it as `context-full`,
     *  so raw English never becomes the agent's answer. */
    let contextFullNotice: { key: string; text: string } | undefined;
    let resolveStreamFinished!: () => void;
    const streamFinished = new Promise<void>((resolve) => { resolveStreamFinished = resolve; });
    let streamLoopActive = false;
    let streamMessageOrdinal = -1;
    let streamEventOrdinal = 0;
    const streamPartIds = new Map<number, string>();
    const streamThinkingIndexes = new Set<number>();
    const finalizedStreamPartIds = new Set<string>();
    const nativeCommands: RuntimeCommandDescriptor[] = [];
    // TodoWrite (full list) and TaskCreate/TaskUpdate/TaskList (incremental)
    // become the canonical task snapshot the timeline, status and island render.
    const todos = createTodoToolTracker({ revisionClock: Date.now });
    let nativeSkillAliases = new Map<string, string>();
    const permissions = new Map<string, {
        resolve(result: PermissionResult): void;
        input: Record<string, unknown>;
        tool: string;
    }>();
    /** Pending `AskUserQuestion` calls, keyed by tool-use id. */
    const questions = new Map<string, {
        resolve(result: PermissionResult): void;
        input: Record<string, unknown>;
        questions: ClaudeQuestion[];
        items: JsonObject[];
    }>();
    const endpoint = { authorityId: authority.authorityId, generation: authority.generation, continuity: "generation-only" as const, url: "sdk:", location: { directory: context.cwd }, control: { kind: "owned" as const, instanceToken: authority.authorityId }, config: { kind: "read-only" as const }, authentication: { kind: "none" as const } };
    /** Where Polyth keeps this private chat's conversation. Unset for a saved
     *  chat, and once Claude Code refused the file: the chat then runs as a
     *  private one that is not kept, and is retold after its process ends. */
    let keptDir = context.privateSession && !options.remoteWorkspace ? context.privateHistoryDir : undefined;
    const configDir = claudeConfigDir(options.accountDir);
    const notKept = (error: unknown): void => {
        keptDir = undefined;
        const code = (error as { code?: unknown } | undefined)?.code;
        console.warn(`[polyth] private chat ${context.sessionId ?? ""} runs without a kept conversation: ${typeof code === "string" ? code : "refused by Claude Code"}`);
    };
    /** Continuity of the native session this runtime runs now (HarnessContext.nativeContinuity). */
    const endpointNow = () => ({ ...endpoint, continuity: recordedNativeContinuity({ ...context, privateHistoryDir: keptDir }, nativeId) });
    const progressThrottle = createToolProgressThrottle();
    const emit = (event: RuntimeEvent, key: string) => {
        const revision = digest(event);
        const artifactKind = event.type.startsWith("tool/") ? "tool" : event.type.startsWith("turn/") ? "turn" : event.type === "permission/requested" ? "permission" : event.type === "question/asked" ? "question" : "message";
        // Live and pull must claim one durable entity: the snapshot carries the
        // same artifact kind the observation below publishes.
        // tool/progress is ephemeral: never part of the replayable snapshot.
        if (event.type !== "tool/progress") events.push({ entityKey: key, revision, artifactKind, events: [event] });
        if (observations.size && reconciliationOrdinal > 0)
            for (const cb of observations)
                cb(sid, { channel: "sse", entityKey: key, identity: { ...endpointNow(), backendSessionId: nativeId, artifactKind, entityId: key, revision }, reconciliationOrdinal, events: [event] });
        else
            for (const cb of listeners)
                cb(sid, event);
    };
    const publishBackgroundTasks = (lost?: RuntimeBackgroundTask[]) => {
        backgroundRevision += 1;
        emit({ type: "runtime/background-tasks", tasks: [...backgroundTasks.values()], ...(lost?.length ? { lost } : {}) }, `${authority.authorityId}:${authority.generation}:background-tasks:${backgroundRevision}`);
    };
    const backgroundTaskOf = (id: string, description: unknown, kind: unknown): RuntimeBackgroundTask => ({
        id,
        ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}),
        ...(typeof kind === "string" && kind ? { kind } : {}),
    });
    const noteBackgroundTaskFrame = (frame: BackgroundTaskFrame) => {
        const before = [...backgroundTasks.keys()].join("\0");
        if (frame.subtype === "background_tasks_changed") {
            backgroundLevelSeen = true;
            backgroundTasks.clear();
            for (const task of frame.tasks ?? []) {
                if (typeof task.task_id !== "string" || !task.task_id || task.ambient === true) continue;
                backgroundTasks.set(task.task_id, backgroundTaskOf(task.task_id, task.description, task.task_type));
            }
        }
        else if (frame.task_id) {
            const id = frame.task_id;
            if (frame.subtype === "task_started") {
                if (startedTasks.size >= 256) startedTasks.delete(startedTasks.keys().next().value!);
                if (!frame.ambient && !frame.skip_transcript) startedTasks.set(id, backgroundTaskOf(id, frame.description, frame.task_type));
                if (!backgroundLevelSeen && frame.is_backgrounded === true && startedTasks.has(id)) backgroundTasks.set(id, startedTasks.get(id)!);
            }
            else if (frame.subtype === "task_updated" && !backgroundLevelSeen) {
                if (frame.patch?.is_backgrounded === true && startedTasks.has(id)) backgroundTasks.set(id, startedTasks.get(id)!);
                if (frame.patch?.status && BACKGROUND_TASK_ENDED.has(frame.patch.status)) backgroundTasks.delete(id);
            }
            else if (frame.subtype === "task_notification") {
                startedTasks.delete(id);
                if (!backgroundLevelSeen) backgroundTasks.delete(id);
            }
        }
        if ([...backgroundTasks.keys()].join("\0") !== before) publishBackgroundTasks();
    };
    /** The process is gone: none of its background work can report now. */
    const loseBackgroundTasks = () => {
        if (!backgroundTasks.size) return;
        const lost = [...backgroundTasks.values()];
        backgroundTasks.clear();
        publishBackgroundTasks(lost);
    };
    const markAccepted = () => { if (admission) {
        const done = admission;
        admission = undefined;
        accepted.push({ operationId: active, mutationKind: "turn-submit", receipt: active });
        emit({ type: "turn/started", turnId: active, ...(nativeModel ? { model: nativeModel } : {}) }, active + ":start");
        done();
    } };
    /** Polyth owns turn admission. Turn content is only session content while a
     *  Polyth turn is live: `active` names the admitted operation, `admission`
     *  is the turn being admitted right now. Anything the SDK produces outside
     *  both is refused here instead of being emitted with an empty turn prefix,
     *  which used to land in the canonical log as a turn that never existed. */
    const emitAdmitted = (event: RuntimeEvent, key: string): boolean => {
        if (!runtimeEventHasTurnContent(event.type)) {
            emit(event, key);
            return true;
        }
        // The CLI's own summarizing work for a `/compact`: expected, not a loop.
        if (compaction && !active && !admission) return false;
        if (!active && !admission) {
            noteUnadmittedLoop();
            unadmittedEvents += 1;
            if (unadmittedEvents === 1 || unadmittedEvents % 50 === 0) {
                console.warn(`[polyth] refused ${unadmittedEvents} unadmitted Claude ${event.type} event(s) for ${context.sessionId ?? "workspace"}: the native thread is producing work with no Polyth turn`);
            }
            // A loop nobody asked for must not run forever: stop it with the same
            // proven interrupt an abort uses, and let Polyth re-admit a turn.
            if (unadmittedEvents === UNADMITTED_INTERRUPT_AFTER) {
                void query?.interrupt().catch(() => {});
            }
            return false;
        }
        emit(event, key);
        return true;
    };
    const flushSyntheticNotices = () => {
        const notices = syntheticNotices;
        syntheticNotices = [];
        for (const notice of notices) emitAdmitted({ type: "assistant/message", partId: notice.key, text: notice.text }, notice.key);
    };
    const streamPartId = (index: number): string => {
        const existing = streamPartIds.get(index);
        if (existing) return existing;
        const ordinal = Math.max(0, streamMessageOrdinal);
        const partId = `${active}:stream:${ordinal}:${index}`;
        streamPartIds.set(index, partId);
        return partId;
    };
    const streamTextPartIds = (): string[] => [...streamPartIds.entries()]
        .filter(([index]) => !streamThinkingIndexes.has(index))
        .sort((a, b) => a[0] - b[0])
        .map(([, partId]) => partId);
    const streamThinkingPartIds = (): string[] => [...streamPartIds.entries()]
        .filter(([index]) => streamThinkingIndexes.has(index))
        .sort((a, b) => a[0] - b[0])
        .map(([, partId]) => partId);
    const resetStreamParts = () => {
        streamPartIds.clear();
        streamThinkingIndexes.clear();
        finalizedStreamPartIds.clear();
    };
    /** Latest probe wins: an older answer that lands late must not overwrite a
     *  newer occupancy sample. */
    const probeContext = (force = false): void => {
        if (typeof query?.getContextUsage !== "function") return;
        const now = Date.now();
        if (!force && (contextProbeInFlight || now - lastContextProbeAt < CONTEXT_PROBE_INTERVAL_MS)) return;
        lastContextProbeAt = now;
        contextProbeInFlight = true;
        const seq = ++contextProbeSeq;
        void query.getContextUsage({ detail: "summary" }).then((usage) => {
            if (seq !== contextProbeSeq) return;
            emit({ type: "context/updated", ...contextWindowTelemetry({
                source: "native",
                usedTokens: usage.totalTokens,
                limitTokens: usage.maxTokens,
            }) }, `${nativeId}:context:${seq}`);
        }).catch(() => {}).finally(() => {
            if (seq === contextProbeSeq) contextProbeInFlight = false;
        });
    };
    /** Facts about who answers this process's requests (countsWithoutBilling). */
    let account: AccountInfo | undefined;
    let customEndpoint = false;
    let subscriptionLimitsSeen = false;
    const contextBreakdownReady = (): boolean => connected && !compaction && typeof query?.getContextUsage === "function"
        && countsWithoutBilling({ account, customEndpoint, subscriptionLimitsSeen });
    const breakdown = createContextBreakdownCache(async () => groupClaudeContext(await query!.getContextUsage({ detail: "full" })), CONTEXT_BREAKDOWN_TIMEOUT_MS);
    /** Manual or automatic, the native context was summarized: the canonical
     *  marker lets the next turn restore what the summary may have dropped. */
    const publishCompacted = (summary?: string): void => {
        const id = pendingBoundary;
        if (!id) return;
        pendingBoundary = undefined;
        breakdown.clear();
        emit({ type: "session/compacted", backendEventId: id, ...(summary ? { summary } : {}) }, `${id}:compacted`);
        probeContext(true);
    };
    const finishCompaction = (outcome: "success" | "failed", error?: string): void => {
        const current = compaction;
        if (!current || current.outcome) return;
        current.outcome = outcome;
        if (outcome === "success") publishCompacted();
        const message = error?.trim() || "Claude Code could not compact the conversation";
        if (current.confirm) {
            const confirm = current.confirm;
            current.confirm = undefined;
            confirm(outcome === "success"
                ? { kind: "confirmed", value: {}, receipt: current.operationId }
                : { kind: "rejected", code: "native-failure", message });
        } else if (outcome === "failed") {
            emit({ type: "session/compaction-failed", error: message }, `${current.operationId}:compaction-failed`);
        }
        // The closing `result` is swallowed while this lasts; one that never
        // comes must not keep later turns out.
        setTimeout(() => { if (compaction === current) compaction = undefined; }, COMPACTION_RESULT_GRACE_MS).unref?.();
    };
    /** `summary` falls back to the last or first prompt. Only `customTitle` —
     *  a `/rename` title or Claude Code's own AI title — names the session. */
    const nativeTitle = async (id: string): Promise<string | undefined> => {
        // A private session has no transcript for Claude Code to title.
        if (context.privateSession) return undefined;
        const info = await sdk.getSessionInfo(id, { dir: sdkCwd });
        const title = info?.customTitle?.trim();
        return title && !isPlaceholderTitle(title, id) ? title : undefined;
    };
    /** Claude Code writes its AI title a few seconds into the first turn, long
     *  before that turn's result. Report it as soon as it exists. */
    const probeTitle = (): void => {
        if (!nativeId) return;
        if (titleProbeInFlight) {
            titleProbeAgain = true;
            return;
        }
        titleProbeInFlight = true;
        const id = nativeId;
        void nativeTitle(id).then((title) => {
            if (!title || title === lastTitle) return;
            lastTitle = title;
            emit({ type: "session/title-generated", title }, `${id}:title:${digest(title).slice(0, 16)}`);
        }).catch(() => {}).finally(() => {
            titleProbeInFlight = false;
            if (titleProbeAgain) {
                titleProbeAgain = false;
                probeTitle();
            }
        });
    };
    const flushRequestUsage = (): void => {
        const start = requestStartUsage;
        if (!start) return;
        const tokens = requestUsage(start, requestEndUsage);
        const cacheTtlMs = requestCacheTtlMs(start, requestEndUsage);
        const model = requestModel ?? nativeModel ?? { providerID: "anthropic", modelID: "unknown" };
        requestStartUsage = undefined;
        requestEndUsage = undefined;
        requestModel = undefined;
        if (!usageIsEmpty(tokens)
            && emitAdmitted({ type: "usage/recorded", model, tokens, quality: "exact", ...(cacheTtlMs ? { cacheTtlMs } : {}) }, `${active}:usage:${requestOrdinal}`)) {
            streamedUsage = addUsage(streamedUsage, tokens);
        }
        probeContext();
        if (!lastTitle) probeTitle();
    };
    async function* prompts(): AsyncGenerator<SDKUserMessage> { while (connected) {
        if (!inputs.length)
            await new Promise<void>(resolve => { wake = resolve; });
        while (inputs.length)
            yield inputs.shift()!;
    } }
    // Effort is a session-level flag in the Agent SDK: set once at query
    // creation, then changed live with applyFlagSettings. `null` means "no
    // effort parameter", i.e. the model's own default.
    let appliedEffort: string | null | undefined;
    /** Ultracode is a separate session flag, not an effort level. Track it so
     *  a variant change does not silently turn it off. */
    let appliedUltracode = false;
    /** Chat memory's "manual" turns Claude Code's own compaction off. Measured
     *  with getContextUsage on 0.3.263: `autoCompactEnabled` applies live and
     *  clears with null. `autoCompactWindow` is no use here: it only lowers the
     *  threshold, only at launch, and shrinks the window the CLI reports too. */
    let desiredAutoCompact = true;
    let appliedAutoCompact = true;
    let appliedWorkspaceDirectories: string[] | undefined = [];
    /** Claude Code does not continue this private chat's file: end its proof,
     *  so the chat goes on from Polyth's retelling, and say so to the server. */
    const refuseKept = async (error: unknown): Promise<void> => {
        const check = context.nativeContinuity;
        if (check?.verified) {
            await check.endProof?.().catch((cause: unknown) =>
                console.warn(`[polyth] the refused file of private chat ${context.sessionId ?? ""} was not marked: ${(cause as { code?: unknown }).code ?? "failed"}`));
        }
        Object.assign(error as object, { nativeResume: "refused" });
    };
    const initialize = async (id: string, resume = false, model?: string, variant?: string): Promise<void> => {
        if (query) {
            if (nativeId !== id)
                throw Object.assign(new Error("Fresh native session requires a released process"), { code: "unsupported" });
            return;
        }
        nativeId = id;
        const launch = claudeVariantFlags(variant);
        const staged = claudeOverlays.peek(context, harnessId);
        const overlay = staged?.value;
        const launchTarget = provisioningTarget(context, harnessId);
        // From the first byte the conversation goes to Polyth's own file.
        let keptFile: string | undefined;
        if (keptDir && resume) {
            keptFile = privateClaudeFile(keptDir, id);
            await returnClaudeSideFiles(keptDir, id, configDir);
        }
        else if (keptDir) {
            const version = await claudeCliVersion(claudeExecutable());
            try { keptFile = await startPrivateClaudeFile(keptDir, id, sdkCwd, version?.join(".")); }
            catch (error) { notKept({ code: (error as { code?: unknown }).code ?? "unwritable" }); }
        }
        if (staged) {
            captureCapabilityLaunch({
                target: launchTarget,
                desiredRevision: staged.desiredRevision,
            });
        }
        let initialization!: Awaited<ReturnType<Query["initializationResult"]>>;
        const chosen = await (options.launchPreferences?.().catch(() => DEFAULT_CLAUDE_LAUNCH_PREFERENCES) ?? DEFAULT_CLAUDE_LAUNCH_PREFERENCES);
        const preferences: ClaudeLaunchPreferences = context.withoutAccountConnectors ? { ...chosen, claudeAiConnectors: false } : chosen;
        // On the project's SSH host only the environment named here reaches
        // the CLI; `claudeChildEnv` below then sets it for ssh itself.
        const remoteConnectorsOff = context.remote && !options.remoteWorkspace
            && preferences.claudeAiConnectors === false && process.env.ENABLE_CLAUDEAI_MCP_SERVERS === undefined;
        const skillOptions = claudeSkillLaunchOptions(preferences, overlay?.skills ?? []);
        const launchSettings: ClaudeLaunchSettings = {
            ...(skillOptions.settings ?? {}),
            ...(launch.ultracode ? { ultracode: true } : {}),
            ...(desiredAutoCompact ? {} : { autoCompactEnabled: false }),
        };
        appliedAutoCompact = desiredAutoCompact;
        let stderrTail = "";
        let stderrEnded: Promise<void> = Promise.resolve();
        // Reads the project's own instructions, skills and hooks on the host;
        // an unreachable host fails the start here, before any process runs.
        const hands = options.remoteWorkspace ? await options.remoteWorkspace.open(id, { resume }) : undefined;
        const append = [overlay?.append, hands?.append].filter(Boolean).join("\n\n");
        // MCP servers only travel when the overlay or the remote workspace
        // brings some, and the delivery is chosen from the CLI actually being
        // started: a CLI older than 2.1.326 cannot read servers over stdin.
        const mcpServers = overlay?.mcpServers || hands ? { ...(overlay?.mcpServers ?? {}), ...(hands?.mcpServers ?? {}) } : undefined;
        // Probed only when the launch depends on the version, and once per
        // executable for the process.
        const cliVersion = mcpServers || overlay?.plugins || options.takeNotices ? await claudeCliVersion(claudeExecutable()) : undefined;
        const mcpServersDelivery = mcpServers ? claudeMcpServersDelivery(cliVersion) : undefined;
        const { takeNotices } = options;
        const hooks = takeNotices ? withTurnNotices(hands?.hooks, cliVersion, () => takeNotices(sid)) : hands?.hooks;
        try {
            query = sdk.query({ prompt: prompts(), options: { cwd: sdkCwd, ...(keptFile ? { resume: keptFile } : resume ? { resume: id } : { sessionId: id }), pathToClaudeCodeExecutable: claudeExecutable(), permissionMode: "default", includePartialMessages: true,
                    // A private session leaves no transcript in
                    // `<config>/projects`: the CLI writes to the file it
                    // resumes, or nothing when Polyth keeps none.
                    ...(context.privateSession && !keptFile ? { persistSession: false } : {}),
                    ...(remoteConnectorsOff ? { env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" } } : {}),
                    ...(launch.effort ? { effort: launch.effort } : {}),
                    ...(model ? { model } : {}),
                    // Delegation belongs to canonical Polyth child sessions.
                    // Agent beta keeps read/browser interaction available but
                    // removes every native workspace mutation escape hatch.
                    disallowedTools: [
                        ...(agentBetaEnabled()
                            ? ["Agent", "Task", ...NATIVE_SCHEDULING_TOOLS, "Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"]
                            : ["Agent", "Task", ...NATIVE_SCHEDULING_TOOLS]),
                        // The native shell and file tools would act on this
                        // machine, not on the project's host.
                        ...(hands?.disallowedTools ?? []),
                    ],
                    ...(append ? { systemPrompt: { type: "preset" as const, preset: "claude_code" as const, append } } : {}),
                    ...(mcpServers ? { mcpServers } : {}),
                    // The installed SDK copy in some checkouts predates this
                    // option (0.3.322); package.json pins 0.3.336, whose
                    // sdk.d.ts documents `mcpServersDelivery?: 'argv' |
                    // 'initialize'`, so the shipped build has it. The cast
                    // only keeps tsc green against the stale local copy.
                    ...(mcpServersDelivery ? { mcpServersDelivery } as { mcpServersDelivery?: "argv" | "initialize" } : {}),
                    ...(hooks ? { hooks } : {}),
                    ...(overlay?.plugins ? { plugins: overlay.plugins } : {}),
                    // `initialize` needs Claude Code 2.1.261; an older CLI
                    // exits on `--await-initialize`, so it gets `argv`.
                    pluginDelivery: claudePluginDelivery(cliVersion),
                    ...skillOptions,
                    ...(Object.keys(launchSettings).length ? { settings: launchSettings } : {}),
                    // The suggestion arrives after `result`; the stream loop
                    // keeps reading, so it reaches the idle composer.
                    promptSuggestions: preferences.promptSuggestions,
                    // Claude writes option previews only for a host that says
                    // it can show them.
                    toolConfig: { askUserQuestion: { previewFormat: "markdown" } },
                    spawnClaudeCodeProcess(options) {
                        const args = protectClaudeMcpConfigArgs(context, options.args, protectedMcpConfigFiles);
                        const env = claudeSandboxedEnv(withLaunchEnv(claudeChildEnv(options.env, preferences), context), runtimeOptions.accountDir, overlay?.plugins, protectedMcpConfigFiles, keptDir);
                        customEndpoint = usesCustomEndpoint(env);
                        const child = authority.spawn(options.command, args, { cwd: options.cwd, env, signal: options.signal });
                        stderrEnded = new Promise((resolve) => child.stderr!.once("close", resolve));
                        // Drained as before; only a bounded tail is kept.
                        child.stderr!.on("data", (chunk: Buffer | string) => {
                            stderrTail = (stderrTail + String(chunk)).slice(-STDERR_TAIL_CHARS);
                        });
                        return child as SpawnedProcess;
                    },
                    canUseTool: async (tool, input, options) => {
                        markAccepted();
                        const requestId = (options as {
                            toolUseID?: string;
                        }).toolUseID ?? randomUUID();
                        if (tool === CLAUDE_QUESTION_TOOL) {
                            const parsed = parseClaudeQuestions(input);
                            if (!parsed) return { behavior: "deny", message: CLAUDE_QUESTION_UNREADABLE };
                            const items = claudeQuestionItems(parsed);
                            return new Promise<PermissionResult>(resolve => { questions.set(requestId, { resolve, input, questions: parsed, items }); emit({ type: "question/asked", requestId, questions: items }, requestId); options.signal.addEventListener("abort", () => { questions.delete(requestId); resolve({ behavior: "deny", message: "Cancelled" }); }, { once: true }); });
                        }
                        // A remote workspace tool is answered by Polyth's own
                        // policy, and asked about under the native name
                        // (`Bash`, `Edit`…) with the command or path, so the
                        // session's rules and risk assessment apply to it.
                        const remote = hands?.permissionFor(tool, input, requestId);
                        if (remote?.kind === "allow") return { behavior: "allow", updatedInput: input };
                        if (remote?.kind === "deny") return { behavior: "deny", message: remote.message };
                        const asked = remote
                            ? { permission: remote.permission, patterns: remote.patterns, metadata: remote.metadata }
                            : { permission: tool, patterns: [String(input.command ?? input.file_path ?? tool)] };
                        return new Promise<PermissionResult>(resolve => { permissions.set(requestId, { resolve, input, tool }); emit({ type: "permission/requested", requestId, ...asked }, requestId); options.signal.addEventListener("abort", () => { permissions.delete(requestId); resolve({ behavior: "deny", message: "Cancelled" }); }, { once: true }); });
                    },
                } });
            initialization = keptFile && resume
                ? await within(query.initializationResult(), options.resumeTimeoutMs ?? KEPT_RESUME_TIMEOUT_MS, () => new Error("Claude Code took too long to open the saved conversation"))
                : await query.initializationResult();
            // Only which service answers and the kind of sign-in are kept; an
            // answer without them never stops the start, it only hides the breakdown.
            const { apiProvider, apiKeySource, tokenSource, subscriptionType } = initialization?.account ?? {};
            account = { ...(apiProvider ? { apiProvider } : {}), ...(apiKeySource ? { apiKeySource } : {}), ...(tokenSource ? { tokenSource } : {}), ...(subscriptionType ? { subscriptionType } : {}) };
            remoteHands = hands;
            if (launch.effort) appliedEffort = launch.effort;
            appliedUltracode = launch.ultracode;
            // A fresh query starts with no extra roots. A resumed native
            // session may retain roots from before this runtime existed.
            appliedWorkspaceDirectories = resume ? undefined : [];
        }
        catch (error) {
            hands?.close();
            if (staged) {
                releaseCapabilityLaunch({
                    target: launchTarget,
                    desiredRevision: staged.desiredRevision,
                });
            }
            // Refused before any turn: start again as a private chat that is
            // not kept. A resumed one never does; it would lose its context
            // without a word.
            if (keptFile && keptDir && !resume) {
                // No turn has used it.
                await dropPrivateClaudeFile(keptDir, id).catch(() => undefined);
                if (refusedPrivateFile(`${error instanceof Error ? error.message : ""}\n${stderrTail}`)) {
                    notKept(undefined);
                    query = undefined;
                    return initialize(id, false, model, variant);
                }
            }
            if (keptFile && resume) {
                // No prompt was handed over, so no turn started. The process
                // goes, so this runtime cannot pass for one that resumed.
                try { query?.close(); } catch { /* already gone */ }
                query = undefined;
                await within(stderrEnded, STDERR_DRAIN_MS, () => new Error("still open")).catch(() => undefined);
                if (refusedClaudeResume(`${error instanceof Error ? error.message : ""}\n${stderrTail}`)) await refuseKept(error);
            }
            if (error instanceof Error && stderrTail) {
                error.message = claudeStartFailureReason(error.message.split("\n", 1)[0]!.trim(), stderrTail);
            }
            throw error;
        }
        if (staged) {
            const verification = overlay?.verification;
            nativeSkillAliases = new Map(
                (verification?.skills ?? []).map((skill) => [skill.canonicalName, skill.name]),
            );
            const commandsResult = verification?.skills.length && typeof query.supportedCommands === "function"
                ? await query.supportedCommands().then((value) => ({ ok: true as const, value }), () => ({ ok: false as const, value: [] }))
                : { ok: true as const, value: [] };
            if (commandsResult.ok) {
                nativeCommands.splice(0, nativeCommands.length, ...toNativeCommands(harnessId, commandsResult.value, nativeSkillAliases));
            }
            const mcpResult = verification && (verification.mcpServers.length || verification.tools.length) && typeof query.mcpServerStatus === "function"
                ? await query.mcpServerStatus().then((value) => ({ ok: true as const, value }), () => ({ ok: false as const, value: [] }))
                : { ok: !(verification && (verification.mcpServers.length || verification.tools.length)), value: [] };
            const receipt = (
                capabilityId: string,
                outcome: "applied" | "unverifiable" | "failed",
                reason: string,
                evidence: { stage: "staged" | "discovered" | "connected" | "invocable"; source: string },
            ) => acknowledgeCapabilityApplication({
                target: provisioningTarget(context, harnessId, { authorityId: authority.authorityId, generation: authority.generation }),
                desiredRevision: staged.desiredRevision,
                capabilityIds: [capabilityId],
                outcome,
                reason,
                evidence,
            });
            for (const capabilityId of verification?.promptIds ?? []) {
                receipt(capabilityId, "unverifiable", "Claude Agent SDK accepted the launch prompt; native application has no readback", {
                    stage: "staged", source: "Claude SDK launch options",
                });
            }
            for (const skill of verification?.skills ?? []) {
                if (initialization.plugins_applied !== true) {
                    receipt(
                        skill.capabilityId,
                        initialization.plugins_applied === false ? "failed" : "unverifiable",
                        initialization.plugins_applied === false
                            ? "Claude reported that the Space-private plugin was not applied"
                            : "Claude did not report whether the Space-private plugin was applied",
                        { stage: "staged", source: "initializationResult.plugins_applied" },
                    );
                    continue;
                }
                const discovered = commandsResult.value.some((command) => command.name === skill.canonicalName);
                receipt(
                    skill.capabilityId,
                    discovered ? "applied" : commandsResult.ok ? "failed" : "unverifiable",
                    discovered
                        ? "Claude loaded and discovered the exact Space-private skill"
                        : commandsResult.ok
                            ? "Claude loaded the plugin but did not discover the exact skill"
                            : "Claude loaded the plugin but command discovery was unavailable",
                    { stage: discovered ? "discovered" : "staged", source: discovered ? "supportedCommands exact canonical name" : "initializationResult.plugins_applied" },
                );
            }
            for (const server of verification?.mcpServers ?? []) {
                const status = mcpResult.value.find((candidate) => candidate.name === server.name);
                if (!server.enabled) {
                    const absent = mcpResult.ok && (!status || status.status === "disabled");
                    receipt(
                        server.capabilityId,
                        absent ? "applied" : mcpResult.ok ? "failed" : "unverifiable",
                        absent ? "Claude confirmed the retired MCP server is absent" : "Claude still reports the retired MCP server",
                        { stage: mcpResult.ok ? "discovered" : "staged", source: "mcpServerStatus" },
                    );
                } else if (status?.status === "connected") {
                    receipt(server.capabilityId, "applied", "Claude reports the MCP server connected", {
                        stage: "connected", source: "mcpServerStatus connected",
                    });
                } else {
                    receipt(
                        server.capabilityId,
                        mcpResult.ok && status?.status !== "pending" ? "failed" : "unverifiable",
                        status ? `Claude reports MCP server status ${status.status}` : "Claude did not report the configured MCP server",
                        { stage: mcpResult.ok ? "discovered" : "staged", source: "mcpServerStatus" },
                    );
                }
            }
            for (const tool of verification?.tools ?? []) {
                const discovered = mcpResult.value.some((server) =>
                    server.name === "polyth-agent-tools"
                    && server.status === "connected"
                    && server.tools?.some((candidate) => candidate.name === tool.name));
                receipt(
                    tool.capabilityId,
                    discovered ? "unverifiable" : mcpResult.ok ? "failed" : "unverifiable",
                    discovered
                        ? "Claude discovered the MCP tool; invocation was not observed"
                        : "Claude did not discover the MCP tool on the Polyth agent-tools server",
                    { stage: discovered ? "discovered" : mcpResult.ok ? "discovered" : "staged", source: "mcpServerStatus tools" },
                );
            }
            claudeOverlays.consumeIfRevision(context, harnessId, staged.desiredRevision);
        }
        streamLoopActive = true;
        void (async () => {
            try {
                for await (const message of query!) {
                    if ("parent_tool_use_id" in message && message.parent_tool_use_id)
                        continue;
                    if (message.type === "system" && message.subtype === "commands_changed") {
                        nativeCommands.splice(0, nativeCommands.length, ...toNativeCommands(harnessId, message.commands, nativeSkillAliases));
                        emit({ type: "runtime/commands-changed", commands: [...nativeCommands] }, message.uuid + ":commands");
                    }
                    const nativeStatus = message.type === "system" && message.subtype === "status"
                        ? message as { status?: string | null; compact_result?: "success" | "failed"; compact_error?: string }
                        : undefined;
                    if (nativeStatus?.status === "compacting" && compaction?.confirm) {
                        // Claude Code took the `/compact`; it finishes in the
                        // background and reports through the status below.
                        const confirm = compaction.confirm;
                        compaction.confirm = undefined;
                        confirm({ kind: "confirmed", value: { completion: "pending" }, receipt: compaction.operationId });
                    }
                    else if (nativeStatus?.status === "requesting" || nativeStatus?.status === "compacting") {
                        // The SDK emits this immediately before the native API
                        // request. That is prompt-admission evidence: do not wait
                        // for the first completed assistant message before the UI
                        // can clear the composer and enter the working state.
                        // A native `/compact` sends no ordinary request until its
                        // summary is done, which outlasts the admission deadline.
                        markAccepted();
                        if (!active && !admission && !compaction) noteUnadmittedLoop();
                    }
                    if (nativeStatus?.compact_result) {
                        if (compaction) finishCompaction(nativeStatus.compact_result, nativeStatus.compact_error);
                        else if (nativeStatus.compact_result === "success") publishCompacted();
                    }
                    if (message.type === "system" && message.subtype === "compact_boundary") {
                        publishCompacted();
                        pendingBoundary = message.uuid;
                        if (compaction) compaction.boundary = true;
                    }
                    if (message.type === "system" && message.subtype === "task_notification") {
                        // Inside a live turn the CLI folds the notification into
                        // that turn. While idle it would start a loop of its own,
                        // which Polyth refuses — so the result reached nobody.
                        // Ask Polyth for a turn instead and stop the native loop.
                        const note = message as TaskNotification;
                        if (!active && !admission && !note.skip_transcript && !note.ambient) {
                            wakeHandedOff = true;
                            if (unadmittedLoop) noteUnadmittedLoop();
                            emit({ type: "runtime/wake-requested", wakeId: note.uuid, reason: "background-task", text: backgroundTaskWakeText(note) }, `${note.uuid}:wake`);
                        }
                    }
                    if (message.type === "tool_progress") {
                        // The SDK's liveness for a running call (elapsed time, or a
                        // heartbeat). Ephemeral and throttled; admitted turn only.
                        const callId = typeof message.tool_use_id === "string" ? message.tool_use_id : "";
                        // Dropped silently outside a turn: a late pulse is stale, not
                        // evidence of an unowned loop, so it must not arm the loop fence.
                        if (callId && (active || admission) && progressThrottle.take(callId)) {
                            const at = Date.now();
                            emit({ type: "tool/progress", callId, at }, `${callId}:progress:${at}`);
                        }
                    }
                    if (message.type === "system" && (message.subtype === "background_tasks_changed" || message.subtype === "task_started" || message.subtype === "task_updated" || message.subtype === "task_notification")) {
                        noteBackgroundTaskFrame(message as unknown as BackgroundTaskFrame);
                    }
                    if (message.type === "prompt_suggestion") {
                        // Not dialogue and not turn content: a presentation
                        // hint for the composer, offered after the turn closed.
                        const suggestion = typeof message.suggestion === "string" ? message.suggestion.trim() : "";
                        if (suggestion) emit({ type: "runtime/prompt-suggestion", suggestion }, `${message.uuid}:suggestion`);
                    }
                    if (message.type === "rate_limit_event") {
                        const info = message.rate_limit_info;
                        if (info.rateLimitType && info.resetsAt) subscriptionLimitsSeen = true;
                        if (info.status === "rejected" && info.resetsAt) {
                            pendingRetry = {
                                scope: "rate",
                                resetAt: info.resetsAt > 1e12 ? info.resetsAt : info.resetsAt * 1000,
                                retryable: true,
                            };
                            rejectedLimit = pendingRetry;
                        }
                        else if (info.status !== "rejected") rejectedLimit = undefined;
                    }
                    if (message.type === "system" && message.subtype === "init") {
                        nativeModel = anthropicModel(message.model) ?? nativeModel;
                        void query?.supportedCommands?.().then((cmds) => {
                            nativeCommands.splice(0, nativeCommands.length, ...toNativeCommands(harnessId, cmds, nativeSkillAliases));
                            if (nativeCommands.length) emit({ type: "runtime/commands-changed", commands: [...nativeCommands] }, "init:commands");
                        }).catch(() => {});
                    }
                    if (message.type === "stream_event") {
                        const event = message.event as {
                            type?: string;
                            index?: number;
                            message?: { model?: string; usage?: StreamUsage };
                            content_block?: { type?: string; id?: string; name?: string; input?: unknown };
                            delta?: { type?: string; text?: string; thinking?: string };
                            usage?: StreamUsage;
                        };
                        if (event.type === "message_start") {
                            publishCompacted();
                            // A request whose stop never arrived still counts.
                            flushRequestUsage();
                            streamMessageOrdinal += 1;
                            resetStreamParts();
                            nativeModel = anthropicModel(event.message?.model) ?? nativeModel;
                            requestOrdinal = streamMessageOrdinal;
                            requestStartUsage = event.message?.usage ?? {};
                            requestModel = anthropicModel(event.message?.model);
                            markAccepted();
                        }
                        if (event.type === "message_delta" && event.usage && requestStartUsage) {
                            requestEndUsage = { ...requestEndUsage, ...event.usage };
                        }
                        if (event.type === "message_stop") flushRequestUsage();
                        if (event.type === "content_block_start" && typeof event.index === "number") {
                            const block = event.content_block;
                            if (block?.type === "text") streamPartId(event.index);
                            if (block?.type === "thinking") {
                                streamThinkingIndexes.add(event.index);
                                streamPartId(event.index);
                            }
                            if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
                                markAccepted();
                                const input = block.input && typeof block.input === "object" && !Array.isArray(block.input)
                                    ? block.input as JsonObject
                                    : {};
                                emitAdmitted({ type: "tool/call", callId: block.id, tool: block.name, input, status: "pending" }, `${block.id}:pending`);
                            }
                        }
                        if (event.type === "content_block_delta" && typeof event.index === "number"
                            && event.delta?.type === "text_delta" && typeof event.delta.text === "string" && event.delta.text) {
                            markAccepted();
                            const partId = streamPartId(event.index);
                            emitAdmitted({ type: "assistant/chunk", partId, text: event.delta.text }, `${active}:stream:${streamEventOrdinal++}`);
                        }
                        if (event.type === "content_block_delta" && typeof event.index === "number"
                            && event.delta?.type === "thinking_delta" && typeof event.delta.thinking === "string") {
                            markAccepted();
                            streamThinkingIndexes.add(event.index);
                            const partId = streamPartId(event.index);
                            emitAdmitted({ type: "assistant/reasoning-chunk", partId, text: event.delta.thinking }, `${active}:stream:${streamEventOrdinal++}`);
                        }
                    }
                    if (message.type === "assistant" && message.message.model === SYNTHETIC_MODEL_ID) {
                        markAccepted();
                        // A limit the CLI already knew about: no new
                        // rate_limit_event, only this message. Without a known
                        // reset the server's fallback backoff paces the resends.
                        if (message.error === "rate_limit" && !pendingRetry) {
                            pendingRetry = rejectedLimit?.resetAt && rejectedLimit.resetAt > Date.now()
                                ? rejectedLimit
                                : { scope: "rate", retryable: true };
                        }
                        // Capacity, not an allowance: the CLI's own retries ran
                        // out, so this stop carries the resume hint instead of
                        // an answer.
                        else if (message.error === "overloaded" && !pendingRetry) {
                            pendingRetry = { scope: "overloaded", provider: "anthropic", retryable: true };
                        }
                        for (const [index, block] of message.message.content.entries()) {
                            if (block.type !== "text" || !block.text) continue;
                            const notice = { key: `${message.uuid}:${index}`, text: block.text };
                            if (CLAUDE_CONTEXT_FULL_RE.test(block.text)) contextFullNotice = notice;
                            else syntheticNotices.push(notice);
                        }
                    }
                    else if (message.type === "assistant") {
                        nativeModel = anthropicModel(message.message.model) ?? nativeModel;
                        markAccepted();
                        flushSyntheticNotices();
                        const body = message.message.content;
                        const textBlocks: Array<{ index: number; text: string }> = [];
                        const thinkingBlocks: Array<{ index: number; thinking: string }> = [];
                        for (let i = 0; i < body.length; i++) {
                            const block = body[i]!;
                            if (block.type === "text") textBlocks.push({ index: i, text: block.text });
                            if (block.type === "thinking") thinkingBlocks.push({ index: i, thinking: block.thinking });
                            if (block.type === "tool_use"
                                && emitAdmitted({ type: "tool/started", callId: block.id, tool: block.name, input: block.input as JsonObject }, block.id + ":start")) {
                                const snapshot = todos.call(block.id, block.name, block.input);
                                if (snapshot) emit(snapshot, block.id + ":todos");
                            }
                        }
                        // Like text blocks, thinking may arrive in a per-block
                        // assistant snapshot whose local body index differs from
                        // its original stream index. Pair by block order when the
                        // snapshot contains the complete streamed set.
                        const streamedThinking = streamThinkingPartIds();
                        const reuseAllThinking = thinkingBlocks.length > 0 && thinkingBlocks.length === streamedThinking.length;
                        for (const [n, block] of thinkingBlocks.entries()) {
                            const streamedId = reuseAllThinking
                                ? streamedThinking[n]
                                : streamedThinking.find((id) => !finalizedStreamPartIds.has(id));
                            const key = streamedId ?? `${message.uuid}:${block.index}`;
                            if (streamedId) finalizedStreamPartIds.add(streamedId);
                            emitAdmitted({ type: "assistant/message", partId: key, text: "", reasoning: block.thinking }, key);
                        }
                        // The CLI emits one assistant message per completed content
                        // block while streaming. That snapshot often contains only
                        // the text block, so body index 0 is not the Anthropic
                        // stream index (thinking/redacted thinking usually landed
                        // at 0). Pair text blocks with streamed text part IDs in
                        // order, otherwise the timeline keeps the live row and
                        // appends a second finalized copy of the same answer.
                        const streamed = streamTextPartIds();
                        const reuseAll = textBlocks.length > 0 && textBlocks.length === streamed.length;
                        for (const [n, block] of textBlocks.entries()) {
                            const streamedId = reuseAll
                                ? streamed[n]
                                : streamed.find((id) => !finalizedStreamPartIds.has(id));
                            const key = streamedId ?? `${message.uuid}:${block.index}`;
                            if (streamedId) finalizedStreamPartIds.add(streamedId);
                            emitAdmitted({ type: "assistant/message", partId: key, text: block.text }, key);
                        }
                    }
                    if (message.type === "user" && pendingBoundary) {
                        const summary = claudeCompactSummary(message.message.content);
                        if (summary) publishCompacted(summary);
                    }
                    if (message.type === "user" && Array.isArray(message.message.content)) {
                        const results = message.message.content.filter((block) => block.type === "tool_result");
                        // The SDK's typed output describes the message's single tool result.
                        const structured = results.length === 1 ? (message as { tool_use_result?: unknown }).tool_use_result : undefined;
                        for (const block of message.message.content) {
                            if (block.type !== "tool_result") continue;
                            const admitted = emitAdmitted(block.is_error ? { type: "tool/error", callId: block.tool_use_id, tool: "tool", error: toolFailureText(block.content) } : { type: "tool/result", callId: block.tool_use_id, tool: "tool", output: typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? []) }, block.tool_use_id + ":result");
                            const snapshot = admitted && !block.is_error ? todos.result(block.tool_use_id, block.content, structured) : undefined;
                            if (snapshot) emit(snapshot, block.tool_use_id + ":todos");
                        }
                    }
                    if (message.type === "result" && compaction) {
                        // The `/compact` command's own close. Its tokens stay in
                        // the running total, so the next turn's result reports
                        // them; it is not a turn and stops none.
                        const errorText = message.is_error
                            ? (message as { errors?: string[] }).errors?.[0]
                            : (message as { result?: string }).result;
                        finishCompaction(compaction.boundary && !message.is_error ? "success" : "failed", errorText);
                        publishCompacted();
                        compaction = undefined;
                        requestStartUsage = undefined;
                        requestEndUsage = undefined;
                        streamedUsage = undefined;
                        continue;
                    }
                    if (message.type === "result") {
                        publishCompacted();
                        markAccepted();
                        flushRequestUsage();
                        const turnId = active;
                        const resultId = message.uuid;
                        if (message.modelUsage && resultId !== lastResultId) {
                            const cumulative = usageFromModelUsage(message.modelUsage);
                            // `modelUsage` is the running total for the streaming
                            // query. Any counter dropping means the total restarted
                            // (a `/clear` or a fresh/resumed query), so the snapshot
                            // itself is the new baseline. An all-zero snapshot after
                            // real usage is the SDK's crash/startup-error sample, not
                            // a restart: it is published as an authoritative zero but
                            // must not replace the baseline, or the next result would
                            // republish every token counted before it.
                            const syntheticZero = lastUsage !== undefined && usageIsEmpty(cumulative) && !usageIsEmpty(lastUsage);
                            const rebased = lastUsage !== undefined && usageRegressed(cumulative, lastUsage);
                            const tokens = rebased || syntheticZero ? cumulative : deltaTokenUsage(lastUsage, cumulative);
                            const cost = rebased ? message.total_cost_usd : deltaCost(lastCost, message.total_cost_usd);
                            if (!syntheticZero) {
                                lastUsage = cumulative;
                                lastCost = message.total_cost_usd;
                            }
                            lastResultId = resultId;
                            // Requests already reported while the turn ran are
                            // part of this total; publish only what they missed.
                            const streamed = streamedUsage;
                            streamedUsage = undefined;
                            const remainder = streamed ? deltaTokenUsage(streamed, tokens) : tokens;
                            // Emitted before `active` is released: the sample
                            // belongs to the turn that is closing. It sums many
                            // requests, so it is not a context-occupancy sample.
                            if (!streamed || !usageIsEmpty(remainder) || cost !== undefined) {
                                emitAdmitted({
                                    type: "usage/recorded",
                                    model: nativeModel ?? { providerID: "anthropic", modelID: "unknown" },
                                    tokens: remainder,
                                    aggregate: true,
                                    ...(cost !== undefined ? { cost, costSource: "derived" } : {}),
                                }, resultId + ":usage");
                            }
                        }
                        order++;
                        probeContext(true);
                        probeTitle();
                        const errorText = message.is_error && message.subtype !== "success"
                            ? ((message as { errors?: string[] }).errors?.[0] ?? "Claude Code turn failed")
                            : undefined;
                        const authFailed = Boolean(errorText && /authentication_failed/i.test(errorText));
                        // A stale shared OAuth refresh lock is transient and
                        // resolves on its own; surface it as a bounded retry
                        // instead of a generic unknown failure or a sign-in
                        // prompt. The failed request never reached the model,
                        // so re-sending the last user message is safe.
                        const oauthRefreshLock = Boolean(errorText && CLAUDE_OAUTH_REFRESH_LOCK_RE.test(errorText));
                        // Provider capacity is transient and says nothing about
                        // this conversation, so it resumes on the long ladder.
                        const overloaded = Boolean(message.is_error && !pendingRetry && errorText && !authFailed
                            && CLAUDE_OVERLOADED_RE.test(errorText));
                        // A dropped connection is not a provider limit: a few
                        // quick resends, then an ordinary failure.
                        const transportFailure = Boolean(message.is_error && !pendingRetry && errorText && !authFailed
                            && !overloaded && CLAUDE_TRANSPORT_FAILURE_RE.test(errorText));
                        const retry = message.is_error
                            ? pendingRetry
                                ?? (oauthRefreshLock ? { scope: "unknown" as const, retryAfterSec: 60, retryable: true }
                                    : overloaded ? { scope: "overloaded" as const, provider: "anthropic", retryable: true }
                                    : transportFailure ? { scope: "request" as const, provider: "anthropic", retryable: true }
                                    : undefined)
                            : undefined;
                        const contextFull = Boolean(message.is_error && !retry
                            && (contextFullNotice || CLAUDE_CONTEXT_FULL_RE.test(errorText ?? "")));
                        const contextFullText = contextFullNotice?.text;
                        if (contextFullNotice && !contextFull) syntheticNotices.push(contextFullNotice);
                        contextFullNotice = undefined;
                        pendingRetry = undefined;
                        // The resume notice replaces the CLI's own limit line;
                        // its wording stays on the stop as the error text.
                        const limitNotice = retry ? syntheticNotices.map((notice) => notice.text).join("\n") || undefined : undefined;
                        if (retry) syntheticNotices = [];
                        else flushSyntheticNotices();
                        emitAdmitted({
                            type: "turn/stopped",
                            turnId,
                            reason: message.is_error ? "error" : "completed",
                            ...(retry ? { retry } : {}),
                            ...(!message.is_error && (message as { stop_reason?: unknown }).stop_reason === "max_tokens" ? { outputLimit: true as const } : {}),
                            ...(message.is_error ? {
                                error: errorText ?? limitNotice ?? (contextFull ? contextFullText : undefined),
                                code: contextFull ? "context-full" : authFailed ? "auth-expired" : oauthRefreshLock || transportFailure ? "unknown" : retry?.scope === "overloaded" ? "overloaded" : retry ? "rate-limited" : /rate.?limit|overloaded/i.test(errorText ?? "") ? "rate-limited" : "unknown",
                            } : {}),
                        }, turnId + ":stop");
                        // `active` names the admitted operation until the turn's
                        // terminal event is out, so the fence can tell this
                        // turn's own close apart from an unadmitted loop.
                        active = "";
                        breakdown.clear();
                        progressThrottle.clear();
                        if (!turnId) settleUnadmittedLoop();
                    }
                }
            }
            catch {
                connected = false;
                if (compaction?.confirm) {
                    compaction.confirm({ kind: "unknown", operationId: compaction.operationId, message: "Claude Code stopped while compacting" });
                }
                compaction = undefined;
                settleUnadmittedLoop();
                wake?.();
                for (const cb of lifecycle)
                    cb({ type: "stream-disconnected", authorityId: authority.authorityId, generation: authority.generation });
            }
            finally {
                loseBackgroundTasks();
                settleUnadmittedLoop();
                resolveStreamFinished();
            }
        })();
    };
    const mutate = async <T>(operationId: string, action: () => Promise<T>): Promise<MutationOutcome<T>> => { try {
        return { kind: "confirmed", value: await action() };
    }
    catch (error) {
        // A refusal raised before anything reached Claude Code (a fresh
        // session asked of a runtime whose process is still held) proves
        // nothing happened. As `unknown` it would fence every later epoch
        // recovery of the session and keep its messages queued for good.
        if ((error as { code?: unknown }).code === "history-mismatch")
            return { kind: "rejected", code: "history-mismatch", message: error instanceof Error ? error.message : "Claude Code history does not match" };
        if ((error as { code?: unknown }).code === "unsupported")
            return { kind: "rejected", code: "unsupported", message: error instanceof Error ? error.message : "Claude Code refused the operation" };
        // Keep the native reason with the ledger entry: without it an
        // uncertain operation cannot be diagnosed after the fact.
        const reason = error instanceof Error ? error.message.split("\n", 1)[0]!.trim().slice(0, 400) : "";
        return { kind: "unknown", operationId, message: reason ? `Claude Code did not confirm the operation (${reason})` : "Claude Code did not confirm the operation" };
    } };
    /** The variant for the requested model, or the refusal to return as is. */
    type VariantChoice = { ok: true; variant?: string } | { ok: false; rejected: Extract<MutationOutcome<never>, { kind: "rejected" }> };
    const resolveVariant = (model: ModelRef | undefined): VariantChoice | Promise<VariantChoice> => {
        // No model asked: answer synchronously so the caller adds no tick
        // before its first mutation.
        return model ? resolveModelVariant(model) : { ok: true };
    };
    const resolveModelVariant = async (model: ModelRef): Promise<VariantChoice> => {
        const cacheIdentity = { executable: claudeExecutable(), authFingerprint };
        let selection = resolveModelSelection(peekClaudeModels(cacheIdentity) ?? [], model, harnessId);
        if (!selection.ok) {
            // The warm catalog refused what the picker offered. The picker's
            // list came from a separate read, so the two can disagree when
            // Claude Code updated or the account's model gating changed in
            // between. Re-read the catalog once before refusing; a probe
            // that fails leaves the warm verdict in place.
            invalidateClaudeModelCache(cacheIdentity);
            try {
                selection = resolveModelSelection(await catalog(), model, harnessId);
            } catch { /* discovery unavailable: the warm verdict stands */ }
        }
        if (!selection.ok) return { ok: false, rejected: { kind: "rejected", code: selection.code, message: selection.message } };
        return { ok: true, variant: selection.variant };
    };
    const create: NonNullable<AgentRuntime["createSessionOperation"]> = async (request, operationId) => {
        if (request.sessionId) sid = request.sessionId;
        const resolved = request.model ? await resolveVariant(request.model) : { ok: true as const, variant: undefined };
        if (!resolved.ok) return resolved.rejected;
        const variant = resolved.variant;
        const outcome = await mutate(operationId, async () => { const id = authority.receipts[operationId] ?? randomUUID(); await initialize(id, false, request.model?.modelID, variant); createId = operationId; await authority.receipt(operationId, id); return { backendSessionId: id }; });
        return outcome.kind === "confirmed" ? { ...outcome, receipt: outcome.value.backendSessionId } : outcome;
    };
    /** Live session first (no spawn); otherwise a cached cold probe. */
    const catalog = async (): Promise<ModelDescriptor[]> => {
        if (query) return claudeModelDescriptors(await query.supportedModels());
        return discoverClaudeModels({
            query: sdk.query as Parameters<typeof discoverClaudeModels>[0]["query"],
            cwd: sdkCwd,
            executable: claudeExecutable(),
            authFingerprint,
        });
    };
    /** Bring the session's effort and ultracode flags in line with the turn's
     *  selection. Ultracode is separate from effort: switching to it runs at
     *  xhigh, and leaving it clears both the flag and the xhigh override. */
    const applyVariant = async (variant: string | undefined): Promise<void> => {
        const target = claudeVariantFlags(variant);
        const desiredEffort = target.effort ?? null;
        const effortChanged = appliedEffort !== desiredEffort
            && !(appliedEffort === undefined && desiredEffort === null);
        const ultracodeChanged = appliedUltracode !== target.ultracode;
        if (!effortChanged && !ultracodeChanged) return;
        const settings: ClaudeFlagSettings = {
            ...(effortChanged ? { effortLevel: desiredEffort as EffortLevel | null } : {}),
            ...(target.ultracode ? { ultracode: true } : appliedUltracode ? { ultracode: false } : {}),
        };
        await query!.applyFlagSettings(settings);
        appliedEffort = desiredEffort;
        appliedUltracode = target.ultracode;
    };
    const applyAutoCompact = async (): Promise<void> => {
        const target = desiredAutoCompact;
        if (!query || appliedAutoCompact === target) return;
        await query.applyFlagSettings({ autoCompactEnabled: target ? null : false } as ClaudeAutoCompactFlag as ClaudeFlagSettings);
        appliedAutoCompact = target;
        probeContext(true);
    };
    const applyWorkspaceRoots = async (directories: string[], force = false): Promise<void> => {
        const applied = appliedWorkspaceDirectories;
        if (!force && applied !== undefined
            && directories.length === applied.length
            && directories.every((directory, index) => directory === applied[index])) return;
        await query!.applyFlagSettings({ permissions: { additionalDirectories: directories } });
        appliedWorkspaceDirectories = [...directories];
    };
    const runtime: AgentRuntime = {
        capabilities: async () => ({ ...CLAUDE_CAPABILITIES, ...(options.takeNotices ? { turnNotices: true } : {}) }),
        commands: async () => [...nativeCommands],
        models: () => catalog(), agents: async () => [],
        createSessionOperation: create, resetSessionOperation: create,
        createSessionFromPrefixOperation: async (request, operationId) => {
            if (request.target.sessionId) sid = request.target.sessionId;
            // A private session keeps no transcript to copy from.
            if (context.privateSession) return { kind: "rejected", code: "unsupported", message: "A private Claude session keeps no transcript to fork" };
            const resolved = request.target.model ? await resolveVariant(request.target.model) : { ok: true as const, variant: undefined };
            if (!resolved.ok) return resolved.rejected;
            const variant = resolved.variant;
            const outcome = await mutate(operationId, async () => {
                const done = authority.receipts[operationId];
                if (done) { await initialize(done, true, request.target.model?.modelID, variant); createId = operationId; return { backendSessionId: done }; }
                const cut = await claudeForkPoint({ cwd: sdkCwd, sessionId: request.sourceBackendSessionId, beforeTurnId: request.beforeTurnId });
                if (!cut) throw Object.assign(new Error("The Claude transcript does not hold the turn to rewind to"), { code: "history-mismatch" });
                const info = await sdk.getSessionInfo(request.sourceBackendSessionId, { dir: sdkCwd });
                const title = info?.customTitle || request.target.title;
                let forked: { sessionId: string };
                try { forked = await sdk.forkSession(request.sourceBackendSessionId, { dir: sdkCwd, upToMessageId: cut, title }); }
                catch (error) {
                    const reason = error instanceof Error ? error.message.split("\n", 1)[0]!.trim().slice(0, 300) : "";
                    throw Object.assign(new Error(`Claude Code could not fork the session${reason ? ` (${reason})` : ""}`), { code: "history-mismatch" });
                }
                await initialize(forked.sessionId, true, request.target.model?.modelID, variant);
                createId = operationId;
                await authority.receipt(operationId, forked.sessionId);
                return { backendSessionId: forked.sessionId };
            });
            return outcome.kind === "confirmed" ? { ...outcome, receipt: outcome.value.backendSessionId } : outcome;
        },
        async ensureSession(input) { if (input.sessionId) sid = input.sessionId; if (!input.backendSessionId)
            throw Object.assign(new Error("Operation-aware creation required"), { code: "unsupported" }); 
            if (keptDir) {
                // Only a file that passed the check is continued; any other
                // is left alone.
                const kept = context.nativeContinuity?.verified === true;
                if (kept && !query && !existsSync(privateClaudeFile(keptDir, input.backendSessionId))) {
                    // It went after the check. An empty conversation in its
                    // place would lose everything without a word.
                    const gone = new Error("The saved conversation of this private chat is gone");
                    await refuseKept(gone);
                    throw gone;
                }
                if (!kept && !query) keptDir = undefined;
                try { await initialize(input.backendSessionId, kept); }
                catch (error) {
                    if (kept && error instanceof Error && !("nativeResume" in error)) Object.assign(error, { nativeResume: "not-started" });
                    throw error;
                }
                return nativeId;
            }
            const info = context.privateSession ? undefined : await sdk.getSessionInfo(input.backendSessionId, { dir: sdkCwd }); await initialize(input.backendSessionId, Boolean(info)); return nativeId; },
        // The server polls this list for a native title while a first turn runs,
        // so read Claude's persisted title rather than waiting for a result.
        sessions: async () => Promise.all(Object.entries(authority.receipts).map(async ([operationId, id]) => ({
            id,
            operationId,
            // A receipt is not a semantic title. Use a recognized placeholder
            // so native-title polling cannot suppress canonical/custom naming.
            title: await nativeTitle(id).catch(() => undefined) || (id === nativeId ? lastTitle : "") || "New session",
            createdAt: 0,
            updatedAt: 0,
        }))), history: async () => [],
        contextBreakdownReady,
        async contextBreakdown() {
            return contextBreakdownReady() ? breakdown.read() : undefined;
        },
        async setAutoCompaction(_sessionId, enabled) {
            desiredAutoCompact = enabled;
            await applyAutoCompact();
        },
        async startTurnOperation(request, operationId) {
            if (request.sessionId) sid = request.sessionId;
            if (!query || active)
                return { kind: "rejected", code: "unsupported", message: "Claude Code supports idle turns on its native account" };
            if (compaction)
                return { kind: "rejected", code: "conflict", message: "Claude Code is compacting the conversation" };
            const workspaceAccess = claudeWorkspaceDirectories(context, request.workspace, request.sessionId);
            if (!workspaceAccess.ok)
                return { kind: "rejected", code: "invalid-workspace", message: workspaceAccess.message };
            // Validate model availability and thinking support before changing
            // the native permission allowlist. A rejected selection must not
            // leave a workspace-roots flag application behind.
            let selectedVariant: string | undefined;
            if (request.model) {
                let available: ModelDescriptor[];
                try {
                    available = await catalog();
                } catch {
                    return {
                        kind: "rejected",
                        code: "discovery-unavailable",
                        message: "Claude Code could not verify the available models for this session.",
                    };
                }
                const selection = resolveModelSelection(available, request.model, harnessId);
                if (!selection.ok) return { kind: "rejected", code: selection.code, message: selection.message };
                selectedVariant = selection.variant;
            }
            // The SDK supports replacing the session flag allowlist. Apply it
            // before admitting the turn so a previous turn's roots cannot
            // remain usable when membership shrinks. Older/fake SDK seams are
            // accepted only for the legacy no-workspace request shape; they
            // never receive additional roots.
            const workspaceRootsNeedApply = request.workspace !== undefined
                || appliedWorkspaceDirectories === undefined
                || appliedWorkspaceDirectories.length > 0;
            if (remoteHands) {
                // The roots are on the host: they widen what the remote tools
                // may read without asking, and mean nothing to the local CLI.
                remoteHands.setExtraRoots(workspaceAccess.additionalDirectories);
            } else if (typeof query.applyFlagSettings === "function") {
                if (workspaceRootsNeedApply) {
                    try {
                        await applyWorkspaceRoots(workspaceAccess.additionalDirectories, request.workspace !== undefined);
                    } catch {
                        return { kind: "rejected", code: "native-failure", message: "Claude Code could not apply the canonical workspace roots." };
                    }
                }
            } else if (workspaceRootsNeedApply) {
                return { kind: "rejected", code: "unsupported", message: "Claude Code cannot safely authorize additional workspace roots." };
            }
            const content: Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }> = [];
            const delivered = composeTurnPrompt(request.text, request.attachments);
            const readBytes = (path: string) => readFile(isAbsolute(path) ? path : join(context.cwd, path));
            // Project files and staged uploads of a remote project are on its
            // host; browser captures (`delivered.images`) stay on this machine.
            const readAttachment = async (path: string): Promise<Buffer> => options.remoteWorkspace
                ? Buffer.from(await options.remoteWorkspace.readFile(path))
                : readBytes(path);
            for (const image of delivered.images) {
                const data = await readBytes(image.localPath);
                content.push({ type: "image", source: { type: "base64", media_type: image.mime, data: data.toString("base64") } });
            }
            if (request.attachments?.length) {
                for (const ref of request.attachments) {
                    if (ref.kind === "browser-context") continue;
                    if (ref.mime?.startsWith("image/")) {
                        const path = ref.path;
                        if (!path) return { kind: "rejected", code: "invalid-attachment", message: "Image attachment requires a materialized path" };
                        const data = await readAttachment(path);
                        content.push({ type: "image", source: { type: "base64", media_type: ref.mime ?? "image/png", data: data.toString("base64") } });
                    } else if (ref.mime === "application/pdf") {
                        const path = ref.path;
                        if (!path) return { kind: "rejected", code: "invalid-attachment", message: "PDF attachment requires a materialized path" };
                        const data = await readAttachment(path);
                        content.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data: data.toString("base64") } });
                    } else {
                        // Text files arrive as a projected prompt section, so
                        // anything left here has no Claude content block.
                        return {
                            kind: "rejected",
                            code: "unsupported",
                            message: unsupportedAttachmentMessage(attachmentModality(ref), "Claude Code"),
                        };
                    }
                }
            }
            content.push({ type: "text", text: delivered.text });
            try {
                if (request.model)
                    await query.setModel(request.model.modelID);
                await applyVariant(selectedVariant);
            } catch {
                return {
                    kind: "rejected",
                    code: "native-failure",
                    message: "Claude Code did not accept the model or thinking level for this session.",
                };
            }
            // A compaction the person did not want is no reason to refuse the turn.
            await applyAutoCompact().catch(() => {});
            if (unadmittedLoop) {
                // Its stream would otherwise land inside this turn and its
                // result would close it before the prompt below even ran.
                void query.interrupt().catch(() => {});
                await Promise.race([unadmittedLoop.settled, new Promise<void>((resolve) => setTimeout(resolve, UNADMITTED_SETTLE_MS).unref?.())]);
            }
            active = operationId;
            wakeHandedOff = false;
            unadmittedEvents = 0;
            streamMessageOrdinal = -1;
            streamEventOrdinal = 0;
            syntheticNotices = [];
            contextFullNotice = undefined;
            resetStreamParts();
            order++;
            return new Promise(resolve => { admission = () => resolve({ kind: "confirmed", value: { admissionId: operationId }, receipt: operationId }); inputs.push({ type: "user", uuid: operationId as SDKUserMessage["uuid"], session_id: nativeId, parent_tool_use_id: null, message: { role: "user", content: content as SDKUserMessage["message"]["content"] } }); wake?.(); });
        },
        startTurn: async () => { throw new Error("Operation-aware admission required"); },
        /** Claude Code's own `/compact` on the live session: confirmed once it
         *  starts compacting, finished by `session/compacted` (with Claude's
         *  summary when it streams one) or `session/compaction-failed`. */
        async compactOperation(sessionId, operationId) {
            if (sessionId) sid = sessionId;
            if (!query)
                return { kind: "rejected", code: "unsupported", message: "Claude Code has no live session to compact" };
            if (active || admission || compaction)
                return { kind: "rejected", code: "conflict", message: "Claude Code is busy; compact after the current turn" };
            if (unadmittedLoop) {
                void query.interrupt().catch(() => {});
                await Promise.race([unadmittedLoop.settled, new Promise<void>((resolve) => setTimeout(resolve, UNADMITTED_SETTLE_MS).unref?.())]);
            }
            return new Promise((resolve) => {
                compaction = { operationId, confirm: resolve };
                inputs.push({ type: "user", uuid: operationId as SDKUserMessage["uuid"], session_id: nativeId, parent_tool_use_id: null, message: { role: "user", content: [{ type: "text", text: "/compact" }] } });
                wake?.();
            });
        },
        abort: async () => { await query?.interrupt(); },
        abortOperation: (_id, operationId) => mutate(operationId, async () => { await query?.interrupt(); return {}; }),
        async replyPermission(_id, requestId, reply) { const request = permissions.get(requestId); if (!request)
            throw Object.assign(new Error("Permission no longer pending"), { code: "not-found" }); permissions.delete(requestId); request.resolve(reply === "reject" ? { behavior: "deny", message: "User declined" } : { behavior: "allow", updatedInput: request.input }); },
        replyPermissionOperation: async (_id, requestId, reply, operationId) => {
            try {
                await runtime.replyPermission(context.sessionId!, requestId, reply);
                return { kind: "confirmed", value: {} };
            }
            catch (error) {
                // A reply for a request the SDK no longer holds is a definitive
                // no-op, not an uncertain outcome. Reporting `unknown` here leaves a
                // durable blocking operation that reconciliation can never settle
                // (absence from a snapshot is deliberately not proof), wedging send
                // admission forever. Mirror the question path's not-found handling.
                if ((error as { code?: unknown }).code === "not-found")
                    return { kind: "rejected", code: "not-found", message: "Permission is no longer pending" };
                return { kind: "unknown", operationId, message: "Claude Code did not confirm the operation" };
            }
        },
        async replyQuestion(_id, requestId, reply) {
            const request = questions.get(requestId);
            if (!request)
                throw Object.assign(new Error("Question no longer pending"), { code: "not-found" });
            questions.delete(requestId);
            if (reply.action === "reject") {
                request.resolve({ behavior: "deny", message: CLAUDE_QUESTION_DISMISSED });
                return;
            }
            request.resolve({ behavior: "allow", updatedInput: { ...request.input, answers: claudeQuestionAnswers(request.questions, reply) } });
        },
        replyQuestionOperation: async (_id, requestId, reply, operationId) => {
            try {
                await runtime.replyQuestion(context.sessionId!, requestId, reply);
                return { kind: "confirmed", value: {} };
            }
            catch (error) {
                if ((error as { code?: unknown }).code === "not-found")
                    return { kind: "rejected", code: "not-found", message: "Question is no longer pending" };
                return { kind: "unknown", operationId, message: "Claude Code did not confirm the question answer" };
            }
        },
        endpoint: async () => endpointNow(), protocol: async () => "legacy",
        reconcile: async (binding) => { reconciliationOrdinal = binding.reconciliationOrdinal ?? 0; return ({ ...endpointNow(), backendSessionId: binding.backendSessionId!, reconciliationOrdinal: binding.reconciliationOrdinal ?? 0, state: { value: !connected || nativeId !== binding.backendSessionId ? "unknown" : active ? "running" : "idle", comparison: { domain: authority.authorityId, order: ++order }, ...(createId && !accepted.length ? { causalOperationId: createId } : {}) }, completeness: { events: "partial", permissions: connected ? "complete" : "unverifiable", questions: connected ? "complete" : "unverifiable" }, events, permissions: [...permissions].map(([requestId, p]) => ({ requestId, permission: p.tool, patterns: [p.tool] })), questions: [...questions].map(([requestId, q]) => ({ requestId, questions: q.items })), acceptedOperations: accepted }); },
        releaseExecution: (binding, operationId) => mutate(operationId, async () => { if ((binding.authorityId !== authority.authorityId || binding.generation !== authority.generation) && !authority.releasedAuthorities.some(p => p.authorityId === binding.authorityId && p.generation === binding.generation))
            throw new Error("Authority mismatch"); if (!binding.backendSessionId || binding.backendSessionId !== nativeId)
            throw Object.assign(new Error("release requires the native backend session"), { code: "unknown-session" }); await runtime.dispose(); return { authorityId: binding.authorityId, generation: binding.generation, backendSessionId: binding.backendSessionId }; }),
        onEvent: cb => { listeners.add(cb); return { dispose: () => { listeners.delete(cb); } }; }, onObservation: cb => { observations.add(cb); return { dispose: () => { observations.delete(cb); } }; }, onLifecycle: cb => { lifecycle.add(cb); return { dispose: () => { lifecycle.delete(cb); } }; },
        async dispose() {
            connected = false;
            wake?.();
            // Commands still running on the project's host stop with the session.
            remoteHands?.close();
            // End the SDK query before releasing Polyth's process containment.
            // The containment release SIGKILLs descendants, and killing Claude
            // Code while it holds the shared ~/.claude/.oauth_refresh.lock
            // leaves a stale lock that makes every other Claude Code process
            // (including Polyth's own recovery sessions) fail to refresh for
            // about a minute. Closing the query first ends the native stdin so
            // the CLI can finish an in-flight refresh and release the lock; the
            // bounded wait is only a fallback for a hung or unresponsive native
            // process.
            try {
                query?.close();
                if (query && streamLoopActive) {
                    let timer: ReturnType<typeof setTimeout> | undefined;
                    try {
                        await Promise.race([
                            streamFinished,
                            new Promise<void>((resolve) => {
                                timer = setTimeout(resolve, CLAUDE_SHUTDOWN_GRACE_MS);
                            }),
                        ]);
                    }
                    finally {
                        if (timer) clearTimeout(timer);
                    }
                }
            }
            catch { /* the native process is already gone */ }
            try {
                await authority.close();
            } finally {
                removeClaudeMcpConfigFiles(context, protectedMcpConfigFiles);
                protectedMcpConfigFiles.clear();
            }
            // The process is gone: what it left in Claude Code's own folder
            // comes to the chat. A failure waits for the next server start.
            if (keptDir && nativeId) {
                await takeClaudeSideFiles([keptDir], configDir, nativeId).catch((error: unknown) =>
                    console.warn(`[polyth] side files of private chat ${context.sessionId ?? ""} stay until the next start: ${(error as { code?: unknown }).code ?? "failed"}`));
            }
        },
    };
    return runtime;
}
