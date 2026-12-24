// What fills the context: when the breakdown is asked for, when it must not be,
// and that only counts and group ids leave the adapter.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RuntimeEvent } from "@polyth/contracts";
import type { createProcessAuthority } from "@polyth/harness-runtime";
import { createClaudeRuntime } from "../src/index.ts";
import { countsWithoutBilling, groupClaudeContext } from "../src/contextBreakdown.ts";

const SUBSCRIPTION = { apiProvider: "firstParty", subscriptionType: "max" };
const LIMITS = { status: "allowed", resetsAt: 1_791_405_600, rateLimitType: "five_hour" };
const row = (id: string | undefined, tokens: number, kind = "used") => ({ ...(id ? { id } : {}), name: `SECRET ${id}`, tokens, color: "x", kind });
const FULL = {
    totalTokens: 100_000,
    maxTokens: 200_000,
    categories: [
        row("system_prompt", 3_000), row("mcp_instructions", 1_000), row("system_tools", 9_000), row("mcp_tools", 5_000),
        row("custom_agents", 1_000), row("memory_files", 4_000), row("skills", 2_000), row("messages", 70_000),
        row("mcp_tools_deferred", 50_000, "deferred"), row("autocompact_buffer", 33_000, "buffer"), row("free_space", 67_000, "free"),
    ],
    messageBreakdown: {
        toolCallTokens: 10_000, toolResultTokens: 30_000, attachmentTokens: 5_000,
        assistantMessageTokens: 12_000, userMessageTokens: 8_000, redirectedContextTokens: 0, unattributedTokens: 5_000,
        toolCallsByType: [{ name: "mcp__secret__tool", callTokens: 1, resultTokens: 1 }], attachmentsByType: [{ name: "file", tokens: 5_000 }],
    },
    memoryFiles: [{ path: "/home/person/SECRET.md", type: "User", tokens: 4_000 }],
    mcpTools: [{ name: "x", serverName: "SECRET", tokens: 5_000 }],
};
const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};

async function open(options: { account?: unknown; env?: Record<string, string>; full?: () => Promise<unknown> } = {}) {
    let input!: AsyncIterator<unknown>;
    let push: (message: unknown) => void = () => {};
    let closed = false;
    const details: string[] = [];
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: unknown[] = [];
            let wake: (() => void) | undefined;
            push = (message) => { pending.push(message); wake?.(); };
            try { args.options.spawnClaudeCodeProcess({ command: "claude", args: [], cwd: "/tmp", env: options.env ?? {} }); } catch { /* the fake authority starts nothing */ }
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({ account: "account" in options ? options.account : SUBSCRIPTION }),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                getContextUsage: async (request: { detail: string }) => {
                    details.push(request.detail);
                    return request.detail === "full" && options.full ? options.full() : FULL;
                },
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            };
        },
        getSessionInfo: async () => undefined,
    } as any;
    const receipts: Record<string, string> = {};
    const authority = {
        authorityId: "owned", generation: 1, receipts, releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => { closed = true; },
    } as unknown as Awaited<ReturnType<typeof createProcessAuthority>>;
    const runtime = await createClaudeRuntime({ spaceId: "s", projectId: "p", cwd: "/tmp", sessionId: "canonical" }, sdk, authority);
    const events: RuntimeEvent[] = [];
    runtime.onEvent((_sid, event) => events.push(event));
    const start = () => runtime.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const begin = async (id: string) => {
        const admission = runtime.startTurnOperation!({ sessionId: "canonical", text: id }, id);
        await input.next();
        push({ type: "system", subtype: "status", status: "requesting", uuid: `status-${id}` });
        assert.equal((await admission).kind, "confirmed");
    };
    const end = async (id: string) => {
        push({ type: "result", uuid: `result-${id}`, is_error: false, modelUsage: {}, total_cost_usd: 0 });
        await flush();
    };
    return {
        runtime, events, start, begin, end,
        push: async (message: unknown) => { push(message); await flush(); },
        limits: async () => { push({ type: "rate_limit_event", uuid: "rl", rate_limit_info: LIMITS }); await flush(); },
        full: () => details.filter((detail) => detail === "full").length,
    };
}

test("the groups are plain ids with counts, and nothing is hidden in the wrong one", () => {
    const answer = groupClaudeContext(FULL as never)!;
    assert.deepEqual(answer, {
        totalTokens: 100_000,
        groups: { files: 45_000, conversation: 20_000, tools: 15_000, instructions: 4_000, memory: 6_000, other: 10_000 },
    });
    assert.equal(Object.values(answer.groups).reduce((sum, tokens) => sum + tokens, 0), answer.totalTokens);
    assert.doesNotMatch(JSON.stringify(answer), /SECRET|secret|home|name|path/);
});

test("an unknown row, a missing split and a gap to the total all go to the neutral group", () => {
    const unknown = groupClaudeContext({ totalTokens: 50, maxTokens: 100, categories: [row("system_prompt", 10), row("brand_new", 7), row(undefined, 3)] } as never)!;
    assert.deepEqual(unknown.groups, { files: 0, conversation: 0, tools: 0, instructions: 10, memory: 0, other: 40 });
    const unsplit = groupClaudeContext({ totalTokens: 30, maxTokens: 100, categories: [row("system_tools", 10), row("messages", 20)] } as never)!;
    assert.deepEqual(unsplit.groups, { files: 0, conversation: 0, tools: 10, instructions: 0, memory: 0, other: 20 });
});

test("start-up texts are not shown as files, and what another row already counts is not counted twice", () => {
    // Observed: Claude Code 2.1.358, second short turn, no file in the conversation.
    const answer = groupClaudeContext({
        totalTokens: 33_852, maxTokens: 400_000,
        categories: [
            row("system_prompt", 6_223), row("system_tools", 10_121), row("mcp_instructions", 1_194), row("mcp_tools_deferred", 78_021, "deferred"),
            row("system_tools_deferred", 18_869, "deferred"), row("memory_files", 1_150), row("skills", 7_962), row("messages", 7_202),
            row("autocompact_buffer", 33_000, "buffer"), row("free_space", 333_148, "free"),
        ],
        messageBreakdown: {
            toolCallTokens: 0, toolResultTokens: 0, attachmentTokens: 34_876, assistantMessageTokens: 592, userMessageTokens: 217, redirectedContextTokens: 0, unattributedTokens: 0,
            toolCallsByType: [],
            attachmentsByType: [
                { name: "prompt_snapshot", tokens: 20_606 }, { name: "skill_listing", tokens: 6_887 }, { name: "deferred_tools_delta", tokens: 3_327 },
                { name: "hook_success", tokens: 1_006 }, { name: "mcp_instructions_delta", tokens: 940 }, { name: "hook_additional_context", tokens: 913 },
                { name: "instructions", tokens: 863 }, { name: "session_context", tokens: 102 }, { name: "model", tokens: 63 }, { name: "remote_session_change", tokens: 62 },
                { name: "environment", tokens: 54 }, { name: "total_tokens_reminder", tokens: 23 }, { name: "credential_org", tokens: 21 }, { name: "date", tokens: 9 },
            ],
        },
    } as never)!;
    assert.deepEqual(answer, { totalTokens: 33_852, groups: { files: 0, conversation: 809, tools: 13_448, instructions: 10_199, memory: 9_112, other: 284 } });
});

test("a read file fills its own row although Claude Code estimates it by length", () => {
    // Observed: the same start, then one 13 KB file of numbers read (estimated 3 689, really about twice that).
    const read = (messages: number, toolResultTokens: number) => groupClaudeContext({
        totalTokens: 26_650 + messages, maxTokens: 400_000,
        categories: [row("system_prompt", 6_223), row("system_tools", 10_121), row("mcp_instructions", 1_194), row("memory_files", 1_150), row("skills", 7_962), row("messages", messages)],
        messageBreakdown: {
            toolCallTokens: 38, toolResultTokens, attachmentTokens: 34_899, assistantMessageTokens: 722, userMessageTokens: 59, redirectedContextTokens: 0, unattributedTokens: 0,
            toolCallsByType: [],
            attachmentsByType: [
                { name: "prompt_snapshot", tokens: 20_606 }, { name: "skill_listing", tokens: 6_887 }, { name: "deferred_tools_delta", tokens: 3_327 }, { name: "hook_success", tokens: 1_006 },
                { name: "mcp_instructions_delta", tokens: 940 }, { name: "hook_additional_context", tokens: 913 }, { name: "instructions", tokens: 863 }, { name: "session_context", tokens: 357 },
            ],
        },
    } as never)!;
    assert.deepEqual(read(14_895, 3_689), { totalTokens: 41_545, groups: { files: 6_969, conversation: 1_460, tools: 13_448, instructions: 10_199, memory: 9_112, other: 357 } });
    // A gap no estimate explains stays unnamed.
    assert.equal(read(40_000, 0).groups.files, 76);
});

test("parts that count more than their row shrink to it, and rows over the total raise the total", () => {
    const answer = groupClaudeContext({
        totalTokens: 90, maxTokens: 200, categories: [row("messages", 100)],
        messageBreakdown: { ...FULL.messageBreakdown, toolCallTokens: 0, toolResultTokens: 150, attachmentTokens: 0, attachmentsByType: [], assistantMessageTokens: 50, userMessageTokens: 0, unattributedTokens: 0 },
    } as never)!;
    assert.deepEqual(answer.groups, { files: 75, conversation: 25, tools: 0, instructions: 0, memory: 0, other: 0 });
    assert.equal(answer.totalTokens, 100);
});

test("an answer that names no row, or is broken, is no breakdown", () => {
    assert.equal(groupClaudeContext({ totalTokens: 50, maxTokens: 100, categories: [row(undefined, 50)] } as never), undefined);
    assert.equal(groupClaudeContext({ totalTokens: Number.NaN, maxTokens: 1, categories: [] } as never), undefined);
    assert.equal(groupClaudeContext({} as never), undefined);
});

test("only Claude's own API with the ordinary sign-in counts without a billed request", () => {
    const base = { account: SUBSCRIPTION, customEndpoint: false, subscriptionLimitsSeen: true };
    assert.equal(countsWithoutBilling(base), true);
    assert.equal(countsWithoutBilling({ ...base, account: { apiProvider: "firstParty", tokenSource: "CLAUDE_CODE_OAUTH_TOKEN" } }), true);
    assert.equal(countsWithoutBilling({ ...base, account: { ...SUBSCRIPTION, apiKeySource: "none" } }), true);
    assert.equal(countsWithoutBilling({ ...base, customEndpoint: true }), false, "another address answers");
    assert.equal(countsWithoutBilling({ ...base, subscriptionLimitsSeen: false }), false, "Anthropic has not answered yet");
    assert.equal(countsWithoutBilling({ ...base, account: undefined }), false);
    assert.equal(countsWithoutBilling({ ...base, account: { subscriptionType: "max" } }), false, "an older CLI does not say who answers");
    for (const apiProvider of ["gateway", "bedrock", "vertex", "foundry", "anthropicAws", "mantle", "new"]) {
        assert.equal(countsWithoutBilling({ ...base, account: { ...SUBSCRIPTION, apiProvider } }), false, apiProvider);
    }
    for (const apiKeySource of ["ANTHROPIC_API_KEY", "apiKeyHelper", "/login managed key"]) {
        assert.equal(countsWithoutBilling({ ...base, account: { ...SUBSCRIPTION, apiKeySource } }), false, apiKeySource);
    }
    assert.equal(countsWithoutBilling({ ...base, account: { ...SUBSCRIPTION, tokenSource: "ANTHROPIC_AUTH_TOKEN" } }), false);
    assert.equal(countsWithoutBilling({ ...base, account: { apiProvider: "firstParty" } }), false);
});

test("a turn alone never asks for the breakdown; two opens at once make one request, kept until the turn ends", async () => {
    let answer!: (value: unknown) => void;
    let hold = true;
    const f = await open({ full: () => hold ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve(FULL) });
    try {
        await f.start();
        await f.begin("t1");
        await f.limits();
        await f.end("t1");
        assert.equal(f.full(), 0, "everything else stays on the summary");
        assert.equal(f.runtime.contextBreakdownReady!(), true);
        const both = [f.runtime.contextBreakdown!("canonical"), f.runtime.contextBreakdown!("canonical")];
        await flush();
        answer(FULL);
        const [first, second] = await Promise.all(both);
        assert.deepEqual(first, second);
        assert.equal(first?.groups.files, 45_000);
        assert.equal(f.full(), 1);
        hold = false;
        await f.runtime.contextBreakdown!("canonical");
        assert.equal(f.full(), 1, "kept while nothing changed");
        await f.begin("t2");
        await f.runtime.contextBreakdown!("canonical");
        assert.equal(f.full(), 1, "kept until the turn ends");
        await f.end("t2");
        await f.runtime.contextBreakdown!("canonical");
        assert.equal(f.full(), 2);
        await f.push({ type: "system", subtype: "compact_boundary", uuid: "b1", compact_metadata: { trigger: "auto", pre_tokens: 1 } });
        await f.push({ type: "user", uuid: "u1", isSynthetic: true, message: { role: "user", content: "This session is being continued from a previous conversation" } });
        await f.runtime.contextBreakdown!("canonical");
        assert.equal(f.full(), 3, "a compaction empties what was counted");
    } finally {
        await f.runtime.dispose();
    }
});

test("an answer counted before the turn ended is not kept after it", async () => {
    let answer!: (value: unknown) => void;
    const f = await open({ full: () => new Promise((resolve) => { answer = resolve; }) });
    try {
        await f.start();
        await f.begin("t1");
        await f.limits();
        const early = f.runtime.contextBreakdown!("canonical");
        await flush();
        const answerEarly = answer;
        await f.end("t1");
        answerEarly(FULL);
        await early;
        const later = f.runtime.contextBreakdown!("canonical");
        await flush();
        assert.equal(f.full(), 2);
        answer(FULL);
        await later;
    } finally {
        await f.runtime.dispose();
    }
});

test("no process, a gateway, a custom address or an API key: no request at all", async () => {
    const idle = await open();
    try {
        assert.equal(idle.runtime.contextBreakdownReady!(), false);
        assert.equal(await idle.runtime.contextBreakdown!("canonical"), undefined);
        assert.equal(idle.full(), 0);
    } finally {
        await idle.runtime.dispose();
    }
    for (const options of [
        { account: { ...SUBSCRIPTION, apiProvider: "gateway" } },
        { account: { ...SUBSCRIPTION, apiKeySource: "ANTHROPIC_API_KEY" } },
        { account: undefined },
        { env: { ANTHROPIC_BASE_URL: "https://gateway.example.test" } },
    ]) {
        const f = await open(options);
        try {
            await f.start();
            await f.begin("t1");
            await f.limits();
            await f.end("t1");
            assert.equal(f.runtime.contextBreakdownReady!(), false);
            assert.equal(await f.runtime.contextBreakdown!("canonical"), undefined);
            assert.equal(f.full(), 0);
        } finally {
            await f.runtime.dispose();
        }
    }
});

test("an error or a slow answer gives the total only, and a slow one is not asked for twice", async (t) => {
    const broken = await open({ full: async () => { throw new Error("count failed"); } });
    try {
        await broken.start();
        await broken.begin("t1");
        await broken.limits();
        await broken.end("t1");
        assert.equal(await broken.runtime.contextBreakdown!("canonical"), undefined);
    } finally {
        await broken.runtime.dispose();
    }
    const slow = await open({ full: () => new Promise(() => {}) });
    try {
        await slow.start();
        await slow.begin("t1");
        await slow.limits();
        await slow.end("t1");
        t.mock.timers.enable({ apis: ["setTimeout"] });
        const waiting = slow.runtime.contextBreakdown!("canonical");
        t.mock.timers.tick(60_000);
        assert.equal(await waiting, undefined);
        const again = slow.runtime.contextBreakdown!("canonical");
        t.mock.timers.tick(60_000);
        assert.equal(await again, undefined);
        assert.equal(slow.full(), 1);
    } finally {
        t.mock.timers.reset();
        await slow.runtime.dispose();
    }
});
