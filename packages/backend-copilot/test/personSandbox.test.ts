// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { createCopilotProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "copilot-a", name: "a", dir: "/srv/accounts/a" };

test("copilot is marked for a person's sandbox", () => {
    assert.equal(createCopilotProfile().descriptor.personSandbox, true);
});


test("copilot names the launch's COPILOT_HOME", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    assert.deepEqual(named(withAcpSandboxPaths(marked({ COPILOT_HOME: account.dir }), createCopilotProfile(account)))?.readWrite, [account.dir]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({}), createCopilotProfile()))?.readWrite, [join(homedir(), ".copilot")]);
    assert.equal(withAcpSandboxPaths({}, createCopilotProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
