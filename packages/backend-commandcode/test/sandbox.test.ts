import test from "node:test";
import assert from "node:assert/strict";
import type { HarnessContext } from "@polyth/contracts";
import { withLaunchEnv } from "@polyth/harness-runtime";
import { commandCodeSandboxEnv } from "../src/serverEntry.ts";

const policy = { enforcer: "bwrap", executable: "/usr/bin/bwrap", home: "/p/home", hostHome: "/h", protected: [], launchRoots: [], readOnly: [], readWrite: [] };
const paths = { worker: "/data/package/generated/commandcode-worker.mjs", binding: "/data/package/runtime/k.binding.json" };
const contextWith = (sandboxed: boolean) => ({
  launchEnv: { env: {}, pathPrepend: [], ...(sandboxed ? { sandbox: { policy, projectRoots: [], readOnly: [], readWrite: [] } } : {}) },
}) as unknown as HarnessContext;

test("a person's sandbox names the worker folder, the runtime folder and the account home", () => {
  const env = commandCodeSandboxEnv(withLaunchEnv({ HOME: "/data/accounts/b" }, contextWith(true)), paths, { dir: "/data/accounts/b" });
  const sandbox = JSON.parse(env.POLYTH_LAUNCH_SANDBOX ?? "null");
  assert.deepEqual(sandbox.readOnly, ["/data/package/generated"]);
  assert.deepEqual(sandbox.readWrite, ["/data/package/runtime", "/data/accounts/b"]);
});

test("the default login needs no extra folder, and no sandbox adds no variable", () => {
  const sandboxed = commandCodeSandboxEnv(withLaunchEnv({}, contextWith(true)), paths);
  assert.deepEqual(JSON.parse(sandboxed.POLYTH_LAUNCH_SANDBOX ?? "null").readWrite, ["/data/package/runtime"]);
  const plain = commandCodeSandboxEnv(withLaunchEnv({}, contextWith(false)), paths, { dir: "/data/accounts/b" });
  assert.equal(plain.POLYTH_LAUNCH_SANDBOX, undefined);
});
