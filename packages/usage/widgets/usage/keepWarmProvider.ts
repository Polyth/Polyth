// Seam between the cache-expiry notice and the keep-warm package. Usage cannot
// import keep-warm (keep-warm depends on usage), so keep-warm's web entry
// registers a provider here while it is enabled; with none registered the
// notice offers no keep-warm actions and does not suppress itself.

/** Shorter periods the cache-expiry notice offers, in minutes. */
export const KEEP_WARM_NOTICE_PERIODS = [15, 30, 60] as const;

export interface CacheKeepWarmProvider {
  status(sessionId: string): Promise<{ active: boolean; until?: number } | null>;
  start(sessionId: string, minutes: number): Promise<{ until?: number }>;
}

let provider: CacheKeepWarmProvider | undefined;

/** Registers the provider; returns the unregister function. */
export function registerCacheKeepWarm(next: CacheKeepWarmProvider): () => void {
  provider = next;
  return () => { if (provider === next) provider = undefined; };
}

export const cacheKeepWarmProvider = (): CacheKeepWarmProvider | undefined => provider;
