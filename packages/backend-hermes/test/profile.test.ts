import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { vendorScriptInstallCommand } from "@polyth/harness-runtime/installers";
import type { ResolvedHarnessAccount } from "@polyth/harness-runtime/accounts";
import {
    accountChildEnv, createHermesProfile, HERMES_ACP_ARGS, HERMES_INSTALLER, hermesInstallDirectories,
    hermesTurnUsage, parseHermesVersion, resolveHermesBinary,
} from "../src/serverEntry.ts";
import { environmentSignIn, readHermesSignIn, signInFromAuthMethods, TERMINAL_SETUP_AUTH_METHOD_ID } from "../src/signIn.ts";

const account = { id: "work", harnessId: "hermes-work", name: "Work", dir: "/data/accounts/work" } as unknown as ResolvedHarnessAccount;

test("Hermes installs with Nous Research's own scripts on Linux, macOS and Windows", () => {
    assert.equal(HERMES_INSTALLER.posix, "https://hermes-agent.nousresearch.com/install.sh");
    assert.equal(HERMES_INSTALLER.windowsPowerShell, "https://hermes-agent.nousresearch.com/install.ps1");
    for (const platform of ["linux", "darwin"] as const)
        assert.equal(vendorScriptInstallCommand(HERMES_INSTALLER, platform), "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash");
    assert.match(vendorScriptInstallCommand(HERMES_INSTALLER, "win32") ?? "", /^powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[\s\S]*irm 'https:\/\/hermes-agent\.nousresearch\.com\/install\.ps1' \| iex"$/);
});

test("the descriptor offers the installer, the CLI's updater, the release feed and a terminal sign-in", () => {
    const { descriptor } = createHermesProfile();
    assert.equal(descriptor.id, "hermes");
    assert.equal(descriptor.name, "Hermes Agent");
    assert.equal(descriptor.installCommand, vendorScriptInstallCommand(HERMES_INSTALLER, process.platform));
    assert.deepEqual(descriptor.updateCommand, ["hermes", "update"]);
    assert.equal(descriptor.releaseSource?.kind, "page");
    assert.match(descriptor.releaseSource?.kind === "page" ? descriptor.releaseSource.url : "", /^https:\/\/api\.github\.com\/repos\/NousResearch\/hermes-agent\/releases\/latest$/);
    // The nearest descriptor release kind is `page`; GitHub has no release
    // source of its own, so the tag comes out of the release JSON.
    const pattern = descriptor.releaseSource?.kind === "page" ? new RegExp(descriptor.releaseSource.pattern) : undefined;
    assert.equal(pattern?.exec('{"tag_name":"v1.0.0","name":"Olympus"}')?.[1], "1.0.0");
    assert.deepEqual(descriptor.remoteHost, {
        binary: "hermes",
        installCommand: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
        signInCommand: "hermes setup",
    });
    assert.equal(descriptor.autoSelect, false);
});

test("the agent starts as its own ACP stdio server, with no hook auto-approval", () => {
    assert.deepEqual(HERMES_ACP_ARGS, ["acp"]);
    assert.deepEqual(createHermesProfile().args, ["acp"]);
    assert.equal(createHermesProfile().args.includes("--accept-hooks"), false);
    // No path of this machine is in the arguments, so an SSH host runs the same ones.
    assert.equal(createHermesProfile().remoteArgs, undefined);
    // Hermes takes stdio MCP servers on session/new, so no launch-file workaround.
    assert.equal(createHermesProfile().launchStdioMcp, undefined);
    // Its tool kinds default to "other" while a bare title is the tool's own name.
    assert.equal(createHermesProfile().toolNameFromTitle, true);
});

test("an added account runs in its own HERMES_HOME", () => {
    const base = { PATH: "/bin", HERMES_HOME: "/root/.hermes", OPENROUTER_API_KEY: "k" };
    assert.equal(accountChildEnv(base), base);
    assert.deepEqual(accountChildEnv(base, account), { PATH: "/bin", OPENROUTER_API_KEY: "k", HERMES_HOME: "/data/accounts/work" });
    const profile = createHermesProfile(account);
    assert.equal(profile.descriptor.id, "hermes-work");
    assert.equal(profile.env?.HERMES_HOME, "/data/accounts/work");
    assert.equal(createHermesProfile().env, undefined);
});

test("the version line proves the executable is Hermes Agent", () => {
    assert.equal(parseHermesVersion("Hermes Agent v1.0.0 (2026-12-08)\nInstall directory: /opt/hermes\n"), "1.0.0");
    // A git install names its channel after the version.
    assert.equal(parseHermesVersion("Hermes Agent v1.0.0 · stable"), "1.0.0");
    assert.equal(parseHermesVersion("Hermes Agent v1.0.0 · commit-build · b862815b3d1c"), "1.0.0");
    assert.equal(parseHermesVersion("Hermes Agent v1.0.0+12.gabc1234.dirty"), "1.0.0+12.gabc1234.dirty");
    // Another `hermes` command answers --version too.
    assert.equal(parseHermesVersion("hermes 0.8.1"), undefined);
    assert.equal(parseHermesVersion(""), undefined);
});

test("install.sh's command directories are searched outside PATH", () => {
    assert.deepEqual(hermesInstallDirectories("/data/hermes"), [join(homedir(), ".local", "bin"), "/data/hermes/bin", "/data/hermes/hermes-agent/.hermes/bin"]);
});

test("sign-in is read from the launch environment or from the initialize auth methods", () => {
    assert.deepEqual(environmentSignIn({ OPENROUTER_API_KEY: "k" }), { loggedIn: true, plan: "Provider API key" });
    assert.equal(environmentSignIn({ OPENROUTER_API_KEY: "  " }), undefined);
    assert.equal(environmentSignIn({ PATH: "/bin" }), undefined);
    // The terminal setup is always advertised; the provider method is the login.
    assert.deepEqual(signInFromAuthMethods([{ id: TERMINAL_SETUP_AUTH_METHOD_ID }]), { loggedIn: false });
    assert.deepEqual(signInFromAuthMethods([{ id: "openrouter" }, { id: TERMINAL_SETUP_AUTH_METHOD_ID }]), { loggedIn: true, plan: "openrouter" });
    assert.deepEqual(signInFromAuthMethods([]), { loggedIn: false });
});

test("a signed-out probe never claims a sign-in; a remote context is refused", async () => {
    const probe = await createHermesProfile().probe({ spaceId: "s", projectId: "p", cwd: "/tmp", remote: true });
    assert.deepEqual(probe, { harnessId: "hermes", installed: false, authenticated: "unknown", healthy: false, message: "Local execution only" });
});

test("a missing executable reads as unknown, never as a sign-in", async () => {
    const previous = process.env.POLYTH_HERMES_BIN;
    process.env.POLYTH_HERMES_BIN = "/nonexistent/hermes";
    try {
        const status = await readHermesSignIn({ ...createHermesProfile(), command: "/nonexistent/hermes", env: { PATH: "/bin" } });
        assert.deepEqual(status, { loggedIn: "unknown" });
    } finally {
        if (previous === undefined) delete process.env.POLYTH_HERMES_BIN;
        else process.env.POLYTH_HERMES_BIN = previous;
    }
});

test("a launcher left pointing at a removed install reads as a broken install, not an installed one", { skip: process.platform === "win32" }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "hermes-broken-"));
    const launcher = join(dir, "hermes");
    await writeFile(launcher, `#!/bin/sh\nexec ${join(dir, "removed", "hermes")} "$@"\n`);
    await chmod(launcher, 0o755);
    const previous = process.env.POLYTH_HERMES_BIN;
    process.env.POLYTH_HERMES_BIN = launcher;
    try {
        const probe = await createHermesProfile().probe({ spaceId: "s", projectId: "p", cwd: dir, remote: false });
        assert.equal(probe.installed, false);
        assert.equal(probe.state, "not-installed");
        assert.equal(probe.installBroken?.command, launcher);
        assert.match(probe.installBroken?.reason ?? "", /not found/);
        assert.match(probe.message ?? "", /does not start/);
        await assert.rejects(resolveHermesBinary(), (error: { code?: string }) => error.code === "broken");
    } finally {
        if (previous === undefined) delete process.env.POLYTH_HERMES_BIN;
        else process.env.POLYTH_HERMES_BIN = previous;
        await rm(dir, { recursive: true, force: true });
    }
});

test("the turn's PromptResponse usage becomes a recorded turn total", async () => {
    assert.deepEqual(hermesTurnUsage({ usage: { inputTokens: 1200, outputTokens: 34, thoughtTokens: 0, cachedReadTokens: 900 } }), {
        input: 1200, output: 34, reasoning: 0, cacheRead: 900,
    });
    // The adapter's own spelling, before ACP serializes it.
    assert.deepEqual(hermesTurnUsage({ usage: { input_tokens: 10, output_tokens: 5 } }), { input: 10, output: 5 });
    assert.equal(hermesTurnUsage({ usage: { totalTokens: 5 } }), undefined);
    assert.equal(hermesTurnUsage(undefined), undefined);
    const settleTurn = createHermesProfile().settleTurn!;
    assert.deepEqual(await settleTurn({ backendSessionId: "s", turnId: "t", modelId: "anthropic/claude-opus-4.6", promptResult: { usage: { inputTokens: 10, outputTokens: 2 } } }), [{
        type: "usage/recorded",
        model: { providerID: "hermes", modelID: "anthropic/claude-opus-4.6" },
        tokens: { input: 10, output: 2 },
        turnId: "t",
        harnessId: "hermes",
        agentKind: "main",
        quality: "exact",
        aggregate: true,
    }]);
    // Nothing reported: no row, and no turn without a model.
    assert.deepEqual(await settleTurn({ backendSessionId: "s", turnId: "t", promptResult: { usage: {} } }), []);
    assert.deepEqual(await settleTurn({ backendSessionId: "s", turnId: "t", promptResult: { usage: { inputTokens: 1, outputTokens: 1 } } }), []);
});

test("model discovery recognises only Nous's exact browser-check link on stderr", () => {
    const { launchNotice } = createHermesProfile();
    const code = "w75XyXtowBqAa4uhCoRragiEzIcQbuBp";
    // As Hermes prints it, ANSI styling included.
    const notice = launchNotice?.(`  Open: \u001b[4mhttps://portal.nousresearch.com/challenge?code=${code}\u001b[0m`);
    assert.deepEqual(notice?.link, { url: `https://portal.nousresearch.com/challenge?code=${code}`, label: "Open the Nous check" });
    assert.equal(notice?.kind, "browser-check");
    assert.doesNotMatch(notice?.message ?? "", /Open:/);
    for (const line of [
        "Nous needs to run a quick check before starting your free session.",
        `Open: http://portal.nousresearch.com/challenge?code=${code}`,
        `Open: https://portal.nousresearch.com.evil.example/challenge?code=${code}`,
        `Open: https://evil.example/?u=https://portal.nousresearch.com/x&code=${code}`,
        `Open: https://portal.nousresearch.com/challenge?code=${code}&next=https://evil.example`,
        `Open: https://portal.nousresearch.com/challenge?code=short`,
        `Open: https://portal.nousresearch.com/other?code=${code}`,
    ]) assert.equal(launchNotice?.(line), undefined, line);
});
