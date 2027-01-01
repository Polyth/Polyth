import { test } from "node:test";
import assert from "node:assert/strict";
import { createAgentToolBridge, AGENT_TOOLS_MCP_PATH, AGENT_TOOLS_PATH, redactToolInput } from "../src/agentTools.ts";
import { createCapabilityContributionRegistry } from "@polyth/harness-runtime";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

test("agent tool bridge lists granted tools and refuses a disposed executor", async () => {
  const registry = createCapabilityContributionRegistry();
  const contribution = registry.register("example-feature", {
    descriptor: {
      id: "example-feature.ping",
      kind: "tool",
      owner: "example-feature",
      scope: "space",
      revision: "1",
      name: "ping",
      description: "ping",
      inputSchema: { type: "object", properties: {} },
      trust: "pure",
      mutating: false,
    },
    execute: async (_input, ctx) => ({ output: `pong:${ctx.spaceId}` }),
  });
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({
    spaceId: "space-a",
    projectId: "p",
    cwd: "/tmp/p",
    tools: [descriptor],
  });
  const json = (code: number, body: unknown) => {
    captured = { code, body };
  };
  let captured: { code: number; body: unknown } | undefined;
  const rc = {
    path: AGENT_TOOLS_PATH,
    method: "POST",
    ingress: { kind: "public-http" as const, listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: "example-feature.ping", arguments: {} }),
    json,
  };
  assert.equal(await bridge.route({ ...rc, method: "GET" } as never), true);
  assert.deepEqual(captured, {
    code: 200,
    body: { tools: [{
      id: "example-feature.ping",
      name: "ping",
      description: "ping",
      inputSchema: { type: "object", properties: {} },
    }] },
  });
  captured = undefined;
  assert.equal(await bridge.route(rc as never), true);
  assert.equal(captured?.code, 200);
  assert.deepEqual(captured?.body, { output: "pong:space-a" });

  contribution.dispose();
  captured = undefined;
  assert.equal(await bridge.route(rc as never), true);
  assert.equal(captured?.code, 404);

  captured = undefined;
  assert.equal(await bridge.route({ ...rc, ingress: { kind: "public-http", listenerId: "public", loopback: false, secure: false } } as never), true);
  assert.equal(captured?.code, 403);
});

test("agent tool MCP HTTP transport stays loopback-only and uses the same scoped authorization", async () => {
  const registry = createCapabilityContributionRegistry();
  let executed = 0;
  registry.register("browser", {
    descriptor: {
      id: "browser.polyth-browser",
      kind: "tool",
      owner: "browser",
      scope: "session",
      revision: "browser-r1",
      name: "polyth_browser",
      description: "Control the Polyth browser",
      inputSchema: { type: "object", properties: { action: { type: "string" } } },
      trust: "workspace",
      mutating: true,
    },
    execute: async (_input, ctx) => {
      executed += 1;
      return { output: `opened:${ctx.spaceId}`, metadata: { tabId: "tab-1" } };
    },
  });
  let decision: "allow" | "deny" = "deny";
  let resolvedRuntimeSessionId: string | undefined;
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    resolveSession: async (_grant, runtimeSessionId) => {
      resolvedRuntimeSessionId = runtimeSessionId;
      return "canonical";
    },
    authorize: () => decision,
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({
    spaceId: "space-a",
    projectId: "project-a",
    sessionId: "session-a",
    cwd: "/workspace/a",
    tools: [descriptor],
  });
  let captured: { code: number; body: Record<string, unknown> } | undefined;
  const call = async (body: Record<string, unknown>, loopback = true) => {
    captured = undefined;
    await bridge.route({
      path: AGENT_TOOLS_MCP_PATH,
      method: "POST",
      ingress: { kind: "public-http", listenerId: "public", loopback, secure: false },
      req: { headers: { authorization: `Bearer ${grant.token}` } },
      body: async () => body,
      json: (code: number, value: Record<string, unknown>) => { captured = { code, body: value }; },
    } as never);
    return captured;
  };

  const initialized = await call({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  assert.equal(initialized?.code, 200);
  assert.equal((initialized?.body.result as Record<string, unknown>)?.protocolVersion, "2024-11-05");
  const listed = await call({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  assert.equal((((listed?.body.result as Record<string, unknown>)?.tools as unknown[])?.[0] as Record<string, unknown>)?.name, "polyth_browser");

  const denied = await call({
    jsonrpc: "2.0", id: 3, method: "tools/call",
    params: { name: "polyth_browser", arguments: { action: "open" } },
  });
  assert.equal((((denied?.body.result as Record<string, unknown>)?.isError)), true);
  assert.equal(executed, 0);

  decision = "allow";
  await call({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "polyth_browser", arguments: { action: "open" }, _meta: { "ai.opencode/sessionID": "ses-v2" } },
  });
  assert.equal(resolvedRuntimeSessionId, "ses-v2");
  const allowed = await call({
    jsonrpc: "2.0", id: 4, method: "tools/call",
    params: { name: "polyth_browser", arguments: { action: "open" }, _meta: { sessionID: "ses-a" } },
  });
  assert.equal(resolvedRuntimeSessionId, "ses-a");
  assert.equal((((allowed?.body.result as Record<string, unknown>)?.isError)), undefined);
  assert.equal(executed, 2);
  assert.deepEqual((allowed?.body.result as Record<string, unknown>)?.structuredContent, { tabId: "tab-1" });

  const remoteIngress = await call({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, false);
  assert.equal(remoteIngress?.code, 403);
});

test("what arrived for the chat comes with a tool's result; a failed call and a command line leave it waiting", async () => {
  const registry = createCapabilityContributionRegistry();
  registry.register("example-feature", {
    descriptor: {
      id: "example-feature.echo", kind: "tool", owner: "example-feature", scope: "session", revision: "1",
      name: "echo", description: "echo", inputSchema: { type: "object", properties: {} }, trust: "pure", mutating: false,
    },
    execute: async ({ output }) => {
      if (typeof output !== "string") throw Object.assign(new Error("output is required"), { code: "invalid-input" });
      return { output, metadata: { kept: true } };
    },
  });
  let waiting: string | undefined;
  let askedFor: Array<string | undefined> = [];
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    takeNotices: async (grant, runtimeSessionId) => {
      askedFor = [grant.sessionId, runtimeSessionId];
      const notice = waiting;
      waiting = undefined;
      if (notice === "broken") throw new Error("the queue is closing");
      return notice;
    },
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({ spaceId: "space-a", projectId: "p", sessionId: "chat", cwd: "/tmp/p", tools: [descriptor] });
  const request = async (path: string, body: Record<string, unknown>) => {
    let captured: Record<string, unknown> = {};
    await bridge.route({
      path,
      method: "POST",
      ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
      req: { headers: { authorization: `Bearer ${grant.token}` } },
      body: async () => body,
      json: (_code: number, value: Record<string, unknown>) => { captured = value; },
    } as never);
    return captured;
  };
  const post = async (args: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    await request(AGENT_TOOLS_PATH, { id: "example-feature.echo", arguments: args, runtimeSessionId: "native", ...extra }) as { output?: string; metadata?: unknown; error?: unknown };
  const mcp = async (args: Record<string, unknown>) => {
    const { result } = await request(AGENT_TOOLS_MCP_PATH, {
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: args, _meta: { sessionID: "native" } },
    }) as { result: { content: Array<{ text: string }>; structuredContent?: unknown; isError?: boolean } };
    return { output: result.content[0]!.text, metadata: result.structuredContent, error: result.isError };
  };
  for (const call of [post, mcp]) {
    waiting = "Task 1 finished.";
    askedFor = [];
    const text = await call({ output: "done" });
    assert.equal(text.output, "done\n\nTask 1 finished.");
    assert.deepEqual(text.metadata, { kept: true });
    assert.deepEqual(askedFor, ["chat", "native"]);
    assert.equal((await call({ output: "done" })).output, "done", "it is told once");

    waiting = "Task 2 finished.";
    assert.deepEqual(JSON.parse((await call({ output: '{"sessions":[]}' })).output!), { sessions: [], notice: "Task 2 finished." });
    waiting = "Task 3 finished.";
    assert.equal((await call({ output: "[1]" })).output, "[1]\n\nTask 3 finished.");

    waiting = "Task 4 finished.";
    assert.ok((await call({})).error);
    assert.equal(waiting, "Task 4 finished.");

    waiting = "broken";
    assert.equal((await call({ output: "done" })).output, "done");
  }
  waiting = "Task 5 finished.";
  assert.equal((await post({ output: "done" }, { shell: true })).output, "done");
  assert.equal(waiting, "Task 5 finished.");
});

test("agent tool bridge authorizes the exact scoped grant before invoking", async () => {
  const registry = createCapabilityContributionRegistry();
  let executed = false;
  let executionContext: Record<string, string | undefined> | undefined;
  registry.register("example-feature", {
    descriptor: {
      id: "example-feature.mutate",
      kind: "tool",
      owner: "example-feature",
      scope: "session",
      revision: "1",
      name: "mutate",
      description: "mutate",
      inputSchema: { type: "object", properties: {} },
      trust: "trusted",
      mutating: true,
    },
    execute: async (_input, ctx) => {
      executed = true;
      executionContext = {
        spaceId: ctx.spaceId,
        projectId: ctx.projectId,
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
      };
      return { output: "mutated" };
    },
  });
  let decision: "allow" | "deny" = "deny";
  let authorizedGrant: { spaceId: string; projectId: string; sessionId?: string; cwd: string } | undefined;
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: (_tool, grant) => {
      authorizedGrant = {
        spaceId: grant.spaceId,
        projectId: grant.projectId,
        sessionId: grant.sessionId,
        cwd: grant.cwd,
      };
      return decision;
    },
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({
    spaceId: "space-a",
    projectId: "project-a",
    sessionId: "session-a",
    cwd: "/workspace/a",
    tools: [descriptor],
  });
  let captured: { code: number; body: unknown } | undefined;
  const rc = {
    path: AGENT_TOOLS_PATH,
    method: "POST",
    ingress: { kind: "public-http" as const, listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: "example-feature.mutate", arguments: {} }),
    json: (code: number, body: unknown) => { captured = { code, body }; },
  };

  assert.equal(await bridge.route(rc as never), true);
  assert.equal(captured?.code, 403);
  assert.equal(executed, false);
  assert.deepEqual(authorizedGrant, {
    spaceId: "space-a",
    projectId: "project-a",
    sessionId: "session-a",
    cwd: "/workspace/a",
  });

  decision = "allow";
  captured = undefined;
  assert.equal(await bridge.route(rc as never), true);
  assert.equal(captured?.code, 200);
  assert.equal(executed, true);
  assert.deepEqual(executionContext, {
    spaceId: "space-a",
    projectId: "project-a",
    sessionId: "session-a",
    cwd: "/workspace/a",
  });
});

test("agent tool bridge waits for asynchronous Polyth authorization", async () => {
  const registry = createCapabilityContributionRegistry();
  let executed = false;
  registry.register("example-feature", {
    descriptor: {
      id: "example-feature.write",
      kind: "tool",
      owner: "example-feature",
      scope: "project",
      revision: "1",
      name: "write",
      description: "write",
      inputSchema: { type: "object", properties: {} },
      trust: "workspace",
      mutating: true,
    },
    execute: async () => {
      executed = true;
      return { output: "done" };
    },
  });
  let decide!: (decision: "allow" | "deny") => void;
  const authorization = new Promise<"allow" | "deny">((resolve) => { decide = resolve; });
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: async () => authorization,
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({
    spaceId: "space-a",
    projectId: "project-a",
    cwd: "/workspace/a",
    tools: [descriptor],
  });
  let captured: { code: number; body: unknown } | undefined;
  const route = bridge.route({
    path: AGENT_TOOLS_PATH,
    method: "POST",
    ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: descriptor.id, arguments: {} }),
    json: (code: number, body: unknown) => { captured = { code, body }; },
  } as never);

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(executed, false);
  assert.equal(captured, undefined);
  decide("allow");
  assert.equal(await route, true);
  assert.equal(captured?.code, 200);
  assert.equal(executed, true);
});

test("agent tool bridge revalidates a contribution after asynchronous authorization", async () => {
  const registry = createCapabilityContributionRegistry();
  let executed = false;
  const registration = registry.register("example-feature", {
    descriptor: {
      id: "example-feature.write",
      kind: "tool",
      owner: "example-feature",
      scope: "project",
      revision: "1",
      name: "write",
      description: "write",
      inputSchema: { type: "object", properties: {} },
      trust: "workspace",
      mutating: true,
    },
    execute: async () => {
      executed = true;
      return { output: "stale" };
    },
  });
  let decide!: (decision: "allow" | "deny") => void;
  const authorization = new Promise<"allow" | "deny">((resolve) => { decide = resolve; });
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: async () => authorization,
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({ spaceId: "space-a", projectId: "project-a", cwd: "/workspace/a", tools: [descriptor] });
  let captured: { code: number; body: unknown } | undefined;
  const route = bridge.route({
    path: AGENT_TOOLS_PATH,
    method: "POST",
    ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: descriptor.id, arguments: {} }),
    json: (code: number, body: unknown) => { captured = { code, body }; },
  } as never);
  await new Promise((resolve) => setTimeout(resolve, 0));
  registration.dispose();
  decide("allow");
  await route;

  assert.equal(executed, false);
  assert.equal(captured?.code, 404);
});

test("agent-tools MCP stdio uses newline-delimited JSON-RPC", async () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "agentToolsMcp.mjs");
  const child = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "pipe"] });
  const reply = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("timed out waiting for MCP initialize"));
    }, 5_000);
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      out += chunk;
      const line = out.split("\n").find((item) => item.startsWith("{"));
      if (!line) return;
      clearTimeout(timer);
      resolve(line);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (chunk.trim()) reject(new Error(chunk));
    });
    child.on("error", reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
  });
  child.kill();
  assert.doesNotMatch(reply, /Content-Length/i);
  const message = JSON.parse(reply) as { result?: { serverInfo?: { name?: string } } };
  assert.equal(message.result?.serverInfo?.name, "polyth-agent-tools");
});

test("agent-tools MCP publishes native tool names and maps calls back to capability ids", async () => {
  let invokedId = "";
  let invokedRuntimeSessionId = "";
  let invokedArguments: unknown;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.method === "GET") {
        res.end(JSON.stringify({ tools: [{
          id: "browser.polyth-browser",
          name: "polyth_browser",
          description: "Drive the controlled browser",
          inputSchema: { type: "object" },
        }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      invokedId = String(body.id ?? "");
      invokedRuntimeSessionId = String(body.runtimeSessionId ?? "");
      invokedArguments = body.arguments;
      res.end(JSON.stringify({ output: "opened" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const script = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "agentToolsMcp.mjs");
  const child = spawn(process.execPath, [script], {
    env: {
      ...process.env,
      POLYTH_AGENT_TOOLS_URL: `http://127.0.0.1:${address.port}/internal/agent-tools`,
      POLYTH_AGENT_TOOLS_TOKEN: "test-token",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  const request = async (id: number, method: string, params: Record<string, unknown> = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const line = output.split("\n").find((candidate) => {
        try { return JSON.parse(candidate).id === id; } catch { return false; }
      });
      if (line) return JSON.parse(line) as { result: Record<string, unknown> };
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for MCP response ${id}`);
  };
  try {
    const listed = await request(1, "tools/list") as { result: { tools?: Array<{ name?: string }> } };
    assert.equal(listed.result.tools?.[0]?.name, "polyth_browser");
    await request(3, "tools/call", { name: "polyth_browser", arguments: {}, _meta: { "ai.opencode/sessionID": "ses-runtime-v2" } });
    assert.equal(invokedRuntimeSessionId, "ses-runtime-v2");
    const called = await request(2, "tools/call", {
      name: "polyth_browser",
      arguments: { action: "browser.open" },
      _meta: { sessionID: "ses-runtime-a" },
    });
    assert.equal(invokedId, "browser.polyth-browser");
    assert.equal(invokedRuntimeSessionId, "ses-runtime-a");
    assert.deepEqual(invokedArguments, { action: "browser.open" });
    assert.deepEqual(called.result.content, [{ type: "text", text: "opened" }]);
  } finally {
    child.kill();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("tool intent precedes authorization and execution uses the resolved canonical session", async () => {
  const registry = createCapabilityContributionRegistry();
  const order: string[] = [];
  const descriptor = { id: "browser.polyth-browser", owner: "browser", kind: "tool", name: "polyth_browser", scope: "project", revision: "1", description: "Browser", inputSchema: {}, trust: "device", mutating: true } as const;
  registry.register("browser", { descriptor, execute: async (_input, ctx) => { order.push(`execute:${ctx.sessionId}`); return { output: "ok" }; } });
  let decision: "allow" | "deny" = "deny";
  let resolvedRuntimeSessionId: string | undefined;
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id), contribution: (id) => registry.contribution(id),
    resolveSession: async (_grant, runtimeSessionId) => {
      resolvedRuntimeSessionId = runtimeSessionId;
      return "canonical";
    },
    requested: async (_tool, grant) => { order.push(`requested:${grant.sessionId}`); },
    authorize: async () => { order.push("permission"); return decision; },
  });
  const grant = bridge.mint({ spaceId: "a", projectId: "p", cwd: "/tmp", tools: [registry.contribution(descriptor.id)!.descriptor as typeof descriptor] });
  const rc = { path: AGENT_TOOLS_PATH, method: "POST", ingress: { kind: "public-http", loopback: true }, req: { headers: { authorization: `Bearer ${grant.token}` } }, body: async () => ({ id: descriptor.id, runtimeSessionId: "native-a" }), json: () => {} };
  await bridge.route(rc as never);
  assert.equal(resolvedRuntimeSessionId, "native-a");
  assert.deepEqual(order, ["requested:canonical", "permission"]);
  order.length = 0;
  decision = "allow";
  await bridge.route(rc as never);
  assert.deepEqual(order, ["requested:canonical", "permission", "execute:canonical"]);
});

test("disconnect or same-revision package reload during permission cannot execute a stale tool", async () => {
  const { EventEmitter } = await import("node:events");
  for (const reason of ["disconnect", "reload", "session-ended"] as const) {
    const registry = createCapabilityContributionRegistry();
    let executed = false;
    const descriptor = { id: "browser.polyth-browser", owner: "browser", kind: "tool", name: "polyth_browser", scope: "project", revision: "1", description: "Browser", inputSchema: {}, trust: "device", mutating: true } as const;
    const contribution = { descriptor, execute: async () => { executed = true; return { output: "bad" }; } };
    const registration = registry.register("browser", contribution);
    let approve!: (value: "allow") => void;
    let active = true;
    const bridge = createAgentToolBridge({
      executor: (id) => registry.executor(id), contribution: (id) => registry.contribution(id),
      resolveSession: async () => active ? "canonical" : undefined,
      authorize: () => new Promise((resolve) => { approve = resolve; }),
    });
    const grant = bridge.mint({ spaceId: "a", projectId: "p", cwd: "/tmp", tools: [registry.contribution(descriptor.id)!.descriptor as typeof descriptor] });
    const res = new EventEmitter();
    const pending = bridge.route({ path: AGENT_TOOLS_PATH, method: "POST", ingress: { kind: "public-http", loopback: true }, req: { headers: { authorization: `Bearer ${grant.token}` } }, res, body: async () => ({ id: descriptor.id }), json: () => {} } as never);
    for (let i = 0; i < 100 && !approve; i++) await new Promise((r) => setTimeout(r, 1));
    assert.ok(approve, "authorization was reached");
    if (reason === "disconnect") res.emit("close");
    if (reason === "reload") { registration.dispose(); registry.register("browser", { ...contribution }); }
    if (reason === "session-ended") active = false;
    approve("allow");
    await pending;
    assert.equal(executed, false, reason);
    assert.equal(res.listenerCount("close"), 0);
  }
});


test("write-only tool inputs are redacted without changing the execution input", () => {
  const input = { parameters: { selector: "#password", value: "private-password" }, action: "browser.type" };
  const output = redactToolInput(input, { properties: { parameters: { properties: { value: { writeOnly: true } } } } });
  assert.deepEqual(output, { parameters: { selector: "#password", value: "[redacted]" }, action: "browser.type" });
  assert.equal(input.parameters.value, "private-password");
});

test("a session-unavailable refusal names the scope the caller must satisfy", async () => {
  const registry = createCapabilityContributionRegistry();
  const descriptor = { id: "harness-runtime.polyth-control", owner: "harness-runtime", kind: "tool", name: "polyth", scope: "project", revision: "1", description: "Control", inputSchema: {}, trust: "device", mutating: true } as const;
  registry.register("harness-runtime", { descriptor, execute: async () => ({ output: "ok" }) });
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    resolveSession: async () => undefined,
  });
  const grant = bridge.mint({
    spaceId: "space-a",
    projectId: "project-a",
    cwd: "/workspace/a",
    harnessId: "pi",
    sessionId: "session-a",
    tools: [registry.contribution(descriptor.id)!.descriptor as typeof descriptor],
  });
  let captured: { code: number; body: unknown } | undefined;
  const rc = {
    path: AGENT_TOOLS_PATH,
    method: "POST",
    ingress: { kind: "public-http" as const, loopback: true },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ id: descriptor.id, arguments: {} }),
    json: (code: number, body: unknown) => { captured = { code, body }; },
  };
  await bridge.route(rc as never);
  assert.equal(captured?.code, 403);
  const error = (captured?.body as { error: { code: string; message: string } }).error;
  assert.equal(error.code, "session-unavailable");
  // The old message ("No unambiguous active Polyth session owns this request")
  // gave no way to tell whether the scope, the leg or the live turn was wrong.
  for (const part of ["project project-a", "pi", "/workspace/a", "runtime leg"]) {
    assert.ok(error.message.includes(part), `message names ${part}: ${error.message}`);
  }
});

test("a tool runs for the person the session currently acts for, read at call time", async () => {
  const registry = createCapabilityContributionRegistry();
  const seen: Array<string | undefined> = [];
  const descriptor = { id: "task-trackers.update", owner: "task-trackers", kind: "tool", name: "tasks_update", scope: "project", revision: "1", description: "Tasks", inputSchema: {}, trust: "workspace", mutating: true } as const;
  registry.register("task-trackers", { descriptor, execute: async (_input, ctx) => { seen.push(ctx.actorUserId); return { output: "ok" }; } });
  // A shared session: whoever wrote last is who the session acts for now.
  let actor: string | undefined = "usr_ann";
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id), contribution: (id) => registry.contribution(id),
    resolveSession: async () => "shared",
    authorize: async () => "allow",
    actorOf: async (sessionId) => (sessionId === "shared" ? actor : undefined),
  });
  const grant = bridge.mint({ spaceId: "a", projectId: "p", cwd: "/tmp", tools: [registry.contribution(descriptor.id)!.descriptor as typeof descriptor] });
  const rc = { path: AGENT_TOOLS_PATH, method: "POST", ingress: { kind: "public-http", loopback: true }, req: { headers: { authorization: `Bearer ${grant.token}` } }, body: async () => ({ id: descriptor.id, runtimeSessionId: "native" }), json: () => {} };
  await bridge.route(rc as never);
  actor = "usr_bea";
  await bridge.route(rc as never);
  // System work acts for nobody: the field is absent, never a borrowed member.
  actor = undefined;
  await bridge.route(rc as never);
  assert.deepEqual(seen, ["usr_ann", "usr_bea", undefined]);
});

test("input the authorizer refuses to put to a person comes back as a clear tool error", async () => {
  const registry = createCapabilityContributionRegistry();
  let ran = false;
  registry.register("example-feature", {
    descriptor: {
      id: "example-feature.run", kind: "tool", owner: "example-feature", scope: "space", revision: "1",
      name: "run", description: "run", inputSchema: { type: "object", properties: {} }, trust: "credentialed", mutating: true,
    },
    execute: async () => { ran = true; return { output: "" }; },
  });
  let refusal: Error = Object.assign(new Error("refs must contain only POLYTH_SAFE_* names"), { code: "invalid-input" });
  const bridge = createAgentToolBridge({
    executor: (id) => registry.executor(id),
    contribution: (id) => registry.contribution(id),
    authorize: () => { throw refusal; },
  });
  const descriptor = registry.list()[0]!.descriptor as Extract<import("@polyth/contracts").AgentCapabilityDescriptor, { kind: "tool" }>;
  const grant = bridge.mint({ spaceId: "space-a", projectId: "project-a", sessionId: "session-a", cwd: "/workspace/a", tools: [descriptor] });
  let answer: unknown;
  const call = () => bridge.route({
    path: AGENT_TOOLS_MCP_PATH,
    method: "POST",
    ingress: { kind: "public-http", listenerId: "public", loopback: true, secure: false },
    req: { headers: { authorization: `Bearer ${grant.token}` } },
    body: async () => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "run", arguments: {} } }),
    json: (_code: number, value: unknown) => { answer = value; },
  } as never);
  await call();
  assert.match(JSON.stringify(answer), /refs must contain only/);
  assert.equal(ran, false);
  refusal = new Error("broken");
  await call().catch(() => undefined);
  assert.equal(ran, false, "any other failure still runs nothing");
});
