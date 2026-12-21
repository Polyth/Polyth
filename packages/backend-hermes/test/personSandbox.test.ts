// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { createHermesProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "hermes-a", name: "a", dir: "/srv/accounts/a" };

test("hermes is marked for a person's sandbox", () => {
    assert.equal(createHermesProfile().descriptor.personSandbox, true);
});


test("hermes names its real home and the launch directory, and an inherited policy folder read-only", () => {
    const marked = (env: NodeJS.ProcessEnv) => ({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) });
    const own = named(withAcpSandboxPaths(marked({ HERMES_HOME: account.dir, HERMES_MANAGED_DIR: "/srv/policy" }), createHermesProfile(account), "/srv/run/x.launch"));
    assert.deepEqual(own?.readWrite, ["/srv/run/x.launch", account.dir]);
    assert.deepEqual(own?.readOnly, ["/srv/policy"]);
    assert.deepEqual(named(withAcpSandboxPaths(marked({ HOME: "/home/h" }), createHermesProfile()))?.readWrite, [join("/home/h", ".hermes")]);
    assert.equal(withAcpSandboxPaths({}, createHermesProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
