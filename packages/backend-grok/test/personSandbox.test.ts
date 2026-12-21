// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { createGrokProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "grok-a", name: "a", dir: "/srv/accounts/a" };

test("grok is marked for a person's sandbox", () => {
    assert.equal(createGrokProfile().descriptor.personSandbox, true);
});


test("grok names the launch's GROK_HOME", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    assert.deepEqual(named(withAcpSandboxPaths(marked({ GROK_HOME: account.dir }), createGrokProfile(account)))?.readWrite, [account.dir]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({}), createGrokProfile()))?.readWrite, [join(homedir(), ".grok")]);
    assert.equal(withAcpSandboxPaths({}, createGrokProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
