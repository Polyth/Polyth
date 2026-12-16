import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createHermesOverlay, HERMES_MESSAGING_PLATFORM_IDS, hermesManagedConfig, parseUserDisabledToolsets } from "../src/overlay.ts";

const home = (): string => mkdtempSync(join(tmpdir(), "polyth-hermes-home-"));
/** A path no administrator policy can be at, so no test depends on this host's /etc/hermes. */
const noSystemPolicy = (real: string): string => join(real, "no-system-policy");

test("the person's disabled toolsets are read from every shape Hermes accepts", () => {
    assert.deepEqual(parseUserDisabledToolsets(""), { ok: true, value: [] });
    assert.deepEqual(parseUserDisabledToolsets("model:\n  default: x\n"), { ok: true, value: [] });
    assert.deepEqual(parseUserDisabledToolsets("agent:\n  disabled_toolsets: [desktop, vision]\n"), { ok: true, value: ["desktop", "vision"] });
    assert.deepEqual(parseUserDisabledToolsets("agent:\n  disabled_toolsets:\n    - desktop\n    - \"vision\"\n  max_turns: 5\n"), { ok: true, value: ["desktop", "vision"] });
    // `hermes config set` stores a scalar; commas are the list it means.
    assert.deepEqual(parseUserDisabledToolsets("agent:\n  disabled_toolsets: desktop, vision\n"), { ok: true, value: ["desktop", "vision"] });
    assert.deepEqual(parseUserDisabledToolsets("agent:\n  disabled_toolsets: 'desktop'\n"), { ok: true, value: ["desktop"] });
});

test("a shape the reader cannot vouch for is refused instead of guessed", () => {
    assert.equal(parseUserDisabledToolsets("agent: {disabled_toolsets: [delegation]}\n").ok, false);
    assert.equal(parseUserDisabledToolsets("agent:\n  disabled_toolsets: [&a delegation]\n").ok, false);
    assert.equal(parseUserDisabledToolsets("base: &base\n  x: 1\nagent:\n  disabled_toolsets: [*base]\n").ok, false);
    assert.equal(parseUserDisabledToolsets("agent:\n\tdisabled_toolsets: [x]\n").ok, false);
    assert.equal(parseUserDisabledToolsets("---\nagent:\n  disabled_toolsets: [x]\n").ok, false);
    assert.equal(parseUserDisabledToolsets("agent:\n  disabled_toolsets: [x\n").ok, false);
});

test("the managed config carries only Polyth's leaves and the merged toolset list", () => {
    const text = hermesManagedConfig({ disabledToolsets: ["desktop", "delegation"], withAgent: true });
    assert.match(text, /^agent:\n  disabled_toolsets: \["desktop", "delegation"\]$/m);
    for (const expected of ["  timeout: 86400", "updates:\n  check: false", "telemetry:\n  shared_metrics:\n    enabled: false\n    send: false", "cron:\n  catch_up_missed: false", "kanban:\n  review_dispatch: false\n  dispatch_in_gateway: false", "gateway:\n  multiplex_profiles: false"]) {
        assert.ok(text.includes(expected), `missing ${JSON.stringify(expected)}`);
    }
    // Every messaging platform is off in both spellings the loader merges as a
    // platform block; `local` is not a bot and stays untouched.
    assert.ok(HERMES_MESSAGING_PLATFORM_IDS.includes("telegram"));
    assert.equal((HERMES_MESSAGING_PLATFORM_IDS as readonly string[]).includes("local"), false);
    assert.match(text, /^platforms:\n  telegram:\n    enabled: false$/m);
    assert.match(text, /^platforms:[\s\S]*^  relay:\n    enabled: false$/m);
    assert.match(text, /^gateway:\n  multiplex_profiles: false\n  telegram:\n    enabled: false$/m);
    // The guard can be left out (tests prove it changes gateway behaviour).
    assert.equal(/^platforms:/m.test(hermesManagedConfig({ disabledToolsets: ["delegation"], withAgent: true, withPlatforms: false })), false);
    // The person's list could not be read: their `agent` block is left alone.
    assert.equal(/^agent:/m.test(hermesManagedConfig({ disabledToolsets: [], withAgent: false })), false);
});

test("the launch home links what exists, keeps state private, and pins the override layer", async () => {
    const real = home();
    writeFileSync(join(real, "SOUL.md"), "soul\n");
    writeFileSync(join(real, "models_dev_cache.json"), "{}\n");
    writeFileSync(join(real, ".env"), "SECRET=1\n");
    writeFileSync(join(real, "auth.json"), "{}\n");
    writeFileSync(join(real, "config.yaml"), "model:\n  default: custom/x\nagent:\n  disabled_toolsets: [desktop]\nother_key: kept\n");
    mkdirSync(join(real, "skills"));
    mkdirSync(join(real, "memories"));
    // Dependency environments: shared so a launch does not rebuild them.
    mkdirSync(join(real, "installs"));
    // The managed tool store: named through HERMES_RUNTIME_DIR, never linked.
    mkdirSync(join(real, "tools"));
    if (process.platform !== "win32") {
        // Polyth must never read these: an unreadable file proves the overlay
        // only links them.
        chmodSync(join(real, ".env"), 0o000);
        chmodSync(join(real, "auth.json"), 0o000);
    }
    const command = join(real, "hermes-stop.sh");
    writeFileSync(command, `#!/bin/sh\nprintf '%s|%s\\n' "$1 $2 $3" "$HERMES_HOME" >> "$(dirname "$0")/stop.log"\n`);
    chmodSync(command, 0o755);

    const dir = join(real, "launch");
    mkdirSync(dir, { recursive: true });
    const notes: string[] = [];
    const overlay = await createHermesOverlay({ dir, env: { PATH: process.env.PATH, HERMES_HOME: real, HOME: real }, command, notes, systemManagedDir: noSystemPolicy(real) });

    assert.deepEqual(notes, []);
    assert.deepEqual(overlay.env, {
        HERMES_HOME: join(dir, "home"),
        HERMES_MANAGED_DIR: join(dir, "managed"),
        HERMES_GATEWAY_LOCK_DIR: join(dir, "locks"),
        HERMES_RUNTIME_DIR: realpathSync(join(real, "tools")),
    });
    assert.equal(overlay.delegationDisabled, true);
    for (const linked of ["SOUL.md", "skills", "memories", ".env", "auth.json", "config.yaml", "installs"]) {
        assert.equal(lstatSync(join(dir, "home", linked)).isSymbolicLink(), true, `${linked} is a link`);
        if (process.platform !== "win32") assert.equal(readlinkSync(join(dir, "home", linked)), join(real, linked));
    }
    // Not present in the real home (or deliberately private): never created.
    // A linked `tools` would make Hermes bake the launch home into the
    // checkout's shared launchers, which break once the launch is removed.
    for (const absent of ["plugins", "tools", "hooks", "gateway.pid", "sessions", "state.db", "cron", "kanban"]) {
        assert.equal(existsSync(join(dir, "home", absent)), false, `${absent} stays absent`);
    }
    assert.equal(readFileSync(join(dir, "home", "models_dev_cache.json"), "utf8"), "{}\n");
    assert.equal(lstatSync(join(dir, "home")).mode & 0o777, 0o700);
    const managed = readFileSync(join(dir, "managed", "config.yaml"), "utf8");
    assert.match(managed, /^agent:\n  disabled_toolsets: \["desktop", "delegation"\]$/m);
    assert.match(managed, /^  timeout: 86400$/m);

    await overlay.release();
    const stopped = readFileSync(join(real, "stop.log"), "utf8").trim();
    assert.equal(stopped, `gateway stop --yes|${join(dir, "home")}`);
});

test("an unreadable config keeps the person's agent block and only says so", async () => {
    const real = home();
    writeFileSync(join(real, "config.yaml"), "agent: {disabled_toolsets: [delegation]}\n");
    const dir = join(real, "launch");
    mkdirSync(dir, { recursive: true });
    const notes: string[] = [];
    const overlay = await createHermesOverlay({ dir, env: { HERMES_HOME: real, HOME: real }, command: join(real, "missing-hermes"), notes, systemManagedDir: noSystemPolicy(real) });
    assert.equal(overlay.delegationDisabled, false);
    assert.equal(notes.length, 1);
    assert.match(notes[0]!, /native delegation stays enabled/);
    assert.doesNotMatch(readFileSync(join(dir, "managed", "config.yaml"), "utf8"), /^agent:/m);
    // A missing stop command is not a failure of the launch.
    await overlay.release();
});

test("a fresh home with no config at all still gets the full override layer", async () => {
    const real = home();
    const dir = join(real, "launch");
    mkdirSync(dir, { recursive: true });
    const overlay = await createHermesOverlay({ dir, env: { HERMES_HOME: real, HOME: real }, command: join(real, "missing-hermes"), systemManagedDir: noSystemPolicy(real) });
    assert.equal(overlay.delegationDisabled, true);
    const managed = readFileSync(join(dir, "managed", "config.yaml"), "utf8");
    assert.match(managed, /^agent:\n  disabled_toolsets: \["delegation"\]$/m);
    assert.equal(existsSync(join(dir, "home", "config.yaml")), false);
    await overlay.release();
});

test("an administrator policy already in force is never replaced by Polyth's overrides", async () => {
    // The managed scope is one directory and HERMES_MANAGED_DIR replaces
    // /etc/hermes rather than adding to it (hermes_cli/managed_scope.py:45-58),
    // so Polyth yields instead of silently swapping the policy for its own.
    for (const kind of ["env", "system"] as const) {
        const real = home();
        const dir = join(real, "launch");
        mkdirSync(dir, { recursive: true });
        const policy = join(real, "policy");
        mkdirSync(policy, { recursive: true });
        const notes: string[] = [];
        const overlay = await createHermesOverlay({
            dir,
            env: { HERMES_HOME: real, HOME: real, ...(kind === "env" ? { HERMES_MANAGED_DIR: policy } : {}) },
            command: join(real, "missing-hermes"),
            notes,
            // Only the "system" case has the policy at the injected system path.
            systemManagedDir: kind === "system" ? policy : noSystemPolicy(real),
        });
        assert.equal("HERMES_MANAGED_DIR" in overlay.env, false, `${kind}: Polyth sets no managed dir`);
        assert.equal(overlay.env.HERMES_HOME, join(dir, "home"));
        assert.equal(overlay.delegationDisabled, false, `${kind}: the policy keeps its own toolsets`);
        assert.equal(notes.length, 1);
        assert.match(notes[0]!, /administrator's Hermes policy/);
        assert.match(notes[0]!, new RegExp(policy.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
        await overlay.release();
    }
});
