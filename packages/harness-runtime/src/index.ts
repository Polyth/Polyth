export {
  AGENT_BETA_ENV,
  AGENT_BETA_READ_ONLY_MESSAGE,
  agentBetaBlocksPermission,
  agentBetaEnabled,
  isFilesystemMutationPermission,
} from "./agentBeta.ts";
export {
    createProcessAuthority,
    isWorkspaceUnavailableError,
    workspaceUnavailableError,
    releaseProcessExecution,
    hasDurableProcessRelease,
    type ProcessAuthorityOptions,
    type ProcessAuthorityProof,
    type ProcessContainment,
    type ProcessContainmentController,
} from "./authority.ts";
export { releaseHarnessProcessExecution } from "./processAuthority.ts";
export { createStandbyKeeper, standbyEligible, standbyLaunchIdentity, type StandbyKeeper, type StandbyLedgerEntry, type StandbyPolicy } from "./standby.ts";
export { createStdioRpc, type RpcPeer } from "./rpc.ts";
export { withLaunchEnv, withLaunchSandboxPaths } from "./launchEnv.ts";
export { withFreshPath } from "@polyth/kernel/windows-path";
export { recordedNativeContinuity } from "./nativeContinuity.ts";
export {
  acknowledgeCapabilityApplication,
  captureCapabilityLaunch,
  capabilityRevision,
  createCapabilityContributionRegistry,
  createLaunchOverlayStore,
  desiredBundleRevision,
  mcpNativeNameCollision,
  overlayKey,
  packageCapabilityContributions,
  planHarnessCapabilities,
  provisioningTarget,
  provisioningTargetKey,
  releaseCapabilityLaunch,
  semanticCapabilityRevision,
  setCapabilityLaunchSink,
  setCapabilityReceiptSink,
} from "./capabilities.ts";
export type {
  CapabilityContributionRegistryOptions,
  CapabilityLaunchCapture,
  LaunchOverlayRecord,
  LaunchOverlayStore,
} from "./capabilities.ts";
export {
  composeTurnPrompt,
  deltaCost,
  deltaTokenUsage,
  isPlaceholderTitle,
  titleFromPrompt,
} from "./features.ts";
export { contextWindowTelemetry, normalizeTokenUsage } from "./telemetry.ts";
export {
  createSmallModelCliRunner,
  type SmallModelCliInvocation,
  type SmallModelCliOptions,
  type SmallModelCliRunner,
} from "./smallModelCli.ts";
// The canonical model/attachment control rules live on the contract surface so
// the browser can apply the same ones without importing this node-side
// package. Adapters keep one import site by re-exporting them here.
export {
  attachmentModality,
  effectiveAttachmentDelivery,
  effectiveAttachmentSupport,
  findModelDescriptor,
  harnessModels,
  resolveModelSelection,
  resolveVariantPreference,
  type ModelSelection,
} from "@polyth/contracts";
export {
  composeProjectedPrompt,
  planAttachmentDelivery,
  projectAttachmentText,
  projectAttachmentPdf,
  referenceAttachmentFile,
  projectAttachmentLink,
  storedAttachmentFile,
  materializeAttachmentText,
  PDF_PROJECTION_MAX_BYTES,
  TEXT_PROJECTION_MAX_BYTES,
  unsupportedAttachmentMessage,
  type AttachmentDeliveryInput,
  type AttachmentDeliveryPlan,
  type FileReferenceInput,
  type PdfProjectionInput,
  type TextProjection,
  type TextProjectionInput,
} from "./delivery.ts";
import { createStandbyKeeper, standbyEligible, standbyLaunchIdentity, type StandbyClaim, type StandbyKeeper, type StandbyPolicy } from "./standby.ts";
import type {
    AgentDescriptor,
    AgentRuntime,
    HarnessCapabilitySupport,
    HarnessAvailabilityState,
    HarnessContext,
    HarnessDescriptor,
    HarnessProbe,
    HarnessProvider,
    HarnessRegistry,
    HarnessRosterItem,
    HarnessSelection,
    HarnessSnapshot,
    RuntimeCapabilities,
    RuntimeSessionBinding,
    SessionProjection,
} from "@polyth/contracts";
export const harnessError = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const polythOwnedDelegationCapabilities = (capabilities: RuntimeCapabilities): RuntimeCapabilities =>
    ({ ...capabilities, subagents: false });

const polythOwnedDelegationAgents = (agents: readonly AgentDescriptor[] | undefined): AgentDescriptor[] | undefined =>
    agents?.filter((agent) => agent.mode !== "subagent");

export function harnessProviderById(registry: HarnessRegistry, id: string): HarnessProvider {
  const provider = registry.get(id);
  if (!provider) {
    throw harnessError("runtime-unavailable", `Harness ${id} is not registered`);
  }
  return provider;
}
export type HarnessPreferences = Record<string, {
    enabled?: boolean;
    priority?: number;
    title?: string;
    color?: string;
    /** New conversations on this harness are private sessions. */
    privateSessions?: boolean;
}>;
/** Whether new conversations on `descriptor` start private under these
 * preferences: only a harness that declares support can honour it. */
export const privateSessionsOn = (descriptor: Pick<HarnessDescriptor, "privateSessions">, preference: HarnessPreferences[string] | undefined): boolean =>
    descriptor.privateSessions === true && preference?.privateSessions === true;
/** The snapshot's view of the preference; absent for a harness without support. */
const privateSessionsPolicy = (descriptor: Pick<HarnessDescriptor, "privateSessions" | "keepsPrivateHistory">, preference: HarnessPreferences[string] | undefined): { privateSessions?: boolean; keepsPrivateHistory?: true } =>
    descriptor.privateSessions === true
        ? { privateSessions: preference?.privateSessions === true, ...(descriptor.keepsPrivateHistory ? { keepsPrivateHistory: true as const } : {}) }
        : {};
/** A Space's title and color for one harness, laid over its descriptor. */
export function harnessAppearance(descriptor: Pick<HarnessDescriptor, "name">, preference: HarnessPreferences[string] | undefined): { name: string; defaultName?: string; color?: string } {
    const title = typeof preference?.title === "string" ? preference.title.trim() : "";
    const color = typeof preference?.color === "string" && /^#[0-9a-f]{6}$/i.test(preference.color) ? preference.color.toLowerCase() : undefined;
    return {
        name: title || descriptor.name,
        ...(title && title !== descriptor.name ? { defaultName: descriptor.name } : {}),
        ...(color ? { color } : {}),
    };
}
export function harnessAvailability(probe: HarnessProbe): HarnessAvailabilityState {
    if (probe.state)
        return probe.state;
    if (!probe.installed)
        return /support|incompatible|not available here/i.test(probe.message ?? "") ? "incompatible" : "not-installed";
    if (!probe.healthy)
        return "offline";
    if (probe.authenticated === false)
        return "auth-required";
    return probe.authenticated === "unknown" ? "unknown" : "ready";
}
/** A sign-in end belongs to a login the CLI reports as signed in; once any
 *  answer says it is signed out, that date no longer describes anything. */
const withSignInExpiry = <T extends HarnessProbe>(availability: T): T => {
    if (availability.authExpiresAt === undefined) return availability;
    if (availability.authenticated !== false && harnessAvailability(availability) !== "auth-required") return availability;
    const { authExpiresAt: _ended, ...rest } = availability;
    return rest as T;
};
const runnable = (probe: HarnessProbe): boolean => {
    const state = harnessAvailability(probe);
    return probe.installed && probe.healthy && probe.authenticated !== false
        && state !== "starting" && state !== "auth-required" && state !== "setup-required" && state !== "partially-configured"
        && state !== "incompatible" && state !== "offline" && state !== "not-installed";
};
/** Readiness a native check can establish for an installed, answering
 * harness. Only these outcomes may stand in for a cheap probe's "unknown". */
const VERIFIABLE_STATES: ReadonlySet<HarnessAvailabilityState> = new Set(["ready", "auth-required", "setup-required", "partially-configured"]);
/** The last native readiness check of one installed harness version. */
type ReadinessEvidence = {
    state: HarnessAvailabilityState;
    authenticated?: boolean | "unknown";
    message?: string;
    at: number;
    version?: string;
};
/** Account presentation fields; a descriptor may compute them on read. */
const accountIdentity = (descriptor: HarnessDescriptor): Pick<HarnessDescriptor, "accountLabel" | "accounts" | "relay"> => ({
    ...(descriptor.accountLabel ? { accountLabel: descriptor.accountLabel } : {}),
    ...(descriptor.relay ? { relay: { family: descriptor.relay.family, ...(descriptor.relay.policy ? { policy: descriptor.relay.policy } : {}) } } : {}),
    ...(descriptor.accounts ? { accounts: { family: descriptor.accounts.family, endpoint: descriptor.accounts.endpoint } } : {}),
});
export function createHarnessRegistry(options: {
    /** A project no harness may probe, discover or run in (the people room). */
    refusesProject?: (projectId: string) => boolean;
} = {}) {
    /** Runs before any probe, discovery, cache entry or runtime. */
    const admit = (context: HarnessContext): void => {
        if (options.refusesProject?.(context.projectId)) throw harnessError("not-found", "project not found");
    };
    let policy: (context: HarnessContext) => Promise<HarnessPreferences> = async () => ({});
    let privateHistory: ((context: HarnessContext, harnessId: string) => Promise<string | undefined>) | undefined;
    let nativeResume: ((projection: SessionProjection, harnessId: string, unwritten?: boolean) => Promise<HarnessContext["nativeContinuity"]>) | undefined;
    const providers = new Map<string, HarnessProvider>();
    const unregistering = new Set<HarnessProvider>();
    const unregistrationListeners = new Set<(provider: HarnessProvider) => void | Promise<void>>();
    const unregistrationFlights = new WeakMap<HarnessProvider, Promise<void>>();
    const catalogChangeListeners = new Set<(harnessId: string) => void>();
    /** What a catalog offers, for telling one discovery from the next. Only
     *  the fields a list is built from: an adapter's volatile detail must not
     *  read as a change on every discovery. */
    const catalogIdentity = (snapshot: HarnessSnapshot | undefined): string | undefined => {
        const catalog = snapshot?.catalog;
        if (!catalog?.models)
            return undefined;
        return JSON.stringify([
            catalog.models.map((model) => [model.providerID, model.modelID, model.name ?? null, model.variants ?? null]),
            (catalog.agents ?? catalog.roles ?? []).map((agent) => agent.name),
        ]);
    };
    const snapshots = new Map<string, {
        current?: HarnessSnapshot;
        lastGood?: HarnessSnapshot;
        pending?: {
            detail: boolean;
            generation: number;
            promise: Promise<HarnessSnapshot>;
        };
        /** Last successful detail/discovery verification for current metadata. */
        detailedAt?: number;
        /** Snapshot revision whose auth/state was positively verified. Catalog
         * freshness alone is never execution-readiness proof. */
        readinessRevision?: string;
        /** What the last native check (detail discovery or the execution
         * boundary's refinement) established. A cheap probe that cannot see
         * sign-in reports "unknown"; within the detail trust window and for
         * the same installed version this answers for it in listings. */
        verified?: ReadinessEvidence;
        /** Invalidations and forced refreshes fence older asynchronous writes. */
        generation: number;
    }>();
    let revision = 0;
    const SNAPSHOT_TTL_MS = 15_000;
    /** How long a readiness answer from the executing process itself stands in
     *  for the execution boundary's own native check. */
    const EXECUTION_WITNESS_TTL_MS = 10_000;
    const DETAIL_TTL_MS = 5 * 60_000;
    const snapshotKey = (context: HarnessContext, harnessId: string) => JSON.stringify([
        context.spaceId,
        context.projectId,
        context.cwd,
        context.remote ?? false,
        harnessId,
        // A Relay resolves per person (its member accounts are that person's),
        // so its readiness and catalog must never be shared between the people
        // of a Space. Every other harness reads the same for everyone.
        providers.get(harnessId)?.descriptor.relay ? context.actorUserId ?? context.space?.userId ?? "" : "",
    ]);
    const list = () => [...providers.values()]
        .filter((provider) => !unregistering.has(provider))
        .sort((a, b) => a.descriptor.priority - b.descriptor.priority || a.descriptor.id.localeCompare(b.descriptor.id));
    const probeOne = async (provider: HarnessProvider, context: HarnessContext) => {
        try {
            return await provider.probe(context);
        }
        catch {
            return { harnessId: provider.descriptor.id, installed: false, authenticated: "unknown" as const, healthy: false, message: "Harness probe failed" };
        }
    };
    const capabilitySupportOne = async (provider: HarnessProvider, context: HarnessContext): Promise<HarnessCapabilitySupport | undefined> => {
        try {
            // Provisioner support is the canonical, process-free projection
            // used by snapshots; it must not start a runtime or discover native
            // state (see the public contract).
            return provider.provisioner ? await provider.provisioner.support(context) : undefined;
        }
        catch {
            // Capability support is advisory metadata. A broken optional
            // projection must not hide the harness availability snapshot.
            return undefined;
        }
    };
    return {
        configurePolicy(read: typeof policy) { policy = read; },
        admit,
        register(provider: HarnessProvider) {
            const id = provider.descriptor.id;
            if (!/^[a-z][a-z0-9-]*$/.test(id) || providers.has(id))
                throw harnessError("conflict", "invalid or duplicate harness id");
            providers.set(id, provider);
            return { dispose() {
                if (providers.get(id) !== provider) return;
                const existing = unregistrationFlights.get(provider);
                if (existing) return existing;
                unregistering.add(provider);
                const flight = Promise.resolve().then(async () => {
                    try {
                        // Fence the provider before asking lifecycle owners. If an
                        // owner rejects because live runtime leases still exist,
                        // the provider becomes visible again with its snapshots.
                        for (const listener of [...unregistrationListeners])
                            await listener(provider);
                        if (providers.get(id) !== provider) return;
                        providers.delete(id);
                        for (const key of snapshots.keys())
                            if (JSON.parse(key).at(-1) === id)
                                snapshots.delete(key);
                    } finally {
                        unregistering.delete(provider);
                        unregistrationFlights.delete(provider);
                    }
                });
                unregistrationFlights.set(provider, flight);
                return flight;
            } };
        },
        onUnregister(listener: (provider: HarnessProvider) => void | Promise<void>) {
            unregistrationListeners.add(listener);
            return { dispose() { unregistrationListeners.delete(listener); } };
        },
        /** Called with a harness id when a native discovery lists a different
         *  catalog than the previous one known for the same context. A first
         *  discovery is not a change. */
        onCatalogChange(listener: (harnessId: string) => void) {
            catalogChangeListeners.add(listener);
            return { dispose() { catalogChangeListeners.delete(listener); } };
        },
        providers: list,
        get(id: string) {
            const provider = providers.get(id);
            return provider && !unregistering.has(provider) ? provider : undefined;
        },
        probe: async (context: HarnessContext) => {
            admit(context);
            return Promise.all(list().map((provider) => probeOne(provider, context)));
        },
        async roster(context: HarnessContext): Promise<HarnessRosterItem[]> {
            admit(context);
            const preferences = await policy(context);
            return list().map((provider) => ({
                identity: {
                    id: provider.descriptor.id,
                    integration: provider.descriptor.integration,
                    ...accountIdentity(provider.descriptor),
                    ...harnessAppearance(provider.descriptor, preferences[provider.descriptor.id]),
                },
                policy: {
                    enabled: preferences[provider.descriptor.id]?.enabled ?? true,
                    priority: preferences[provider.descriptor.id]?.priority ?? provider.descriptor.priority,
                    autoSelect: provider.descriptor.autoSelect !== false,
                },
            }));
        },
        async snapshots(context: HarnessContext, options: { harnessId?: string; force?: boolean; detail?: boolean; verify?: boolean } = {}) {
            admit(context);
            const preferences = await policy(context);
            const selected = options.harnessId
                ? list().filter((provider) => provider.descriptor.id === options.harnessId)
                : list();
            const rows = await Promise.all(selected.map(async (provider): Promise<HarnessSnapshot> => {
                const key = snapshotKey(context, provider.descriptor.id);
                const entry = snapshots.get(key) ?? { generation: 0 };
                snapshots.set(key, entry);
                const generation = options.force ? ++entry.generation : entry.generation;
                // A forced probe can reflect an auth/config/runtime change.
                // Keep the old catalog only as presentation fallback while
                // making the next detail caller revalidate it.
                if (options.force) {
                    entry.detailedAt = undefined;
                    entry.verified = undefined;
                    provider.invalidateDiscovery?.(context);
                }
                const now = Date.now();
                const summaryFresh = entry.current
                    && now - entry.current.context.fetchedAt < SNAPSHOT_TTL_MS;
                const detailFresh = entry.current
                    && (provider.discover === undefined
                        || (entry.detailedAt !== undefined && now - entry.detailedAt < DETAIL_TTL_MS));
                const needsDetail = Boolean(options.detail && provider.discover
                    && (options.force || !detailFresh));
                // A verifying caller (Settings checking readiness) waits for
                // the native answer instead of a last-known catalog.
                const catalogPresentation = !options.force && !options.verify && needsDetail
                    ? (entry.current?.catalog?.models?.length
                        ? entry.current
                        : entry.lastGood?.catalog?.models?.length
                            ? entry.lastGood
                            : undefined)
                    : undefined;

                const refresh = async (
                    detail: boolean,
                    generation: number,
                    knownProbe?: HarnessProbe,
                ): Promise<HarnessSnapshot> => {
                    const currentAtStart = entry.current;
                    const lastGoodAtStart = entry.lastGood;
                    const checkedAt = Date.now();
                    const probe = knownProbe ?? await probeOne(provider, context);
                    const capabilitySupport = await capabilitySupportOne(provider, context);
                    let inspectedConfiguration;
                    try {
                        inspectedConfiguration = await provider.inspectConfiguration?.(context);
                    }
                    catch {
                        inspectedConfiguration = undefined;
                    }
                    let discovery;
                    let discoveryError: unknown;
                    if (detail && provider.discover) {
                        try {
                            discovery = await provider.discover(context);
                        }
                        catch (error) {
                            discoveryError = error;
                        }
                    }
                    const discoveryMessage = discoveryError instanceof Error ? discoveryError.message : String(discoveryError ?? "");
                    const probedState = harnessAvailability(probe);
                    // A cheap probe that cannot see sign-in answers "unknown".
                    // The last native check of this exact install answers for
                    // it within the detail trust window, so a listing does not
                    // fall back to "unknown" seconds after a check proved the
                    // harness ready (or signed out). A different version, a
                    // forced recheck or an unhealthy probe drops the evidence.
                    const evidence = entry.verified;
                    const carried = !detail && probedState === "unknown"
                        && probe.installed && probe.healthy && probe.authenticated !== false
                        && evidence !== undefined && checkedAt - evidence.at < DETAIL_TTL_MS
                        && evidence.version === probe.version
                        ? evidence
                        : undefined;
                    const state = discoveryError && /auth|login|sign[ -]?in|credential/i.test(discoveryMessage)
                        ? "auth-required" as const
                        : discoveryError && probe.healthy
                            ? "degraded" as const
                            : discovery?.state ?? carried?.state ?? probedState;
                    // The cheap probe's own message describes its "unknown"
                    // answer; carried evidence brings the checked message.
                    const { message: probeMessage, ...probeFields } = probe;
                    const message = discoveryError
                        ? discoveryMessage
                        : discovery?.message ?? (carried ? carried.message : probeMessage);
                    const availability = withSignInExpiry({
                        ...probeFields,
                        ...(discovery?.authenticated !== undefined
                            ? { authenticated: discovery.authenticated }
                            : carried?.authenticated !== undefined ? { authenticated: carried.authenticated } : {}),
                        ...(state === "auth-required" ? { authenticated: false as const } : {}),
                        ...(message ? { message } : {}),
                        // Only the discovery that found the blocker names its page.
                        ...(!discoveryError && discovery?.link && state !== "ready" ? { link: discovery.link } : {}),
                        state,
                        checkedAt,
                    });
                    const lastGood = lastGoodAtStart;
                    const degraded = discoveryError !== undefined || state === "offline" || state === "degraded";
                    // A cheap probe refresh must not erase metadata previously
                    // obtained by an explicit detail discovery. During an outage,
                    // use only the last successful snapshot as the fallback.
                    const retained = !detail
                        ? currentAtStart ?? lastGood
                        : degraded ? lastGood : undefined;
                    const discoveredCatalog = discovery?.catalog ? {
                        ...discovery.catalog,
                        ...(discovery.catalog.models ? { models: discovery.catalog.models.map((model) => ({ ...model, harnessId: provider.descriptor.id })) } : {}),
                        ...(discovery.catalog.agents ? { agents: discovery.catalog.agents.map((agent) => ({ ...agent, harnessId: provider.descriptor.id })) } : {}),
                        ...(discovery.catalog.roles ? { roles: discovery.catalog.roles.map((role) => ({ ...role, harnessId: provider.descriptor.id })) } : {}),
                    } : undefined;
                    const snapshot: HarnessSnapshot = {
                        identity: {
                            id: provider.descriptor.id,
                            name: provider.descriptor.name,
                            integration: provider.descriptor.integration,
                            ...(probe.version ? { version: probe.version } : {}),
                            ...accountIdentity(provider.descriptor),
                            ...(provider.plugins ? { nativePlugins: true as const } : {}),
                            ...(provider.skills ? { nativeSkills: true as const } : {}),
                        },
                        availability,
                        policy: {
                            enabled: preferences[provider.descriptor.id]?.enabled ?? true,
                            priority: preferences[provider.descriptor.id]?.priority ?? provider.descriptor.priority,
                            autoSelect: provider.descriptor.autoSelect !== false,
                            ...privateSessionsPolicy(provider.descriptor, preferences[provider.descriptor.id]),
                        },
                        ...(() => {
                            // A remote project's row describes its SSH host when
                            // its chats run there; set it up there, not here.
                            const descriptor = provider.descriptor;
                            const remote = context.remote === true && descriptor.remoteHost?.sessions === true && probe.runsHere !== true;
                            const installCommand = remote ? descriptor.remoteHost?.installCommand : descriptor.installCommand;
                            const signInCommand = remote ? descriptor.remoteHost?.signInCommand : descriptor.signInCommand;
                            return installCommand || signInCommand || descriptor.setupUrl || descriptor.updateCommand?.length
                                ? { setup: {
                                    ...(installCommand ? { installCommand } : {}),
                                    ...(signInCommand ? { signInCommand } : {}),
                                    ...(descriptor.updateCommand?.length ? { updateCommand: descriptor.updateCommand.join(" ") } : {}),
                                    ...(descriptor.setupUrl ? { setupUrl: descriptor.setupUrl } : {}),
                                } }
                                : {};
                        })(),
                        ...(discovery?.capabilities ?? retained?.capabilities ?? provider.staticFeatures
                            ? { capabilities: polythOwnedDelegationCapabilities(
                                (discovery?.capabilities ?? retained?.capabilities ?? provider.staticFeatures)!,
                              ) }
                            : {}),
                        ...(capabilitySupport ?? retained?.capabilitySupport
                            ? { capabilitySupport: capabilitySupport ?? retained?.capabilitySupport }
                            : {}),
                        ...(discoveredCatalog ?? retained?.catalog
                            ? { catalog: {
                                ...(discoveredCatalog ?? retained?.catalog)!,
                                ...((discoveredCatalog ?? retained?.catalog)!.agents
                                  ? { agents: polythOwnedDelegationAgents((discoveredCatalog ?? retained?.catalog)!.agents)! }
                                  : {}),
                              } }
                            : {}),
                        ...(() => {
                            const discoveredConfiguration = discovery?.controls
                                || discovery?.restartRequired !== undefined
                                || discovery?.pendingChanges !== undefined
                                ? {
                                    controls: discovery.controls ?? [],
                                    ...(discovery.restartRequired !== undefined ? { restartRequired: discovery.restartRequired } : {}),
                                    ...(discovery.pendingChanges !== undefined ? { pendingChanges: discovery.pendingChanges } : {}),
                                }
                                : undefined;
                            const inspected = inspectedConfiguration
                                && (inspectedConfiguration.restartRequired !== undefined || inspectedConfiguration.pendingChanges !== undefined)
                                ? { controls: retained?.configuration?.controls ?? [], ...inspectedConfiguration }
                                : undefined;
                            const configuration = discoveredConfiguration
                                ? { ...inspected, ...discoveredConfiguration }
                                : inspected ?? retained?.configuration;
                            return configuration ? { configuration } : {};
                        })(),
                        context: {
                            spaceId: context.spaceId,
                            projectId: context.projectId,
                            cwd: context.cwd,
                            ...(context.remote !== undefined ? { remote: context.remote } : {}),
                            revision: `${checkedAt}-${++revision}`,
                            fetchedAt: checkedAt,
                        },
                        ...(degraded && lastGood ? { stale: true } : {}),
                        ...(message ? { message } : {}),
                        ...(discovery?.native !== undefined
                            ? { native: discovery.native }
                            : retained?.native !== undefined ? { native: retained.native } : {}),
                    };
                    if (entry.generation === generation && snapshots.get(key) === entry) {
                        // A native discovery that lists something else than
                        // the one before it outdates every list built from the
                        // earlier catalog. Tell the owners of such lists after
                        // this entry is settled; they may invalidate it.
                        const before = detail && discoveredCatalog ? catalogIdentity(currentAtStart ?? lastGoodAtStart) : undefined;
                        if (before !== undefined && before !== catalogIdentity(snapshot)) {
                            const harnessId = provider.descriptor.id;
                            queueMicrotask(() => {
                                for (const listener of [...catalogChangeListeners]) {
                                    try {
                                        listener(harnessId);
                                    }
                                    catch { /* one owner's failure is not the registry's */ }
                                }
                            });
                        }
                        entry.current = snapshot;
                        // Only an answer is trusted for the detail window. A
                        // discovery that reported itself degraded (an ACP
                        // timeout returns, it does not throw) is a failure like
                        // a thrown one: trusting it let the next cheap probe
                        // turn it into a plain "unknown" with no catalog, and
                        // every detail read served that for five minutes.
                        if (detail && provider.discover && !degraded)
                            entry.detailedAt = checkedAt;
                        // Carried evidence is presentation: the execution
                        // boundary still refines an "unknown" probe natively.
                        entry.readinessRevision = !carried && state !== "unknown"
                            && availability.authenticated !== "unknown"
                            ? snapshot.context.revision
                            : undefined;
                        // The latest native answer always wins: a failed or
                        // inconclusive check revokes earlier evidence.
                        if (detail && provider.discover) {
                            entry.verified = discoveryError === undefined && VERIFIABLE_STATES.has(state)
                                ? {
                                    state,
                                    ...(availability.authenticated !== undefined ? { authenticated: availability.authenticated } : {}),
                                    // Only what the native check said; the probe's
                                    // note describes its own "unknown" answer.
                                    ...(discovery?.message ? { message: discovery.message } : {}),
                                    at: checkedAt,
                                    ...(probe.version !== undefined ? { version: probe.version } : {}),
                                }
                                : undefined;
                        }
                        if (!degraded && (state === "ready" || state === "unknown" || state === "partially-configured"))
                            entry.lastGood = snapshot;
                    }
                    return snapshot;
                };
                const scheduleRefresh = (): NonNullable<typeof entry.pending> => {
                    const previous = !options.force && needsDetail && entry.pending && !entry.pending.detail
                        ? entry.pending
                        : undefined;
                    const pending = {} as NonNullable<typeof entry.pending>;
                    const work = previous
                        ? previous.promise.then((summary) => refresh(
                            true,
                            generation,
                            summary.availability as HarnessProbe,
                        ))
                        : refresh(needsDetail, generation);
                    pending.detail = needsDetail;
                    pending.generation = generation;
                    pending.promise = work.finally(() => {
                        if (entry.pending === pending)
                            entry.pending = undefined;
                    });
                    entry.pending = pending;
                    return pending;
                };
                if (catalogPresentation) {
                    const upgradingSummary = entry.pending && needsDetail && !entry.pending.detail;
                    if (!upgradingSummary) {
                        if (!entry.pending?.detail)
                            scheduleRefresh();
                        return { ...catalogPresentation, stale: true };
                    }
                }
                if (!options.force && entry.pending && (!needsDetail || entry.pending.detail))
                    return entry.pending.promise;
                if (!options.force && summaryFresh && (!options.detail || detailFresh))
                    return entry.current!;

                return scheduleRefresh().promise;
            }));
            // Title, color and the private-sessions preference need no probe: a
            // cached snapshot takes the current ones.
            return rows.map((row) => {
                const descriptor = providers.get(row.identity.id)?.descriptor;
                if (!descriptor) return row;
                const { defaultName: _defaultName, color: _color, ...identity } = row.identity;
                const { privateSessions: _privateSessions, ...policy } = row.policy;
                return {
                    ...row,
                    identity: { ...identity, ...harnessAppearance(descriptor, preferences[descriptor.id]) },
                    policy: { ...policy, ...privateSessionsPolicy(descriptor, preferences[descriptor.id]) },
                };
            });
        },
        invalidate(match: Partial<Pick<HarnessContext, "spaceId" | "projectId" | "cwd" | "remote">> & { harnessId?: string } = {}) {
            for (const [key, entry] of snapshots) {
                const [spaceId, projectId, cwd, remote, harnessId] = JSON.parse(key) as [string, string, string, boolean, string];
                if (match.spaceId !== undefined && match.spaceId !== spaceId)
                    continue;
                if (match.projectId !== undefined && match.projectId !== projectId)
                    continue;
                if (match.cwd !== undefined && match.cwd !== cwd)
                    continue;
                if (match.remote !== undefined && match.remote !== remote)
                    continue;
                if (match.harnessId !== undefined && match.harnessId !== harnessId)
                    continue;
                entry.generation += 1;
                entry.current = undefined;
                entry.lastGood = undefined;
                entry.detailedAt = undefined;
                entry.readinessRevision = undefined;
                entry.verified = undefined;
                entry.pending = undefined;
            }
        },
        /** Set by the harness-runtime package while it is enabled: rebuilds a
         *  native transcript Polyth removed, then checks whether a new process
         *  of `harnessId` may continue the session's native session. */
        configureNativeResume(prepare: ((projection: SessionProjection, harnessId: string, unwritten?: boolean) => Promise<HarnessContext["nativeContinuity"]>) | undefined) { nativeResume = prepare; },
        /** `unwritten`: `projection` describes a new chat whose row does not
         *  exist yet (a process kept ready); the answer is the one that row
         *  will get, and nothing is read or restored under its id. */
        async prepareNativeResume(projection: SessionProjection, harnessId: string, unwritten?: boolean): Promise<HarnessContext["nativeContinuity"]> {
            try {
                return await nativeResume?.(projection, harnessId, unwritten);
            }
            catch {
                // A failed rebuild or check never blocks a resume; the runtime
                // only promises no continuity for that native session.
                return projection.backendSessionId ? { verified: false, nativeSessionId: projection.backendSessionId } : undefined;
            }
        },
        /** Set by the harness-runtime package while it is enabled: where a
         *  private chat's native conversation is kept. */
        configurePrivateHistory(open: ((context: HarnessContext, harnessId: string) => Promise<string | undefined>) | undefined) { privateHistory = open; },
        async privateHistoryDir(context: HarnessContext, harnessId: string): Promise<string | undefined> {
            if (!context.privateSession || context.remote || !context.sessionId || !context.space) return undefined;
            if (providers.get(harnessId)?.descriptor.keepsPrivateHistory !== true) return undefined;
            // Without the folder the chat runs as a private one that is not kept.
            return privateHistory?.(context, harnessId).catch(() => undefined);
        },
        async privateSessions(context: HarnessContext, harnessId: string) {
            admit(context);
            const provider = providers.get(harnessId);
            if (!provider || unregistering.has(provider)) return false;
            return privateSessionsOn(provider.descriptor, (await policy(context))[harnessId]);
        },
        /**
         * `witness`: the native readiness check the runtime pool just made on
         * the very process that will run this chat (a process kept ready,
         * standby.ts). It answers for that harness instead of a second native
         * check on a throwaway process, only while it is seconds old. A
         * witness is only ever a positive answer: a process that reports
         * anything else is never offered, and this method then checks as usual.
         */
        async resolve(context: HarnessContext, selection: HarnessSelection, stickyId?: string, checked?: { witness?: { harnessId: string; at: number } }) {
            admit(context);
            const id = selection.mode === "pinned" ? selection.harnessId : stickyId;
            const preferences = await policy(context);
            const ordered = list().filter((p) => preferences[p.descriptor.id]?.enabled !== false).sort((a, b) => (preferences[a.descriptor.id]?.priority ?? a.descriptor.priority) - (preferences[b.descriptor.id]?.priority ?? b.descriptor.priority) || a.descriptor.id.localeCompare(b.descriptor.id));
            const wanted = (selection.mode === "pinned"
                ? ordered.filter((p) => p.descriptor.id === id)
                : [...ordered.filter((p) => p.descriptor.id === id), ...ordered.filter((p) => p.descriptor.id !== id)].filter((p) => p.descriptor.autoSelect !== false));
            // A Relay runs on one of the acting person's member accounts: it is
            // replaced by the members its policy would try now, in order. Auto
            // never reaches one (`autoSelect: false`), and a persisted route
            // is an exact lookup that never comes through here.
            let relayed: HarnessProvider | undefined;
            let relayUntil: number | undefined;
            const expanded: HarnessProvider[] = [];
            for (const provider of wanted) {
                if (selection.mode !== "pinned" || !provider.descriptor.relay || !provider.relay) {
                    expanded.push(provider);
                    continue;
                }
                relayed = provider;
                const plan = await provider.relay.plan(context, stickyId);
                relayUntil = plan.exhaustedUntil;
                for (const memberId of plan.candidates) {
                    const member = providers.get(memberId);
                    // The person's Relay membership is its own opt-in: a member
                    // `enabled: false` in Harness Settings is hidden from the
                    // direct picker and Auto (how a Space keeps an account for
                    // Relay only), not banned from running through the Relay
                    // the person deliberately added it to. Account access rules
                    // were already applied by the family's own plan.
                    if (member && !member.descriptor.relay && !unregistering.has(member)) expanded.push(member);
                }
            }
            const candidates = expanded;
            // Why the last candidate was passed over; a pinned selection reports it
            // instead of an anonymous "unavailable".
            let why = "";
            const witness = checked?.witness;
            for (const provider of candidates) {
                if (witness && witness.harnessId === provider.descriptor.id && !provider.descriptor.relay) {
                    const age = Date.now() - witness.at;
                    if (age >= 0 && age < EXECUTION_WITNESS_TTL_MS) return provider;
                }
                const cache = snapshots.get(snapshotKey(context, provider.descriptor.id));
                const current = cache?.current;
                if (current && Date.now() - current.context.fetchedAt < SNAPSHOT_TTL_MS) {
                    const cachedProbe = current.availability as HarnessProbe;
                    if (!runnable(cachedProbe)) {
                        why = cachedProbe.message ?? `cached ${harnessAvailability(cachedProbe)}`;
                        continue;
                    }
                    // Detail discovery already proved readiness for this exact
                    // context. Re-running probe/discover here was the main warm
                    // harness-switch tax and could start OpenCode just to select
                    // a runtime that was already known-good.
                    const readinessVerified = provider.discover === undefined
                        || cache?.readinessRevision === current.context.revision;
                    if (readinessVerified)
                        return provider;
                }
                let probe = await probeOne(provider, context);
                if (providers.get(provider.descriptor.id) !== provider || unregistering.has(provider))
                    continue;
                if (!runnable(probe)) {
                    why = probe.message ?? harnessAvailability(probe);
                    continue;
                }
                // At the actual execution boundary, refine unknown readiness
                // so Auto cannot select a harness that discovery identifies as
                // unauthenticated or setup-incomplete.
                if (provider.discover && (probe.state === "unknown" || probe.authenticated === "unknown")) {
                    try {
                        const discovery = await provider.discover(context);
                        if (providers.get(provider.descriptor.id) !== provider || unregistering.has(provider))
                            continue;
                        probe = {
                            ...probe,
                            ...(discovery.authenticated !== undefined ? { authenticated: discovery.authenticated } : {}),
                            ...(discovery.state !== undefined ? { state: discovery.state } : {}),
                            ...(discovery.message ? { message: discovery.message } : {}),
                        };
                        const refinedState = harnessAvailability(probe);
                        if (cache) {
                            cache.verified = VERIFIABLE_STATES.has(refinedState)
                                ? {
                                    state: refinedState,
                                    ...(probe.authenticated !== undefined ? { authenticated: probe.authenticated } : {}),
                                    ...(discovery.message ? { message: discovery.message } : {}),
                                    at: Date.now(),
                                    ...(probe.version !== undefined ? { version: probe.version } : {}),
                                }
                                : undefined;
                        }
                        if (cache?.current) {
                            const checkedAt = Date.now();
                            const refined = {
                                ...cache.current,
                                availability: withSignInExpiry({ ...cache.current.availability, ...probe, checkedAt }),
                                context: {
                                    ...cache.current.context,
                                    revision: `${checkedAt}-${++revision}`,
                                    fetchedAt: checkedAt,
                                },
                            };
                            cache.current = refined;
                            cache.readinessRevision = probe.state !== "unknown"
                                && probe.authenticated !== "unknown"
                                ? refined.context.revision
                                : undefined;
                            // This path verified execution readiness only. It did
                            // not materialize catalog/capabilities/configuration,
                            // so a later detail=1 request must still discover them.
                        }
                    }
                    catch (error) {
                        if (cache) cache.verified = undefined;
                        why = error instanceof Error ? error.message : String(error);
                        continue;
                    }
                }
                if (runnable(probe))
                    return provider;
            }
            if (relayed)
                throw harnessError("runtime-unavailable", `Every account in ${relayed.descriptor.name} is out of limits or unavailable${relayUntil !== undefined ? ` until ${new Date(relayUntil).toISOString()}` : ""}${why ? ` (${why.slice(0, 200)})` : ""}`);
            throw harnessError("runtime-unavailable", selection.mode === "pinned" ? `Selected harness ${selection.harnessId} is unavailable${why ? ` (${why.slice(0, 200)})` : ""}`
                : "No compatible harness is ready. Open Harnesses in Settings to set one up.");
        },
    };
}
/** The registry chooses factories; AgentRuntime remains the execution seam.
 * Persisted routes are exact lookups, never Auto fallback while old authority
 * may be alive. Only a new, not-yet-admitted session may try another factory. */
export interface RuntimeAcquisitionInfo {
    warmRuntimeHit?: boolean;
    runtimeSpawnMs?: number;
}

type HarnessCacheEntry = {
    sessionId: string;
    spaceId: string;
    cwd: string;
    harnessId: string;
    lifetime: "session" | "workspace";
    /** When the lease began creating its runtime (epoch ms): a lease created
     * before an update finished still runs the previous build. */
    createdAt: number;
    pending: Promise<AgentRuntime>;
    runtime?: AgentRuntime;
    acquisitionInfo?: RuntimeAcquisitionInfo;
    releasing?: Promise<void>;
    /** Set while this lease is a process kept ready that a new chat was given
     * and its first acquisition has not yet confirmed (see standby.ts). */
    standby?: StandbyClaim & { settling?: Promise<boolean>; timer?: ReturnType<typeof setTimeout> };
};

const harnessCacheKey = (
    spaceId: string,
    projectId: string,
    cwd: string,
    sessionId: string,
    harnessId: string,
): string => JSON.stringify([spaceId, projectId, cwd, sessionId, harnessId]);

export function createHarnessPool(options: {
    /** `admit` is `createHarnessRegistry`'s refusal of a project no harness runs in. */
    registry: HarnessRegistry & { admit?(context: HarnessContext): void };
    context(projectId: string, cwd?: string, sessionId?: string): Promise<HarnessContext>;
    legacyHarnessId: string;
    /** Runs before a new runtime is constructed. Provisioning uses this hook;
     *  what it returns is added to the context `createRuntime` receives. */
    beforeCreate?: (provider: HarnessProvider, context: HarnessContext) => Promise<void | (Pick<HarnessContext, "launchEnv" | "withoutAccountConnectors"> & {
        /** Names everything staged for this launch; equal only for an equal set. */
        launchRevision?: string;
    })>;
    /** Keeping one process per harness ready for the next new chat
     *  (standby.ts). Absent: none is ever kept. */
    standby?: StandbyPolicy;
    /** Physical owners can refine factory reuse with per-acquisition evidence. */
    acquisitionInfo?: (provider: HarnessProvider, context: HarnessContext, runtime: AgentRuntime) => RuntimeAcquisitionInfo | undefined;
    /** Physical owner may retain a shared runtime with other bindings/executions. */
    releaseRuntime?: (runtime: AgentRuntime, dispose: () => Promise<void>) => Promise<void>;
    /** Package shutdown may unregister providers before the shared pool drains. */
    allowProviderUnregistration?: () => boolean;
}) {
    const cached = new Map<string, HarnessCacheEntry>();
    const failedRetirements = new Map<string, HarnessCacheEntry[]>();
    const retiringEntries = new Set<HarnessCacheEntry>();
    const runtimeLocations = new WeakMap<AgentRuntime, string>();
    const delegationEnforced = new WeakSet<AgentRuntime>();
    const disposals = new WeakMap<AgentRuntime, Promise<void>>();
    const unregisterSubscription = options.registry.onUnregister?.(async (provider) => {
        // A process kept ready is nobody's chat: it never holds a harness in place.
        await standbyKeeper()?.discardHarness(provider.descriptor.id);
        if (options.allowProviderUnregistration?.()) return;
        const harnessId = provider.descriptor.id;
        const liveEntries = [...cached.values(), ...retiringEntries]
            .filter((entry) => entry.harnessId === harnessId).length;
        const failedEntries = [...failedRetirements.values()].flat()
            .filter((entry) => entry.harnessId === harnessId).length;
        if (liveEntries || failedEntries) {
            throw harnessError(
                "conflict",
                `Cannot disable ${harnessId} while ${liveEntries + failedEntries} runtime lease${liveEntries + failedEntries === 1 ? "" : "s"} still reference it`,
            );
        }
    });
    const enforceDelegation = (runtime: AgentRuntime): AgentRuntime => {
        if (delegationEnforced.has(runtime)) return runtime;
        delegationEnforced.add(runtime);
        const capabilities = typeof runtime.capabilities === "function"
            ? runtime.capabilities.bind(runtime)
            : undefined;
        if (capabilities) {
            runtime.capabilities = async () => polythOwnedDelegationCapabilities(await capabilities());
        }
        const agents = typeof runtime.agents === "function"
            ? runtime.agents.bind(runtime)
            : undefined;
        if (agents) {
            runtime.agents = async () => polythOwnedDelegationAgents(await agents()) ?? [];
        }
        return runtime;
    };
    const disposeOnce = (runtime: AgentRuntime): Promise<void> => {
        let pending = disposals.get(runtime);
        if (!pending) {
            // Start synchronously so a shared owner's occupancy check and fence
            // cannot admit a new binding between those two steps.
            pending = (async () => runtime.dispose())();
            disposals.set(runtime, pending);
        }
        return pending;
    };
    const available = async (entry: HarnessCacheEntry): Promise<AgentRuntime> => {
        const runtime = await entry.pending;
        if (entry.releasing) {
            await entry.releasing;
            throw harnessError("runtime-unavailable", "Session runtime was released; retry with the current workspace");
        }
        return runtime;
    };
    /** `beforeCreate` for one launch: the context `createRuntime` receives. */
    const prepareLaunch = async (provider: HarnessProvider, context: HarnessContext): Promise<{ context: HarnessContext; revision: string }> => {
        const prepared = await options.beforeCreate?.(provider, context);
        if (!prepared) return { context, revision: "" };
        const { launchRevision, ...additions } = prepared;
        return { context: { ...context, ...additions }, revision: launchRevision ?? "" };
    };
    /** `createRuntime` and what the pool records about every runtime it made. */
    const construct = async (provider: HarnessProvider, context: HarnessContext): Promise<AgentRuntime> => {
        const runtime = enforceDelegation(await provider.createRuntime(context));
        if (disposals.has(runtime)) {
            throw harnessError("runtime-unavailable", "Provider returned a released runtime");
        }
        const location = JSON.stringify([
            context.spaceId,
            context.projectId,
            context.cwd,
            provider.descriptor.id,
        ]);
        const priorLocation = runtimeLocations.get(runtime);
        if (priorLocation !== undefined && priorLocation !== location) {
            throw harnessError(
                "runtime-unavailable",
                `Harness ${provider.descriptor.id} reused one runtime facade across workspace locations`,
            );
        }
        runtimeLocations.set(runtime, location);
        Object.defineProperty(runtime, "harnessId", { value: provider.descriptor.id, configurable: true });
        if (context.privateSession) Object.defineProperty(runtime, "privateSession", { value: true, configurable: true });
        return runtime;
    };
    /** The launch context of a chat that starts a native session of its own. */
    const newSessionLaunchContext = async (provider: HarnessProvider, context: HarnessContext, projection: SessionProjection, unwritten: boolean): Promise<HarnessContext> => {
        const base = provider.descriptor.privateSessions === true
            && await options.registry.privateSessions?.(context, provider.descriptor.id)
            ? { ...context, privateSession: true as const }
            : context;
        const nativeContinuity = await options.registry.prepareNativeResume?.(projection, provider.descriptor.id, unwritten);
        const privateHistoryDir = await options.registry.privateHistoryDir?.(base, provider.descriptor.id);
        return {
            ...base,
            ...(nativeContinuity ? { nativeContinuity } : {}),
            ...(privateHistoryDir ? { privateHistoryDir } : {}),
        };
    };
    const standbyKeeper = (): StandbyKeeper | undefined => standby;
    const standby: StandbyKeeper | undefined = options.standby ? createStandbyKeeper({
        provider: (harnessId) => options.registry.get(harnessId),
        launchContext: (provider, base) => newSessionLaunchContext(provider, base, {
            id: base.sessionId!,
            projectId: base.projectId,
        } as SessionProjection, true),
        prepare: prepareLaunch,
        create: construct,
        dispose: disposeOnce,
    }, options.standby) : undefined;
    /** Leases a new chat was given and has not acquired yet, by its id. */
    const claims = new Map<string, HarnessCacheEntry>();
    /**
     * The first acquisition of a chat that was given a process kept ready.
     * The chat's row exists now, so the launch it would get is computed from
     * it and compared with the launch that process got. Equal: the lease is
     * the chat's. Anything else: the process is released with proof before a
     * normal start; an unproven release keeps the session fenced.
     */
    const settleClaim = (entry: HarnessCacheEntry, key: string, context: HarnessContext, provider: HarnessProvider): Promise<boolean> => {
        const claim = entry.standby!;
        claim.settling ??= (async () => {
            const claimKey = harnessCacheKey(claim.context.spaceId, claim.context.projectId, claim.context.cwd, claim.sessionId, claim.harnessId);
            let fits = false;
            try {
                if (claimKey === key && claim.provider === provider && standbyEligible(provider, context)) {
                    const prepared = await prepareLaunch(provider, context);
                    fits = await standbyLaunchIdentity(provider, prepared.context, prepared.revision) === claim.identity;
                }
            }
            catch { fits = false; }
            if (claim.timer) clearTimeout(claim.timer);
            claims.delete(claim.sessionId);
            options.standby?.trace?.(`${claim.harnessId} process kept ready (${claim.sessionId}) ${fits ? "is the chat's" : "does not fit the chat's row"}`);
            if (fits && cached.get(claimKey) === entry) {
                entry.standby = undefined;
                entry.acquisitionInfo = { warmRuntimeHit: true };
                await standby!.adopted(claim);
                return true;
            }
            if (cached.get(claimKey) === entry) cached.delete(claimKey);
            retiringEntries.add(entry);
            try {
                if (!await standby!.releaseClaim(claim, "the chat differs from it"))
                    failedRetirements.set(claim.sessionId, [...(failedRetirements.get(claim.sessionId) ?? []), entry]);
            }
            finally { retiringEntries.delete(entry); }
            return false;
        })();
        return claim.settling;
    };
    const get = async (context: HarnessContext, provider: HarnessProvider) => {
        // Pinned and persisted routes reach a factory without a registry read.
        options.registry.admit?.(context);
        // Resolution can await native probes. Its result must still name the
        // registered provider when the runtime lease is acquired.
        if (options.registry.get(provider.descriptor.id) !== provider)
            throw harnessError("runtime-unavailable", `Harness ${provider.descriptor.id} is no longer registered`);
        const sessionId = context.sessionId ?? "";
        const claimed = sessionId ? claims.get(sessionId) : undefined;
        if (claimed) await settleClaim(claimed, harnessCacheKey(context.spaceId, context.projectId, context.cwd, sessionId, provider.descriptor.id), context, provider);
        if (failedRetirements.has(sessionId) || [...retiringEntries].some((entry) => entry.sessionId === sessionId))
            throw harnessError("runtime-unavailable", "The previous session runtime has not been released");
        const releasing = [...cached.values()].find(entry => entry.sessionId === sessionId && entry.releasing);
        if (releasing) {
            await releasing.releasing;
            throw harnessError("runtime-unavailable", "Session runtime release is pending; retry with the current workspace");
        }
        const key = harnessCacheKey(context.spaceId, context.projectId, context.cwd, sessionId, provider.descriptor.id);
        let entry = cached.get(key);
        if (!entry) {
            const created: HarnessCacheEntry = {
                sessionId,
                spaceId: context.spaceId,
                cwd: context.cwd,
                harnessId: provider.descriptor.id,
                lifetime: provider.runtimeLifetime ?? "session",
                createdAt: Date.now(),
                pending: Promise.resolve(undefined as unknown as AgentRuntime),
            };
            created.pending = (async () => {
                const prepared = await prepareLaunch(provider, context);
                if (options.registry.get(provider.descriptor.id) !== provider)
                    throw harnessError("runtime-unavailable", `Harness ${provider.descriptor.id} is no longer registered`);
                const runtime = await construct(provider, prepared.context);
                if (cached.get(key) === created) {
                    created.runtime = runtime;
                    // Telemetry is observational; a failed observer cannot
                    // strand a successfully constructed execution authority.
                    try { created.acquisitionInfo = options.acquisitionInfo?.(provider, context, runtime); } catch { /* diagnostic only */ }
                    created.acquisitionInfo ??= created.lifetime === "session" ? { warmRuntimeHit: false } : undefined;
                }
                return runtime;
            })();
            entry = created;
            cached.set(key, entry);
            created.pending.catch(() => { if (cached.get(key) === created) cached.delete(key); });
        }
        return available(entry);
    };
    /** Drops a lease a chat was given but never acquired. */
    const abandonClaim = async (sessionId: string, reason: string): Promise<void> => {
        const entry = claims.get(sessionId);
        const claim = entry?.standby;
        if (!entry || !claim || claim.settling) return;
        if (claim.timer) clearTimeout(claim.timer);
        claims.delete(sessionId);
        const key = harnessCacheKey(claim.context.spaceId, claim.context.projectId, claim.context.cwd, claim.sessionId, claim.harnessId);
        if (cached.get(key) === entry) cached.delete(key);
        retiringEntries.add(entry);
        try {
            if (!await standby!.releaseClaim(claim, reason))
                failedRetirements.set(sessionId, [...(failedRetirements.get(sessionId) ?? []), entry]);
        }
        finally { retiringEntries.delete(entry); }
    };
    return {
        /**
         * The id a new chat should take, when a process of `harnessId` is kept
         * ready for exactly this Space, person, project and directory and has
         * just answered that it is ready; otherwise undefined, and the chat
         * starts as usual. The caller creates the chat under that id; its
         * first runtime acquisition then confirms the match from the chat's
         * own row (`settleClaim`). An id that never becomes a chat is released
         * by `abandonStandby` or, failing that, after a bounded wait.
         */
        async claimStandby(input: { projectId: string; cwd?: string; harnessId: string; actorUserId?: string }): Promise<string | undefined> {
            if (!standby?.has(input.harnessId)) return undefined;
            const provider = options.registry.get(input.harnessId);
            if (!provider?.standby) return undefined;
            let claim: StandbyClaim | undefined;
            try {
                const base = await options.context(input.projectId, input.cwd);
                options.registry.admit?.(base);
                const { actorUserId: _actor, ...place } = base;
                claim = await standby.claim(provider, { ...place, ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}) });
            }
            catch (error) {
                options.standby?.trace?.(`${input.harnessId} process kept ready not offered: ${error instanceof Error ? error.message : String(error)}`);
                return undefined;
            }
            if (!claim) return undefined;
            const entry: HarnessCacheEntry = {
                sessionId: claim.sessionId,
                spaceId: claim.context.spaceId,
                cwd: claim.context.cwd,
                harnessId: claim.harnessId,
                lifetime: "session",
                createdAt: claim.createdAt,
                pending: Promise.resolve(claim.runtime),
                runtime: claim.runtime,
                standby: claim,
            };
            cached.set(harnessCacheKey(claim.context.spaceId, claim.context.projectId, claim.context.cwd, claim.sessionId, claim.harnessId), entry);
            claims.set(claim.sessionId, entry);
            const sessionId = claim.sessionId;
            entry.standby!.timer = setTimeout(() => { void abandonClaim(sessionId, "its chat never started"); }, options.standby?.adoptTimeoutMs ?? 60_000);
            entry.standby!.timer.unref?.();
            return sessionId;
        },
        /** The chat `claimStandby` named an id for was not created after all. */
        abandonStandby: (sessionId: string) => abandonClaim(sessionId, "its chat was not created"),
        /** The keeper itself, for the server's start-up reclaim and for tests. */
        standby: standbyKeeper,
        /** Canonical leases protect native creation before event wiring binds
         * the session to the physical owner. Utility/catalog leases do not. */
        hasSessionLease(runtime: AgentRuntime): boolean {
            for (const entry of cached.values()) if (entry.sessionId && entry.runtime === runtime) return true;
            for (const entry of retiringEntries) if (entry.sessionId && entry.runtime === runtime) return true;
            for (const entries of failedRetirements.values()) {
                if (entries.some(entry => entry.sessionId && entry.runtime === runtime)) return true;
            }
            return false;
        },
        /** Canonical sessions holding a live (not releasing) lease on `harnessId` in one Space. */
        liveSessionIds(spaceId: string, harnessId: string): string[] {
            return [...new Set([...cached.values()]
                .filter((entry) => entry.sessionId && !entry.releasing && entry.spaceId === spaceId && entry.harnessId === harnessId)
                .map((entry) => entry.sessionId))];
        },
        /** Canonical sessions holding a live lease on `harnessId` in any Space:
         * a running CLI locks its executable machine-wide on Windows.
         * `createdBefore` keeps only leases created before that time, the
         * ones an update that finished then left on the previous build. */
        liveSessionIdsForHarness(harnessId: string, filter: { createdBefore?: number } = {}): string[] {
            return [...new Set([...cached.values()]
                .filter((entry) => entry.sessionId && !entry.releasing && entry.harnessId === harnessId
                    && (filter.createdBefore === undefined || entry.createdAt < filter.createdBefore))
                .map((entry) => entry.sessionId))];
        },
        /** Metadata for the first acquisition of this exact canonical lease. */
        acquisitionInfo(runtime: AgentRuntime, sessionId: string): RuntimeAcquisitionInfo | undefined {
            const location = runtimeLocations.get(runtime);
            if (!location) return undefined;
            const [spaceId, projectId, cwd, harnessId] = JSON.parse(location) as [string, string, string, string];
            const entry = cached.get(harnessCacheKey(spaceId, projectId, cwd, sessionId, harnessId));
            if (entry?.runtime !== runtime) return undefined;
            return entry?.acquisitionInfo ? { ...entry.acquisitionInfo } : undefined;
        },
        /** Read cached/discovered metadata for all harnesses in one project context. */
        async harnessSnapshots(
            projectId: string,
            cwd?: string,
            snapshotOptions: { harnessId?: string; force?: boolean; detail?: boolean } = {},
        ) {
            const context = await options.context(projectId, cwd);
            return options.registry.snapshots(context, snapshotOptions);
        },
        async forProject(projectId: string, cwd?: string, targetHarnessId?: string) {
            const context = await options.context(projectId, cwd);
            return get(context, await options.registry.resolve(context, targetHarnessId
                ? { mode: "pinned", harnessId: targetHarnessId }
                : { mode: "auto" }));
        },
        async forSession(projection: SessionProjection, cwd: string, targetHarnessId?: string) {
            const context: HarnessContext = {
                ...await options.context(projection.projectId, cwd, projection.id),
                model: projection.model,
            };
            /** Private sessions are a harness setting (keep the harness's own
             *  history off the disk), not a property of the conversation. The
             *  current native leg keeps the mode it was created with: a private
             *  leg has no transcript in the harness's history to resume. A new
             *  leg on another harness follows that harness's own setting, and a
             *  harness without support simply runs its ordinary launch. */
            const currentHarnessId = projection.resolvedHarnessId
                ?? (projection.backendSessionId ? options.legacyHarnessId : undefined);
            const sessionContext = async (provider: HarnessProvider): Promise<HarnessContext> => {
                if (projection.backendSessionId && provider.descriptor.id === currentHarnessId) {
                    return projection.privateSession && provider.descriptor.privateSessions === true
                        ? { ...context, privateSession: true }
                        : context;
                }
                if (provider.descriptor.privateSessions !== true) return context;
                return await options.registry.privateSessions?.(context, provider.descriptor.id)
                    ? { ...context, privateSession: true }
                    : context;
            };
            /** A native transcript Polyth removed comes back, byte for byte,
             *  before a new runtime resumes or reads it; the check after it
             *  decides whether that runtime may promise continuity. */
            const launchContext = async (provider: HarnessProvider): Promise<HarnessContext> => {
                const base = await sessionContext(provider);
                const nativeContinuity = await options.registry.prepareNativeResume?.(projection, provider.descriptor.id);
                const privateHistoryDir = await options.registry.privateHistoryDir?.(base, provider.descriptor.id);
                return {
                    ...base,
                    ...(nativeContinuity ? { nativeContinuity } : {}),
                    ...(privateHistoryDir ? { privateHistoryDir } : {}),
                };
            };
            const existingId = targetHarnessId ?? projection.resolvedHarnessId
                ?? (projection.backendSessionId ? options.legacyHarnessId : undefined);
            const selection = existingId ? { mode: "pinned" as const, harnessId: existingId } : projection.harness ?? { mode: "auto" as const };
            // Once a route has native state, probe failure must not select another
            // engine or prevent the provider from reconciling/releasing that state.
            if (existingId) {
                const existing = cached.get(harnessCacheKey(context.spaceId, context.projectId, context.cwd, context.sessionId ?? "", existingId));
                if (existing) return available(existing);
                const provider = options.registry.providers().find((p) => p.descriptor.id === existingId);
                if (!provider)
                    throw harnessError("runtime-unavailable", `Harness ${existingId} is not registered`);
                return get(await launchContext(provider), provider);
            }
            // A chat that was given a process kept ready brings that process's
            // own readiness answer, seconds old, for exactly that harness.
            const claim = claims.get(projection.id)?.standby;
            const witness = claim && selection.mode === "pinned" && selection.harnessId === claim.harnessId
                ? { witness: { harnessId: claim.harnessId, at: claim.verifiedAt } }
                : undefined;
            const first = await options.registry.resolve(context, selection, undefined, witness);
            try {
                const launch = await launchContext(first);
                const runtime = await get(launch, first);
                // A new chat just started here: the next one may want the same.
                standby?.used(first, launch);
                return runtime;
            }
            catch (error) {
                if (selection.mode === "pinned")
                    throw error;
                // Construction is before native creation/admission. A failed factory
                // must dispose its process; persisted native routes never use this path.
                for (const other of options.registry.providers()) {
                    if (other === first || other.descriptor.autoSelect === false)
                        continue;
                    try {
                        const ready = await options.registry.resolve(context, { mode: "pinned", harnessId: other.descriptor.id });
                        return await get(await launchContext(ready), ready);
                    }
                    catch { /* isolate a broken optional factory */ }
                }
                throw error;
            }
        },
        async releaseSessionExecution(
            projection: SessionProjection,
            binding: RuntimeSessionBinding,
            operationId: string,
        ) {
            const harnessId = projection.resolvedHarnessId
                ?? (projection.backendSessionId ? options.legacyHarnessId : undefined);
            if (!harnessId)
                return undefined;
            const provider = options.registry.get(harnessId);
            if (!provider?.releaseExecution)
                return undefined;
            const context = {
                ...await options.context(projection.projectId, binding.location.directory, projection.id),
                model: projection.model,
            };
            return provider.releaseExecution(context, binding, operationId);
        },
        async resolve(projection: SessionProjection, cwd: string, selection: HarnessSelection) {
            const context = {
                ...await options.context(projection.projectId, cwd, projection.id),
                model: projection.model,
            };
            return (await options.registry.resolve(context, selection, projection.resolvedHarnessId)).descriptor.id;
        },
        async releaseSession(sessionId: string) {
            const entries = [...cached].filter(([, entry]) => entry.sessionId === sessionId);
            const results = await Promise.allSettled(entries.map(([key, entry]) => {
                entry.releasing ??= (async () => {
                    const runtime = entry.runtime ?? await entry.pending;
                    // Cached canonical sessions are leases even for providers
                    // without an additional physical occupancy controller.
                    let others: HarnessCacheEntry[];
                    do {
                        others = [...cached.values()].filter(other => other.sessionId !== sessionId && !other.releasing);
                        await Promise.all(others.map(other => other.pending.catch(() => undefined)));
                        // A lookup may have arrived while construction settled.
                        // Include it before deciding this is the last lease.
                    } while ([...cached.values()].some(other => other.sessionId !== sessionId
                        && !other.releasing && !others.includes(other)));
                    if (!others.some(other => other.runtime === runtime)) {
                        if (options.releaseRuntime) await options.releaseRuntime(runtime, () => disposeOnce(runtime));
                        else await disposeOnce(runtime);
                    }
                    if (cached.get(key) === entry) cached.delete(key);
                })();
                // Failed disposal deliberately keeps the source cache fenced.
                return entry.releasing;
            }));
            const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
            if (errors.length) throw new AggregateError(errors, "session runtime release failed");
        },
        /** Whether any runtime of this canonical session is cached, starting,
         *  or still being released: its native transcript may be in use. */
        hasSessionRuntime(sessionId: string): boolean {
            const ofSession = (entry: HarnessCacheEntry) => entry.sessionId === sessionId;
            return [...cached.values()].some(ofSession)
                || [...retiringEntries].some(ofSession)
                || (failedRetirements.get(sessionId)?.length ?? 0) > 0;
        },
        /** Every live lease of this canonical session is session-lifetime. */
        isSessionScoped(sessionId: string): boolean {
            const entries = [...cached.values()].filter((entry) => entry.sessionId === sessionId && !entry.releasing);
            return entries.length > 0 && entries.every((entry) => entry.lifetime === "session");
        },
        forgetSession(sessionId: string) {
            for (const [key, entry] of cached) {
                if (entry.sessionId === sessionId && !entry.releasing) cached.delete(key);
            }
        },
        async retireSession(sessionId: string) {
            const retiring = [...(failedRetirements.get(sessionId) ?? [])];
            failedRetirements.delete(sessionId);
            for (const [key, entry] of cached) {
                if (entry.sessionId !== sessionId) continue;
                cached.delete(key);
                retiring.push(entry);
            }
            if (retiring.length === 0) return;
            // Cache removal is not execution-release proof. Keep these leases
            // visible to package disable until disposal settles.
            for (const entry of retiring) retiringEntries.add(entry);
            const settled = await Promise.allSettled(retiring.map((entry) => entry.pending));
            // Never await unrelated factories: a hung provider for one session
            // must not prevent another session from releasing its own lease.
            const remaining = new Set([...cached.values()].flatMap((entry) =>
                entry.runtime ? [entry.runtime] : []));
            const disposed = new Set<AgentRuntime>();
            const errors: unknown[] = [];
            const retry: HarnessCacheEntry[] = [];
            for (let index = 0; index < settled.length; index += 1) {
                const result = settled[index]!;
                // A rejected factory produced no runtime to leak.
                if (result.status === "rejected") continue;
                const runtime = result.value;
                if (retiring[index]!.lifetime === "workspace" || remaining.has(runtime) || disposed.has(runtime)) continue;
                disposed.add(runtime);
                try { await runtime.dispose(); } catch (error) {
                    retry.push(retiring[index]!);
                    errors.push(error);
                }
            }
            if (retry.length > 0) failedRetirements.set(sessionId, retry);
            for (const entry of retiring) retiringEntries.delete(entry);
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) throw new AggregateError(errors, "harness session retirement failed");
        },
        /** Release the project-scoped utility leases (titles, commit messages,
         * recaps, ...) acquired in one workspace directory. Canonical session
         * leases are owned by their session lifecycle and stay untouched; a
         * runtime still shared with any other lease is only uncached. Used when
         * the directory itself is about to be deleted. */
        async retireWorkspace(cwd: string) {
            const normalize = (path: string) => {
                let end = path.length;
                while (end > 0 && (path[end - 1] === "/" || path[end - 1] === "\\")) end--;
                return path.slice(0, end) || path;
            };
            const target = normalize(cwd);
            const retiring: HarnessCacheEntry[] = [];
            for (const [key, entry] of cached) {
                if (entry.sessionId || normalize(entry.cwd) !== target) continue;
                cached.delete(key);
                retiring.push(entry);
            }
            if (retiring.length === 0) return;
            for (const entry of retiring) retiringEntries.add(entry);
            try {
                const settled = await Promise.allSettled(retiring.map((entry) => entry.pending));
                const remaining = new Set([...cached.values()].flatMap((entry) =>
                    entry.runtime ? [entry.runtime] : []));
                const disposed = new Set<AgentRuntime>();
                const errors: unknown[] = [];
                for (const result of settled) {
                    // A rejected factory produced no runtime to leak.
                    if (result.status === "rejected") continue;
                    const runtime = result.value;
                    if (remaining.has(runtime) || disposed.has(runtime)) continue;
                    disposed.add(runtime);
                    try {
                        if (options.releaseRuntime) await options.releaseRuntime(runtime, () => disposeOnce(runtime));
                        else await disposeOnce(runtime);
                    } catch (error) {
                        errors.push(error);
                    }
                }
                if (errors.length === 1) throw errors[0];
                if (errors.length > 1) throw new AggregateError(errors, "harness workspace retirement failed");
            } finally {
                for (const entry of retiring) retiringEntries.delete(entry);
            }
        },
        forgetRuntime(runtime: AgentRuntime) {
            for (const [key, entry] of cached) {
                if (entry.runtime === runtime) cached.delete(key);
            }
        },
        async dispose() {
            await unregisterSubscription?.dispose();
            for (const entry of claims.values()) if (entry.standby?.timer) clearTimeout(entry.standby.timer);
            claims.clear();
            // Waiting processes are released with proof; leases follow below.
            await standby?.dispose();
            const seen = new Set<AgentRuntime>();
            const entries = [
                ...cached.values(),
                ...[...failedRetirements.values()].flat(),
            ];
            const jobs = entries.map(async (entry) => {
                const runtime = entry.runtime ?? await entry.pending;
                if (seen.has(runtime)) return;
                seen.add(runtime);
                await disposeOnce(runtime);
            });
            cached.clear();
            failedRetirements.clear();
            const results = await Promise.allSettled(jobs);
            const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) throw new AggregateError(errors, "harness runtime disposal failed");
        },
    };
}
