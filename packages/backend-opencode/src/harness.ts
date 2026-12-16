import { isAbsolute } from "node:path";
import type { AgentRuntime, HarnessContext, HarnessDiscovery, HarnessProvider } from "@polyth/contracts";
import { brokenInstallProbe, harnessInstallBrokenOf } from "@polyth/harness-runtime/executable-discovery";
import { npmCliInstallCommand } from "@polyth/harness-runtime/installers";
import { CAPABILITIES } from "./index.ts";
import { inspectOpenCodeEngine, POLYTH_OPENCODE_BUNDLED_BIN_ENV, resolveOpenCodeBinary } from "./runtimeStorage.ts";

type RuntimeResolver = (context: HarnessContext) => Promise<AgentRuntime>;

const discoverRuntime = async (
    context: HarnessContext,
    resolveRuntime: RuntimeResolver,
): Promise<HarnessDiscovery> => {
    const engine = await resolveRuntime(context);
    const [models, agents, capabilities] = await Promise.all([
        engine.models(),
        engine.agents(),
        engine.capabilities(),
    ]);
    // Provider projection is on the interactive catalog path. Build it
    // in one pass instead of scanning the full model list for every
    // model (the previous map(... models.some(...)) was O(n²)).
    const providerMap = new Map<string, { id: string; name: string; connected: boolean }>();
    for (const model of models) {
        const current = providerMap.get(model.providerID);
        if (current) {
            if (model.connected === true) current.connected = true;
            // Preserve the old projection's ability to surface a
            // provider display name even when only a later model row
            // carries it.
            if (current.name === current.id && model.providerName) current.name = model.providerName;
            continue;
        }
        providerMap.set(model.providerID, {
            id: model.providerID,
            name: model.providerName ?? model.providerID,
            connected: model.connected === true,
        });
    }
    const providers = [...providerMap.values()];
    const hasUsableModel = models.some((model) => model.connected !== false);
    return {
        state: hasUsableModel ? "ready" : "setup-required",
        authenticated: hasUsableModel ? true : "unknown",
        ...(!hasUsableModel ? { message: "Configure an OpenCode provider before starting a conversation" } : {}),
        capabilities,
        catalog: { providers, models, agents, roles: agents },
    };
};

/** The composition root supplies its managed pool (config/restart interlocks).
 * Vendor discovery and native history stay in this package. */
export function createOpenCodeHarness(
    runtime: RuntimeResolver,
    releaseExecution?: NonNullable<HarnessProvider["releaseExecution"]>,
    /** Read-only fallback with authority separate from a project executor.
     * It is consulted only when project-aware discovery fails; execution and
     * native-history paths always remain on the primary runtime. */
    discoveryFallback?: (context: HarnessContext, primaryError: unknown) => Promise<AgentRuntime>,
    inspectConfiguration?: HarnessProvider["inspectConfiguration"],
): HarnessProvider {
    // The desktop app runs its own bundled OpenCode (resolveOpenCodeBinary);
    // `opencode upgrade` would update some other install on PATH, or none.
    const bundled = isAbsolute(process.env[POLYTH_OPENCODE_BUNDLED_BIN_ENV]?.trim() ?? "");
    return {
        descriptor: { id: "opencode", name: "OpenCode", integration: "HTTP / SSE", priority: 10, setupUrl: "https://opencode.ai/v2/docs", installCommand: npmCliInstallCommand("@opencode/cli", process.platform), ...(bundled ? { bundled } : { updateCommand: ["opencode", "upgrade"] }), releaseSource: { kind: "npm", package: "@opencode/cli" }, remoteHost: { binary: "opencode", installCommand: "curl -fsSL https://opencode.ai/v2/install | bash", sessions: true, localConfig: true } },
        runtimeLifetime: "workspace",
        staticFeatures: CAPABILITIES,
        ...(inspectConfiguration ? { inspectConfiguration } : {}),
        async probe(context) {
            if (context.remote)
                return { harnessId: "opencode", installed: true, authenticated: "unknown", healthy: true };
            try {
                const binary = await resolveOpenCodeBinary();
                const identity = await inspectOpenCodeEngine(binary.executablePath);
                // Detection is intentionally process-free. Provider/model setup
                // belongs to lazy detail discovery; opening chat must not boot a
                // runtime merely to populate a cosmetic settings count.
                return { harnessId: "opencode", installed: true, authenticated: "unknown", healthy: true, state: "unknown", version: identity.version };
            }
            catch (error) {
                const broken = harnessInstallBrokenOf(error);
                if (broken) return brokenInstallProbe("opencode", "OpenCode", broken);
                // Web and server installs ship no OpenCode. Say why installing
                // it is worth it: its free models need no account.
                return { harnessId: "opencode", installed: false, authenticated: "unknown", healthy: false, message: "Install OpenCode to enable this harness — its free models work without an account" };
            }
        },
        async discover(context) {
            try {
                return await discoverRuntime(context, runtime);
            }
            catch (primaryError) {
                if (!discoveryFallback) throw primaryError;
                return discoverRuntime(context, (fallbackContext) =>
                    discoveryFallback(fallbackContext, primaryError));
            }
        },
        createRuntime: runtime,
        ...(releaseExecution ? { releaseExecution } : {}),
        source: {
            async list(context) {
                const engine = await runtime(context);
                return (await engine.sessions()).map((s) => ({ ref: s.id, title: s.title, updatedAt: s.updatedAt }));
            },
            async *read(context, ref) {
                const engine = await runtime(context);
                if (!(await engine.sessions()).some((s) => s.id === ref))
                    throw Object.assign(new Error("native session not found"), { code: "not-found" });
                for (const message of await engine.history(ref))
                    yield { role: message.role, text: message.text };
            },
        },
    };
}
