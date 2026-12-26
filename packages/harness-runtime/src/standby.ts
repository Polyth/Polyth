// A process kept ready (docs/architecture/multi-harness.md#a-process-kept-ready).
//
// After a new chat started on a harness that declares `standby`, the pool
// reserves a fresh session id and starts that harness's runtime for it exactly
// as a chat's runtime is started: same context, same `beforeCreate`, same
// `createRuntime`, hence the same process authority and ownership record. The
// next new chat that is identical in everything that shaped that process is
// given the reserved id, so the process is its own from the first byte; no
// ownership is ever transferred. Any difference, doubt, exit or timeout
// discards the process through the ordinary release path.
import { createHash, randomUUID } from "node:crypto";
import type { AgentRuntime, HarnessContext, HarnessDiscovery, HarnessProvider } from "@polyth/contracts";

/** The durable note that a reserved id owns a process no chat has taken yet. */
export interface StandbyLedgerEntry {
    sessionId: string;
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId: string;
}

export interface StandbyPolicy {
    /** A process is dropped this long after the last new chat on its harness. */
    idleMs?: number;
    /** A process is started this long after a new chat, never during its start. */
    prepareDelayMs?: number;
    /** A start that has not answered by then is discarded. */
    warmTimeoutMs?: number;
    /** A check before a chat takes the process may take this long, no longer. */
    claimTimeoutMs?: number;
    /** A taken process no runtime acquisition asked for by then is discarded. */
    adoptTimeoutMs?: number;
    /** How often `allow` is asked again while a process waits. */
    pressureIntervalMs?: number;
    /** False while nothing may wait: the server is stopping or short of memory. */
    allow?(): boolean;
    /** False while the host has no idle processor. Nothing is started then, so
     *  a start in the background never competes with a chat's own; a process
     *  that already waits costs no processor time and stays. */
    spare?(): boolean;
    /** Written before the process starts, removed once a chat owns it or its
     *  release is proven. */
    ledger?: {
        record(entry: StandbyLedgerEntry): void | Promise<void>;
        remove(sessionId: string): void | Promise<void>;
    };
    /** What was staged for a reserved id no chat took is no longer needed. */
    discarded?(context: HarnessContext, harnessId: string): void | Promise<void>;
    newSessionId?(): string;
    log?(message: string): void;
    /** Why a waiting process was or was not given to a chat; off unless set. */
    trace?(message: string): void;
}

/** What the pool does for a reserved id exactly as it does for a chat. */
export interface StandbyHost {
    /** The registered provider, or undefined once it is gone or going. */
    provider(harnessId: string): HarnessProvider | undefined;
    /** The launch context a new chat with this id would get from the pool. */
    launchContext(provider: HarnessProvider, base: HarnessContext): Promise<HarnessContext>;
    /** `beforeCreate`: the context `createRuntime` receives and its revision. */
    prepare(provider: HarnessProvider, context: HarnessContext): Promise<{ context: HarnessContext; revision: string }>;
    create(provider: HarnessProvider, context: HarnessContext): Promise<AgentRuntime>;
    dispose(runtime: AgentRuntime): Promise<void>;
}

export type StandbyEvidence = Pick<HarnessDiscovery, "state" | "authenticated" | "message">;

/** A process a chat was given: the pool caches it under the reserved id. */
export interface StandbyClaim {
    sessionId: string;
    harnessId: string;
    provider: HarnessProvider;
    /** The context the process was created with. */
    context: HarnessContext;
    runtime: AgentRuntime;
    identity: string;
    createdAt: number;
    /** The native readiness this process reported when it was taken. */
    evidence: StandbyEvidence;
    verifiedAt: number;
}

type Waiting = {
    harnessId: string;
    provider: HarnessProvider;
    sessionId: string;
    key: string;
    state: "preparing" | "ready" | "claiming";
    createdAt: number;
    context?: HarnessContext;
    identity?: string;
    runtime?: AgentRuntime;
    work: Promise<void>;
    /** Settles once the start has either created the runtime or given up. */
    launched: Promise<void>;
    exit?: { dispose(): void };
    idleTimer?: ReturnType<typeof setTimeout>;
    discarding?: Promise<void>;
};

/** `like`: the last new chat, which the waiting process is prepared to resemble. */
type Use = { provider: HarnessProvider; base: HarnessContext; like: string; key: string; at: number };

const DEFAULTS = {
    idleMs: 3 * 60_000,
    prepareDelayMs: 1_500,
    warmTimeoutMs: 60_000,
    claimTimeoutMs: 2_500,
    adoptTimeoutMs: 60_000,
    pressureIntervalMs: 30_000,
};

/** Exact equality of everything Polyth itself decides for a launch. */
const standbyKey = (context: HarnessContext, harnessId: string): string => JSON.stringify([
    context.spaceId,
    context.actorUserId ?? "",
    context.projectId,
    context.cwd,
    harnessId,
    context.privateSession === true,
]);

/** A harness may keep a process ready only for a local chat that starts a
 *  native session of its own, on a provider that is not a Relay. */
export const standbyEligible = (provider: HarnessProvider, context: HarnessContext): boolean =>
    provider.standby !== undefined
    && !provider.descriptor.relay
    && (provider.runtimeLifetime ?? "session") === "session"
    && !context.remote
    && context.space !== undefined
    && context.privateHistoryDir === undefined
    && (context.nativeContinuity === undefined || context.nativeContinuity.verified === true);

/** Equal only when two launches hand the native process the same things. */
export async function standbyLaunchIdentity(
    provider: HarnessProvider,
    context: HarnessContext,
    revision: string,
): Promise<string> {
    const continuity = context.nativeContinuity;
    return createHash("sha256").update(JSON.stringify([
        provider.descriptor.id,
        context.spaceId,
        context.projectId,
        context.cwd,
        context.sessionId ?? "",
        context.remote === true,
        context.actorUserId ?? "",
        context.privateSession === true,
        context.privateHistoryDir ?? "",
        context.withoutAccountConnectors === true,
        continuity ? [continuity.verified, continuity.verified ? "" : continuity.nativeSessionId] : null,
        context.launchEnv ?? null,
        revision,
        await provider.standby!.launchIdentity(context),
    ])).digest("hex");
}

const bounded = <T>(work: Promise<T>, ms: number, what: string): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out`), { code: "timeout" })), ms);
    timer.unref?.();
    work.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error) => { clearTimeout(timer); reject(error); },
    );
});

export function createStandbyKeeper(host: StandbyHost, policy: StandbyPolicy = {}) {
    const settings = { ...DEFAULTS, ...Object.fromEntries(Object.entries(policy).filter(([, value]) => typeof value === "number")) } as typeof DEFAULTS;
    const waiting = new Map<string, Waiting>();
    const uses = new Map<string, Use>();
    const prepareTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const discards = new Set<Promise<void>>();
    let pressureTimer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    const log = (message: string) => { try { policy.log?.(message); } catch { /* diagnostics only */ } };
    const trace = (message: string) => { try { policy.trace?.(message); } catch { /* diagnostics only */ } };
    const allowed = (): boolean => {
        if (closed) return false;
        try { return policy.allow?.() ?? true; } catch { return false; }
    };

    const watchPressure = () => {
        if (waiting.size === 0) {
            if (pressureTimer) clearInterval(pressureTimer);
            pressureTimer = undefined;
            return;
        }
        if (pressureTimer) return;
        pressureTimer = setInterval(() => {
            if (allowed()) return;
            for (const entry of [...waiting.values()]) void discard(entry, "the host is short of memory");
        }, settings.pressureIntervalMs);
        pressureTimer.unref?.();
    };

    /** Ends a waiting process through the ordinary release path. Never throws. */
    const discard = (entry: Waiting, reason: string): Promise<void> => {
        if (entry.discarding) return entry.discarding;
        trace(`${entry.harnessId} process kept ready (${entry.sessionId}) dropped: ${reason}`);
        if (waiting.get(entry.harnessId) === entry) waiting.delete(entry.harnessId);
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.exit?.dispose();
        watchPressure();
        const work = (async () => {
            // A start still under way first reaches the point where its
            // process either exists or never will; a slow answer is not waited for.
            await entry.launched;
            await release(entry.provider, entry.sessionId, entry.context, entry.runtime, reason);
        })();
        entry.discarding = work;
        discards.add(work);
        void work.finally(() => discards.delete(work));
        return work;
    };

    /** Disposes the runtime, proves its process released and only then drops
     *  the ownership note. Returns whether release was proven. */
    const release = async (
        provider: HarnessProvider,
        sessionId: string,
        context: HarnessContext | undefined,
        runtime: AgentRuntime | undefined,
        reason: string,
    ): Promise<boolean> => {
        let proven = false;
        try {
            if (runtime) await host.dispose(runtime);
            proven = context ? await provider.standby!.reclaim(context) : true;
        }
        catch { proven = false; }
        if (context) {
            try { await policy.discarded?.(context, provider.descriptor.id); } catch { /* staged leftovers only */ }
        }
        if (proven) {
            try { await policy.ledger?.remove(sessionId); } catch { /* the next start reclaims it */ }
        }
        else log(`a ${provider.descriptor.id} process kept ready (${sessionId}) was dropped (${reason}) but its release is not proven; its record is kept`);
        return proven;
    };

    const armIdle = (entry: Waiting, lastUse: number) => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = setTimeout(
            () => { void discard(entry, "no new chat for a while"); },
            Math.max(0, lastUse + settings.idleMs - Date.now()),
        );
        entry.idleTimer.unref?.();
    };

    const prepare = (use: Use) => {
        const harnessId = use.provider.descriptor.id;
        const current = waiting.get(harnessId);
        if (current) {
            if (current.key === use.key && current.provider === use.provider) {
                armIdle(current, use.at);
                return;
            }
            // One per harness: the latest use is the best guess at the next.
            if (current.state === "claiming") return;
            void discard(current, "a chat started elsewhere");
        }
        if (!allowed() || host.provider(harnessId) !== use.provider) return;
        let spare = true;
        try { spare = policy.spare?.() ?? true; } catch { spare = false; }
        if (!spare) {
            trace(`${harnessId} process not kept ready: the host has no idle processor`);
            return;
        }
        const entry: Waiting = {
            harnessId,
            provider: use.provider,
            sessionId: policy.newSessionId?.() ?? randomUUID(),
            key: use.key,
            state: "preparing",
            createdAt: Date.now(),
            work: Promise.resolve(),
            launched: Promise.resolve(),
        };
        waiting.set(harnessId, entry);
        watchPressure();
        const gone = () => entry.discarding !== undefined || closed || host.provider(harnessId) !== use.provider;
        let launched!: () => void;
        entry.launched = new Promise<void>((resolve) => { launched = resolve; });
        entry.work = (async () => {
            const base: HarnessContext = { ...use.base, sessionId: entry.sessionId, likeSessionId: use.like };
            const launch = await host.launchContext(use.provider, base);
            if (gone()) throw new Error("it is no longer wanted");
            if (!standbyEligible(use.provider, launch) || standbyKey(launch, harnessId) !== use.key)
                throw new Error("the launch context changed");
            // The note is durable before anything is staged or started.
            entry.context = launch;
            await policy.ledger?.record({
                sessionId: entry.sessionId,
                spaceId: launch.spaceId,
                projectId: launch.projectId,
                cwd: launch.cwd,
                harnessId,
            });
            const prepared = await host.prepare(use.provider, launch);
            entry.context = prepared.context;
            entry.identity = await standbyLaunchIdentity(use.provider, prepared.context, prepared.revision);
            if (gone()) throw new Error("it is no longer wanted");
            entry.runtime = await host.create(use.provider, prepared.context);
            launched();
            entry.exit = use.provider.standby!.onExit(entry.runtime, () => { void discard(entry, "its process exited"); });
            await bounded(use.provider.standby!.warm(entry.runtime), settings.warmTimeoutMs, "harness start");
            if (gone()) throw new Error("it is no longer wanted");
            entry.state = "ready";
            trace(`${harnessId} process kept ready (${entry.sessionId}) after ${Date.now() - entry.createdAt} ms`);
            armIdle(entry, uses.get(harnessId)?.at ?? use.at);
        })();
        entry.work.catch((error: unknown) => {
            launched();
            if (entry.discarding) return;
            log(`a ${harnessId} process could not be kept ready: ${error instanceof Error ? error.message : String(error)}`);
            void discard(entry, "it did not start");
        });
    };

    return {
        /** A new chat acquired a runtime of `provider` with `context` (its
         *  launch context): a process for the same kind of chat may be useful. */
        used(provider: HarnessProvider, context: HarnessContext): void {
            if (closed || !standbyEligible(provider, context) || !context.sessionId) return;
            const harnessId = provider.descriptor.id;
            // Only what identifies the chat's place and person; the pool derives the rest again.
            const { sessionId: _sessionId, model: _model, launchEnv: _launchEnv, withoutAccountConnectors: _bare, nativeContinuity: _continuity, privateSession: _private, privateHistoryDir: _kept, ...base } = context;
            const use: Use = { provider, base, like: context.sessionId, key: standbyKey(context, harnessId), at: Date.now() };
            uses.set(harnessId, use);
            const current = waiting.get(harnessId);
            if (current && current.key === use.key && current.provider === provider) armIdle(current, use.at);
            const pending = prepareTimers.get(harnessId);
            if (pending) clearTimeout(pending);
            const timer = setTimeout(() => {
                prepareTimers.delete(harnessId);
                const latest = uses.get(harnessId);
                if (latest) prepare(latest);
            }, settings.prepareDelayMs);
            timer.unref?.();
            prepareTimers.set(harnessId, timer);
        },
        /** True while a process of this harness could be taken right now. */
        has(harnessId: string): boolean {
            return waiting.get(harnessId)?.state === "ready";
        },
        /**
         * Gives the waiting process of `provider` to a new chat described by
         * `base` (no session id yet), or undefined. The process is taken out
         * of the pool before anything is awaited, so it is offered once; a
         * chat it does not fit exactly, a failed check or a slow one discards
         * it. A process still starting is never waited for.
         */
        async claim(provider: HarnessProvider, base: HarnessContext): Promise<StandbyClaim | undefined> {
            const harnessId = provider.descriptor.id;
            const entry = waiting.get(harnessId);
            if (!entry || entry.state !== "ready" || closed) return undefined;
            entry.state = "claiming";
            if (entry.idleTimer) clearTimeout(entry.idleTimer);
            const refuse = (reason: string): undefined => {
                trace(`${harnessId} process kept ready (${entry.sessionId}) not taken: ${reason}`);
                void discard(entry, reason);
                return undefined;
            };
            if (entry.provider !== provider || host.provider(harnessId) !== provider) return refuse("the harness was replaced");
            try {
                const claim = await bounded((async (): Promise<StandbyClaim | string> => {
                    const launch = await host.launchContext(provider, { ...base, sessionId: entry.sessionId });
                    if (!standbyEligible(provider, launch) || standbyKey(launch, harnessId) !== entry.key)
                        return "the chat differs";
                    const prepared = await host.prepare(provider, launch);
                    if (await standbyLaunchIdentity(provider, prepared.context, prepared.revision) !== entry.identity)
                        return "the launch differs";
                    const evidence = await provider.standby!.verify(entry.runtime!, prepared.context);
                    if (evidence.state !== "ready" || evidence.authenticated === false)
                        return "the harness is not ready";
                    return {
                        sessionId: entry.sessionId,
                        harnessId,
                        provider,
                        context: entry.context!,
                        runtime: entry.runtime!,
                        identity: entry.identity!,
                        createdAt: entry.createdAt,
                        evidence,
                        verifiedAt: Date.now(),
                    };
                })(), settings.claimTimeoutMs, "the check of a process kept ready");
                if (typeof claim === "string") return refuse(claim);
                if (entry.discarding || closed) return refuse("it was dropped");
                // From here the pool owns it under the reserved id.
                waiting.delete(harnessId);
                entry.exit?.dispose();
                watchPressure();
                trace(`${harnessId} process kept ready (${entry.sessionId}) taken by a new chat`);
                return claim;
            }
            catch (error) {
                return refuse(error instanceof Error ? error.message : "its check failed");
            }
        },
        /** Releases a taken process the chat could not use after all. Resolves
         *  true only when its release is proven. */
        releaseClaim(claim: StandbyClaim, reason: string): Promise<boolean> {
            return release(claim.provider, claim.sessionId, claim.context, claim.runtime, reason);
        },
        /** The chat owns the process now; the note is no longer needed. */
        async adopted(claim: StandbyClaim): Promise<void> {
            try { await policy.ledger?.remove(claim.sessionId); } catch { /* reclaimed as owned at the next start */ }
        },
        /** Ends every waiting process of one harness (it is being disabled). */
        async discardHarness(harnessId: string): Promise<void> {
            const timer = prepareTimers.get(harnessId);
            if (timer) clearTimeout(timer);
            prepareTimers.delete(harnessId);
            uses.delete(harnessId);
            const entry = waiting.get(harnessId);
            if (entry) await discard(entry, "the harness was disabled");
        },
        /**
         * Notes a stopped server left behind. A note whose id became a chat
         * belongs to that chat's own recovery; any other names a process no
         * chat took, whose release is proven (and its record removed) here.
         */
        async reclaim(entries: readonly StandbyLedgerEntry[], resolve: (entry: StandbyLedgerEntry) => Promise<{ owned: true } | { owned: false; context: HarnessContext } | undefined>): Promise<void> {
            for (const entry of entries) {
                try {
                    const found = await resolve(entry);
                    if (!found) continue;
                    if (found.owned) {
                        await policy.ledger?.remove(entry.sessionId);
                        continue;
                    }
                    const provider = host.provider(entry.harnessId);
                    if (!provider?.standby) continue;
                    await release(provider, entry.sessionId, found.context, undefined, "the server restarted");
                }
                catch (error) {
                    log(`a ${entry.harnessId} process kept ready (${entry.sessionId}) could not be reclaimed: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        },
        /** Server shutdown: nothing waits, nothing starts, everything is released. */
        async dispose(): Promise<void> {
            closed = true;
            for (const timer of prepareTimers.values()) clearTimeout(timer);
            prepareTimers.clear();
            uses.clear();
            for (const entry of [...waiting.values()]) void discard(entry, "the server is stopping");
            if (pressureTimer) clearInterval(pressureTimer);
            pressureTimer = undefined;
            await Promise.allSettled([...discards]);
        },
        /** For tests and diagnostics: what waits now. */
        snapshot(): { harnessId: string; sessionId: string; state: Waiting["state"] }[] {
            return [...waiting.values()].map(({ harnessId, sessionId, state }) => ({ harnessId, sessionId, state }));
        },
        /** Resolves when no start or release is under way. */
        async settled(): Promise<void> {
            for (;;) {
                const work = [...[...waiting.values()].map((entry) => entry.work.catch(() => undefined)), ...discards];
                if (work.length === 0) return;
                await Promise.allSettled(work);
                if ([...waiting.values()].every((entry) => entry.state !== "preparing") && discards.size === 0) return;
            }
        },
    };
}

export type StandbyKeeper = ReturnType<typeof createStandbyKeeper>;
