import assert from "node:assert/strict";
import test from "node:test";
import type { McpTransport } from "@polyth/contracts";
import type { McpFailureReason } from "@polyth/contracts/capability-installations";
import {
  describeNativeProvision,
  filterTools,
  formatCheckedAt,
  formatCommandLine,
  nativeMcpStatuses,
  parseCommandLine,
  parseMcpServersJson,
  pastedKind,
  RESERVED_MCP_NAME,
  sanitizeImportPreview,
  serverState,
  suggestMcpName,
  toImportRequestBody,
  toolParameters,
  validateImportBatch,
  validateMcpName,
} from "../widgets/mcpHelpers.ts";

test("a command line keeps quoted words together and is no shell", () => {
  const typed = parseCommandLine('npx -y "@scope/server files" --root \'/data/My files\' plain\\ word');
  assert.deepEqual(typed, { words: ["npx", "-y", "@scope/server files", "--root", "/data/My files", "plain word"] });
  // Copied from a page that breaks the line.
  assert.deepEqual(parseCommandLine("docker run \\\n  -i --rm image").words, ["docker", "run", "-i", "--rm", "image"]);
  for (const line of ["npx server | tee log", "npx a && npx b", "npx a > out"]) {
    assert.match(parseCommandLine(line).error ?? "", /without pipes/, line);
  }
  assert.match(parseCommandLine('npx "open').error ?? "", /quote/);
  assert.match(parseCommandLine(`npx ${"a ".repeat(300)}`).error ?? "", /too many/);
});

test("a stored command comes back from its own line as it was", () => {
  for (const words of [
    ["node", ""], ["node", 'say "hi"', "back\\slash"], ["C:\\Program Files\\node.exe", "a'b"],
    ["sh", "-c", "a && b | c"], ["x", "|"], ["node", "two\nlines"],
  ]) assert.deepEqual(parseCommandLine(formatCommandLine(words)), { words });
});

test("pasted text says which way to connect it means", () => {
  assert.equal(pastedKind(" https://mcp.linear.app/mcp \n"), "http");
  assert.equal(pastedKind("npx -y @playwright/mcp"), "stdio");
  assert.equal(pastedKind('{"mcpServers":{}}'), "import");
  assert.equal(pastedKind("linear"), undefined);
});

test("a name is suggested from the service or the program, never a taken one", () => {
  const url = (value: string) => suggestMcpName({ url: value });
  const command = (line: string) => suggestMcpName({ words: parseCommandLine(line).words });
  assert.equal(url("https://mcp.linear.app/mcp"), "linear");
  assert.equal(url("https://docs.example.co.uk/mcp"), "example");
  assert.equal(url("http://localhost:3000/mcp"), "local");
  assert.equal(url("https:/"), "");
  assert.equal(command("npx -y @playwright/mcp@latest"), "playwright");
  assert.equal(command("npx -y @modelcontextprotocol/server-filesystem /data"), "filesystem");
  assert.equal(command("python3 -m mempalace.mcp_server"), "mempalace");
  assert.equal(command("docker run -i --rm mcp/github:latest"), "github");
  assert.equal(command("node /srv/my-tool/dist/index.js"), "my-tool");
  assert.equal(suggestMcpName({ url: "https://mcp.linear.app/mcp" }, new Set(["linear", "linear-2"])), "linear-3");
  assert.equal(validateMcpName(command("npx -y @playwright/mcp@latest")), undefined);
});

test("reserved polyth-agent-tools names are rejected", () => {
  assert.match(validateMcpName(RESERVED_MCP_NAME) ?? "", /reserved/);
  assert.equal(validateMcpName("docs-server"), undefined);
});

test("parses mcpServers, Codex mcp_servers, and OpenCode mcp maps", () => {
  const claude = parseMcpServersJson(JSON.stringify({
    mcpServers: {
      airtable: { command: "npx", args: ["-y", "pkg"], env: { AIRTABLE_API_KEY: "pat-secret" } },
    },
  }));
  assert.deepEqual(claude.errors, []);
  assert.equal(claude.entries[0]?.name, "airtable");
  assert.deepEqual(claude.entries[0]?.secrets, { AIRTABLE_API_KEY: "pat-secret" });

  const codex = parseMcpServersJson(JSON.stringify({
    mcp_servers: {
      docs: { url: "https://mcp.example.com/mcp", http_headers: { Authorization: "Bearer x" } },
    },
  }));
  assert.deepEqual(codex.errors, []);
  assert.equal(codex.entries[0]?.transport.kind, "http");
  assert.deepEqual(codex.entries[0]?.secrets, { Authorization: "Bearer x" });

  const opencode = parseMcpServersJson(JSON.stringify({
    mcp: {
      "local-x": { type: "local", command: ["bun", "run", "tool with spaces"], environment: { K: "v" }, enabled: false },
    },
  }));
  assert.deepEqual(opencode.errors, []);
  assert.deepEqual(opencode.entries[0]?.transport, {
    kind: "stdio",
    command: "bun",
    args: ["run", "tool with spaces"],
    envKeys: ["K"],
  });
  assert.equal(opencode.entries[0]?.enabled, false);
  const v2 = parseMcpServersJson(JSON.stringify({ mcp: { servers: { docs: { type: "local", command: ["node", "server.mjs"], disabled: true } }, codemode: {} } }));
  assert.deepEqual(v2.errors, []);
  assert.equal(v2.entries[0]?.enabled, false);
});

test("import preview never includes secret values", () => {
  const parsed = parseMcpServersJson(JSON.stringify({
    mcpServers: {
      airtable: { command: "npx", args: ["srv"], env: { AIRTABLE_API_KEY: "pat-secret" } },
    },
  }));
  const preview = sanitizeImportPreview(parsed.entries[0]!, new Set());
  const serialized = JSON.stringify(preview);
  assert.equal(serialized.includes("pat-secret"), false);
  assert.deepEqual(preview.secretKeys, ["AIRTABLE_API_KEY"]);
  assert.equal("secrets" in preview, false);
});

test("import rejects malformed fields without silently dropping entries or echoing pasted values", () => {
  for (const raw of [{ command: "node", args: [42] }, { command: ["node", 42] }, { command: "node", env: { SECRET: 42 } }, { url: "https://x.test", headers: [] }, { command: "node", enabled: "false" }]) {
    const result = parseMcpServersJson(JSON.stringify({ mcpServers: { invalid: raw } }));
    assert.equal(result.entries.length, 0);
    assert.equal(result.errors.length, 1);
  }
  assert.doesNotMatch(JSON.stringify(parseMcpServersJson('{"SECRET":"synthetic-secret" bad}')), /synthetic-secret/);
});

test("import validation flags duplicates, reserved names, and malformed JSON", () => {
  assert.match(parseMcpServersJson("{oops").errors[0] ?? "", /not valid JSON/);
  const reserved = parseMcpServersJson(JSON.stringify({
    mcpServers: { [RESERVED_MCP_NAME]: { command: "node" } },
  }));
  assert.equal(reserved.entries.length, 0);
  assert.match(reserved.errors[0] ?? "", /reserved/);
  const batch = validateImportBatch(
    [{ name: "docs", transport: { kind: "http", url: "https://x.test/mcp", headersSecretRefs: [] }, enabled: true }],
    new Set(["docs"]),
  );
  assert.match(batch[0] ?? "", /already a server named “docs”/);
});

test("import request body keeps secrets for the protected form POST only", () => {
  const body = toImportRequestBody([{
    name: "docs",
    transport: { kind: "http", url: "https://x.test/mcp", headersSecretRefs: ["Authorization"] },
    secrets: { Authorization: "Bearer hidden" },
    enabled: false,
  }]);
  assert.equal(body.servers[0]?.enabled, false);
  assert.equal(body.servers[0]?.secrets?.Authorization, "Bearer hidden");
});

const http = { kind: "http" as const, url: "https://mcp.example.com/mcp", headersSecretRefs: [] };
const program = { kind: "stdio" as const, command: "npx", args: ["server"], envKeys: [] };
const failed = (reason?: McpFailureReason, message = "raw words") =>
  ({ ok: false, message, checkedAt: 1, tools: [], ...(reason ? { reason } : {}) });

test("a server is never called working without a check that worked", () => {
  const unchecked = serverState({ enabled: true, status: "starting", transport: http });
  assert.deepEqual([unchecked.label, unchecked.tone, unchecked.need], ["Not checked yet", "quiet", "check"]);
  // A status without a check behind it proves nothing either.
  assert.equal(serverState({ enabled: true, status: "connected", transport: http }).label, "Not checked yet");
  const ok = { ok: true, message: "ok", checkedAt: 1, tools: [{ name: "search", inputSchema: {} }] };
  assert.deepEqual(serverState({ enabled: true, status: "connected", transport: http, inspection: ok }), { tone: "ok", label: "Tools: 1" });
  assert.equal(serverState({ enabled: false, status: "disabled", transport: http, inspection: ok }).label, "Off");
  assert.equal(serverState({ enabled: true, status: "connected", transport: http, inspection: ok }, true).label, "Checking…");
});

test("every failure names its cause and at most one step that helps", () => {
  const state = (reason: McpFailureReason | undefined, transport: McpTransport = http) =>
    serverState({ enabled: true, status: "error", transport, inspection: failed(reason) });
  assert.deepEqual([state("sign-in").tone, state("sign-in").need], ["ask", "sign-in"]);
  assert.match(state("sign-in").help ?? "", /mcp\.example\.com works only with an account/);
  assert.deepEqual([state("key").tone, state("key").need], ["ask", "key"]);
  for (const reason of ["timeout", "unreachable", "address", "command", "stopped", "server"] as const) {
    assert.deepEqual([state(reason).tone, state(reason).need], ["fault", "check"], reason);
    assert.doesNotMatch(`${state(reason).label} ${state(reason).help}`, /harnessruntime|\{/, `${reason} has its words`);
  }
  assert.match(state("command", program).help ?? "", /“npx”/);
  // The same failure means another thing for a program than for an address.
  assert.notEqual(state("timeout", program).help, state("timeout").help);
  assert.notEqual(state("address", program).help, state("address").help);
  // Nothing a person could press helps from here.
  assert.equal(state("remote").need, undefined);
  // An older record without a cause keeps the words it has.
  assert.deepEqual([state(undefined).label, state(undefined).help], ["The check failed", "raw words"]);
});

test("a sign-in that ended or needs more asks for a new one", () => {
  const ok = { ok: true, message: "ok", checkedAt: 1, tools: [] };
  const signed = (state: "active" | "renew" | "wider", inspection = ok) =>
    serverState({ enabled: true, status: "connected", transport: http, inspection, signIn: { state, signedInAt: 1 } });
  assert.equal(signed("active").tone, "ok");
  assert.deepEqual([signed("renew").label, signed("renew").need], ["The sign-in has ended", "sign-in"]);
  assert.deepEqual([signed("wider").label, signed("wider").need], ["Some tools need wider access", "sign-in"]);
});

test("a tool's inputs are read from its schema, and an odd schema breaks nothing", () => {
  assert.deepEqual(toolParameters({
    type: "object",
    required: ["query"],
    properties: {
      query: { type: "string", description: "Words" }, state: { type: "string", enum: ["open", "closed"] },
      reason: { type: ["string", "null"] }, anything: true,
    },
  }), [
    { name: "query", type: "string", required: true, description: "Words" },
    { name: "state", type: "open | closed", required: false },
    { name: "reason", type: "string | null", required: false },
    { name: "anything", type: "", required: false },
  ]);
  for (const schema of [undefined, null, "text", {}, { properties: [] }, { properties: { a: null }, required: "a" }]) {
    assert.ok(Array.isArray(toolParameters(schema)));
  }
});

test("a check from today shows its hour, an older one its day", () => {
  const now = new Date(2026, 4, 12, 15, 30).getTime();
  assert.equal(formatCheckedAt(0), undefined);
  assert.doesNotMatch(formatCheckedAt(now - 60_000, now) ?? "", /2026/);
  assert.match(formatCheckedAt(now - 3 * 86_400_000, now) ?? "", /2026/);
});

test("tool search matches name and description", () => {
  const tools = [
    { name: "search", description: "Find files", inputSchema: {} },
    { name: "write", inputSchema: {} },
  ];
  assert.equal(filterTools(tools, "find").length, 1);
  assert.equal(filterTools(tools, "WRITE")[0]?.name, "write");
});

test("native provision copy never claims invocation is proven", () => {
  assert.match(describeNativeProvision("applied"), /not proven/);
  assert.match(describeNativeProvision("unverifiable"), /not proven/);
  const rows = nativeMcpStatuses([{
    harnessId: "codex",
    desiredRevision: "1",
    records: [{
      capabilityId: "mcp.docs",
      kind: "mcp-server",
      owner: "polyth",
      desiredRevision: "1",
      mode: "mcp",
      status: "applied",
      evidence: { stage: "invocable", source: "native" },
    }],
  }]);
  assert.match(rows[0]?.label ?? "", /not proven/);
  assert.equal(JSON.stringify(rows).includes("invocable"), false);
});
