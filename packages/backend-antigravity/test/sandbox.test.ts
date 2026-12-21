import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import type { HarnessProcessAuthority } from "@polyth/harness-runtime/process-authority";
import { createAntigravityRuntime } from "../src/runtime.ts";

const model = { providerID: "antigravity", modelID: "fixture-gemini", variant: "high" };
const policy = { enforcer: "bwrap", executable: "/usr/bin/bwrap", home: "/p/home", hostHome: "/h", protected: [], launchRoots: [], readOnly: [], readWrite: [] };
const base = { spaceId: "space-a", projectId: "project-a", sessionId: "session-a", cwd: "/project", model };

/** The environment the worker is started with for one chat. */
async function launchedEnv(sandboxed: boolean): Promise<NodeJS.ProcessEnv> {
  let env: NodeJS.ProcessEnv = {};
  const authority = {
    authorityId: "a", generation: 1, receipts: {}, releasedAuthorities: [], durable: true,
    spawn(_command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) {
      env = options.env ?? {};
      return Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() }) as unknown as ChildProcess;
    },
    async receipt() {},
    async close() {},
  } as unknown as HarnessProcessAuthority;
  const context = { ...base, launchEnv: { env: {}, pathPrepend: [], ...(sandboxed ? { sandbox: { policy, projectRoots: [], readOnly: [], readWrite: [] } } : {}) } };
  const runtime = createAntigravityRuntime({
    context: context as never,
    authority,
    command: "agy-fixture",
    workerPath: "/data/generated/antigravity-worker.mjs",
    env: { HOME: "/data/runtime/k/agy-home" },
    models: async () => [],
    nativePermissionBypass: async () => false,
    sandboxPaths: { readWrite: ["/data/runtime/k/agy-home", "/data/accounts/b"], readOnly: ["/data/generated"] },
    permissionBridge: async () => ({ root: "/data/runtime/k/permission-workspace", endpoint: "/tmp/polyth-agy-x.sock", prepare: async () => {}, close: async () => {} }),
    timeoutMs: 20,
  });
  await runtime.createSessionOperation!(base as never, "create-a").catch(() => undefined);
  await runtime.dispose();
  return env;
}

test("a person's sandbox names the CLI home, the account, the worker, the hook root and the hook socket", async () => {
  const env = await launchedEnv(true);
  const sandbox = JSON.parse(env.POLYTH_LAUNCH_SANDBOX ?? "null");
  assert.deepEqual(sandbox.readWrite, ["/data/runtime/k/agy-home", "/data/accounts/b"]);
  assert.deepEqual(sandbox.readOnly, ["/data/generated", "/data/runtime/k/permission-workspace", "/tmp/polyth-agy-x.sock"]);
});

test("without a sandbox the worker environment carries no sandbox variable", async () => {
  const env = await launchedEnv(false);
  assert.equal(env.POLYTH_LAUNCH_SANDBOX, undefined);
});
