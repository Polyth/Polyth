// Cold model discovery for an ACP agent, so the composer can offer models
// before a Polyth session exists. A profile may use a read-only connection
// extension; generic ACP agents fall back to metadata from a throwaway session.
//
// That is a process spawn, so it is cached and deduped per (harness, command
// version, auth state). An agent that needs a native sign-in reports
// `auth-required` with a reason rather than being retried in a loop.
import type { HarnessAvailabilityState, ModelDescriptor } from "@polyth/contracts";
import { acpModelDescriptors, nativeOptionValue, parseSessionConfig, type AcpModelIdCodec } from "./sessionConfig.ts";

interface AcpDiscoveryProbe {
  /** Opens a connection and returns either direct descriptors or raw session metadata. */
  open(signal?: AbortSignal): Promise<{
    result: unknown;
    models?: ModelDescriptor[];
    setConfigOption?(configId: string, value: string): Promise<unknown>;
    close(): Promise<void>;
  }>;
}

export interface AcpDiscoveryOptions {
  harnessId: string;
  /** Identity of the installed agent — a version bump invalidates the cache. */
  version: string;
  /** Auth-relevant identity, so a sign-in does not serve a stale answer. */
  authFingerprint: string;
  /** Project/runtime identity because ACP options may depend on cwd or account scope. */
  cacheIdentity?: string;
  probe: AcpDiscoveryProbe;
  /** The profile's model id translation, applied exactly as the runtime does. */
  modelIdCodec?: AcpModelIdCodec;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

export type AcpDiscoveryResult =
  | { state: "ready"; models: ModelDescriptor[] }
  | { state: Extract<HarnessAvailabilityState, "auth-required" | "degraded">; reason: string };

interface CacheEntry {
  value?: AcpDiscoveryResult;
  expiresAt: number;
  pending?: Promise<AcpDiscoveryResult>;
}

const cache = new Map<string, CacheEntry>();
const DEFAULT_TTL_MS = 5 * 60_000;
/** A refused sign-in is remembered longer: retrying cannot fix it. */
const AUTH_TTL_MS = 60_000;
/** A timeout or spawn failure is usually transient (cold agent, slow network).
 * Remember it briefly so the picker retries on the next open instead of being
 * stuck on the error for the full catalog TTL. */
const DEGRADED_TTL_MS = 20_000;
/** A cold `agent acp` plus a network round trip to list models can take well
 * over ten seconds on the first call; only give up once it is clearly stuck. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** The switch back to the starting model has a budget of its own: the probe
 * may already have spent the discovery budget when it runs. */
const RESTORE_TIMEOUT_MS = 5_000;

/** `promise`, or a rejection as soon as `signal` aborts. A late settlement is
 * absorbed, so an abandoned request never becomes an unhandled rejection. */
const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(new Error("aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    }, (error: unknown) => {
      signal.removeEventListener("abort", onAbort);
      reject(error);
    });
  });
};

const cacheKey = (options: AcpDiscoveryOptions): string =>
  JSON.stringify([options.harnessId, options.version, options.authFingerprint, options.cacheIdentity ?? ""]);

const withoutVariants = (model: ModelDescriptor): ModelDescriptor => {
  const { variants: _variants, defaultVariant: _defaultVariant, ...rest } = model;
  return rest;
};

/** Config options are dependent state: changing the model may add, remove, or
 * alter thought levels. Probe each model on the throwaway session instead of
 * claiming the current model's levels for every row. */
const discoverDescriptors = async (
  opened: Awaited<ReturnType<AcpDiscoveryProbe["open"]>>,
  harnessId: string,
  codec: AcpModelIdCodec | undefined,
  signal: AbortSignal,
): Promise<ModelDescriptor[]> => {
  if (opened.models) return opened.models;
  const initial = parseSessionConfig(opened.result, codec);
  const models = acpModelDescriptors(initial, harnessId, codec).map(withoutVariants);
  // The fresh session's controls say nothing about the other models: selecting
  // one may add a thought-level select that was absent here, so every model is
  // probed. The discovery budget, not a guess, bounds the cost; once it is
  // spent the catalog is still returned, and a model the probe did not reach
  // keeps no levels rather than borrowing another model's (Hermes: a ~13 s
  // cold `session/new`, then ~2 s per switch across 18 models).
  const select = initial.model;
  if (!select || !opened.setConfigOption) return models;
  let switched = false;
  for (const model of models) {
    if (signal.aborted) break;
    try {
      let result = opened.result;
      if (select.currentValue !== model.modelID) {
        switched = true;
        result = await untilAborted(opened.setConfigOption(select.id, nativeOptionValue(select, model.modelID)), signal);
      }
      const selected = acpModelDescriptors(parseSessionConfig(result, codec), harnessId, codec)
        .find((candidate) => candidate.modelID === model.modelID);
      if (selected?.variants?.length) model.variants = selected.variants;
    } catch {
      // Keep the model usable, but do not invent capabilities the agent did
      // not confirm for it.
    }
  }
  // An agent may save a model switch as the person's default even on this
  // throwaway session (Mistral Vibe writes `active_model` to its config.toml),
  // so the probe ends on the model the agent started on.
  if (switched && select.currentValue !== undefined) {
    try {
      await untilAborted(opened.setConfigOption(select.id, nativeOptionValue(select, select.currentValue)), AbortSignal.timeout(RESTORE_TIMEOUT_MS));
    } catch {
      // The catalog is already known; a refused switch back changes nothing here.
    }
  }
  return models;
};

export function invalidateAcpDiscovery(options?: Pick<AcpDiscoveryOptions, "harnessId" | "cacheIdentity">): void {
  if (!options) { cache.clear(); return; }
  for (const key of [...cache.keys()]) {
    const [harnessId, , , identity] = JSON.parse(key) as string[];
    if (harnessId === options.harnessId
        && (options.cacheIdentity === undefined || identity === options.cacheIdentity)) cache.delete(key);
  }
}

const authRefusal = (error: unknown): string | undefined => {
  const message = (error as { message?: string })?.message ?? "";
  const rpcCode = (error as { rpcCode?: number })?.rpcCode;
  if (rpcCode === -32000 || /auth|login|sign[ -]?in|credential|unauthori[sz]ed/i.test(message)) {
    return message.trim() || "authentication required";
  }
  return undefined;
};

export function discoverAcpModels(options: AcpDiscoveryOptions): Promise<AcpDiscoveryResult> {
  const now = options.now ?? Date.now;
  const key = cacheKey(options);
  const entry = cache.get(key);
  if (entry?.value && entry.expiresAt > now()) return Promise.resolve(entry.value);
  if (entry?.pending) return entry.pending;
  const pending = (async (): Promise<AcpDiscoveryResult> => {
    let session: Awaited<ReturnType<AcpDiscoveryProbe["open"]>> | undefined;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    timer.unref();
    try {
      const opened = options.probe.open(controller.signal);
      const timedOut = new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(Object.assign(
          new Error("ACP model discovery timed out"),
          { code: "discovery-unavailable" },
        )), { once: true });
      });
      void opened.then((late) => {
        if (controller.signal.aborted) void late.close().catch(() => {});
      }, () => {});
       session = await Promise.race([opened, timedOut]);
       // Past this point the catalog is known: the budget only cuts the
       // per-model probe short, it never discards the list.
       return {
         state: "ready",
         models: await discoverDescriptors(session, options.harnessId, options.modelIdCodec, controller.signal),
       };
    } catch (error) {
      const auth = authRefusal(error);
      if (auth) return { state: "auth-required", reason: auth };
      return {
        state: "degraded",
        reason: (error as { message?: string })?.message?.trim() || "the agent could not be started",
      };
    } finally {
      clearTimeout(timer);
      await session?.close().catch(() => {});
    }
  })();
  cache.set(key, { expiresAt: entry?.expiresAt ?? 0, pending });
  return pending.then((value) => {
    const ttl = value.state === "ready" ? DEFAULT_TTL_MS
      : value.state === "auth-required" ? AUTH_TTL_MS
      : DEGRADED_TTL_MS;
    if (cache.get(key)?.pending === pending) {
      cache.set(key, { value, expiresAt: now() + (options.ttlMs ?? ttl) });
    }
    return value;
  }, (error) => {
    if (cache.get(key)?.pending === pending) cache.delete(key);
    throw error;
  });
}
