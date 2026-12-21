// What the harness names for a separated person's sandbox (AcpProfile.sandboxPaths).
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withAcpSandboxPaths } from "@polyth/backend-acp";
import { createCursorProfile } from "../src/serverEntry.ts";

const sandbox = { policy: { enforcer: "bwrap", executable: "/usr/bin/bwrap" }, projectRoots: [], readOnly: [], readWrite: [] };
const named = (env: NodeJS.ProcessEnv): { readOnly: string[]; readWrite: string[] } | undefined =>
    env.POLYTH_LAUNCH_SANDBOX ? JSON.parse(env.POLYTH_LAUNCH_SANDBOX) : undefined;
const account = { id: "a", harnessId: "cursor-a", name: "a", dir: "/srv/accounts/a" };

test("cursor is marked for a person's sandbox", () => {
    assert.equal(createCursorProfile().descriptor.personSandbox, true);
});


test("cursor names its config folder for the launch's login", () => {
    const withSandbox = (profile: ReturnType<typeof createCursorProfile>, env: NodeJS.ProcessEnv) =>
        named(withAcpSandboxPaths({ ...env, POLYTH_LAUNCH_SANDBOX: JSON.stringify(sandbox) }, profile));
    assert.deepEqual(withSandbox(createCursorProfile(account), {})?.readWrite, [join(account.dir, "config")]);
    const real = withSandbox(createCursorProfile(), {})?.readWrite;
    assert.deepEqual(real, [join(process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "cursor")]);
    assert.equal(withAcpSandboxPaths({}, createCursorProfile()).POLYTH_LAUNCH_SANDBOX, undefined);
});
