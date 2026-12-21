// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { OMP_CONFIG_OVERLAY, createOmpProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "omp-a", name: "a", dir: "/srv/accounts/a" };

test("omp is marked for a person's sandbox", () => {
    assert.equal(createOmpProfile().descriptor.personSandbox, true);
});


test("omp names its agent directory and the overlay file", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    const own = named(withAcpSandboxPaths(marked({ PI_CODING_AGENT_DIR: account.dir }), createOmpProfile(account)));
    assert.deepEqual(own?.readWrite, [account.dir]);
    assert.deepEqual(own?.readOnly, [OMP_CONFIG_OVERLAY]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({}), createOmpProfile()))?.readWrite, [join(homedir(), ".omp", "agent")]);
    assert.equal(withAcpSandboxPaths({}, createOmpProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
