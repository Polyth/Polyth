import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentCapabilityDescriptor } from "@polyth/contracts";
import { agentToolsShellLaunchers, AGENT_TOOLS_PATH, AGENT_TOOLS_SHELL_COMMAND, createAgentToolBridge } from "../src/agentTools.ts";
import { moreToolsDescriptor } from "../src/contextSources.ts";

const run = promisify(execFile);

/** A stand-in for the bridge's REST route: one tool, bearer-checked. */
async function toolServer(expectedToken: () => string) {
  const calls: Array<{ id: unknown; arguments: unknown; shell: unknown }> = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== `Bearer ${expectedToken()}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: { code: "unauthorized", message: "invalid tool token" } }));
        return;
      }
      if (req.method === "GET") {
        res.end(JSON.stringify({ tools: [{
          id: "harness-runtime.polyth-control",
          name: "polyth",
          description: "Control canonical Polyth sessions.\nSecond line.",
          inputSchema: { type: "object", properties: { action: { type: "string" } } },
        }] }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: unknown; arguments: { action?: string }; shell?: unknown };
      calls.push({ id: body.id, arguments: body.arguments, shell: body.shell });
      if (body.arguments.action === "fail") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: { code: "invalid-input", message: "unknown action" } }));
        return;
      }
      res.end(JSON.stringify({ output: `messages of ${JSON.stringify(body.arguments)}` }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { url: `http://127.0.0.1:${address.port}/internal/agent-tools`, calls, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const cli = (env: NodeJS.ProcessEnv, args: string[]) => {
  const script = join(import.meta.dirname, "..", "src", "agentToolsMcp.mjs");
  return run(process.execPath, [script, "--cli", ...args], { env: { ...process.env, ...env } })
    .then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }))
    .catch((error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? -1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" }));
};

test("polyth-tools lists, describes and calls tools under the grant file's token, and follows a rewritten grant", async () => {
  let token = "first-token";
  const server = await toolServer(() => token);
  const dir = mkdtempSync(join(tmpdir(), "polyth-tools-"));
  try {
    const grant = join(dir, "grant.json");
    writeFileSync(grant, JSON.stringify({ url: server.url, token }));
    const env = { POLYTH_TOOLS_GRANT_FILE: grant };

    const list = await cli(env, ["list"]);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stdout, "polyth\tControl canonical Polyth sessions.\n");

    const described = await cli(env, ["describe", "polyth"]);
    assert.equal(described.code, 0);
    assert.match(described.stdout, /Second line\.[\s\S]*"action"/);

    const called = await cli(env, ["call", "polyth", '{"action":"session.messages","parameters":{"sessionId":"s2"}}']);
    assert.equal(called.code, 0, called.stderr);
    assert.match(called.stdout, /messages of \{"action":"session.messages"/);
    // The capability id, not the display name, goes to the bridge.
    assert.equal(server.calls[0]!.id, "harness-runtime.polyth-control");
    assert.equal(server.calls[0]!.shell, true, "its output is a command's, with nothing added");

    const failed = await cli(env, ["call", "polyth", '{"action":"fail"}']);
    assert.equal(failed.code, 1);
    assert.equal(failed.stderr, "unknown action\n");

    assert.equal((await cli(env, ["call", "polyth", "[1]"])).code, 2);
    assert.equal((await cli(env, ["call", "nope"])).code, 2);

    // A re-minted grant is read again on the next call.
    token = "second-token";
    assert.equal((await cli(env, ["list"])).code, 1);
    writeFileSync(grant, JSON.stringify({ url: server.url, token }));
    assert.equal((await cli(env, ["list"])).code, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await server.close();
  }
});

test("polyth-tools lists and runs the tools a Space keeps out of the model's list, each authorized as itself", async () => {
  type Tool = Extract<AgentCapabilityDescriptor, { kind: "tool" }>;
  const tool = (name: string, description: string): Tool => ({
    id: `example.${name}`, kind: "tool", owner: "example", scope: "deployment", revision: "1", name, description,
    inputSchema: { type: "object", properties: { page: { type: "string" } } }, trust: "write", mutating: true,
  });
  const listed = tool("notes", "Read notes.");
  const hidden = [tool("viewer", "See a page: a site or a file. Second sentence."), tool("locked", "Refused here.")];
  const ran: unknown[] = [];
  const asked: string[] = [];
  const registered = new Map([listed, ...hidden].map((descriptor) => [descriptor.id, {
    descriptor,
    execute: async (input: unknown) => { ran.push({ id: descriptor.id, input }); return { output: `${descriptor.id} ran` }; },
  }]));
  const bridge = createAgentToolBridge({
    executor: () => undefined,
    contribution: (id) => registered.get(id),
    resolveSession: async () => "s1",
    authorize: (descriptor) => { asked.push(descriptor.id); return descriptor.name === "locked" ? "deny" : "allow"; },
  });
  const { token } = bridge.mint({ spaceId: "space", projectId: "p1", cwd: "/tmp", tools: [listed, moreToolsDescriptor(hidden)], lazyTools: hidden });
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    await bridge.route({
      path: req.url, method: req.method, req, res, ingress: { kind: "public-http", loopback: true },
      body: async () => JSON.parse(Buffer.concat(chunks).toString("utf8")),
      json: (code: number, value: unknown) => { res.statusCode = code; res.end(JSON.stringify(value)); },
    } as unknown as Parameters<typeof bridge.route>[0]);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(join(tmpdir(), "polyth-tools-more-"));
  try {
    const grant = join(dir, "grant.json");
    const { port } = server.address() as { port: number };
    writeFileSync(grant, JSON.stringify({ url: `http://127.0.0.1:${port}${AGENT_TOOLS_PATH}`, token }));
    const env = { POLYTH_TOOLS_GRANT_FILE: grant };

    const list = await cli(env, ["list"]);
    assert.equal(list.stdout, "notes\tRead notes.\nviewer\tSee a page: a site or a file.\nlocked\tRefused here.\n", list.stderr);

    const described = await cli(env, ["describe", "viewer"]);
    assert.match(described.stdout, /^viewer\n\nSee a page[\s\S]*Input schema:[\s\S]*"page"/, described.stderr);
    assert.deepEqual([ran, asked], [[], []], "describing a tool runs nothing");

    const called = await cli(env, ["call", "viewer", '{"page":"a.html"}']);
    assert.deepEqual([called.code, called.stdout], [0, "example.viewer ran\n"], called.stderr);
    assert.deepEqual(ran, [{ id: "example.viewer", input: { page: "a.html" } }]);
    assert.deepEqual(asked, ["example.viewer"]);

    assert.equal((await cli(env, ["call", "locked"])).code, 1, "the shell is no way around a refusal");
    assert.equal(ran.length, 1);
    const unknown = await cli(env, ["call", "nope"]);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /no tool "nope" here/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("polyth-tools without a grant says so instead of guessing", async () => {
  const missing = await cli({ POLYTH_TOOLS_GRANT_FILE: join(tmpdir(), "polyth-no-such-grant.json") }, ["list"]);
  assert.equal(missing.code, 3);
  assert.match(missing.stderr, /not available in this shell/);
  const help = await cli({}, ["help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /polyth-tools call <tool>/);
});

test("the POSIX launcher runs the bridge in CLI mode with this Node", { skip: process.platform === "win32" }, async () => {
  const launchers = agentToolsShellLaunchers();
  assert.deepEqual(launchers.map((item) => item.name), [AGENT_TOOLS_SHELL_COMMAND, `${AGENT_TOOLS_SHELL_COMMAND}.cmd`]);
  assert.match(launchers[1]!.content, /--cli %\*\r\n$/);
  const dir = mkdtempSync(join(tmpdir(), "polyth-tools-bin-"));
  try {
    const file = join(dir, launchers[0]!.name);
    writeFileSync(file, launchers[0]!.content);
    chmodSync(file, launchers[0]!.mode);
    assert.equal(statSync(file).mode & 0o777, 0o755);
    const { stdout } = await run(AGENT_TOOLS_SHELL_COMMAND, ["help"], { env: { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` } });
    assert.match(stdout, /^polyth-tools — /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
