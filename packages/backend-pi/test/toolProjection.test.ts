import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  HarnessCapabilityApplicationReceipt,
  HarnessContext,
  HarnessProvisioningPlan,
  SpaceContext,
} from "@polyth/contracts";
import { setCapabilityReceiptSink } from "@polyth/harness-runtime";
import { createPiCapabilitySync } from "../src/capabilitySync.ts";
import { PI_BOOTSTRAP_SOURCE } from "../src/bootstrapSource.ts";
import { createPiProvisioner, piOverlays, promptSnippet } from "../src/provisioner.ts";
import type { PiRpc, PiRpcEvent } from "../src/rpc.ts";
import { PI_WORKER_SOURCE } from "../src/workerSource.ts";

const temporaryDirectory = (): string => mkdtempSync(join(tmpdir(), "polyth-pi-tools-"));

const contextAt = (storageDir: string): HarnessContext => {
  mkdirSync(storageDir, { recursive: true });
  const space: SpaceContext = {
    spaceId: "space",
    spaceSlug: "space",
    userId: "user",
    role: "owner",
    deployment: "local-trusted",
    storageDir,
  };
  return {
    spaceId: "space",
    projectId: "project",
    sessionId: "session",
    cwd: temporaryDirectory(),
    space,
  };
};

const promptPlan = (desiredRevision: string, harnessText: string): HarnessProvisioningPlan => ({
  harnessId: "pi",
  desiredRevision,
  items: [
    {
      capability: {
        id: "polyth.behavior",
        kind: "instruction",
        owner: "polyth",
        scope: "deployment",
        revision: `global-${desiredRevision}`,
        text: "Global behavior.",
      },
      mode: "prompt",
      mutability: "immediate",
    },
    {
      capability: {
        id: "harness-runtime.system-prompt.pi",
        kind: "instruction",
        owner: "harness-runtime",
        scope: "space",
        revision: `pi-${desiredRevision}`,
        spaceId: "space",
        text: harnessText,
      },
      mode: "prompt",
      mutability: "immediate",
    },
  ],
});

const plan: HarnessProvisioningPlan = {
  harnessId: "pi",
  desiredRevision: "pi-tools-r1",
  items: [
    {
      capability: {
        id: "browser.polyth-browser",
        kind: "tool",
        owner: "browser",
        scope: "session",
        revision: "browser-r1",
        name: "polyth_browser",
        description: "Control the Polyth browser",
        inputSchema: {
          type: "object",
          properties: { action: { type: "string" } },
          required: ["action"],
        },
        trust: "workspace",
        mutating: true,
      },
      mode: "mcp",
      mutability: "session-create",
    },
    {
      capability: {
        id: "polyth.agent-tools",
        kind: "mcp-server",
        owner: "polyth",
        scope: "session",
        revision: "bridge-r1",
        name: "polyth-agent-tools",
        enabled: true,
        transport: { kind: "stdio", command: "node", args: [], envKeys: [] },
      },
      mode: "unsupported",
      mutability: "immutable",
    },
  ],
};

test("Pi stages browser and other package tools as a private extension without writing its scoped token", async () => {
  const storage = temporaryDirectory();
  const context = contextAt(storage);
  const provisioner = createPiProvisioner();
  const support = await provisioner.support(context);
  assert.deepEqual(support.kinds.tool?.modes, ["mcp"]);
  assert.equal(support.kinds.tool?.configScope, "session");
  assert.deepEqual(support.kinds.instruction, {
    modes: ["prompt"],
    mutability: "immediate",
    remote: false,
    configScope: "session",
  });
  assert.deepEqual(support.kinds.context, {
    modes: ["prompt"],
    mutability: "immediate",
    remote: false,
    configScope: "session",
  });
  assert.deepEqual(support.kinds.skill, {
    modes: ["prompt"],
    mutability: "immediate",
    remote: false,
    configScope: "session",
  });

  const result = await provisioner.apply(context, plan, {
    mcpSecrets(id): Record<string, string> {
      return id === "polyth.agent-tools" ? {
          POLYTH_AGENT_TOOLS_URL: "http://127.0.0.1:7777/internal/agent-tools",
          POLYTH_AGENT_TOOLS_TOKEN: "opaque-pi-token",
        }
        : {};
    },
  });
  assert.equal(result.records.find((row) => row.capabilityId === "browser.polyth-browser")?.status, "pending");
  assert.equal(result.records.some((row) => row.capabilityId === "polyth.agent-tools"), false);

  const overlay = piOverlays.peek(context, "pi")?.value;
  assert.ok(overlay);
  assert.ok(overlay.extensionFile);
  assert.ok(overlay.toolBridge);
  assert.deepEqual(overlay.toolCapabilityIds, ["browser.polyth-browser"]);
  assert.equal(overlay.toolNames.polyth_browser, "browser.polyth-browser");
  assert.equal(overlay.toolBridge.token, "opaque-pi-token");
  const extension = readFileSync(overlay.extensionFile, "utf8");
  assert.match(extension, /pi\.registerTool/);
  assert.match(extension, /polyth_browser/);
  assert.match(extension, /Type\.Unsafe/);
  assert.match(extension, /promptSnippet: tool\.snippet/, "the system prompt line is the short snippet, not the description again");
  assert.doesNotMatch(extension, /opaque-pi-token|127\.0\.0\.1:7777/);
  const checked = spawnSync(process.execPath, ["--check", overlay.extensionFile], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);

  const extensionPath = overlay.extensionFile;
  provisioner.release?.(context);
  assert.equal(piOverlays.peek(context, "pi"), undefined);
  assert.equal(existsSync(extensionPath), false);
});

test("Pi's system prompt line for a tool is its first sentence, bounded", () => {
  assert.equal(promptSnippet("Control canonical sessions. Polyth owns delegation: never use Task."), "Control canonical sessions.");
  assert.equal(promptSnippet("Read a file\n  by path"), "Read a file by path");
  assert.equal(promptSnippet("Version 2.1 is read here. Then more."), "Version 2.1 is read here.", "a dot inside a number does not end the sentence");
  const long = promptSnippet(`${"word ".repeat(80)}end.`);
  assert.ok(long.length <= 160 && long.endsWith("…"));
});

test("Pi appends global and harness system prompts and picks up live revisions", async () => {
  const context = contextAt(temporaryDirectory());
  const provisioner = createPiProvisioner();
  const calls: Array<Record<string, unknown>> = [];
  const rpc: PiRpc = {
    authorityId: "pi-prompt-authority",
    generation: 7,
    receipts: {},
    releasedAuthorities: [],
    request: async <T>(command: Record<string, unknown> & { type: string }) => {
      calls.push(command);
      return { accepted: true } as T;
    },
    receipt: async () => undefined,
    onEvent: () => ({ dispose() {} }),
    onClose: () => ({ dispose() {} }),
    close: async () => undefined,
  };
  const receipts: HarnessCapabilityApplicationReceipt[] = [];
  const release = setCapabilityReceiptSink((receipt) => receipts.push(receipt));
  try {
    const first = await provisioner.apply(context, promptPlan("pi-prompt-r1", "Pi-only R1."), { mcpSecrets: () => ({}) });
    assert.ok(first.records.every((row) => row.status === "pending"));
    assert.equal(
      piOverlays.peek(context, "pi")?.value.prompt?.text,
      "Global behavior.\n\nPi-only R1.",
    );

    const synced = createPiCapabilitySync(context, rpc);
    await synced.request({ type: "prompt", message: "Question" });
    assert.equal(calls[0]?.message, "Question\n\nGlobal behavior.\n\nPi-only R1.");

    await provisioner.apply(context, promptPlan("pi-prompt-r2", "Pi-only R2."), { mcpSecrets: () => ({}) });
    await synced.request({ type: "prompt", message: "Next" });
    assert.equal(calls[1]?.message, "Next\n\nGlobal behavior.\n\nPi-only R2.");
    assert.doesNotMatch(String(calls[1]?.message), /R1/);

    assert.deepEqual(receipts.map((receipt) => receipt.desiredRevision), ["pi-prompt-r1", "pi-prompt-r2"]);
    assert.deepEqual(receipts[1]?.capabilityIds, [
      "polyth.behavior",
      "harness-runtime.system-prompt.pi",
    ]);
    assert.equal(receipts[1]?.outcome, "unverifiable");
    assert.equal(receipts[1]?.evidence?.stage, "staged");
  } finally {
    release();
    provisioner.release?.(context);
  }
});

test("Pi chats share one system prompt addendum file and stop repeating it in every prompt", async () => {
  const storage = temporaryDirectory();
  const first = contextAt(storage);
  const second = { ...contextAt(storage), sessionId: "other-session" };
  const provisioner = createPiProvisioner();
  const calls: Array<Record<string, unknown>> = [];
  let emit: (event: PiRpcEvent) => void = () => {};
  const rpc: PiRpc = {
    authorityId: "pi-addendum-authority",
    generation: 1,
    receipts: {},
    releasedAuthorities: [],
    request: async <T>(command: Record<string, unknown> & { type: string }) => {
      calls.push(command);
      return { accepted: true } as T;
    },
    receipt: async () => undefined,
    onEvent: (callback) => { emit = callback; return { dispose() {} }; },
    onClose: () => ({ dispose() {} }),
    close: async () => undefined,
  };
  const receipts: HarnessCapabilityApplicationReceipt[] = [];
  const release = setCapabilityReceiptSink((receipt) => receipts.push(receipt));
  try {
    await provisioner.apply(first, promptPlan("pi-addendum-r1", "Pi-only R1."), { mcpSecrets: () => ({}) });
    await provisioner.apply(second, promptPlan("pi-addendum-r1", "Pi-only R1."), { mcpSecrets: () => ({}) });
    const staged = piOverlays.peek(first, "pi")?.value.prompt;
    assert.ok(staged?.file);
    // Same instructions, same bytes, same file: the provider sees one prefix.
    assert.equal(piOverlays.peek(second, "pi")?.value.prompt?.file, staged.file);
    assert.equal(readFileSync(staged.file, "utf8"), "Global behavior.\n\nPi-only R1.");

    const synced = createPiCapabilitySync(first, rpc, "pi", { launchedPrompt: staged.text });
    synced.onEvent(() => {});
    await synced.request({ type: "prompt", message: "Question" });
    await synced.request({ type: "prompt", message: "Again" });
    assert.deepEqual(calls.map((call) => call.message), ["Question", "Again"]);
    assert.equal(receipts[0]?.evidence?.source, "Pi --append-system-prompt projection");

    // A revision after launch is not in the system prompt: it goes with the prompt.
    await provisioner.apply(first, promptPlan("pi-addendum-r2", "Pi-only R2."), { mcpSecrets: () => ({}) });
    await synced.request({ type: "prompt", message: "Next" });
    assert.equal(calls[2]?.message, "Next\n\nGlobal behavior.\n\nPi-only R2.");
    assert.equal(receipts[2]?.evidence?.source, "Pi RPC prompt text projection");
    // Once is enough while the model still has it...
    await synced.request({ type: "prompt", message: "Later" });
    assert.equal(calls[3]?.message, "Later");
    // ...but compaction can summarize an appended copy away.
    emit({ type: "compaction_end" });
    await synced.request({ type: "prompt", message: "After compaction" });
    assert.equal(calls[4]?.message, "After compaction\n\nGlobal behavior.\n\nPi-only R2.");
    assert.notEqual(piOverlays.peek(first, "pi")?.value.prompt?.file, staged.file);
    // The other chat still runs on the first text, so its file stays.
    assert.equal(existsSync(staged.file), true);
  } finally {
    release();
    provisioner.release?.(first);
    provisioner.release?.(second);
  }
});

test("Pi delivers a Secure Safe skill through its prompt overlay", async () => {
  const context = contextAt(temporaryDirectory());
  const provisioner = createPiProvisioner();
  const result = await provisioner.apply(context, {
    harnessId: "pi",
    desiredRevision: "secure-safe-r1",
    items: [{
      capability: {
        id: "secure-safe.skill.polyth-secure-safe",
        kind: "skill",
        owner: "secure-safe",
        scope: "deployment",
        revision: "1",
        name: "polyth-secure-safe",
        title: "Polyth Credential Vault",
        description: "Store credentials behind reusable handles.",
        instructions: "Use Credential Vault and never ask for a secret in chat.",
      },
      mode: "prompt",
      mutability: "immediate",
    }],
  }, { mcpSecrets: () => ({}) });
  assert.equal(result.records[0]?.status, "pending");
  const overlay = piOverlays.peek(context, "pi")?.value;
  assert.deepEqual(overlay?.prompt?.capabilityIds, ["secure-safe.skill.polyth-secure-safe"]);
  assert.match(overlay?.prompt?.text ?? "", /never ask for a secret in chat/);
  provisioner.release?.(context);
});

test("Pi records extension discovery separately from individual tool invocation", async () => {
  const context = contextAt(temporaryDirectory());
  await createPiProvisioner().apply(context, plan, {
    mcpSecrets: (): Record<string, string> => ({
      POLYTH_AGENT_TOOLS_URL: "http://127.0.0.1:7777/internal/agent-tools",
      POLYTH_AGENT_TOOLS_TOKEN: "opaque-pi-token",
    }),
  });
  const listeners = new Set<(event: PiRpcEvent) => void>();
  const rpc: PiRpc = {
    authorityId: "pi-authority",
    generation: 4,
    receipts: {},
    releasedAuthorities: [],
    request: async () => undefined as never,
    receipt: async () => undefined,
    onEvent(callback) { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; },
    onClose: () => ({ dispose() {} }),
    close: async () => undefined,
  };
  const receipts: HarnessCapabilityApplicationReceipt[] = [];
  const release = setCapabilityReceiptSink((receipt) => receipts.push(receipt));
  const synced = createPiCapabilitySync(context, rpc);
  const subscription = synced.onEvent(() => undefined);
  for (const listener of listeners) listener({
    type: "extension_ui_request",
    method: "setStatus",
    statusKey: "polyth-tools",
    statusText: "ready",
  });
  for (const listener of listeners) listener({ type: "tool_execution_start", toolName: "polyth_browser" });

  assert.deepEqual(receipts.map((receipt) => receipt.evidence?.stage), ["discovered", "invocable"]);
  assert.deepEqual(receipts[1]?.capabilityIds, ["browser.polyth-browser"]);
  subscription.dispose();
  release();
  createPiProvisioner().release?.(context);
});

test("Pi fails tool projection closed when the scoped bridge is unavailable", async () => {
  const context = contextAt(temporaryDirectory());
  const result = await createPiProvisioner().apply(context, plan, { mcpSecrets: () => ({}) });
  const browser = result.records.find((row) => row.capabilityId === "browser.polyth-browser");
  assert.equal(browser?.status, "failed");
  assert.match(browser?.reason ?? "", /bridge is unavailable/i);
  assert.equal(piOverlays.peek(context, "pi"), undefined);
});

test("Pi's generated relay is valid JavaScript and strips bridge credentials from the model process", () => {
  const worker = join(temporaryDirectory(), "pi-worker.mjs");
  writeFileSync(worker, PI_WORKER_SOURCE, { mode: 0o600 });
  const checked = spawnSync(process.execPath, ["--check", worker], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(PI_WORKER_SOURCE, /delete childEnv\.POLYTH_PI_TOOL_BRIDGE/);
  assert.match(PI_WORKER_SOURCE, /POLYTH_PI_NATIVE_ARGS/);
  assert.match(PI_WORKER_SOURCE, /stdio: \['pipe', 'pipe', 'pipe', 'pipe', 'pipe'\]/);
  assert.doesNotMatch(PI_WORKER_SOURCE, /opaque-pi-token/);
  const bootstrap = join(temporaryDirectory(), "pi-bootstrap.mjs");
  writeFileSync(bootstrap, PI_BOOTSTRAP_SOURCE, { mode: 0o600 });
  const bootstrapChecked = spawnSync(process.execPath, ["--check", bootstrap], { encoding: "utf8" });
  assert.equal(bootstrapChecked.status, 0, bootstrapChecked.stderr);
  assert.match(PI_BOOTSTRAP_SOURCE, /setInterval\(\(\) => \{\}, 1_000\)/);
});

test("Pi's cache-route extension shares OpenCode's route only where Pi already sends it", async () => {
  const { PI_CACHE_ROUTE_SOURCE } = await import("../src/cacheRouteSource.ts");
  const file = join(temporaryDirectory(), "pi-cache-route.mjs");
  writeFileSync(file, PI_CACHE_ROUTE_SOURCE);
  const load = async (key: string | undefined) => {
    const previous = process.env.POLYTH_PI_CACHE_ROUTE;
    if (key === undefined) delete process.env.POLYTH_PI_CACHE_ROUTE;
    else process.env.POLYTH_PI_CACHE_ROUTE = key;
    const handlers: Array<(event: { headers: Record<string, string | null> }) => void> = [];
    try {
      const module = await import(`${file}?${Math.random()}`) as { default: (pi: unknown) => void };
      module.default({ on: (name: string, handler: (event: { headers: Record<string, string | null> }) => void) => {
        if (name === "before_provider_headers") handlers.push(handler);
      } });
    } finally {
      if (previous === undefined) delete process.env.POLYTH_PI_CACHE_ROUTE;
      else process.env.POLYTH_PI_CACHE_ROUTE = previous;
    }
    return handlers;
  };
  const [route] = await load("polyth-shared");
  assert.ok(route);
  const opencode = { headers: { "x-opencode-session": "pi-session-1", authorization: "x" } as Record<string, string | null> };
  route(opencode);
  assert.equal(opencode.headers["x-opencode-session"], "polyth-shared");
  const other = { headers: { authorization: "x" } as Record<string, string | null> };
  route(other);
  assert.deepEqual(other.headers, { authorization: "x" });
  assert.equal((await load(undefined)).length, 0);
  assert.equal(spawnSync(process.execPath, ["--check", file], { encoding: "utf8" }).status, 0);
});
