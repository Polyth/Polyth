// Live Hermes Agent over ACP, behind the private launch overlay.
//
// Opt-in: set POLYTH_TEST_HERMES_BIN to the `hermes` executable (a source
// install's launcher works; source its env first so PM, HOME and HERMES_HOME
// resolve). No credentials and no paid call: the model is a local
// OpenAI-compatible mock.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { HarnessContext } from "@polyth/contracts";
import { connectAcp } from "@polyth/backend-acp";
import { createHermesProfile } from "../src/serverEntry.ts";

const binary = process.env.POLYTH_TEST_HERMES_BIN?.trim();
const ANSWER = "rig-ok";

interface MockRequest { tools: string[] }

/** Minimal OpenAI-compatible SSE server: one streamed text answer, requests recorded. */
const startMock = async (): Promise<{ base: string; requests: MockRequest[]; close(): Promise<void> }> => {
    const requests: MockRequest[] = [];
    const server = http.createServer(async (req, res) => {
        if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model", owned_by: "polyth" }] }));
            return;
        }
        if (req.method !== "POST" || !req.url?.startsWith("/v1/chat/completions")) {
            res.writeHead(404).end();
            return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { model?: string; tools?: Array<{ function?: { name?: string } }> };
        requests.push({ tools: (body.tools ?? []).map((tool) => tool.function?.name ?? "").filter(Boolean) });
        const id = `chatcmpl-${requests.length}`;
        const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model ?? "mock-model" };
        const sse = (value: unknown) => res.write(`data: ${JSON.stringify(value)}\n\n`);
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        sse({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
        for (const piece of ["rig-", "ok"]) sse({ ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
        sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        sse({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } });
        res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        base: `http://127.0.0.1:${port}/v1`,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
};

const alive = (pid: number): boolean => {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
};

/** Everything the launch's private gateway wrote, bounded. */
const launchLogs = (overlayHome: string): string => {
    const dir = join(overlayHome, "logs");
    if (!existsSync(dir)) return "";
    return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => readFileSync(join(dir, entry.name), "utf8"))
        .join("\n")
        .slice(0, 512 * 1024);
};

test("hermes acp runs behind a private overlay: answer streams, delegation is gone, the gateway dies with the launch", { ...(binary ? {} : { skip: "set POLYTH_TEST_HERMES_BIN to a hermes executable" }), timeout: 240_000 }, async () => {
    const mock = await startMock();
    const root = mkdtempSync(join(tmpdir(), "polyth-hermes-live-"));
    const realHome = join(root, "real-home");
    const workspace = join(root, "workspace");
    const stateFile = join(root, "runtime.json");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(realHome, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(realHome, "config.yaml"), [
        "model:",
        "  provider: custom",
        "  default: mock-model",
        "  model: mock-model",
        `  base_url: ${mock.base}`,
        "  api_key: x",
        "  streaming: true",
        "  context_length: 200000",
        "  max_tokens: 512",
        "updates:",
        "  check: false",
        "",
    ].join("\n"));

    // Fake bot credentials in the person's own .env: linked into every launch,
    // so only the managed `platforms.*.enabled: false` block keeps the private
    // daemon from starting an adapter and fighting the real gateway for the bot.
    writeFileSync(join(realHome, ".env"), "TELEGRAM_BOT_TOKEN=123456:fake\nDISCORD_BOT_TOKEN=fake\n");

    const profile = createHermesProfile();
    profile.command = binary!;
    profile.env = { ...process.env, HERMES_HOME: realHome };
    const context = { spaceId: "s", projectId: "p", cwd: workspace } as HarnessContext;
    const overlayHome = join(root, "runtime.launch", "home");

    // The guard's negative case is proved without a network round-trip: with
    // the same `.env` and no platform block, `gateway.config.load_gateway_config()`
    // reports telegram/discord `True`; with the block, both `False` (the env
    // pass honours `enabled: false`, gateway/config_env.py:99-118). A launch
    // left unguarded here would also stall on the adapter's own connect.

    // The real launch: the platform block keeps every adapter out.
    const launched = createHermesProfile();
    launched.command = binary!;
    launched.env = { ...process.env, HERMES_HOME: realHome };
    const streamed: string[] = [];
    let pid = 0;
    let connection: Awaited<ReturnType<typeof connectAcp>> | undefined;
    try {
        connection = await connectAcp(launched, context, stateFile);
        connection.rpc.onNotification((method: string, params: { update?: { sessionUpdate?: string; content?: { text?: string } } }) => {
            if (method !== "session/update") return;
            if (params.update?.sessionUpdate === "agent_message_chunk" && params.update.content?.text) streamed.push(params.update.content.text);
        });
        const created = await connection.rpc.request<{ sessionId: string }>("session/new", { cwd: workspace, mcpServers: [] }, 180_000);
        assert.ok(created.sessionId);
        const result = await connection.rpc.request<{ stopReason: string }>("session/prompt", {
            sessionId: created.sessionId,
            prompt: [{ type: "text", text: "Reply with the rig marker." }],
        }, 300_000);
        assert.equal(result.stopReason, "end_turn");

        // The answer streamed from the mock through Hermes.
        assert.match(streamed.join(""), new RegExp(ANSWER));
        // The overlay is what the daemon used, and it is not the person's home.
        const pidFile = JSON.parse(readFileSync(join(overlayHome, "gateway.pid"), "utf8")) as { pid: number };
        pid = pidFile.pid;
        assert.ok(pid > 1, "the gateway recorded its pid inside the launch overlay");
        assert.equal(alive(pid), true);
        assert.throws(() => readFileSync(join(realHome, "gateway.pid")), "nothing was written into the real home");

        // No messaging adapter started, and nothing reached a bot API.
        const logs = launchLogs(overlayHome);
        assert.match(logs, /No messaging platforms enabled/, "the private gateway starts no platform");
        assert.doesNotMatch(logs, /api\.telegram\.org|discord\.com\/api/, "no adapter connected outward");

        // Tools the model was offered: delegation is off, Hermes' own surface is there.
        const offered = mock.requests.flatMap((request) => request.tools);
        assert.ok(offered.length > 0, "the model received a tool list");
        assert.equal(offered.includes("delegate_task"), false, "delegate_task is not offered");
        assert.ok(offered.includes("tool_search"), "Hermes' tool_search is still offered");
    } finally {
        await connection?.rpc.close();
        await mock.close();
    }

    // release(): the viewer is gone, so is the setsid'd daemon it started.
    for (let attempt = 0; attempt < 100 && pid && alive(pid); attempt++) await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(alive(pid), false, "the launch's gateway is gone after close");
    assert.throws(() => readFileSync(join(overlayHome, "gateway.pid")), "the launch overlay was removed");
});
