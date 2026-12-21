// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { ACP_PATCH, createDeepSeekProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "deepseek-a", name: "a", dir: "/srv/accounts/a" };

test("deepseek is marked for a person's sandbox", () => {
    assert.equal(createDeepSeekProfile().descriptor.personSandbox, true);
});


test("deepseek names its DSH_HOME and the patch file", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    const own = named(withAcpSandboxPaths(marked({ DSH_HOME: account.dir }), createDeepSeekProfile(account)));
    assert.deepEqual(own?.readWrite, [account.dir]);
    assert.deepEqual(own?.readOnly, [ACP_PATCH]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({}), createDeepSeekProfile()))?.readWrite, [join(homedir(), ".dsh")]);
    assert.equal(withAcpSandboxPaths({}, createDeepSeekProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
