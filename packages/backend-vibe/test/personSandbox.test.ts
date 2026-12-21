// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { createVibeProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "vibe-a", name: "a", dir: "/srv/accounts/a" };

test("vibe is marked for a person's sandbox", () => {
    assert.equal(createVibeProfile().descriptor.personSandbox, true);
});


test("vibe names the launch's VIBE_HOME", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    assert.deepEqual(named(withAcpSandboxPaths(marked({ VIBE_HOME: account.dir }), createVibeProfile(account)))?.readWrite, [account.dir]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({}), createVibeProfile()))?.readWrite, [join(homedir(), ".vibe")]);
    assert.equal(withAcpSandboxPaths({}, createVibeProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
