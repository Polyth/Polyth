import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import type { AgentRuntime, CanonicalTurnRequest, HarnessCapabilityApplicationReceipt, HarnessContext, JsonObject, ModelDescriptor, ModelRef, MutationOutcome, RateLimitRetryHint, RuntimeBackgroundTask, RuntimeErrorCode, RuntimeEvent, RuntimeObservation, RuntimeSnapshot, TokenUsage } from "@polyth/contracts";
import { createToolProgressThrottle } from "@polyth/contracts";
import {
    acknowledgeCapabilityApplication,
    agentBetaEnabled,
    attachmentModality,
    captureCapabilityLaunch,
    composeTurnPrompt,
    contextWindowTelemetry,
    normalizeTokenUsage,
    provisioningTarget,
    releaseCapabilityLaunch,
    resolveModelSelection,
    unsupportedAttachmentMessage,
    type RpcPeer,
} from "@polyth/harness-runtime";
import { createTodoSnapshotTracker, normalizeTodoItems } from "@polyth/todos";
import { listCodexMcpStatusRows, waitForCodexNativeMcp } from "./mcpReadiness.ts";
import { codexOverlays, type CodexLaunchOverlay, type CodexNativeMcp, type CodexNativeSkill } from "./provisioner.ts";
// These are the small provider-local fields used from App Server v2. The
// installed CLI can generate its full schema; it is not a core Polyth contract.
type Item = {
    type: string;
    id: string;
    text?: string;
    clientId?: string;
    content?: Array<{
        type: string;
        text?: string;
    }>;
    command?: string;
    aggregatedOutput?: string;
    status?: string;
    changes?: unknown[];
    server?: string;
    tool?: string;
    arguments?: unknown;
    result?: {
        content?: unknown[];
        structuredContent?: unknown;
    };
    error?: {
        message?: string;
    };
};
type Turn = {
    id: string;
    status: string;
    itemsView?: string;
    items?: Item[];
    error?: {
        message?: string;
        codexErrorInfo?: unknown;
    };
    completedAt?: number | null;
};
type Thread = {
    historyMode?: string;
    source?: string;
    id: string;
    cwd: string;
    name?: string;
    preview?: string;
    updatedAt?: number;
    createdAt?: number;
    /** Subagent/spawned threads must never be offered as importable roots. */
    parentThreadId?: string | null;
    ephemeral?: boolean;
    status?: {
        type: string;
    };
    turns?: Turn[];
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

const errorText = (error: unknown): string => {
    if (error instanceof Error) {
        const remote = (error as { remoteMessage?: unknown }).remoteMessage;
        return `${error.message}${typeof remote === "string" ? ` ${remote}` : ""}`;
    }
    return String(error ?? "");
};

/** Codex 0.153.x paginated App Server threads reject `includeTurns` with
 * `list_turns is not supported yet`. That is incomplete history, not a missing
 * native session — live item/turn notifications remain authoritative. */
/** The App Server cannot list this thread's turns: an older build, or an
 *  ephemeral (private-session) thread, which keeps no rollout to list. */
const turnsListingUnsupported = (error: unknown): boolean =>
    /list_turns is not supported|ephemeral threads? do(?:es)? not support includeTurns/i.test(errorText(error));
type CapabilityVerification = Pick<
    HarnessCapabilityApplicationReceipt,
    "capabilityIds" | "outcome" | "reason" | "evidence"
>;

const verifyNativeSkills = async (
    rpc: RpcPeer,
    cwd: string,
    root: string,
    expected: readonly CodexNativeSkill[],
): Promise<CapabilityVerification[]> => {
    try {
        await rpc.request("skills/extraRoots/set", { extraRoots: [root] });
        const response = await rpc.request<{
            data?: Array<{
                cwd?: string;
                skills?: Array<{ name?: string; path?: string; enabled?: boolean }>;
                errors?: Array<{ path?: string; message?: string }>;
            }>;
        }>("skills/list", { cwds: [cwd], forceReload: true });
        const entry = response.data?.find((item) =>
            typeof item.cwd === "string" && resolve(item.cwd) === resolve(cwd));
        if (!entry || !Array.isArray(entry.skills) || !Array.isArray(entry.errors)) {
            return expected.map((skill) => ({
                capabilityIds: [skill.capabilityId],
                outcome: "failed",
                reason: "Codex returned malformed native skill discovery",
            }));
        }
        const discoveredSkills = entry.skills;
        const rootPath = resolve(root);
        const rootPrefix = `${rootPath}/`;
        const rootErrors = entry.errors.filter((error) =>
            typeof error.path === "string"
            && (resolve(error.path) === rootPath || resolve(error.path).startsWith(rootPrefix)));
        return expected.map((skill) => {
            const expectedPath = resolve(skill.path);
            const found = discoveredSkills.find((item) =>
                item.name === skill.name
                && typeof item.path === "string"
                && resolve(item.path) === expectedPath);
            const skillError = rootErrors.find((error) =>
                typeof error.path === "string"
                && (resolve(error.path) === expectedPath
                    || expectedPath.startsWith(`${resolve(error.path)}/`)
                    || resolve(error.path).startsWith(`${expectedPath}/`)));
            if (skillError) {
                return {
                    capabilityIds: [skill.capabilityId],
                    outcome: "failed" as const,
                    reason: "Codex reported an error for the staged native skill",
                    evidence: { stage: "discovered" as const, source: "skills/list(forceReload:true)" },
                };
            }
            if (!found) {
                return {
                    capabilityIds: [skill.capabilityId],
                    outcome: "failed" as const,
                    reason: "Codex did not discover the expected native skill name and path",
                    evidence: { stage: "discovered" as const, source: "skills/list(forceReload:true)" },
                };
            }
            if (found.enabled !== true) {
                return {
                    capabilityIds: [skill.capabilityId],
                    outcome: "failed" as const,
                    reason: "Codex discovered the native skill but reported it disabled",
                    evidence: { stage: "discovered" as const, source: "skills/list(forceReload:true)" },
                };
            }
            return {
                capabilityIds: [skill.capabilityId],
                outcome: "applied" as const,
                reason: "Codex discovered the expected enabled native skill",
                evidence: { stage: "discovered" as const, source: "skills/list(forceReload:true)" },
            };
        });
    } catch {
        return expected.map((skill) => ({
            capabilityIds: [skill.capabilityId],
            outcome: "failed",
            reason: "Codex native skill discovery failed",
        }));
    }
};

/** Codex app-server ships `update_plan` disabled (verified live on 0.159), so
 *  conversation threads would never publish `turn/plan/updated` and Polyth
 *  could show no plan. Utility threads (title.ts) keep it off. */
const PLAN_TOOL_CONFIG: JsonObject = { "tools.update_plan.enabled": true };

const buildThreadConfig = (overlay: CodexLaunchOverlay | undefined): JsonObject => {
    if (!overlay?.mcpServers) return { ...PLAN_TOOL_CONFIG };
    return {
        ...PLAN_TOOL_CONFIG,
        mcp_servers: overlay.mcpServers,
        // Optional MCP omitted from the first model tool catalog after 1s by default;
        // wait the full startup_timeout_sec instead so package tools are present.
        mcp_optional_startup_grace_ms: 0,
    };
};

const formatMcpToolOutput = (result: Item["result"]): string => {
    if (!result) return "";
    if (Array.isArray(result.content)) {
        return result.content.flatMap((entry) => {
            if (entry && typeof entry === "object" && !Array.isArray(entry)) {
                const row = entry as { type?: string; text?: string };
                if (row.type === "text" && typeof row.text === "string") return [row.text];
            }
            return [JSON.stringify(entry)];
        }).join("\n");
    }
    if (result.structuredContent !== undefined) return JSON.stringify(result.structuredContent);
    return "";
};

const verifyNativeMcp = async (
    rpc: RpcPeer,
    threadId: string,
    expected: readonly CodexNativeMcp[],
): Promise<CapabilityVerification[]> => {
    try {
        const rows = await listCodexMcpStatusRows(rpc, threadId);
        return expected.map((server) => {
            const found = rows.find((row) => row.name === server.name);
            if (server.enabled === false) {
                const disabled = !found || found.runtimeStatus === "disabled";
                return [{
                    capabilityIds: [server.capabilityId],
                    outcome: disabled ? "applied" as const : "failed" as const,
                    reason: disabled ? "Codex confirmed the disabled MCP server is absent or disabled" : "Codex still reports the disabled MCP server active",
                    evidence: { stage: "discovered" as const, source: "mcpServerStatus/list negative-intent readback" },
                }];
            }
            if (!found) {
                return [{
                    capabilityIds: [server.capabilityId, ...server.tools.map((tool) => tool.capabilityId)],
                    outcome: "failed" as const,
                    reason: "Codex did not discover the expected native MCP server",
                    evidence: { stage: "discovered" as const, source: "mcpServerStatus/list" },
                }];
            }
            const toolReceipts: CapabilityVerification[] = server.tools.map((tool) => {
                const discovered = Object.values(found.tools ?? {}).some((candidate) => candidate.name === tool.name);
                return discovered ? {
                    capabilityIds: [tool.capabilityId],
                    outcome: "unverifiable",
                    reason: "Codex discovered the native MCP tool; direct invocation was not exercised",
                    evidence: { stage: "discovered", source: "mcpServerStatus/list" },
                } : {
                    capabilityIds: [tool.capabilityId],
                    outcome: "failed",
                    reason: "Codex did not discover the expected native MCP tool",
                    evidence: { stage: "discovered", source: "mcpServerStatus/list" },
                };
            });
            if (found.runtimeStatus === "connected") {
                return [{
                    capabilityIds: [server.capabilityId],
                    outcome: "applied" as const,
                    reason: "Codex reports the native MCP server connected; tool invocation was not exercised",
                    evidence: { stage: "connected" as const, source: "mcpServerStatus/list" },
                }, ...toolReceipts];
            }
            if (found.runtimeStatus === "failed"
                || found.runtimeStatus === "authenticationRequired"
                || found.runtimeStatus === "cancelled"
                || found.runtimeStatus === "disabled") {
                return [{
                    capabilityIds: [server.capabilityId],
                    outcome: "failed" as const,
                    reason: `Codex reports the native MCP server ${found.runtimeStatus}`,
                    evidence: { stage: "discovered" as const, source: "mcpServerStatus/list" },
                }, ...toolReceipts];
            }
            return [{
                capabilityIds: [server.capabilityId],
                outcome: "unverifiable" as const,
                reason: `Codex discovered the native MCP server but reports ${found.runtimeStatus ?? "no runtime status"}`,
                evidence: { stage: "discovered" as const, source: "mcpServerStatus/list" },
            }, ...toolReceipts];
        }).flat();
    } catch {
        return expected.map((server) => ({
            capabilityIds: [server.capabilityId, ...server.tools.map((tool) => tool.capabilityId)],
            outcome: "unverifiable",
            reason: "Codex accepted the MCP launch configuration but native status could not be read",
            evidence: { stage: "staged", source: "thread/start config.mcp_servers" },
        }));
    }
};
type PermissionReply = "once" | "always" | "reject";

/** Newest turns a reconciliation reads. A turn stays open only at the very end
 *  of a thread, and a submitted turn that lost its reply is among the last. */
const RECONCILE_TURNS = 20;

const approvalAnswer = (reply: PermissionReply) => ({
    decision: reply === "reject" ? "decline" : reply === "always" ? "acceptForSession" : "accept",
});

const mcpApprovalAnswer = (reply: PermissionReply) => reply === "reject"
    ? { action: "decline", content: null, _meta: null }
    : { action: "accept", content: {}, _meta: reply === "always" ? { persist: "session" } : null };

/** Codex asks to run an MCP tool through `mcpServer/elicitation/request`, marked
 *  `codex_approval_kind: "mcp_tool_call"`. The tool name is only in the message.
 *  Anything else on this method is the server's own form, not a tool approval. */
const mcpToolApproval = (params: {
    serverName?: unknown;
    message?: unknown;
    _meta?: { codex_approval_kind?: unknown; tool_title?: unknown; tool_params?: unknown } | null;
}): { permission: string; pattern: string; tool: string } | undefined => {
    if (params._meta?.codex_approval_kind !== "mcp_tool_call") return undefined;
    const server = typeof params.serverName === "string" && params.serverName ? params.serverName : "mcp";
    const named = typeof params.message === "string" ? /\btool "([^"]+)"/.exec(params.message)?.[1] : undefined;
    const tool = named ?? (typeof params._meta.tool_title === "string" && params._meta.tool_title ? params._meta.tool_title : "tool");
    const input = params._meta.tool_params && typeof params._meta.tool_params === "object"
        ? params._meta.tool_params as { command?: unknown; file_path?: unknown }
        : {};
    const subject = [input.command, input.file_path].find((value) => typeof value === "string" && value);
    return { permission: `mcp__${server}__${tool}`, pattern: typeof subject === "string" ? subject : tool, tool };
};

const eventFor = (item: Item): RuntimeEvent | undefined => {
    if (item.type === "agentMessage" && typeof item.text === "string") return { type: "assistant/message", partId: item.id, text: item.text };
    if (item.type === "reasoning") {
        const reasoningText = typeof item.text === "string"
            ? item.text
            : Array.isArray(item.content) ? item.content.map((content) => content.text ?? "").join("") : "";
        if (reasoningText) return { type: "assistant/message", partId: item.id, text: "", reasoning: reasoningText };
    }
    if (item.type === "mcpToolCall" && typeof item.tool === "string") {
        const input = {
            ...(item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
                ? item.arguments as JsonObject
                : {}),
            ...(item.server ? { server: item.server } : {}),
        };
        if (item.status === "inProgress") return { type: "tool/started", callId: item.id, tool: item.tool, input };
        if (item.status === "failed") {
            return {
                type: "tool/error",
                callId: item.id,
                tool: item.tool,
                error: item.error?.message?.trim() || "MCP tool call failed",
                ...(item.server ? { mcpServer: item.server } : {}),
                input,
            };
        }
        if (item.status === "completed") {
            return {
                type: "tool/result",
                callId: item.id,
                tool: item.tool,
                output: formatMcpToolOutput(item.result),
                input,
            };
        }
        return undefined;
    }
    if (item.type === "commandExecution") {
        const input = { command: item.command ?? "" };
        if (item.status === "inProgress") return { type: "tool/started", callId: item.id, tool: "shell", input };
        if (item.status === "failed" || item.status === "declined") return { type: "tool/error", callId: item.id, tool: "shell", error: "Command did not complete successfully", input };
        return { type: "tool/result", callId: item.id, tool: "shell", output: item.aggregatedOutput ?? "", input };
    }
    if (item.type === "fileChange" && item.status !== "inProgress") {
        const input = { changes: (item.changes ?? []) as JsonObject[] };
        return item.status === "completed"
            ? { type: "tool/result", callId: item.id, tool: "edit", output: "File changes applied", input }
            : { type: "tool/error", callId: item.id, tool: "edit", error: "File changes were not confirmed", input };
    }
    // Hook prompts and provider system instructions are excluded.
    return undefined;
};
const timestampMs = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0
        ? value < 1e12 ? value * 1000 : value
        : undefined;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    Boolean(value) && typeof value === "object" && !Array.isArray(value);
type CodexFailure = { error: string; code: RuntimeErrorCode; retry?: RateLimitRetryHint };
type RateLimitWindow = { resetsAt?: unknown; usedPercent?: unknown };
type RateLimitSnapshot = {
    primary?: RateLimitWindow | null;
    secondary?: RateLimitWindow | null;
    individualLimit?: { remainingPercent?: unknown; resetsAt?: unknown } | null;
    rateLimitReachedType?: string | null;
};
const CODEX_LIMIT_PROVIDER = "openai";
const limitRetry = (scope: RateLimitRetryHint["scope"]): RateLimitRetryHint => ({
    scope,
    provider: CODEX_LIMIT_PROVIDER,
});
const rateLimitWindows = (snapshot: RateLimitSnapshot): Array<{ usedPercent: number; resetAt?: number }> => {
    const rows: Array<{ usedPercent: number; resetAt?: number }> = [];
    for (const window of [snapshot.primary, snapshot.secondary]) {
        if (!isRecord(window)) continue;
        rows.push({
            usedPercent: typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)
                ? window.usedPercent
                : 0,
            resetAt: timestampMs(window.resetsAt),
        });
    }
    if (isRecord(snapshot.individualLimit)) {
        const remaining = snapshot.individualLimit.remainingPercent;
        rows.push({
            usedPercent: typeof remaining === "number" && Number.isFinite(remaining)
                ? Math.max(0, 100 - remaining)
                : 0,
            resetAt: timestampMs(snapshot.individualLimit.resetsAt),
        });
    }
    return rows;
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
/** "try again at Dec 2nd, 2026 4:45 PM", or "try again at 4:45 PM" for a reset
 * on the same day; an explicit "UTC"/"GMT+2" may follow. */
const STATED_RESET = /\btry again at\s+(?:([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,\s*(\d{4}),?\s+(?:at\s+)?)?(\d{1,2}):(\d{2})\s*([ap])\.?m\b\.?(?:\s*\(?(?:UTC|GMT)(?:\s?([+-])(\d{1,2})(?::?(\d{2}))?)?(?![a-z]))?/i;
const MAX_STATED_RESET_MS = 366 * 86_400_000;
/** Start of the minute Codex's usage-limit text names. Without a stated zone it
 * is read in this process's local time: the App Server formats it in its own
 * local time, which a locally launched Codex shares. `reference` is when the
 * turn ended and dates the time-only form. */
const statedReset = (text: string, reference: number): number | undefined => {
    const match = text.match(STATED_RESET);
    if (!match) return undefined;
    const [matched, month, day, year, hour12, minute, half, sign, offsetHours, offsetMinutes] = match;
    const hours = Number(hour12);
    const minutes = Number(minute);
    if (hours < 1 || hours > 12 || minutes > 59) return undefined;
    const offset = /(?:UTC|GMT)/i.test(matched!)
        ? (sign === "-" ? -1 : 1) * (Number(offsetHours ?? 0) * 60 + Number(offsetMinutes ?? 0)) * 60_000
        : undefined;
    const today = new Date(reference + (offset ?? 0));
    const y = year ? Number(year) : offset === undefined ? today.getFullYear() : today.getUTCFullYear();
    const m = month ? MONTHS.indexOf(month.slice(0, 3).toLowerCase())
        : offset === undefined ? today.getMonth() : today.getUTCMonth();
    const d = day ? Number(day) : offset === undefined ? today.getDate() : today.getUTCDate();
    const wall = Date.UTC(y, m, d, hours % 12 + (half!.toLowerCase() === "p" ? 12 : 0), minutes);
    const date = new Date(wall);
    if (m < 0 || date.getUTCMonth() !== m || date.getUTCDate() !== d) return undefined;
    return offset === undefined
        ? new Date(y, m, d, date.getUTCHours(), minutes).getTime()
        : wall - offset;
};
/** When to retry a Codex limit stop. A provider-stated reset is a lower bound:
 * every exhausted snapshot window, and the error text's time (which drops the
 * seconds, so its whole minute has to pass unless an exhausted window is more
 * precise). Only when neither exists is the soonest future window a guess. */
const limitResetAt = (
    snapshot: RateLimitSnapshot | undefined,
    texts: ReadonlyArray<string | undefined>,
    reference: number,
    now: number,
): number | undefined => {
    const future = (snapshot ? rateLimitWindows(snapshot) : []).filter((row): row is { usedPercent: number; resetAt: number } =>
        typeof row.resetAt === "number" && row.resetAt > now);
    const full = future.filter((row) => row.usedPercent >= 100);
    const exhausted = full.length ? Math.max(...full.map((row) => row.resetAt)) : undefined;
    const minutes = texts.flatMap((text) => {
        const at = text ? statedReset(text, reference) : undefined;
        return at !== undefined && at + 60_000 > now && at - now <= MAX_STATED_RESET_MS ? [at] : [];
    });
    if (minutes.length) {
        const minute = Math.max(...minutes);
        return exhausted !== undefined && exhausted >= minute ? exhausted : minute + 60_000;
    }
    if (exhausted !== undefined) return exhausted;
    return future.length ? Math.min(...future.map((row) => row.resetAt)) : undefined;
};
const reachedTypeFailure = (snapshot: RateLimitSnapshot | undefined, error: string): CodexFailure | undefined => {
    const reached = snapshot?.rateLimitReachedType;
    if (typeof reached !== "string" || !reached) return undefined;
    if (reached === "rate_limit_reached") {
        return { error, code: "rate-limited", retry: limitRetry("rate") };
    }
    if (reached.includes("usage_limit") || reached.includes("credits_depleted")) {
        return { error, code: "quota-exhausted", retry: limitRetry("quota") };
    }
    return undefined;
};
const errorKind = (info: unknown): string => {
    if (typeof info === "string") return info;
    if (!isRecord(info)) return "";
    const named = info.type ?? info.kind ?? info.code;
    if (typeof named === "string" && named) return named;
    const [first] = Object.keys(info);
    return first ?? "";
};
const kindKey = (kind: string): string => kind.replace(/[_-]/g, "").toLowerCase();
/** One response's App Server counters in Polyth's TokenUsage convention.
 * `inputTokens` is the whole request prompt and already contains
 * `cachedInputTokens` (the Responses API counts cached tokens inside its input
 * total), while every other adapter publishes `input` as the non-cached
 * remainder and keeps `cacheRead`/`cacheWrite` separate. Sending the inclusive
 * number would double-count cached tokens in `input + cacheRead` consumers. */
const usageBreakdown = (value: unknown): TokenUsage | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const row = value as Record<string, unknown>;
    const finite = (candidate: unknown): number | undefined =>
        typeof candidate === "number" && Number.isFinite(candidate) ? candidate : undefined;
    const input = finite(row.inputTokens);
    const cacheRead = finite(row.cachedInputTokens);
    return normalizeTokenUsage({
        input: input === undefined ? undefined : input - (cacheRead ?? 0),
        output: row.outputTokens,
        cacheRead: row.cachedInputTokens,
        cacheWrite: row.cacheWriteInputTokens,
        reasoning: row.reasoningOutputTokens,
    });
};
const classifyFailure = (turn: Turn): CodexFailure => {
    const error = turn.error?.message?.trim() || "Codex turn failed";
    const info = turn.error?.codexErrorInfo;
    const kind = errorKind(info);
    if (kind) {
        switch (kindKey(kind)) {
            case "unauthorized":
                return { error, code: "auth-expired" };
            case "ratelimit":
            case "ratelimitexceeded":
                return { error, code: "rate-limited", retry: limitRetry("rate") };
            case "usagelimitexceeded":
            case "sessionbudgetexceeded":
                return { error, code: "quota-exhausted", retry: limitRetry("quota") };
            case "contextwindowexceeded":
            case "badrequest":
            case "sandboxerror":
            case "internalservererror":
            case "other":
            case "cyberpolicy":
            case "misalignmentpolicyviolation":
            case "threadrollbackfailed":
            case "activeturnnotsteerable":
                return { error, code: "unknown" };
            case "serveroverloaded":
            case "responsetoomanyfailedattempts":
            case "responsestreamdisconnected":
            case "responsestreamconnectionfailed":
            case "httpconnectionfailed":
                return { error, code: "overloaded", retry: limitRetry("overloaded") };
            default:
                break;
        }
    }
    const structuredText = info === undefined ? "" : JSON.stringify(info).toLowerCase();
    const fallback = error.toLowerCase();
    const matches = (pattern: RegExp): boolean =>
        pattern.test(structuredText) || (!structuredText || !/auth|quota|rate|limit|overload|capacity/.test(structuredText)) && pattern.test(fallback);
    if (matches(/auth|unauthori[sz]ed|credential|token.?expired/)) {
        return { error, code: "auth-expired" };
    }
    if (matches(/quota|insufficient.?quota|usage.?limit/)) {
        return { error, code: "quota-exhausted", retry: limitRetry("quota") };
    }
    if (matches(/rate.?limit|too.?many.?requests/)) {
        return { error, code: "rate-limited", retry: limitRetry("rate") };
    }
    if (matches(/overload|capacity|temporarily.?unavailable/)) {
        return { error, code: "overloaded", retry: limitRetry("overloaded") };
    }
    return { error, code: "unknown" };
};
const withReset = (failure: CodexFailure, resetAt?: number): CodexFailure => {
    if (!failure.retry || !resetAt) return failure;
    return { ...failure, retry: { ...failure.retry, resetAt } };
};
const stopped = (
    turn: Turn,
    snapshot?: RateLimitSnapshot,
    pending?: CodexFailure,
): RuntimeEvent => {
    if (turn.status === "failed") {
        const now = Date.now();
        const resetAt = limitResetAt(snapshot, [turn.error?.message, pending?.error], timestampMs(turn.completedAt) ?? now, now);
        let failure = classifyFailure(turn);
        if (failure.code === "unknown" && pending && pending.code !== "unknown") {
            failure = { ...pending, error: failure.error };
        }
        if (failure.code === "unknown") {
            const reached = reachedTypeFailure(snapshot, failure.error);
            if (reached) failure = reached;
        }
        failure = withReset(failure, resetAt);
        return { type: "turn/stopped", turnId: turn.id, reason: "error", ...failure };
    }
    return {
        type: "turn/stopped",
        turnId: turn.id,
        reason: turn.status === "interrupted" ? "aborted" : "completed",
    };
};
export const CODEX_CAPABILITIES = {
    streaming: true, permissions: true, questions: false, compaction: true, subagents: false,
    steering: true, resume: true, usage: true, cost: false,
    // Polyth branchSession needs canonical history; Codex thread/fork copies native history only.
    fork: false as const,
    mcp: true,
    // App Server reports names set on a thread, but it does not promise to
    // generate a semantic title for a new thread. Let the canonical session
    // layer persist its prompt-derived fallback without waiting on a native
    // event that may never arrive; an actual name update can still refine it.
    title: "emulated" as const,
    attachments: { modalities: {
        image: "native" as const,
        url: "native" as const,
        // App Server v2 input blocks carry text, localImage and image only, so
        // a text file is delivered by the server's prompt projection.
        file: "emulated" as const,
        pdf: "unsupported" as const,
        audio: "unsupported" as const,
    } },
    commands: { discovery: "unsupported" as const, invoke: "unsupported" as const },
    contextOccupancy: "native" as const,
};
export interface CodexRuntimeOptions {
    /** `codex` or one of its account harnesses (`codex-<account>`). */
    harnessId?: string;
}
export async function createCodexRuntime(context: HarnessContext, rpc: RpcPeer, options: CodexRuntimeOptions = {}): Promise<AgentRuntime> {
    const harnessId = options.harnessId ?? "codex";
    // Route events to the canonical session named by the operation. A runtime
    // created for a workspace (no session at creation, e.g. utility work) would
    // otherwise emit an empty session id and every listener would drop it.
    let sid = context.sessionId ?? "";
    let nativeId = "";
    let nativeModel: ModelRef | undefined;
    let activeTurn = "";
    /** `thread/compact/start` was accepted and its item has not completed yet. */
    let compactionPending = false;
    // `turn/plan/updated` carries Codex's complete update_plan list.
    const todos = createTodoSnapshotTracker({ revisionClock: Date.now });
    let connected = true;
    let order = 0;
    let reconciliationOrdinal = 0;
    let lastRateLimits: RateLimitSnapshot | undefined;
    let pendingFailure: { turnId: string; failure: CodexFailure } | undefined;
    let lastUsageDigest = "";
    let lastUsageTurnId = "";
    // Empty means "no native name yet": the canonical layer treats it as a
    // placeholder, so the restored native-title poll never persists a generic
    // default before Codex publishes its semantic thread name.
    let sessionTitle = "";
    let nativeMcpReady = false;
    let requiredNativeMcp: readonly CodexNativeMcp[] = [];
    const listeners = new Set<(id: string, event: RuntimeEvent) => void>();
    const observations = new Set<(id: string, event: RuntimeObservation) => void>();
    const lifecycle = new Set<Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0]>();
    const pending = new Map<string, {
        resolve(result: unknown): void;
        /** Translates Polyth's reply into this request's native answer. */
        answer(reply: PermissionReply): unknown;
        permission: string;
        patterns: string[];
    }>();
    // A private session's ephemeral thread lives only in this App Server
    // process: a later generation cannot resume it, so Polyth must start a
    // fresh thread from canonical history instead of reattaching.
    const continuity = context.privateSession ? "generation-only" as const : "verified" as const;
    const endpoint = { authorityId: rpc.authorityId, generation: rpc.generation, continuity, url: "stdio:", location: { directory: context.cwd }, control: { kind: "owned" as const, instanceToken: rpc.authorityId }, config: { kind: "read-only" as const }, authentication: { kind: "none" as const } };
    const emit = (event: RuntimeEvent, key: string, stated?: string) => {
        if (observations.size && reconciliationOrdinal > 0) {
            const revision = stated ?? digest(event);
            const artifactKind = event.type.startsWith("tool/") ? "tool" : event.type.startsWith("turn/") ? "turn" : event.type === "permission/requested" ? "permission" : event.type === "assistant/chunk" ? "part" : "message";
            for (const cb of observations)
                cb(sid, { channel: "sse", entityKey: key, identity: { ...endpoint, backendSessionId: nativeId, artifactKind, entityId: key, revision }, reconciliationOrdinal, events: [event] });
        }
        else
            for (const cb of listeners)
                cb(sid, event);
    };
    // Per-call liveness from Codex's output notifications: ephemeral, throttled,
    // and only inside a turn Polyth admitted (`activeTurn`).
    const progressThrottle = createToolProgressThrottle();
    const emitToolProgress = (callId: unknown) => {
        if (!activeTurn || typeof callId !== "string" || !callId || !progressThrottle.take(callId))
            return;
        const at = Date.now();
        emit({ type: "tool/progress", callId, at }, `${callId}:progress:${at}`);
    };
    const readThread = async (threadId: string, includeTurns?: boolean) => (
        await rpc.request<{ thread: Thread }>(
            "thread/read",
            includeTurns ? { threadId, includeTurns: true } : { threadId },
        )
    ).thread;
    const read = async (threadId: string): Promise<Thread> => {
        try {
            return await readThread(threadId, true);
        } catch (error) {
            if (!turnsListingUnsupported(error) && !(error as { responseTooLarge?: unknown }).responseTooLarge) throw error;
            try {
                const thread = await readThread(threadId);
                return {
                    ...thread,
                    historyMode: thread.historyMode ?? "paginated",
                    turns: thread.turns ?? [],
                };
            } catch (fallbackError) {
                if (!turnsListingUnsupported(fallbackError)) throw fallbackError;
                return {
                    id: threadId,
                    cwd: context.cwd,
                    historyMode: "paginated",
                    status: { type: "idle" },
                    turns: [],
                };
            }
        }
    };
    /** The newest turns are all that reconciliation can still learn from: older
     *  ones are already in Polyth's log. A long thread's full history is many
     *  megabytes, read over and over during a turn. */
    const readRecent = async (threadId: string): Promise<Thread> => {
        let page: { data?: Thread["turns"] };
        try {
            page = await rpc.request<{ data?: Thread["turns"] }>("thread/turns/list", {
                threadId,
                limit: RECONCILE_TURNS,
                sortDirection: "desc",
                itemsView: "full",
            });
        } catch (error) {
            if ((error as { code?: unknown }).code !== "runtime-rejected") throw error;
            return read(threadId);
        }
        if (!Array.isArray(page?.data)) return read(threadId);
        return { ...await readThread(threadId), turns: [...page.data].reverse() };
    };
    // Commands Codex still runs after the turn that started them. Unverified
    // whether app-server keeps a yielded unified-exec item open past
    // turn/completed; if it completes such items at yield time this set simply
    // stays empty, and the logic below is correct either way.
    const openCommands = new Map<string, RuntimeBackgroundTask>();
    const backgroundCommands = new Map<string, RuntimeBackgroundTask>();
    let backgroundRevision = 0;
    const publishBackgroundCommands = (lost?: RuntimeBackgroundTask[]) => {
        backgroundRevision += 1;
        emit({ type: "runtime/background-tasks", tasks: [...backgroundCommands.values()], ...(lost?.length ? { lost } : {}) }, `${endpoint.authorityId}:${endpoint.generation}:background-tasks:${backgroundRevision}`);
    };
    /** The process is gone: none of its background commands can report now. */
    const loseBackgroundCommands = () => {
        openCommands.clear();
        if (!backgroundCommands.size) return;
        const lost = [...backgroundCommands.values()];
        backgroundCommands.clear();
        publishBackgroundCommands(lost);
    };
    const backgroundCommandWakeText = (item: Record<string, unknown>, task: RuntimeBackgroundTask): string => {
        const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput.slice(-2000) : "";
        return [
            "A background command you started has finished while no turn was running.",
            `Command: ${task.description ?? task.id}`,
            `Status: ${String(item.status ?? "completed")}`,
            ...(typeof item.exitCode === "number" ? [`Exit code: ${item.exitCode}`] : []),
            ...(output ? ["Output (last 2000 characters):", output] : []),
            "",
            "Read its result and continue your task.",
        ].join("\n");
    };
    rpc.onClose(() => { loseBackgroundCommands(); connected = false; for (const cb of lifecycle)
        cb({ type: "stream-disconnected", authorityId: endpoint.authorityId, generation: endpoint.generation }); });
    rpc.onNotification((method, params) => {
        if (method === "account/rateLimits/updated") {
            if (isRecord(params.rateLimits)) lastRateLimits = params.rateLimits as RateLimitSnapshot;
            return;
        }
        if (params.threadId !== nativeId)
            return;
        if (method === "error") {
            const turnId = typeof params.turnId === "string" ? params.turnId : "";
            pendingFailure = {
                turnId,
                failure: classifyFailure({
                    id: turnId,
                    status: "failed",
                    error: isRecord(params.error) ? params.error as Turn["error"] : { message: String(params.error ?? "") },
                }),
            };
            return;
        }
        if (method === "thread/name/updated") {
            const title = typeof params.threadName === "string" ? params.threadName.trim() : "";
            if (title && !/^codex session$/i.test(title) && !/^new session/i.test(title)) {
                sessionTitle = title;
                emit({ type: "session/title-generated", title }, `${params.threadId}:title:${title}`);
            }
        }
        if (method === "turn/plan/updated") {
            // Plan state is only session state inside a turn Polyth admitted.
            const items = activeTurn ? normalizeTodoItems(params.plan, { fallbackId: (index, text) => `codex-plan:${index}:${text}` }) : undefined;
            const snapshot = items ? todos.replace(items) : undefined;
            if (snapshot) emit(snapshot, `${activeTurn}:plan:${snapshot.revision}`);
        }
        if (method === "thread/tokenUsage/updated") {
            const turnId = typeof params.turnId === "string" ? params.turnId : "";
            // `tokenUsage.last` reports the latest response's own counters, not
            // a turn or lifetime accumulator (`total` is the lifetime one, and
            // Codex's per-turn accumulator lives in its rollout, not here): one
            // notification per response, already additive. Differencing two
            // responses published how much the prompt grew between them instead
            // of what either response used. The per-turn digest only drops a
            // repeated identical notification.
            const sample = usageBreakdown(params.tokenUsage?.last);
            if (turnId && sample) {
                if (turnId !== lastUsageTurnId) {
                    lastUsageTurnId = turnId;
                    lastUsageDigest = "";
                }
                const usageKey = `${turnId}:${digest(sample)}`;
                if (usageKey !== lastUsageDigest) {
                    lastUsageDigest = usageKey;
                    emit({
                        type: "usage/recorded",
                        model: nativeModel ?? { providerID: "openai", modelID: "unknown" },
                        tokens: sample,
                    }, `${usageKey}:usage`);
                }
            }
            // `total` is lifetime thread usage and can legitimately exceed a
            // model window after several turns. `last` is the current model
            // request/response footprint used by Codex for window occupancy.
            const occupiedTokens = params.tokenUsage?.last?.totalTokens;
            const limitTokens = params.tokenUsage?.modelContextWindow;
            if (typeof occupiedTokens === "number" || typeof limitTokens === "number") {
                emit({ type: "context/updated", ...contextWindowTelemetry({
                    source: "native",
                    usedTokens: occupiedTokens,
                    limitTokens,
                }) }, `${turnId || params.threadId}:context`);
            }
        }
        if (method === "turn/started") {
            activeTurn = params.turn.id;
            emit({ type: "turn/started", turnId: activeTurn, ...(nativeModel ? { model: nativeModel } : {}) }, activeTurn + ":start");
        }
        if (method === "turn/completed") {
            activeTurn = "";
            progressThrottle.clear();
            lastUsageDigest = "";
            lastUsageTurnId = "";
            order++;
            let backgroundChanged = false;
            for (const [id, task] of openCommands)
                if (!backgroundCommands.has(id)) { backgroundCommands.set(id, task); backgroundChanged = true; }
            openCommands.clear();
            if (backgroundChanged) publishBackgroundCommands();
            if (compactionPending) {
                // The compaction's own turn ended without its item.
                compactionPending = false;
                emit({ type: "session/compaction-failed" }, `${params.turn.id}:compaction-failed`);
            }
            const pending = pendingFailure && pendingFailure.turnId === params.turn.id
                ? pendingFailure.failure
                : undefined;
            const event = stopped(params.turn, lastRateLimits, pending);
            pendingFailure = undefined;
            emit(event, params.turn.id + ":stop");
        }
        if (method === "item/commandExecution/outputDelta" || method === "item/fileChange/outputDelta" || method === "item/mcpToolCall/progress")
            emitToolProgress(params.itemId);
        if (method === "item/agentMessage/delta")
            emit({ type: "assistant/chunk", partId: params.itemId, text: params.delta }, params.itemId + ":chunk:" + (++order));
        if (method === "item/reasoning/delta")
            emit({ type: "assistant/reasoning-chunk", partId: params.itemId, text: params.delta }, params.itemId + ":reasoning:" + (++order));
        if (params.item?.type === "commandExecution" && typeof params.item.id === "string") {
            const item = params.item as Record<string, unknown> & { id: string };
            if (method === "item/started") {
                const command = typeof item.command === "string" ? item.command.replace(/\s+/g, " ").trim().slice(0, 200) : "";
                openCommands.set(item.id, { id: item.id, ...(command ? { description: command } : {}), kind: "command" });
            }
            else if (method === "item/completed") {
                openCommands.delete(item.id);
                const task = backgroundCommands.get(item.id);
                if (task) {
                    backgroundCommands.delete(item.id);
                    publishBackgroundCommands();
                    if (!activeTurn)
                        emit({ type: "runtime/wake-requested", wakeId: `codex-background:${item.id}`, reason: "background-task", text: backgroundCommandWakeText(item, task) }, `${item.id}:wake`);
                }
            }
        }
        if (method === "item/completed" || (method === "item/started" && params.item?.type !== "agentMessage")) {
            if (method === "item/completed" && params.item?.type === "contextCompaction") {
                compactionPending = false;
                emit({ type: "session/compacted" }, `${params.item.id}:compacted`);
                emit({
                    type: "context/updated",
                    source: "unknown",
                    updatedAt: Date.now(),
                    compaction: { active: false, lastAt: Date.now() },
                }, `${params.item.id}:context`);
            }
            if (method === "item/completed" && typeof params.item?.id === "string")
                progressThrottle.forget(params.item.id);
            const event = eventFor(params.item);
            if (event)
                emit(event, params.item.id);
        }
    });
    const requestPermission = (
        requestId: string,
        permission: string,
        patterns: string[],
        answer: (reply: PermissionReply) => unknown,
        tool?: string,
    ) => new Promise((resolve) => {
        pending.set(requestId, { resolve, answer, permission, patterns });
        emit({ type: "permission/requested", requestId, permission, patterns, ...(tool ? { tool } : {}) }, requestId, "pending");
    });
    rpc.onRequest(async (method, params) => {
        if (params.threadId !== nativeId)
            throw new Error("unbound native thread");
        if (method === "mcpServer/elicitation/request") {
            const approval = mcpToolApproval(params);
            // Codex reads an error here as the person's refusal and tells the
            // model "user rejected MCP tool call", so answer explicitly. A
            // server's own form has no surface in Polyth yet: decline it.
            if (!approval) return { action: "decline", content: null, _meta: null };
            return requestPermission(`mcp-approval:${randomUUID()}`, approval.permission, [approval.pattern], mcpApprovalAnswer, approval.tool);
        }
        if (method !== "item/commandExecution/requestApproval" && method !== "item/fileChange/requestApproval")
            throw new Error("unsupported request");
        const permission = method.includes("commandExecution") ? "bash" : "edit";
        return requestPermission(String(params.itemId), permission, [String(params.command ?? params.reason ?? "Workspace changes")], approvalAnswer);
    });
    const mutate = async <T>(operationId: string, action: () => Promise<T>): Promise<MutationOutcome<T>> => {
        try {
            return { kind: "confirmed", value: await action() };
        }
        catch (error) {
            const code = (error as { code?: string }).code;
            if (code === "runtime-rejected") {
                // The RPC layer already sanitized and bounded Codex's reason;
                // without it a config error is indistinguishable from any other.
                const remote = (error as { remoteMessage?: unknown }).remoteMessage;
                return {
                    kind: "rejected",
                    code: "runtime-rejected",
                    message: typeof remote === "string" && remote
                        ? `Codex rejected the request: ${remote}`
                        : "Codex rejected the request",
                };
            }
            if (code === "native-failure") {
                return {
                    kind: "rejected",
                    code: "native-failure",
                    message: error instanceof Error ? error.message : "Codex native bridge failed",
                };
            }
            return { kind: "unknown", operationId, message: "Codex did not confirm the request" };
        }
    };
    const create: NonNullable<AgentRuntime["createSessionOperation"]> = async (input, operationId) => {
        if (input.sessionId) sid = input.sessionId;
        if (rpc.receipts[operationId]) {
            nativeId = rpc.receipts[operationId]!;
            nativeMcpReady = true;
            requiredNativeMcp = [];
            return {
                kind: "confirmed",
                value: { backendSessionId: nativeId },
                receipt: nativeId,
            };
        }
        if (input.model) {
            let available: ModelDescriptor[];
            try {
                available = await catalog();
            } catch {
                return {
                    kind: "rejected",
                    code: "discovery-unavailable",
                    message: "Codex could not verify the requested model before creating the session.",
                };
            }
            const selection = resolveModelSelection(available, input.model, harnessId);
            if (!selection.ok) {
                return { kind: "rejected", code: selection.code, message: selection.message };
            }
        }
        const outcome = await mutate(operationId, async () => {
            const staged = codexOverlays.peek(context, harnessId);
            const overlay = staged?.value;
            const config = buildThreadConfig(overlay);
            requiredNativeMcp = overlay?.nativeMcp ?? [];
            nativeMcpReady = requiredNativeMcp.length === 0;
            const launchTarget = provisioningTarget(context, harnessId);
            if (staged) {
                captureCapabilityLaunch({
                    target: launchTarget,
                    desiredRevision: staged.desiredRevision,
                });
            }
            const skillVerification = overlay?.nativeSkills
                ? await verifyNativeSkills(
                    rpc,
                    context.cwd,
                    overlay.nativeSkills.root,
                    overlay.nativeSkills.skills,
                )
                : [];
            let result: { thread: Thread; model?: string; modelProvider?: string };
            try {
                result = await rpc.request<{ thread: Thread; model?: string; modelProvider?: string }>("thread/start", {
                    cwd: context.cwd,
                    approvalPolicy: "on-request",
                    sandbox: agentBetaEnabled() ? "read-only" : "workspace-write",
                    ...(overlay?.developerInstructions ? { developerInstructions: overlay.developerInstructions } : {}),
                    config,
                    ...(input.model ? { model: input.model.modelID, modelProvider: input.model.providerID } : {}),
                    // Not materialized on disk: no rollout in `CODEX_HOME`.
                    ...(context.privateSession ? { ephemeral: true } : {}),
                });
                if (typeof result.thread?.id !== "string" || !result.thread.id)
                    throw new Error("Native thread receipt is invalid");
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
            const { thread } = result;
            if (result.model && result.modelProvider) nativeModel = { modelID: result.model, providerID: result.modelProvider };
            else if (input.model) nativeModel = input.model;
            nativeId = thread.id;
            try {
                if (requiredNativeMcp.length) {
                    await waitForCodexNativeMcp(rpc, nativeId, requiredNativeMcp);
                    nativeMcpReady = true;
                }
            } catch (error) {
                if (staged) {
                    releaseCapabilityLaunch({
                        target: launchTarget,
                        desiredRevision: staged.desiredRevision,
                    });
                }
                throw error;
            }
            await rpc.receipt(operationId, nativeId);
            if (staged) {
                // Keep the applied overlay. `resetSessionOperation` is the same
                // `create` path: a replacement thread/start must still receive
                // mcp_servers/skills. Consume only when a newer revision has
                // already replaced this one (R1 in-flight, R2 staged).
                const consumed = codexOverlays.consumeIfRevision(context, harnessId, staged.desiredRevision);
                if (consumed) {
                    codexOverlays.set(context, consumed.value, harnessId, {
                        desiredRevision: consumed.desiredRevision,
                        capabilityIds: consumed.capabilityIds,
                    });
                }
                const mcpVerification = overlay?.nativeMcp
                    ? await verifyNativeMcp(rpc, nativeId, overlay.nativeMcp)
                    : [];
                const stagedCapabilityIds = overlay?.stagedCapabilityIds
                    ?? (!overlay?.nativeSkills && !overlay?.nativeMcp ? staged.capabilityIds : []);
                const verification: CapabilityVerification[] = [
                    ...(stagedCapabilityIds.length ? [{
                        capabilityIds: stagedCapabilityIds,
                        outcome: "unverifiable" as const,
                        reason: "Codex thread/start accepted the staged capability without authoritative readback",
                        evidence: { stage: "staged" as const, source: "thread/start" },
                    }] : []),
                    ...skillVerification,
                    ...mcpVerification,
                ];
                for (const receipt of verification) {
                    acknowledgeCapabilityApplication({
                        target: launchTarget,
                        desiredRevision: staged.desiredRevision,
                        ...receipt,
                    });
                }
            }
            return { backendSessionId: nativeId };
        });
        return outcome.kind === "confirmed" ? { ...outcome, receipt: nativeId } : outcome;
    };
    // `model/list` is a cheap read on the already-open App Server connection,
    // but a turn asks for it to validate the reasoning effort, so one snapshot
    // per runtime (with in-flight dedupe) keeps sending free of extra RPCs.
    let modelCatalog: ModelDescriptor[] | undefined;
    let modelCatalogPending: Promise<ModelDescriptor[]> | undefined;
    const reasoningEfforts = (value: unknown): string[] => {
        if (!Array.isArray(value)) return [];
        return value.flatMap((entry) => {
            if (typeof entry === "string") return entry ? [entry] : [];
            const effort = (entry as { reasoningEffort?: unknown } | null)?.reasoningEffort;
            return typeof effort === "string" && effort ? [effort] : [];
        });
    };
    const catalog = (): Promise<ModelDescriptor[]> => {
        if (modelCatalog) return Promise.resolve(modelCatalog);
        if (modelCatalogPending) return modelCatalogPending;
        const pending = (async () => {
            type NativeModel = {
                    model: string;
                    displayName?: string;
                    hidden?: boolean;
                    inputModalities?: string[];
                    supportedReasoningEfforts?: unknown;
                    defaultReasoningEffort?: string;
            };
            const rows: NativeModel[] = [];
            const seenCursors = new Set<string>();
            let cursor: string | undefined;
            let pageCount = 0;
            while (true) {
                pageCount++;
                const response = await rpc.request<{
                    data?: NativeModel[];
                    nextCursor?: string | null;
                }>("model/list", cursor ? { cursor } : {});
                rows.push(...(response.data ?? []));
                const nextCursor = typeof response.nextCursor === "string" && response.nextCursor
                    ? response.nextCursor
                    : undefined;
                if (!nextCursor) break;
                if (pageCount >= 100) {
                    throw new Error("Codex model catalog exceeded the pagination limit");
                }
                if (seenCursors.has(nextCursor)) {
                    throw new Error("Codex model catalog returned a repeated pagination cursor");
                }
                seenCursors.add(nextCursor);
                cursor = nextCursor;
            }
            const seenModels = new Set<string>();
            const models = rows.filter((m) => !m.hidden).flatMap((m) => {
                const variants = reasoningEfforts(m.supportedReasoningEfforts);
                const defaultVariant = typeof m.defaultReasoningEffort === "string"
                    && variants.includes(m.defaultReasoningEffort)
                    ? m.defaultReasoningEffort
                    : undefined;
                const providerID = nativeModel?.providerID ?? "openai";
                const key = `${providerID}\0${m.model}`;
                if (seenModels.has(key)) return [];
                seenModels.add(key);
                return [{
                    // App Server v2 `model/list` carries no provider field; the
                    // provider is a property of the thread, so use the live one
                    // when the thread has reported it.
                    providerID,
                    modelID: m.model,
                    name: m.displayName || m.model,
                    connected: true,
                    capabilities: [
                        ...(m.inputModalities ?? []).flatMap((modality) => {
                            if (modality === "image") return ["input:image"];
                            if (modality === "text") return ["input:text"];
                            return [];
                        }),
                        "output:text",
                        "toolcall",
                    ],
                    ...(variants.length ? { variants } : {}),
                    ...(defaultVariant ? { defaultVariant } : {}),
                } satisfies ModelDescriptor];
            });
            modelCatalog = models;
            return models;
        })();
        modelCatalogPending = pending;
        return pending.finally(() => { if (modelCatalogPending === pending) modelCatalogPending = undefined; });
    };
    const start: NonNullable<AgentRuntime["startTurnOperation"]> = async (request: CanonicalTurnRequest, operationId: string) => {
        if (request.sessionId) sid = request.sessionId;
        // `model/list` omits provider, so catalog normalization above supplies
        // the thread's canonical provider before strict generic validation.
        let selectedVariant: string | undefined;
        if (request.model) {
            let available: ModelDescriptor[];
            try {
                available = await catalog();
            } catch {
                return {
                    kind: "rejected",
                    code: "discovery-unavailable",
                    message: "Codex could not verify the available models for this session.",
                };
            }
            const selection = resolveModelSelection(available, request.model, harnessId);
            if (!selection.ok) return { kind: "rejected", code: selection.code, message: selection.message };
            selectedVariant = selection.variant;
        }
        const delivered = composeTurnPrompt(request.text, request.attachments);
        const input: JsonObject[] = [{ type: "text", text: delivered.text }];
        for (const image of delivered.images) {
            input.push({ type: "localImage", path: image.localPath });
        }
        for (const ref of request.attachments ?? []) {
            if (ref.kind === "browser-context") continue;
            if ((ref.kind === "url" || /^https?:\/\//i.test(ref.url ?? "")) && ref.url) {
                input.push({ type: "image", url: ref.url });
                continue;
            }
            if (ref.mime?.startsWith("image/")) {
                if (!ref.path) {
                    return { kind: "rejected", code: "invalid-attachment", message: `${ref.name} could not be read as an image.` };
                }
                input.push({ type: "localImage", path: isAbsolute(ref.path) ? ref.path : join(context.cwd, ref.path) });
                continue;
            }
            // Text files are delivered by the server's prompt projection and
            // never reach this loop; anything else has no Codex input block.
            return {
                kind: "rejected",
                code: "unsupported",
                message: unsupportedAttachmentMessage(attachmentModality(ref), "Codex"),
            };
        }
        if (requiredNativeMcp.length && !nativeMcpReady) {
            return {
                kind: "rejected",
                code: "native-failure",
                message: "Codex cannot admit a turn before the Polyth agent-tools bridge is ready.",
            };
        }
        // App Server v2 TurnStartParams/SandboxPolicy (generated from the
        // installed CLI) supports per-turn writableRoots. Membership can
        // shrink between turns, so replace the policy on every supplied
        // snapshot instead of accumulating roots on the native thread.
        let writableRoots: string[] | undefined;
        if (request.workspace) {
            const workspace = request.workspace;
            const ready = workspace.repositories.filter((row) => row.state === "ready");
            if (workspace.projectId !== context.projectId || workspace.sessionId !== request.sessionId
                || workspace.repositories.length > 128 || ready.length === 0
                || ready.some((row) => !isAbsolute(row.path) || row.path.includes("\0"))
                || !ready.some((row) => resolve(row.path) === resolve(context.cwd))) {
                return { kind: "rejected", code: "invalid-workspace", message: "Workspace does not match this runtime's execution scope." };
            }
            writableRoots = [...new Set(ready.map((row) => resolve(row.path)))];
        }
        return mutate(operationId, async () => {
            if (request.model) nativeModel = request.model;
            const { turn } = await rpc.request<{
                turn: Turn;
            }>("turn/start", {
                threadId: nativeId,
                clientUserMessageId: operationId,
                input,
                ...(agentBetaEnabled()
                    ? { sandboxPolicy: { type: "readOnly" } }
                    : writableRoots
                        ? { sandboxPolicy: { type: "workspaceWrite", writableRoots, networkAccess: false } }
                        : {}),
                ...(request.model ? { model: request.model.modelID } : {}),
                // Reasoning effort is per-turn in App Server v2 (`thread/start`
                // has no effort field). Omitting it keeps the native default.
                ...(selectedVariant ? { effort: selectedVariant } : {}),
            });
            if (typeof turn?.id !== "string" || !turn.id)
                throw new Error("Native turn receipt is invalid");
            activeTurn = turn.id;
            return { admissionId: turn.id };
        });
    };
    const canSteer = (model?: ModelRef, agent?: string) => !agent && (!model || !!nativeModel
        && model.providerID === nativeModel.providerID
        && model.modelID === nativeModel.modelID
        && model.variant === nativeModel.variant);
    const runtime: AgentRuntime = {
        capabilities: async () => CODEX_CAPABILITIES,
        models: () => catalog(),
        agents: async () => [],
        async ensureSession(input) {
            if (input.sessionId) sid = input.sessionId;
            if (!input.backendSessionId)
                throw Object.assign(new Error("operation-aware creation required"), { code: "unsupported" });
            if (nativeId !== input.backendSessionId) {
                // An ephemeral thread has no rollout to resume ("no rollout
                // found"); it ended with the App Server that started it.
                if (context.privateSession)
                    throw Object.assign(new Error("A private Codex thread cannot be resumed after its App Server ended"), { code: "unknown-session" });
                const resumed = await rpc.request<{ model?: string; modelProvider?: string }>("thread/resume", { threadId: input.backendSessionId, cwd: context.cwd, approvalPolicy: "on-request", sandbox: agentBetaEnabled() ? "read-only" : "workspace-write", excludeTurns: true, config: { ...PLAN_TOOL_CONFIG } });
                if (resumed.model && resumed.modelProvider) nativeModel = { modelID: resumed.model, providerID: resumed.modelProvider };
                nativeId = input.backendSessionId;
            }
            return nativeId;
        },
        createSessionOperation: create, resetSessionOperation: create,
        sessions: async () => {
            if (nativeId) {
                try {
                    // Only the name: its turns can be the whole conversation.
                    const thread = await readThread(nativeId);
                    if (thread.name) sessionTitle = thread.name;
                } catch {
                    // Receipt-backed listing keeps the last known title when read fails.
                }
            }
            return Object.entries(rpc.receipts).map(([operationId, id]) => ({
                operationId,
                id,
                title: sessionTitle,
                createdAt: 0,
                updatedAt: 0,
            }));
        },
        history: async () => (await read(nativeId)).turns?.flatMap((turn) => (turn.items ?? []).flatMap((item) => item.type === "agentMessage" && item.text ? [{ role: "assistant" as const, text: item.text }] : [])) ?? [],
        startTurnOperation: start,
        async startTurn(request) { const outcome = await start(request, randomUUID()); if (outcome.kind !== "confirmed")
            throw new Error("Codex turn was not confirmed"); },
        async abort() { if (activeTurn)
            await rpc.request("turn/interrupt", { threadId: nativeId, turnId: activeTurn }); },
        abortOperation: (_id, operationId) => mutate(operationId, async () => { await runtime.abort(sid); return {}; }),
        async steer(_id, text, model, agent) {
            if (!activeTurn || !canSteer(model, agent)) return false;
            await rpc.request("turn/steer", {
                threadId: nativeId,
                expectedTurnId: activeTurn,
                input: [{ type: "text", text }],
            });
            return true;
        },
        steerOperation: (_id, text, operationId, model, agent) => mutate(operationId, async () => {
            if (!activeTurn || !canSteer(model, agent)) throw Object.assign(new Error("Codex cannot apply the requested live steering selection"), { code: "runtime-rejected" });
            await rpc.request("turn/steer", {
                threadId: nativeId,
                expectedTurnId: activeTurn,
                input: [{ type: "text", text }],
            });
            return {};
        }),
        async compact() {
            await rpc.request("thread/compact/start", { threadId: nativeId });
        },
        // The request returns as soon as the compaction starts; a message sent
        // meanwhile would land inside it, so it waits for the end like Claude's.
        compactOperation: (_id, operationId) => mutate(operationId, async () => {
            compactionPending = true;
            try {
                await rpc.request("thread/compact/start", { threadId: nativeId });
            } catch (error) {
                compactionPending = false;
                throw error;
            }
            return { completion: "pending" as const };
        }),
        async replyPermission(_id, requestId, reply) { const request = pending.get(requestId); if (!request)
            throw Object.assign(new Error("permission is no longer pending"), { code: "not-found" }); pending.delete(requestId); request.resolve(request.answer(reply)); },
        replyPermissionOperation: async (_id, requestId, reply, operationId) => {
            // This lookup precedes delivery: a missing local approval cannot
            // have applied this response. Do not turn it into an unknown
            // mutation that permanently blocks canonical admission.
            if (!pending.has(requestId)) {
                return { kind: "rejected", code: "not-found", message: "permission is no longer pending" };
            }
            return mutate(operationId, async () => { await runtime.replyPermission(sid, requestId, reply); return {}; });
        },
        replyQuestion: async () => { throw Object.assign(new Error("questions unsupported"), { code: "unsupported" }); },
        endpoint: async () => endpoint, protocol: async () => "legacy",
        async reconcile(binding) {
            if (binding.canonicalSessionId) sid = binding.canonicalSessionId;
            reconciliationOrdinal = binding.reconciliationOrdinal ?? 0;
            const events: RuntimeSnapshot["events"] = [];
            const accepted: NonNullable<RuntimeSnapshot["acceptedOperations"]> = [];
            const thread = connected ? await readRecent(binding.backendSessionId!) : undefined;
            for (const turn of thread?.turns ?? []) {
                for (const item of turn.items ?? []) {
                    if (item.type === "userMessage" && item.clientId)
                        accepted.push({ operationId: item.clientId, mutationKind: "turn-submit", receipt: turn.id });
                    if (item.type === "agentMessage" && turn.status === "inProgress")
                        continue;
                    const event = eventFor(item);
                    if (event)
                        events.push({ entityKey: item.id, revision: digest(event), events: [event] });
                }
                if (turn.status !== "inProgress") {
                    const event = stopped(
                        turn,
                        lastRateLimits,
                        pendingFailure && pendingFailure.turnId === turn.id
                            ? pendingFailure.failure
                            : undefined,
                    );
                    events.push({ entityKey: turn.id + ":stop", revision: digest(event), events: [event] });
                }
            }
            const createEntry = Object.entries(rpc.receipts).find(([, id]) => id === binding.backendSessionId);
            const historyComplete = thread && thread.historyMode !== "paginated" && thread.turns?.every((turn) => turn.itemsView === undefined || turn.itemsView === "full");
            const running = thread?.status?.type === "active" || thread?.turns?.some((turn) => turn.status === "inProgress");
            return { ...endpoint, backendSessionId: binding.backendSessionId!, reconciliationOrdinal: binding.reconciliationOrdinal ?? 0,
                state: { value: !thread || thread.status?.type === "systemError" || thread.status?.type === "notLoaded" ? "unknown" : running ? "running" : "idle", comparison: { domain: endpoint.authorityId + ":" + endpoint.generation, order: ++order }, ...(createEntry && !thread?.turns?.length ? { causalOperationId: createEntry[0] } : {}) },
                completeness: { events: historyComplete ? "complete" : thread ? "partial" : "unverifiable", permissions: connected ? "complete" : "unverifiable", questions: "complete" }, events,
                permissions: [...pending].map(([requestId, p]) => ({ requestId, permission: p.permission, patterns: p.patterns, revision: "pending" })), questions: [], acceptedOperations: accepted,
            };
        },
        releaseExecution: (binding, operationId) => mutate(operationId, async () => { if ((binding.authorityId !== endpoint.authorityId || binding.generation !== endpoint.generation) && !rpc.releasedAuthorities.some((proof) => proof.authorityId === binding.authorityId && proof.generation === binding.generation))
            throw new Error("authority mismatch"); if (!binding.backendSessionId || binding.backendSessionId !== nativeId)
            throw Object.assign(new Error("release requires the native backend session"), { code: "unknown-session" }); await rpc.close(); return { authorityId: binding.authorityId, generation: binding.generation, backendSessionId: binding.backendSessionId }; }),
        onEvent: (cb) => { listeners.add(cb); return { dispose: () => { listeners.delete(cb); } }; },
        onObservation: (cb) => { observations.add(cb); return { dispose: () => { observations.delete(cb); } }; },
        onLifecycle: (cb) => { lifecycle.add(cb); return { dispose: () => { lifecycle.delete(cb); } }; },
        dispose: () => { loseBackgroundCommands(); return rpc.close(); },
    };
    return runtime;
}
export type { Thread };
