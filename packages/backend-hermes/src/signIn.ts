// Whether a Hermes Agent login can run a turn.
//
// Hermes keeps its credentials in `$HERMES_HOME/auth.json` and `$HERMES_HOME/.env`
// (cli-config.yaml.example:2281), which Polyth must never read. What the agent
// itself answers on ACP `initialize` is the sign-in report: `build_auth_methods()`
// advertises the provider as an `AuthMethodAgent` only when
// `detect_provider()` resolves a usable credential, and always advertises the
// interactive terminal setup (`acp_adapter/auth.py:34-51`, wired at
// `acp_adapter/server.py:577-600`). Neither `session/new` nor `session/prompt`
// can answer it: a session is created without any credential
// (`acp_adapter/server.py:675-680`) and a prompt that cannot reach a provider is
// swallowed into `stop_reason: "end_turn"` (`acp_adapter/server.py:947-955`).
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessContext } from "@polyth/contracts";
import { connectAcp, type AcpAuthMethod, type AcpProfile } from "@polyth/backend-acp";
import type { HarnessAccountStatus } from "@polyth/harness-runtime/accounts";

/** The interactive `hermes setup` method: always advertised, never a sign-in. */
export const TERMINAL_SETUP_AUTH_METHOD_ID = "hermes-setup";

/**
 * Provider keys Hermes reads from the process environment when no `.env` is
 * found (`acp_adapter/entry.py:79-89` loads `$HERMES_HOME/.env`; the provider
 * resolver falls back to `<VENDOR>_API_KEY`, `hermes_cli/runtime_provider.py:484-516`).
 * Only their presence is checked, never their value.
 */
export const HERMES_PROVIDER_KEY_ENV = [
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "NOUS_API_KEY",
    "GEMINI_API_KEY", "GOOGLE_API_KEY", "ZAI_API_KEY", "HF_TOKEN",
] as const;

/** The user's own `HERMES_HOME`; `~/.hermes` when the environment names none. */
export const resolveHermesHome = (env: NodeJS.ProcessEnv = process.env): string =>
    env.HERMES_HOME?.trim() || join(env.HOME?.trim() || env.USERPROFILE?.trim() || tmpdir(), ".hermes");

/** A provider key in the launch environment is a login Hermes will use. */
export function environmentSignIn(env: NodeJS.ProcessEnv): HarnessAccountStatus | undefined {
    return HERMES_PROVIDER_KEY_ENV.some((name) => env[name]?.trim())
        ? { loggedIn: true, plan: "Provider API key" }
        : undefined;
}

/** What the `initialize` auth methods prove about the login. */
export function signInFromAuthMethods(methods: readonly AcpAuthMethod[]): HarnessAccountStatus {
    const provider = methods.find((method) => method.id !== TERMINAL_SETUP_AUTH_METHOD_ID);
    return provider ? { loggedIn: true, plan: provider.id } : { loggedIn: false };
}

/**
 * Ask the agent itself, without a session and without a model turn. The check
 * runs in a directory of its own so nothing lands in a project.
 */
export async function readHermesSignIn(profile: Pick<AcpProfile, "command" | "args" | "env" | "descriptor" | "probe">): Promise<HarnessAccountStatus> {
    const fromEnvironment = environmentSignIn(profile.env ?? process.env);
    if (fromEnvironment) return fromEnvironment;
    const cwd = join(tmpdir(), "polyth-hermes-sign-in-check");
    await mkdir(cwd, { recursive: true });
    let connection: Awaited<ReturnType<typeof connectAcp>>;
    try {
        connection = await connectAcp(profile as AcpProfile, { spaceId: "", projectId: "", cwd } as HarnessContext);
    } catch {
        return { loggedIn: "unknown" };
    }
    try {
        return signInFromAuthMethods(connection.authMethods ?? []);
    } finally {
        await connection.rpc.close().catch(() => {});
    }
}
