import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent } from "@polyth/contracts";
import { claudeChildEnv, createClaudeRuntime, type ClaudeRuntimeOptions } from "../src/index.ts";
import { withTurnNotices } from "../src/turnNotices.ts";
import {
    setCapabilityLaunchSink,
    setCapabilityReceiptSink,
    type createProcessAuthority,
} from "@polyth/harness-runtime";
const context = { spaceId: "s", projectId: "p", cwd: "/tmp", sessionId: "canonical" };
test("Claude SDK keeps one native session over turns, exposes reasoning and permissions, and requires owned release", async () => {
    let options: any;
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => { };
    let closed = false;
    let released = false;
    const receipts: Record<string, string> = {};
    const sdk = { query(args: any) {
            options = args.options;
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = m => { pending.push(m); wake?.(); };
            return { async *[Symbol.asyncIterator]() { while (!closed) {
                    if (!pending.length)
                        await new Promise<void>(r => wake = r);
                    while (pending.length)
                        yield pending.shift();
                } }, initializationResult: async () => ({}), supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }], setModel: async () => { }, interrupt: async () => { }, close() { closed = true; wake?.(); } } as any;
        }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts, releasedAuthorities: [], spawn() { throw new Error("SDK fake does not spawn"); }, receipt: async (op: string, id: string) => { receipts[op] = id; }, close: async () => { released = true; } } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, e) => events.push(e));
    const native = await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    assert.equal(native.kind, "confirmed");
    assert.equal((await rt.sessions()).length, 1, "missing getSessionInfo still preserves receipt rows");
    const endpointBefore = await rt.endpoint!();
    const bindingBefore = { ...endpointBefore, canonicalSessionId: "canonical", backendSessionId: Object.values(receipts)[0]!, reconciliationOrdinal: 7 };
    await rt.reconcile!(bindingBefore);
    rt.onObservation!((_sid, observation) => { assert.equal(observation.reconciliationOrdinal, 7); events.push(...observation.events); });
    for (let turn = 0; turn < 2; turn++) {
        const op = randomUUID();
        const admission = rt.startTurnOperation!({ sessionId: "canonical", text: `task${turn}` }, op);
        assert.equal((await input!.next()).value.uuid, op);
        push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: "thinking", thinking: "private scratch" }, { type: "text", text: `answer${turn}` }] } });
        assert.equal((await admission).kind, "confirmed");
        const permission = options.canUseTool("Bash", { command: "git status" }, { signal: new AbortController().signal, toolUseID: "tool" });
        await rt.replyPermission("canonical", "tool", "once");
        assert.equal((await permission).behavior, "allow");
        push({ type: "result", is_error: false });
        await new Promise(r => setImmediate(r));
    }
    assert.equal(events.filter(e => e.type === "turn/stopped").length, 2);
    const reasoning = events.filter((event) => event.type === "assistant/message" && event.reasoning === "private scratch");
    assert.equal(reasoning.length, 2);
    assert.ok(reasoning.every((event) => event.type === "assistant/message" && event.text === ""));
    assert.ok(options.spawnClaudeCodeProcess);
    assert.equal(options.permissionMode, "default");
    assert.equal((await rt.capabilities()).subagents, false);
    const endpoint = await rt.endpoint!();
    const binding = { ...endpoint, canonicalSessionId: "canonical", backendSessionId: Object.values(receipts)[0]! };
    assert.equal((await rt.releaseExecution!({ ...binding, generation: 2 }, "wrong")).kind, "unknown");
    assert.equal(released, false);
    assert.equal((await rt.releaseExecution!(binding, "switch")).kind, "confirmed");
    assert.equal(released, true);
});
test("Claude query keeps the overlay when native initialization fails", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, { append: "Keep me." }, "claude");
    const sdk = { query() {
        return { async *[Symbol.asyncIterator]() {}, initializationResult: async () => { throw new Error("init failed"); }, supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {} } as any;
    }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const outcome = await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    assert.equal(outcome.kind === "confirmed", false);
    assert.equal(claudeOverlays.peek(context, "claude")?.value.append, "Keep me.");
    await rt.dispose();
});

test("Claude captures R1 before blocked initialization and preserves staged R2 on success", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, { append: "R1", verification: {
        promptIds: ["cap-r1"], skills: [], mcpServers: [], tools: [],
    } }, "claude", {
        desiredRevision: "R1",
        capabilityIds: ["cap-r1"],
    });
    let resolveInitialization!: () => void;
    const initialization = new Promise<void>((resolve) => { resolveInitialization = resolve; });
    const launches: Array<{ desiredRevision: string; outcome: string; sessionId?: string }> = [];
    const receipts: Array<{ desiredRevision: string; outcome: string }> = [];
    const disposeLaunch = setCapabilityLaunchSink((event) => launches.push({
        desiredRevision: event.desiredRevision,
        outcome: event.outcome,
        sessionId: event.target.sessionId,
    }));
    const disposeReceipt = setCapabilityReceiptSink((receipt) => receipts.push({
        desiredRevision: receipt.desiredRevision,
        outcome: receipt.outcome,
    }));
    const sdk = {
        query() {
            return {
                async *[Symbol.asyncIterator]() {},
                initializationResult: () => initialization,
                supportedModels: async () => [],
                setModel: async () => {},
                interrupt: async () => {},
                close() {},
            } as any;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
    };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    try {
        const creating = rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create-r1");
        assert.deepEqual(launches, [{ desiredRevision: "R1", outcome: "captured", sessionId: "canonical" }]);
        claudeOverlays.set(context, { append: "R2", verification: {
            promptIds: ["cap-r2"], skills: [], mcpServers: [], tools: [],
        } }, "claude", {
            desiredRevision: "R2",
            capabilityIds: ["cap-r2"],
        });
        resolveInitialization();
        assert.equal((await creating).kind, "confirmed");
        assert.equal(claudeOverlays.peek(context, "claude")?.desiredRevision, "R2");
        assert.deepEqual(receipts, [{ desiredRevision: "R1", outcome: "unverifiable" }]);
    } finally {
        disposeReceipt();
        disposeLaunch();
        claudeOverlays.delete(context, "claude");
        await rt.dispose();
    }
});

test("Claude releases R1 after blocked initialization fails and preserves staged R2", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, { append: "R1" }, "claude", {
        desiredRevision: "R1",
        capabilityIds: ["cap-r1"],
    });
    let rejectInitialization!: (error: Error) => void;
    const initialization = new Promise<void>((_resolve, reject) => { rejectInitialization = reject; });
    const launches: Array<{ desiredRevision: string; outcome: string; sessionId?: string }> = [];
    const disposeLaunch = setCapabilityLaunchSink((event) => launches.push({
        desiredRevision: event.desiredRevision,
        outcome: event.outcome,
        sessionId: event.target.sessionId,
    }));
    const sdk = {
        query() {
            return {
                async *[Symbol.asyncIterator]() {},
                initializationResult: () => initialization,
                supportedModels: async () => [],
                setModel: async () => {},
                interrupt: async () => {},
                close() {},
            } as any;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
    };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    try {
        const creating = rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create-r1");
        assert.equal(launches[0]?.outcome, "captured");
        claudeOverlays.set(context, { append: "R2" }, "claude", {
            desiredRevision: "R2",
            capabilityIds: ["cap-r2"],
        });
        rejectInitialization(new Error("init failed"));
        assert.equal((await creating).kind, "unknown");
        assert.deepEqual(launches.map(({ desiredRevision, outcome, sessionId }) => ({ desiredRevision, outcome, sessionId })), [
            { desiredRevision: "R1", outcome: "captured", sessionId: "canonical" },
            { desiredRevision: "R1", outcome: "failed", sessionId: "canonical" },
        ]);
        assert.equal(claudeOverlays.peek(context, "claude")?.desiredRevision, "R2");
    } finally {
        disposeLaunch();
        claudeOverlays.delete(context, "claude");
        await rt.dispose();
    }
});

test("Claude query receives overlay systemPrompt append and mcpServers", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, { append: "Global behavior.\n\nClaude-only behavior.", mcpServers: { ping: { command: "node", args: ["x"] } } }, "claude");
    let options: any;
    const sdk = { query(args: any) {
        options = args.options;
        return { async *[Symbol.asyncIterator]() {}, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {} } as any;
    }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    assert.deepEqual(options.systemPrompt, {
        type: "preset",
        preset: "claude_code",
        append: "Global behavior.\n\nClaude-only behavior.",
    });
    assert.deepEqual(options.mcpServers, { ping: { command: "node", args: ["x"] } });
    assert.deepEqual(options.disallowedTools, ["Agent", "Task", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList"]);
    await rt.dispose();
});

test("Claude keeps MCP config secrets out of process argv and removes the private file on dispose", async (t) => {
    const storageDir = await mkdtemp(join(tmpdir(), "polyth-claude-mcp-argv-"));
    t.after(() => rm(storageDir, { recursive: true, force: true }));
    const scopedContext = {
        ...context,
        space: {
            spaceId: "s",
            spaceSlug: "s",
            userId: "u",
            role: "owner" as const,
            deployment: "local-trusted" as const,
            storageDir,
        },
    };
    let options: any;
    const sdk = { query(args: any) {
        options = args.options;
        return { async *[Symbol.asyncIterator]() {}, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {} } as any;
    }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    let spawnedArgs: string[] = [];
    let spawnedEnv: Record<string, string | undefined> = {};
    const receipts: Record<string, string> = {};
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts,
        releasedAuthorities: [],
        spawn(_command: string, args: string[], spawnOptions: { env: Record<string, string | undefined> }) {
            spawnedArgs = args;
            spawnedEnv = spawnOptions.env;
            return { stderr: new EventEmitter() } as any;
        },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => {},
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const runtime = await createClaudeRuntime(scopedContext, sdk, authority);
    let disposed = false;
    try {
        await runtime.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
        const secret = "test-only-mcp-secret";
        const config = JSON.stringify({
            mcpServers: {
                bridge: { command: "node", args: ["mcp.mjs"], env: { TOKEN: secret } },
            },
        });
        options.spawnClaudeCodeProcess({
            command: "claude",
            args: ["--mcp-config", config],
            cwd: "/tmp",
            env: {},
            signal: new AbortController().signal,
        });
        assert.doesNotMatch(JSON.stringify(spawnedArgs), new RegExp(secret));
        // Current models get native TodoWrite/TaskCreate only with this opt-in.
        assert.equal(spawnedEnv.CLAUDE_CODE_ENABLE_TODO_TOOLS, "true");
        const configIndex = spawnedArgs.indexOf("--mcp-config");
        assert.ok(configIndex >= 0);
        const configPath = spawnedArgs[configIndex + 1]!;
        assert.match(configPath, new RegExp(`^${storageDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`));
        assert.equal((await stat(configPath)).mode & 0o777, 0o600);
        const protectedConfig = JSON.parse(await readFile(configPath, "utf8")) as {
            mcpServers: { bridge: { env: { TOKEN: string } } };
        };
        assert.equal(protectedConfig.mcpServers.bridge.env.TOKEN, secret);

        await runtime.dispose();
        disposed = true;
        await assert.rejects(() => stat(configPath), { code: "ENOENT" });
    } finally {
        if (!disposed) await runtime.dispose();
    }
});

test("Claude verifies native skills and MCP servers without claiming listed tools are invocable", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, {
        plugins: [{ type: "local", path: "/private/revision/plugin" }],
        skills: ["polyth-space:review-safe"],
        mcpServers: {
            connected: { command: "helper" },
            "polyth-agent-tools": { command: "bridge" },
        },
        verification: {
            promptIds: ["instruction"],
            skills: [{ capabilityId: "skill", canonicalName: "polyth-space:review-safe", name: "review-safe" }],
            mcpServers: [
                { capabilityId: "mcp", name: "connected", enabled: true },
                { capabilityId: "retired", name: "removed", enabled: false },
            ],
            tools: [{ capabilityId: "tool", name: "fixture_read" }],
        },
    }, "claude", {
        desiredRevision: "verified",
        capabilityIds: ["instruction", "skill", "mcp", "retired", "tool"],
    });
    let options: any;
    const sdk = { query(args: any) {
        options = args.options;
        return {
            async *[Symbol.asyncIterator]() {},
            initializationResult: async () => ({ plugins_applied: true }),
            supportedCommands: async () => [{ name: "polyth-space:review-safe", description: "review", argumentHint: "" }],
            mcpServerStatus: async () => [
                { name: "connected", status: "connected", tools: [] },
                { name: "polyth-agent-tools", status: "connected", tools: [{ name: "fixture_read" }] },
            ],
            supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {},
        } as any;
    }, getSessionInfo: async () => undefined };
    const authority = { authorityId: "owned", generation: 3, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const receipts: any[] = [];
    const disposeReceipt = setCapabilityReceiptSink((receipt) => receipts.push(receipt));
    const rt = await createClaudeRuntime(context, sdk, authority);
    try {
        assert.equal((await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create-verified")).kind, "confirmed");
        assert.deepEqual(options.plugins, [{ type: "local", path: "/private/revision/plugin" }]);
        assert.equal(options.pluginDelivery, "initialize");
        assert.deepEqual(options.skills, ["polyth-space:review-safe"]);
        assert.deepEqual((await rt.commands!("canonical"))[0]?.aliases, ["review-safe"]);
        const byId = new Map(receipts.map((receipt) => [receipt.capabilityIds[0], receipt]));
        assert.deepEqual([byId.get("skill")?.outcome, byId.get("skill")?.evidence?.stage], ["applied", "discovered"]);
        assert.deepEqual([byId.get("mcp")?.outcome, byId.get("mcp")?.evidence?.stage], ["applied", "connected"]);
        assert.deepEqual([byId.get("retired")?.outcome, byId.get("retired")?.evidence?.stage], ["applied", "discovered"]);
        assert.deepEqual([byId.get("tool")?.outcome, byId.get("tool")?.evidence?.stage], ["unverifiable", "discovered"]);
        assert.deepEqual([byId.get("instruction")?.outcome, byId.get("instruction")?.evidence?.stage], ["unverifiable", "staged"]);
    } finally {
        disposeReceipt();
        claudeOverlays.delete(context, "claude");
        await rt.dispose();
    }
});

test("Claude does not apply launch-only plugins, pending MCP, or foreign-server tool names", async () => {
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.set(context, {
        plugins: [{ type: "local", path: "/private/revision/plugin" }],
        skills: ["polyth-space:review-safe"],
        mcpServers: { pending: { command: "helper" }, "polyth-agent-tools": { command: "bridge" } },
        verification: {
            promptIds: [],
            skills: [{ capabilityId: "skill", canonicalName: "polyth-space:review-safe", name: "review-safe" }],
            mcpServers: [{ capabilityId: "mcp", name: "pending", enabled: true }],
            tools: [{ capabilityId: "tool", name: "fixture_read" }],
        },
    }, "claude", { desiredRevision: "not-applied", capabilityIds: ["skill", "mcp", "tool"] });
    const sdk = { query() {
        return {
            async *[Symbol.asyncIterator]() {},
            initializationResult: async () => ({ plugins_applied: false }),
            supportedCommands: async () => [{ name: "polyth-space:review-safe" }],
            mcpServerStatus: async () => [
                { name: "pending", status: "pending" },
                { name: "foreign-user-server", status: "connected", tools: [{ name: "fixture_read" }] },
            ],
            supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {},
        } as any;
    }, getSessionInfo: async () => undefined };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const receipts: any[] = [];
    const disposeReceipt = setCapabilityReceiptSink((receipt) => receipts.push(receipt));
    const rt = await createClaudeRuntime(context, sdk, authority);
    try {
        await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create-unverified");
        const byId = new Map(receipts.map((receipt) => [receipt.capabilityIds[0], receipt]));
        assert.equal(byId.get("skill")?.outcome, "failed");
        assert.equal(byId.get("mcp")?.outcome, "unverifiable");
        assert.equal(byId.get("tool")?.outcome, "failed");
    } finally {
        disposeReceipt();
        claudeOverlays.delete(context, "claude");
        await rt.dispose();
    }
});

test("Claude maps cumulative usage to deltas, deduplicates results, discovers commands, and sends image blocks", async () => {
    const imagePath = `/tmp/claude-protocol-${process.pid}.png`;
    await writeFile(imagePath, Buffer.from([1, 2, 3, 4]));
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => {};
    let closed = false;
    const receipts: Record<string, string> = {};
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = (message) => { pending.push(message); wake?.(); };
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                supportedCommands: async () => [],
                getContextUsage: async () => ({ totalTokens: 50, maxTokens: 200 }),
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
    };
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts,
        releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => { closed = true; },
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, event) => events.push(event));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");

    const submit = async (operationId: string, cumulative: number, resultId: string, image = false) => {
        const admission = rt.startTurnOperation!({
            sessionId: "canonical",
            text: operationId,
            ...(image ? {
                attachments: [{
                    id: "image",
                    name: "image.png",
                    mime: "image/png",
                    size: 4,
                    kind: "file",
                    path: imagePath.slice("/tmp/".length),
                }],
            } : {}),
        }, operationId);
        const prompt = (await input!.next()).value;
        push({
            type: "assistant",
            uuid: `${operationId}-assistant`,
            parent_tool_use_id: null,
            message: { model: "sonnet", content: [{ type: "text", text: "answer" }] },
        });
        assert.equal((await admission).kind, "confirmed");
        push({
            type: "result",
            uuid: resultId,
            is_error: false,
            modelUsage: {
                sonnet: {
                    inputTokens: cumulative,
                    outputTokens: cumulative / 10,
                    cacheReadInputTokens: cumulative / 20,
                },
            },
            total_cost_usd: cumulative / 100,
        });
        await new Promise((resolve) => setImmediate(resolve));
        return prompt;
    };
    const firstPrompt = await submit("turn-1", 100, "result-1", true);
    assert.deepEqual(firstPrompt.message.content[0], {
        type: "image",
        source: {
            type: "base64",
            media_type: "image/png",
            data: Buffer.from([1, 2, 3, 4]).toString("base64"),
        },
    });
    push({
        type: "result",
        uuid: "result-1",
        is_error: false,
        modelUsage: { sonnet: { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 5 } },
        total_cost_usd: 1,
    });
    await new Promise((resolve) => setImmediate(resolve));
    await submit("turn-2", 200, "result-2");
    await submit("turn-3", 0, "result-3");
    const usage = events.filter((event) => event.type === "usage/recorded");
    assert.deepEqual(usage.map((event) => event.tokens.input), [100, 100, 0]);
    assert.deepEqual(usage.map((event) => event.cost), [1, 1, 0]);

    push({
        type: "system",
        subtype: "commands_changed",
        uuid: "commands-1",
        commands: [{ name: "review", description: "Review changes", argumentHint: "path" }],
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal((await rt.commands!("canonical"))[0]?.id, "native:claude:review");
    assert.ok(events.some((event) => event.type === "runtime/commands-changed"));
    assert.ok(events.some((event) => event.type === "context/updated" && event.usedTokens === 50));
    await rt.dispose();
    await rm(imagePath, { force: true });
});

test("Claude rate_limit_event is not a stop; error results carry reset timing and rebase cumulative usage", async () => {
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => {};
    let closed = false;
    const receipts: Record<string, string> = {};
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = (message) => { pending.push(message); wake?.(); };
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
    };
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts,
        releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => { closed = true; },
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, event) => events.push(event));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");

    const finish = async (operationId: string, result: Record<string, unknown>) => {
        const admission = rt.startTurnOperation!({ sessionId: "canonical", text: operationId }, operationId);
        await input!.next();
        push({
            type: "assistant",
            uuid: `${operationId}-assistant`,
            parent_tool_use_id: null,
            message: { model: "sonnet", content: [{ type: "text", text: "answer" }] },
        });
        assert.equal((await admission).kind, "confirmed");
        push(result);
        await new Promise((resolve) => setImmediate(resolve));
    };
    await finish("turn-a", {
        type: "result",
        uuid: "result-a",
        is_error: false,
        modelUsage: { sonnet: { inputTokens: 200, outputTokens: 20 } },
        total_cost_usd: 2,
    });
    await finish("turn-b", {
        type: "result",
        uuid: "result-b",
        is_error: false,
        modelUsage: { sonnet: { inputTokens: 40, outputTokens: 4 } },
        total_cost_usd: 0.4,
    });
    const usage = events.filter((event) => event.type === "usage/recorded");
    assert.deepEqual(usage.map((event) => event.tokens.input), [200, 40]);

    const admission = rt.startTurnOperation!({ sessionId: "canonical", text: "limited" }, "turn-c");
    await input!.next();
    push({
        type: "rate_limit_event",
        uuid: "rl-1",
        rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(events.filter((event) => event.type === "turn/stopped").length, 2);
    push({
        type: "assistant",
        uuid: "turn-c-assistant",
        parent_tool_use_id: null,
        message: { content: [{ type: "text", text: "wait" }] },
    });
    assert.equal((await admission).kind, "confirmed");
    push({
        type: "result",
        uuid: "result-c",
        is_error: true,
        subtype: "error_during_execution",
        errors: ["rate limited"],
    });
    await new Promise((resolve) => setImmediate(resolve));
    const stopped = events.findLast((event) => event.type === "turn/stopped");
    assert.equal(stopped?.reason, "error");
    assert.equal(stopped?.code, "rate-limited");
    assert.equal(stopped?.retry?.resetAt, 1_800_000_000_000);
    await rt.dispose();
});

test("Claude keeps a crash-zeroed modelUsage sample from republishing the running total", async () => {
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => {};
    let closed = false;
    const receipts: Record<string, string> = {};
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = (message) => { pending.push(message); wake?.(); };
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
    };
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts,
        releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async (operationId: string, id: string) => { receipts[operationId] = id; },
        close: async () => { closed = true; },
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, event) => events.push(event));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");

    const finish = async (operationId: string, result: Record<string, unknown>) => {
        const admission = rt.startTurnOperation!({ sessionId: "canonical", text: operationId }, operationId);
        await input!.next();
        push({
            type: "assistant",
            uuid: `${operationId}-assistant`,
            parent_tool_use_id: null,
            message: { model: "sonnet", content: [{ type: "text", text: "answer" }] },
        });
        assert.equal((await admission).kind, "confirmed");
        push(result);
        await new Promise((resolve) => setImmediate(resolve));
    };
    const usage = (turn: string, modelUsage: Record<string, Record<string, number>>) => ({
        type: "result",
        uuid: `result-${turn}`,
        is_error: false,
        modelUsage: { sonnet: modelUsage },
        total_cost_usd: 1,
    });
    await finish("turn-a", usage("a", { inputTokens: 100, outputTokens: 10, cacheReadInputTokens: 5, cacheCreationInputTokens: 2 }));
    await finish("turn-b", usage("b", { inputTokens: 200, outputTokens: 20, cacheReadInputTokens: 10, cacheCreationInputTokens: 4 }));
    // The SDK documents crash/startup-error results as zeroed samples. They are
    // still published as an authoritative zero, but must not become the
    // baseline: otherwise the next result republishes every earlier token.
    await finish("turn-c", usage("c", { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }));
    await finish("turn-d", usage("d", { inputTokens: 260, outputTokens: 26, cacheReadInputTokens: 13, cacheCreationInputTokens: 6 }));
    const recorded = events.filter((event) => event.type === "usage/recorded");
    assert.deepEqual(recorded.map((event) => event.tokens.input), [100, 100, 0, 60]);
    assert.deepEqual(recorded.map((event) => event.tokens.cacheRead), [5, 5, 0, 3]);
    assert.deepEqual(recorded.map((event) => event.tokens.cacheWrite), [2, 2, 0, 2]);
    await rt.dispose();
});

test("Claude browser-context uses materialized capture paths and formatted text", async () => {
    const imagePath = `/tmp/claude-browser-${process.pid}.png`;
    await writeFile(imagePath, Buffer.from([9, 8, 7, 6]));
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => {};
    let closed = false;
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = (message) => { pending.push(message); wake?.(); };
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [],
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
    };
    const authority = {
        authorityId: "owned",
        generation: 1,
        receipts: {},
        releasedAuthorities: [],
        spawn() { throw new Error("SDK fake does not spawn"); },
        receipt: async () => {},
        close: async () => { closed = true; },
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const admission = rt.startTurnOperation!({
        sessionId: "canonical",
        text: "inspect",
        attachments: [{
            id: "bc",
            name: "page",
            mime: "application/vnd.polyth.browser-context+json",
            size: 0,
            kind: "browser-context",
            browserContext: {
                id: "bc",
                type: "page",
                browserSessionId: "b",
                projectId: "p",
                frameRevision: 1,
                url: "https://example.com",
                title: "Example",
                viewport: { width: 800, height: 600 },
                capturedAt: "2026-01-01T00:00:00.000Z",
                screenshot: { id: "shot", mime: "image/png", size: 4, localPath: imagePath },
            },
        }],
    }, "browser");
    const prompt = (await input!.next()).value;
    push({ type: "assistant", uuid: "a", parent_tool_use_id: null, message: { content: [{ type: "text", text: "ok" }] } });
    assert.equal((await admission).kind, "confirmed");
    assert.equal(prompt.message.content[0].type, "image");
    assert.equal(prompt.message.content[0].source.data, Buffer.from([9, 8, 7, 6]).toString("base64"));
    assert.match(prompt.message.content[1].text, /^inspect\n\n\[Browser context\]/);
    await rt.dispose();
    await rm(imagePath, { force: true });
});

test("a permission reply for a request the SDK no longer holds is a definitive non-application", async () => {
    const sdk = { query() {
            return { async *[Symbol.asyncIterator]() {}, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {} } as any;
        }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no spawn"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    // Absence of the request is proven by the SDK's own pending map, so this is
    // a known no-op — never `unknown`, which would wedge reconciliation.
    assert.deepEqual(
        await rt.replyPermissionOperation!("canonical", "tool-gone", "once", randomUUID()),
        { kind: "rejected", code: "not-found", message: "Permission is no longer pending" },
    );
    await rt.dispose();
});

test("Claude disposal closes the SDK query before releasing the process authority", async () => {
    const order: string[] = [];
    let closed = false;
    let wake: (() => void) | undefined;
    const sdk = {
        query() {
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) await new Promise<void>((resolve) => { wake = resolve; });
                    order.push("stream-ended");
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [],
                setModel: async () => {},
                interrupt: async () => {},
                close() { order.push("query-closed"); closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
    };
    const authority = {
        authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [],
        spawn() { throw new Error("no spawn"); }, receipt: async () => {},
        close: async () => { order.push("authority-closed"); },
    } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    await rt.dispose();
    // A hard containment release while Claude Code holds the shared
    // ~/.claude/.oauth_refresh.lock leaves a stale lock behind, so the native
    // query must be ended and allowed to finish before authority release.
    assert.deepEqual(order, ["query-closed", "stream-ended", "authority-closed"]);
});

test("Claude treats a stale shared OAuth refresh lock as a bounded retry, not sign-in", async () => {
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => {};
    let wake: (() => void) | undefined;
    let closed = false;
    const pending: any[] = [];
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
    };
    push = (message) => { pending.push(message); wake?.(); };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no spawn"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, event) => events.push(event));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const admission = rt.startTurnOperation!({ sessionId: "canonical", text: "hello" }, "turn-oauth");
    await input!.next();
    push({
        type: "result",
        uuid: "result-oauth",
        is_error: true,
        subtype: "error_during_execution",
        errors: ["Failed to refresh OAuth token: another Claude Code process is refreshing it or exited mid-refresh. This is usually transient; retry in a minute, and if it persists close other Claude Code processes or sign in again"],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await admission).kind, "confirmed");
    const stop = events.find((event) => event.type === "turn/stopped");
    assert.ok(stop && stop.type === "turn/stopped");
    assert.notEqual(stop.code, "auth-expired", "a transient lock must not send the user to sign-in");
    assert.equal(stop.retry?.retryAfterSec, 60);
    assert.equal(stop.retry?.retryable, true);
    await rt.dispose();
});
test("Claude turns a dropped model connection into a bounded request retry, not a rate limit", async () => {
    let input: AsyncIterator<any>;
    let wake: (() => void) | undefined;
    let closed = false;
    const pending: any[] = [];
    const push = (message: any) => { pending.push(message); wake?.(); };
    const sdk = {
        query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            return {
                async *[Symbol.asyncIterator]() {
                    while (!closed) {
                        if (!pending.length) await new Promise<void>((resolve) => { wake = resolve; });
                        while (pending.length) yield pending.shift();
                    }
                },
                initializationResult: async () => ({}),
                supportedModels: async () => [{ value: "sonnet", displayName: "Sonnet" }],
                setModel: async () => {},
                interrupt: async () => {},
                close() { closed = true; wake?.(); },
            } as any;
        },
        getSessionInfo: async () => undefined,
        getSessionMessages: async () => [],
    };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no spawn"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, event) => events.push(event));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, "create");
    const admission = rt.startTurnOperation!({ sessionId: "canonical", text: "hello" }, "turn-reset");
    await input!.next();
    push({
        type: "result",
        uuid: "result-reset",
        is_error: true,
        subtype: "error_during_execution",
        errors: ["ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"],
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal((await admission).kind, "confirmed");
    const stop = events.find((event) => event.type === "turn/stopped");
    assert.ok(stop && stop.type === "turn/stopped");
    assert.equal(stop.code, "unknown", "a network drop is not a provider limit");
    assert.deepEqual(stop.retry, { scope: "request", provider: "anthropic", retryable: true });
    assert.match(stop.error ?? "", /ECONNRESET/);
    await rt.dispose();
});
test("a failed Claude tool reports the real error text, bounded", async () => {
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => { };
    let closed = false;
    const sdk = { query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = m => { pending.push(m); wake?.(); };
            return { async *[Symbol.asyncIterator]() { while (!closed) {
                    if (!pending.length)
                        await new Promise<void>(r => wake = r);
                    while (pending.length)
                        yield pending.shift();
                } }, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => { }, interrupt: async () => { }, close() { closed = true; wake?.(); } } as any;
        }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => { }, close: async () => { } } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, e) => events.push(e));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    const op = randomUUID();
    const admission = rt.startTurnOperation!({ sessionId: "canonical", text: "plan it" }, op);
    await input!.next();
    const long = `Exit code 1\n${"x".repeat(40_000)}\nthe last line says why`;
    const cases: Array<[string, unknown, string]> = [
        ["plain", "  Exit code 1\nerror TS2322: Type mismatch\n", "Exit code 1\nerror TS2322: Type mismatch"],
        ["wrapped", "<tool_use_error>File has not been read yet.</tool_use_error>", "File has not been read yet."],
        ["blocks", [{ type: "text", text: "first" }, { type: "image", source: {} }, { type: "text", text: "second" }], "first\nsecond"],
        ["image", [{ type: "image", source: {} }], "Tool failed"],
        ["blank", " \n", "Tool failed"],
        ["empty-wrapper", "<tool_use_error></tool_use_error>", "Tool failed"],
        ["missing", undefined, "Tool failed"],
        ["denied", "The user doesn't want to proceed with this tool use.", "The user doesn't want to proceed with this tool use."],
    ];
    push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [...cases.map(([id]) => id), "long", "fine"].map((id) => ({ type: "tool_use", id, name: "Bash", input: { command: "x" } })) } });
    assert.equal((await admission).kind, "confirmed");
    push({ type: "user", uuid: randomUUID(), parent_tool_use_id: null, message: { role: "user", content: [
        ...cases.map(([id, content]) => ({ type: "tool_result", tool_use_id: id, is_error: true, content })),
        { type: "tool_result", tool_use_id: "long", is_error: true, content: long },
        { type: "tool_result", tool_use_id: "fine", content: "<tool_use_error>quoted output</tool_use_error>" },
    ] } });
    push({ type: "result", is_error: false });
    await new Promise(r => setImmediate(r));
    const errors = new Map(events.flatMap((event) => event.type === "tool/error" ? [[event.callId, event.error] as const] : []));
    for (const [id, , expected] of cases) assert.equal(errors.get(id), expected, id);
    const bounded = errors.get("long") ?? "";
    assert.ok(bounded.length <= 8_000, `bounded (${bounded.length})`);
    assert.match(bounded, /^Exit code 1\n/);
    assert.match(bounded, /the last line says why$/, "a command's error usually ends its output");
    const fine = events.find((event) => event.type === "tool/result" && event.callId === "fine");
    assert.equal(fine?.type === "tool/result" ? fine.output : undefined, "<tool_use_error>quoted output</tool_use_error>", "a success is untouched");
    closed = true;
    await rt.dispose?.();
});

test("Claude TodoWrite publishes a canonical task snapshot beside the admitted tool call", async () => {
    let input: AsyncIterator<any>;
    let push: (message: any) => void = () => { };
    let closed = false;
    const sdk = { query(args: any) {
            input = args.prompt[Symbol.asyncIterator]();
            const pending: any[] = [];
            let wake: (() => void) | undefined;
            push = m => { pending.push(m); wake?.(); };
            return { async *[Symbol.asyncIterator]() { while (!closed) {
                    if (!pending.length)
                        await new Promise<void>(r => wake = r);
                    while (pending.length)
                        yield pending.shift();
                } }, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => { }, interrupt: async () => { }, close() { closed = true; wake?.(); } } as any;
        }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => { }, close: async () => { } } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority);
    const events: RuntimeEvent[] = [];
    rt.onEvent((_sid, e) => events.push(e));
    await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    const op = randomUUID();
    const admission = rt.startTurnOperation!({ sessionId: "canonical", text: "plan it" }, op);
    await input!.next();
    const todos = [
        { content: "Inspect code", status: "completed", activeForm: "Inspecting code" },
        { content: "Write tests", status: "in_progress", activeForm: "Writing tests" },
    ];
    push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos } }] } });
    push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "todo-2", name: "TodoWrite", input: { todos } }] } });
    assert.equal((await admission).kind, "confirmed");
    push({ type: "result", is_error: false });
    await new Promise(r => setImmediate(r));
    const snapshots = events.filter((event) => event.type === "task/snapshot");
    assert.equal(snapshots.length, 1, "an unchanged TodoWrite list is not republished");
    const toolIndex = events.findIndex((event) => event.type === "tool/started" && event.callId === "todo-1");
    assert.ok(toolIndex >= 0 && events.indexOf(snapshots[0]!) > toolIndex, "the snapshot follows its tool call");
    assert.deepEqual(snapshots[0]!.type === "task/snapshot" ? snapshots[0]!.items : [], [
        { id: "todo:0", text: "Inspect code", status: "done" },
        { id: "todo:1", text: "Write tests", status: "active" },
    ]);
    // Current Claude Code uses incremental TaskCreate/TaskUpdate instead.
    const op2 = randomUUID();
    const second = rt.startTurnOperation!({ sessionId: "canonical", text: "next" }, op2);
    await input!.next();
    push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "create-1", name: "TaskCreate", input: { subject: "Ship it", description: "d" } }] } });
    assert.equal((await second).kind, "confirmed");
    push({ type: "user", uuid: randomUUID(), parent_tool_use_id: null, tool_use_result: { task: { id: "7", subject: "Ship it" } }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "create-1", content: "Task #7 created successfully: Ship it" }] } });
    push({ type: "assistant", uuid: randomUUID(), parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "update-1", name: "TaskUpdate", input: { taskId: "7", status: "in_progress" } }] } });
    push({ type: "result", is_error: false });
    await new Promise(r => setImmediate(r));
    const latest = events.filter((event) => event.type === "task/snapshot").at(-1);
    // Incremental tasks extend the session's current list.
    assert.deepEqual(latest?.type === "task/snapshot" ? latest.items.at(-1) : undefined, { id: "7", text: "Ship it", status: "active" });
    assert.equal(latest?.type === "task/snapshot" ? latest.items.length : 0, 3);
    assert.ok(latest?.type === "task/snapshot" && latest.revision > (snapshots[0]!.type === "task/snapshot" ? snapshots[0]!.revision : 0));
    closed = true;
    await rt.dispose?.();
});

test("claudeChildEnv opts into native todo tools but keeps an operator's explicit value", () => {
    assert.equal(claudeChildEnv({ PATH: "/bin" }).CLAUDE_CODE_ENABLE_TODO_TOOLS, "true");
    assert.equal(claudeChildEnv({ PATH: "/bin" }).PATH, "/bin");
    assert.equal(claudeChildEnv({ CLAUDE_CODE_ENABLE_TODO_TOOLS: "0" }).CLAUDE_CODE_ENABLE_TODO_TOOLS, "0");
});

test("claudeChildEnv turns Claude Code's own auto-memory off unless the operator set it", () => {
    assert.equal(claudeChildEnv({ PATH: "/bin" }).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
    assert.equal(claudeChildEnv({ CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" }).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "0");
});

test("claudeChildEnv keeps claude.ai connectors out only when the Space turned them off", () => {
    assert.equal(claudeChildEnv({ PATH: "/bin" }).ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
    assert.equal(claudeChildEnv({ PATH: "/bin" }, { claudeAiConnectors: true }).ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
    assert.equal(claudeChildEnv({ PATH: "/bin" }, { claudeAiConnectors: false }).ENABLE_CLAUDEAI_MCP_SERVERS, "false");
    assert.equal(claudeChildEnv({ ENABLE_CLAUDEAI_MCP_SERVERS: "true" }, { claudeAiConnectors: false }).ENABLE_CLAUDEAI_MCP_SERVERS, "true",
        "an operator's explicit value wins");
});

test("claudeChildEnv silences Claude Code's own reminders only when the Space turned them off", () => {
    const names = ["CLAUDE_CODE_TODO_REMINDER_MODE", "CLAUDE_CODE_SILENT_TURN_REMINDER"] as const;
    const read = (env: Record<string, string | undefined>) => names.map((name) => env[name]);
    assert.deepEqual(read(claudeChildEnv({ PATH: "/bin" })), [undefined, undefined]);
    assert.deepEqual(read(claudeChildEnv({ PATH: "/bin" }, { reminders: true })), [undefined, undefined]);
    assert.deepEqual(read(claudeChildEnv({ PATH: "/bin" }, { reminders: false })), ["off", "0"]);
    assert.deepEqual(read(claudeChildEnv({ CLAUDE_CODE_TODO_REMINDER_MODE: "baseline" }, { reminders: false })), ["baseline", "0"],
        "an operator's explicit value wins, each variable on its own");
    assert.deepEqual(read(claudeChildEnv({ CLAUDE_CODE_SILENT_TURN_REMINDER: "1" }, { reminders: false })), ["off", "1"]);
});

/** A fake `claude` whose `--version` answer can be pinned, failed or logged. */
async function fakeClaudeCli(
    t: { after(fn: () => void | Promise<void>): void },
    version: string | undefined,
    probeLog?: string,
): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "polyth-claude-version-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const bin = join(root, "claude");
    const lines = ["#!/bin/sh", 'if [ "$1" = "--version" ]; then'];
    if (probeLog) lines.push(`  echo probed >> "${probeLog}"`);
    if (version) lines.push(`  echo "${version}"`, "  exit 0");
    else lines.push("  exit 1");
    lines.push("fi", "exit 1");
    await writeFile(bin, lines.join("\n"));
    await chmod(bin, 0o755);
    return bin;
}

/** Create one session through the real launch path and return its SDK options. */
async function launchQueryOptions(
    t: { after(fn: () => void | Promise<void>): void },
    executable: string,
    overlay?: { mcpServers?: Record<string, unknown>; plugins?: unknown[] },
    runtimeOptions?: ClaudeRuntimeOptions,
): Promise<any> {
    const saved = process.env.POLYTH_CLAUDE_BIN;
    process.env.POLYTH_CLAUDE_BIN = executable;
    t.after(() => {
        if (saved === undefined) delete process.env.POLYTH_CLAUDE_BIN;
        else process.env.POLYTH_CLAUDE_BIN = saved;
    });
    const { claudeOverlays } = await import("../src/provisioner.ts");
    claudeOverlays.delete(context, "claude");
    if (overlay) claudeOverlays.set(context, overlay, "claude");
    t.after(() => claudeOverlays.delete(context, "claude"));
    let options: any;
    const sdk = { query(args: any) {
        options = args.options;
        return { async *[Symbol.asyncIterator]() {}, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => {}, interrupt: async () => {}, close() {} } as any;
    }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
    const authority = { authorityId: "owned", generation: 1, receipts: {}, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async () => {}, close: async () => {} } as Awaited<ReturnType<typeof createProcessAuthority>>;
    const rt = await createClaudeRuntime(context, sdk, authority, runtimeOptions);
    t.after(() => rt.dispose());
    assert.equal((await rt.capabilities()).turnNotices, runtimeOptions?.takeNotices ? true : undefined);
    const outcome = await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID());
    assert.equal(outcome.kind, "confirmed", "the native create still settles");
    return options;
}

const mcpOverlay = { mcpServers: { ping: { command: "node", args: ["x"], env: { PING_TOKEN: "not-a-real-secret" } } } };

test("a Claude Code older than 2.1.326 gets MCP servers over argv so the chat can start", async (t) => {
    const bin = await fakeClaudeCli(t, "2.1.321 (Claude Code)");
    const options = await launchQueryOptions(t, bin, mcpOverlay);
    assert.equal(options.mcpServersDelivery, "argv");
    assert.deepEqual(options.mcpServers, mcpOverlay.mcpServers);
});

test("a Claude Code at or above 2.1.326 keeps MCP servers on the SDK's stdin default", async (t) => {
    for (const version of ["2.1.326 (Claude Code)", "2.1.400 (Claude Code)", "2.2.0"]) {
        const bin = await fakeClaudeCli(t, version);
        const options = await launchQueryOptions(t, bin, mcpOverlay);
        assert.notEqual(options.mcpServersDelivery, "argv", `${version} keeps env/headers off argv`);
        assert.ok(options.mcpServersDelivery === undefined || options.mcpServersDelivery === "initialize", version);
        assert.deepEqual(options.mcpServers, mcpOverlay.mcpServers, `${version} still receives the servers`);
    }
});

test("no MCP servers means no delivery option and no version probe", async (t) => {
    const logRoot = await mkdtemp(join(tmpdir(), "polyth-claude-probe-log-"));
    t.after(() => rm(logRoot, { recursive: true, force: true }));
    const log = join(logRoot, "probe.log");
    const bin = await fakeClaudeCli(t, "2.1.321 (Claude Code)", log);
    const options = await launchQueryOptions(t, bin);
    assert.equal(options.mcpServers, undefined);
    assert.equal(options.mcpServersDelivery, undefined);
    assert.equal(options.pluginDelivery, "initialize", "no plugins and no servers keep today's default");
    assert.deepEqual(options.toolConfig, { askUserQuestion: { previewFormat: "markdown" } }, "without it Claude writes no option previews");
    assert.equal(await readFile(log, "utf8").then(() => true, () => false), false, "the CLI was never probed");
});

test("an unreadable or failed version probe keeps the default and still starts", async (t) => {
    const unreadable = await fakeClaudeCli(t, "not a version");
    const unreadableOptions = await launchQueryOptions(t, unreadable, mcpOverlay);
    assert.equal(unreadableOptions.mcpServersDelivery, undefined);
    assert.deepEqual(unreadableOptions.mcpServers, mcpOverlay.mcpServers);

    const root = await mkdtemp(join(tmpdir(), "polyth-claude-missing-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const missingOptions = await launchQueryOptions(t, join(root, "claude-that-does-not-exist"), mcpOverlay);
    assert.equal(missingOptions.mcpServersDelivery, undefined);
    assert.deepEqual(missingOptions.mcpServers, mcpOverlay.mcpServers);
});

test("an old CLI gets plugins over argv instead of dying on --await-initialize", async (t) => {
    const plugins = [{ type: "local", path: "/tmp/polyth-plugin" }];
    const old = await launchQueryOptions(t, await fakeClaudeCli(t, "2.1.200 (Claude Code)"), { plugins });
    assert.equal(old.pluginDelivery, "argv");
    assert.deepEqual(old.plugins, plugins);
    const modern = await launchQueryOptions(t, await fakeClaudeCli(t, "2.1.261 (Claude Code)"), { plugins });
    assert.equal(modern.pluginDelivery, "initialize", "2.1.261 knows --await-initialize");
    assert.deepEqual(modern.plugins, plugins);
});

test("an unreadable version keeps today's plugin delivery", async (t) => {
    const plugins = [{ type: "local", path: "/tmp/polyth-plugin" }];
    const options = await launchQueryOptions(t, await fakeClaudeCli(t, "not a version"), { plugins });
    assert.equal(options.pluginDelivery, "initialize");
    assert.deepEqual(options.plugins, plugins);
});

test("what arrives for a working chat is added after each step of its turn, by a hook its CLI runs", async (t) => {
    const waiting: Array<string | Error> = [];
    const askedFor: string[] = [];
    const takeNotices = async (sessionId: string) => {
        askedFor.push(sessionId);
        const next = waiting.shift();
        if (next instanceof Error) throw next;
        return next;
    };
    const warn = t.mock.method(console, "warn", () => {});
    for (const [version, event] of [
        ["2.1.358 (Claude Code)", "PostToolBatch"],
        ["2.1.328 (Claude Code)", "PostToolBatch"],
        ["not a version", "PostToolBatch"],
        ["2.1.327 (Claude Code)", "PostToolUse"],
    ] as const) {
        const { hooks } = await launchQueryOptions(t, await fakeClaudeCli(t, version), undefined, { takeNotices });
        assert.deepEqual(Object.keys(hooks), [event], version);
        const [{ matcher, hooks: [afterStep] }] = hooks[event];
        assert.equal(matcher, undefined, "after every tool");
        assert.deepEqual(await afterStep({ hook_event_name: event }), {});
        waiting.push("Task 1 finished.");
        assert.deepEqual(await afterStep({ hook_event_name: event, agent_id: "helper" }), {}, "a native helper is not the chat");
        assert.deepEqual(await afterStep({ hook_event_name: event }), {
            hookSpecificOutput: { hookEventName: event, additionalContext: "Task 1 finished." },
        });
        waiting.push(new Error("the queue is closing"));
        assert.deepEqual(await afterStep({ hook_event_name: event }), {}, "the turn goes on without them");
        assert.equal(warn.mock.callCount(), 1);
        warn.mock.resetCalls();
    }
    assert.deepEqual([...new Set(askedFor)], ["canonical"]);
    assert.equal((await launchQueryOptions(t, await fakeClaudeCli(t, "2.1.358"))).hooks, undefined);
});

test("notices keep the hooks a remote project brings", () => {
    const own = { hooks: [async () => ({})] };
    const hooks = withTurnNotices({ PreToolUse: [own], PostToolUse: [own] }, [2, 1, 300], async () => undefined);
    assert.deepEqual(hooks.PreToolUse, [own]);
    assert.equal(hooks.PostToolUse?.[0], own);
    assert.equal(hooks.PostToolUse?.length, 2);
});

test("the CLI version is probed once per executable", async (t) => {
    const { claudeCliVersion } = await import("../src/discovery.ts");
    const logRoot = await mkdtemp(join(tmpdir(), "polyth-claude-probe-once-"));
    t.after(() => rm(logRoot, { recursive: true, force: true }));
    const log = join(logRoot, "probe.log");
    const bin = await fakeClaudeCli(t, "2.1.321 (Claude Code)", log);
    // Concurrent callers share one probe, so neither repeat starts a process.
    const both = await Promise.all([claudeCliVersion(bin), claudeCliVersion(bin)]);
    assert.deepEqual(both, [[2, 1, 321], [2, 1, 321]]);
    assert.deepEqual(await claudeCliVersion(bin), [2, 1, 321]);
    assert.equal((await readFile(log, "utf8")).trim().split("\n").length, 1);
});

test("Claude promises continuity across processes only for a native session Polyth checked or starts itself", async () => {
    const continuity = async (over: Record<string, unknown>, create = false) => {
        const sdk = { query() {
                return { async *[Symbol.asyncIterator]() { }, initializationResult: async () => ({}), supportedModels: async () => [], setModel: async () => { }, interrupt: async () => { }, close() { } } as any;
            }, getSessionInfo: async () => undefined, getSessionMessages: async () => [] };
        const receipts: Record<string, string> = {};
        const authority = { authorityId: "owned", generation: 2, receipts, releasedAuthorities: [], spawn() { throw new Error("no"); }, receipt: async (op: string, id: string) => { receipts[op] = id; }, close: async () => { } } as Awaited<ReturnType<typeof createProcessAuthority>>;
        const rt = await createClaudeRuntime({ ...context, ...over }, sdk as any, authority);
        if (create)
            assert.equal((await rt.createSessionOperation!({ projectId: "p", sessionId: "canonical", title: "x", cwd: "/tmp" }, randomUUID())).kind, "confirmed");
        const value = (await rt.endpoint!()).continuity;
        await rt.dispose?.();
        return value;
    };
    assert.equal(await continuity({}), "generation-only", "nothing was checked");
    assert.equal(await continuity({ nativeContinuity: { verified: true } }), "verified");
    assert.equal(await continuity({ nativeContinuity: { verified: true }, remote: true }), "generation-only");
    assert.equal(await continuity({ nativeContinuity: { verified: true }, privateSession: true }), "generation-only");
    const failed = { nativeContinuity: { verified: false, nativeSessionId: "old-native" } };
    assert.equal(await continuity(failed), "generation-only", "the session that failed the check");
    assert.equal(await continuity(failed, true), "verified", "the new session it starts instead");
});
