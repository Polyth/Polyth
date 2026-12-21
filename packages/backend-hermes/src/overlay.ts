// A private HERMES_HOME for every Polyth launch.
//
// `hermes acp` is only a viewer: it attaches to, or auto-starts as a setsid'd
// daemon, a gateway keyed by HERMES_HOME (`hermes_cli/gateway_client.py:345-390`,
// `hermes_cli/gateway_runtime_start.py:139-206`). That daemon is shared with the
// person's own TUI/CLI and keeps running a turn and its tools after the viewer
// dies (rig REPORT.md "gateway lifecycle"). Polyth therefore gives each launch
// its own home, with the person's settings and credentials linked in and
// everything the daemon keeps as state private to the launch.
import { execFile } from "node:child_process";
import { copyFile, lstat, mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/**
 * Entries linked from the launch home to the person's own home. Files are
 * written through the link (`utils/files.py:226-268` renames onto
 * `os.path.realpath`), so a sign-in or a `hermes config set` inside a session
 * lands in the person's real home; directories are linked for read-mostly use.
 * `.env` and `auth.json` are linked, never read or copied.
 *
 * `installs` holds the home's dependency environments (`pm/environments.py:26-59`).
 * Since 1.0.3 a home whose `installs/<key>` is not the checkout owner's is a
 * "borrowing" root that builds an environment of its own on every first launch
 * (`hermes_cli/venv_sync.py:648-680`): about 20 s and ~500 MB per launch, which
 * outlasts the 20 s `initialize` limit, so model discovery never finished.
 * Linked, it resolves to the owner's folder and Hermes treats the launch as the
 * owner's (`pm/environments.py:104`), reusing the environment the person's own
 * `hermes` runs on.
 *
 * `tools` (the managed Python/Node store) is deliberately not linked. A launch
 * that counts as the owner republishes the checkout's shared launchers
 * (`<checkout>/.hermes/bin/hermes{,-acp}`) with the interpreter path
 * `<HERMES_HOME>/tools/python-…/bin/python3` taken literally
 * (`hermes_cli/_launchers.py` `ensure_install_launchers`/`_store_python`), and
 * a linked `tools` makes that the launch home's path. Once the launch folder
 * is removed, every `hermes` on the machine exits 127 and Polyth reports
 * Hermes as broken with no models. `HERMES_RUNTIME_DIR` names the real store
 * instead (see `createHermesOverlay`).
 */
export const HERMES_OVERLAY_LINKS = [
    "SOUL.md", "skills", "memories", "hooks", "plugins", "auth.json", ".env", "config.yaml", "installs",
] as const;
/** The person's managed tool store, passed through `HERMES_RUNTIME_DIR` rather than linked. */
export const HERMES_TOOL_STORE = "tools";
/** Read-mostly cache Hermes rewrites; copied so a rewrite cannot land in the real home. */
export const HERMES_OVERLAY_COPY = "models_dev_cache.json";

/**
 * Config leaves Polyth pins above the person's own config through Hermes'
 * managed scope (`hermes_cli/managed_scope.py:41-60,132-180`,
 * `HERMES_MANAGED_DIR`): an IT-style layer deep-merged per leaf by
 * `load_config()`, so the person's file is never rewritten. Values validated on
 * the rig (REPORT.md "private overlay HERMES_HOME").
 */
export const HERMES_MANAGED_OVERRIDES = {
    updates: { check: false },
    telemetry: { shared_metrics: { enabled: false, send: false } },
    cron: { catch_up_missed: false },
    kanban: { review_dispatch: false, dispatch_in_gateway: false },
    gateway: { multiplex_profiles: false },
    // Polyth is the approval authority; Hermes' own 300 s auto-deny default
    // (`approval/context.py:405-415`) would answer first.
    approvals: { timeout: 86_400 },
} as const;

/** Hermes' own delegation toolset; delegation belongs to Polyth. */
export const HERMES_DELEGATION_TOOLSET = "delegation";

/**
 * Every messaging platform the gateway can start (`Platform` enum,
 * `gateway/config.py:247-266`), except `local`, which is the CLI's own
 * transport rather than a bot. Polyth's private daemon must never connect one:
 * it would fight the person's real gateway for the same bot token.
 */
export const HERMES_MESSAGING_PLATFORM_IDS = [
    "telegram", "discord", "whatsapp", "whatsapp_cloud", "slack", "signal", "mattermost",
    "matrix", "email", "sms", "api_server", "webhook", "msgraph_webhook", "bluebubbles", "relay",
] as const;

const MAX_CONFIG_BYTES = 512 * 1024;

export type DisabledToolsets = { ok: true; value: string[] } | { ok: false; reason: string };

/** Strip one YAML scalar or flow-list item: quotes and surrounding blanks. */
const scalar = (value: string): string => value.trim().replace(/^["']|["']$/g, "").trim();

/**
 * The person's `agent.disabled_toolsets`, read from their config text without a
 * YAML dependency. Hermes accepts a flow list, a block list or a scalar
 * (a `hermes config set` string, `hermes_cli/config.py:2960`,
 * `agent/skill_utils.py:296-313`). Anything the reader cannot vouch for comes
 * back `ok: false` so the caller keeps that setting untouched instead of
 * replacing the person's list.
 */
export function parseUserDisabledToolsets(text: string): DisabledToolsets {
    if (Buffer.byteLength(text, "utf8") > MAX_CONFIG_BYTES) return { ok: false, reason: "config is too large to inspect safely" };
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
        // Multiple documents, directives, anchors/aliases and tab indentation
        // are outside what this reader proves.
        if (/^(?:---|\.\.\.)\s*$/.test(line)) return { ok: false, reason: "multiple YAML documents" };
        if (/^\s*%/.test(line)) return { ok: false, reason: "YAML directive" };
        if (/^ *\t/.test(line)) return { ok: false, reason: "tab indentation" };
        // Anchors and aliases can alias a list this reader cannot expand.
        if (/(?:^|[\s[,])[&*][A-Za-z0-9_.-]/.test(line)) return { ok: false, reason: "anchors or aliases" };
    }
    const start = lines.findIndex((line) => /^agent:\s*(?:#.*)?$/.test(line));
    if (start < 0) {
        // `agent:` with a value is a flow mapping or a scalar: not handled.
        return lines.some((line) => /^agent:/.test(line))
            ? { ok: false, reason: "flow-style agent mapping" }
            : { ok: true, value: [] };
    }
    const block: string[] = [];
    for (const line of lines.slice(start + 1)) {
        if (line.trim() && !/^\s/.test(line)) break;
        block.push(line);
    }
    const key = block.findIndex((line) => /^\s+disabled_toolsets:/.test(line));
    if (key < 0) return { ok: true, value: [] };
    const inline = block[key]!.replace(/^\s+disabled_toolsets:\s*/, "").replace(/\s+#.*$/, "").trim();
    if (inline.startsWith("[")) {
        if (!inline.endsWith("]")) return { ok: false, reason: "unterminated flow list" };
        return { ok: true, value: inline.slice(1, -1).split(",").map(scalar).filter(Boolean) };
    }
    if (inline) return { ok: true, value: inline.split(",").map(scalar).filter(Boolean) };
    const items: string[] = [];
    for (const line of block.slice(key + 1)) {
        if (!line.trim()) continue;
        if (!/^\s+-/.test(line)) break;
        const item = scalar(line.replace(/^\s+-\s*/, ""));
        if (item) items.push(item);
    }
    return { ok: true, value: items };
}

const yamlList = (values: readonly string[]): string => `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;

/** The managed-scope config text: only Polyth's leaves, written as Hermes' own block style. */
export function hermesManagedConfig(options: { disabledToolsets: readonly string[]; withAgent: boolean; withPlatforms?: boolean }): string {
    const lines = [
        "# Written by Polyth for one launch. Never edit: it is deleted with the launch.",
    ];
    if (options.withAgent) {
        lines.push("agent:", `  disabled_toolsets: ${yamlList(options.disabledToolsets)}`);
    }
    if (options.withPlatforms !== false) {
        // `enabled: false` in a config platform block sets `_enabled_explicit`
        // (`gateway/config_loader.py:167-172`), which the env pass honours
        // instead of enabling the platform from a token
        // (`gateway/config_env.py:99-118`). Both spellings the loader merges as
        // a platform block are written; a bare top-level `<id>:` block (the
        // legacy third spelling, `gateway/config_loader.py:357-390`) is not, so
        // a root key such as `email:` is never invented in the person's shape.
        lines.push("platforms:");
        for (const id of HERMES_MESSAGING_PLATFORM_IDS) lines.push(`  ${id}:`, "    enabled: false");
    }
    lines.push(
        "approvals:",
        `  timeout: ${HERMES_MANAGED_OVERRIDES.approvals.timeout}`,
        "updates:",
        "  check: false",
        "telemetry:",
        "  shared_metrics:",
        "    enabled: false",
        "    send: false",
        "cron:",
        "  catch_up_missed: false",
        "kanban:",
        "  review_dispatch: false",
        "  dispatch_in_gateway: false",
        "gateway:",
        "  multiplex_profiles: false",
        ...(options.withPlatforms === false
            ? []
            : HERMES_MESSAGING_PLATFORM_IDS.flatMap((id) => [`  ${id}:`, "    enabled: false"])),
        "",
    );
    return lines.join("\n");
}

export interface HermesOverlayInput {
    /** Tests prove the bot guard: `false` writes the layer without the platform block. */
    disablePlatforms?: boolean;
    /** The private launch directory from `AcpProfile.prepareLaunch`. */
    dir: string;
    /** Environment the launch would get; `HERMES_HOME` names the account or the person's home. */
    env: NodeJS.ProcessEnv;
    /** Executable a stop must be run with. */
    command: string;
    /** Notes for the probe/log, e.g. a link the platform refused. */
    notes?: string[];
    /** Hermes' system managed scope (`hermes_cli/managed_scope.py:45-58`); tests override it. */
    systemManagedDir?: string;
}

/** Where an administrator's Hermes policy lives when `HERMES_MANAGED_DIR` names none. */
export const HERMES_SYSTEM_MANAGED_DIR = "/etc/hermes";

export interface HermesOverlay {
    env: Record<string, string>;
    /** False when the person's toolset list could not be read: `delegation` stays enabled. */
    delegationDisabled: boolean;
    release(): Promise<void>;
}

const exists = async (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

/** The login's own Hermes home: `HERMES_HOME`, else `~/.hermes`. */
export const hermesRealHome = (env: NodeJS.ProcessEnv): string =>
    env.HERMES_HOME?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || tmpdir(), ".hermes");

/** Create the launch home, links, managed config and environment. Throws only when the overlay itself cannot exist. */
export async function createHermesOverlay(input: HermesOverlayInput): Promise<HermesOverlay> {
    const realHome = hermesRealHome(input.env);
    const home = join(input.dir, "home");
    const managed = join(input.dir, "managed");
    const locks = join(input.dir, "locks");
    for (const path of [home, managed, locks]) await mkdir(path, { recursive: true, mode: 0o700 });
    const notes = input.notes ?? [];

    for (const name of HERMES_OVERLAY_LINKS) {
        const target = join(realHome, name);
        if (!await exists(target)) continue;
        const link = join(home, name);
        const directory = (await lstat(target)).isDirectory();
        try {
            await symlink(target, link, directory ? (process.platform === "win32" ? "junction" : "dir") : "file");
        } catch (error) {
            // Windows without the symlink privilege: a junction still covers a
            // directory; a file link has no equivalent, and copying the
            // person's `.env`/`auth.json` is not an option.
            if (directory && process.platform === "win32") {
                try {
                    await symlink(target, link, "junction");
                    continue;
                } catch { /* fall through to the note */ }
            }
            notes.push(`could not link ${name} into the launch home: ${(error as Error).message}`);
        }
    }
    const cache = join(realHome, HERMES_OVERLAY_COPY);
    if (await exists(cache)) await copyFile(cache, join(home, HERMES_OVERLAY_COPY)).catch((error: Error) => {
        notes.push(`could not copy ${HERMES_OVERLAY_COPY}: ${error.message}`);
    });

    // The union keeps every toolset the person already disabled; the managed
    // layer replaces a list, it does not append to it.
    const configPath = join(realHome, "config.yaml");
    const parsed = await readFile(configPath, "utf8")
        .then(parseUserDisabledToolsets, () => ({ ok: true as const, value: [] as string[] }));
    const disabledToolsets = parsed.ok
        ? [...new Set([...parsed.value, HERMES_DELEGATION_TOOLSET])]
        : [];
    if (!parsed.ok) notes.push(`native delegation stays enabled: the person's agent.disabled_toolsets could not be read (${parsed.reason})`);
    await writeFile(join(managed, "config.yaml"), hermesManagedConfig({
        disabledToolsets,
        withAgent: parsed.ok,
        withPlatforms: input.disablePlatforms !== false,
    }), { mode: 0o600 });

    // The managed scope is an administrator's policy layer: one directory, and
    // `HERMES_MANAGED_DIR` replaces `/etc/hermes` rather than adding to it
    // (`hermes_cli/managed_scope.py:45-58`). Where a policy already exists,
    // Polyth keeps it in force and gives up its own overrides instead of
    // silently swapping the administrator's rules for its own.
    const existingPolicy = input.env.HERMES_MANAGED_DIR?.trim()
        || (process.platform !== "win32" && await exists(input.systemManagedDir ?? HERMES_SYSTEM_MANAGED_DIR)
            ? input.systemManagedDir ?? HERMES_SYSTEM_MANAGED_DIR
            : undefined);
    if (existingPolicy) {
        notes.push(`an administrator's Hermes policy (${existingPolicy}) stays in force, so Polyth's overrides are not applied: native delegation and configured messaging bots stay as that policy and the person's config set them`);
    }
    const env: Record<string, string> = {
        HERMES_HOME: home,
        // An IT-style layer deep-merged over the person's config; `config.yaml`
        // itself is linked, never rewritten (`hermes_cli/managed_scope.py:132-180`).
        ...(existingPolicy ? {} : { HERMES_MANAGED_DIR: managed }),
        // The host-gateway rendezvous lock otherwise lands in the person's
        // `$XDG_STATE_HOME/hermes/gateway-locks` (`gateway/host_rendezvous.py:13`).
        HERMES_GATEWAY_LOCK_DIR: locks,
        // The real store, resolved, so whatever Hermes persists (launchers,
        // service units) names a path that outlives the launch. An inherited
        // override is the person's own choice and stays.
        ...(!input.env.HERMES_RUNTIME_DIR?.trim() && await exists(join(realHome, HERMES_TOOL_STORE))
            ? { HERMES_RUNTIME_DIR: await realpath(join(realHome, HERMES_TOOL_STORE)) }
            : {}),
    };

    return {
        env,
        delegationDisabled: parsed.ok && !existingPolicy,
        /**
         * The gateway is a setsid'd daemon: on Linux the launch's systemd scope
         * ends it, but on macOS (and anywhere the process group is not the
         * boundary) it escapes that group and outlives the viewer, so the stop
         * is what actually ends it. Best effort: a failed stop must not fail the
         * chat, and the next launch's own home starts nothing.
         */
        async release() {
            await exec(input.command, ["gateway", "stop", "--yes"], {
                timeout: 15_000,
                maxBuffer: 64 * 1024,
                env: { ...input.env, ...env },
            }).catch(() => undefined);
        },
    };
}
