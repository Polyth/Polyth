// Browser client of the keep-warm routes, shared by the composer's context
// card and the cache-expiry notice's provider.
import { sessionFetch } from "@polyth/session/web-api";
import type { KeepWarmStatus } from "../src/keepWarm.ts";

const ENDPOINT = "/api/keep-warm";

/** What the server knows about one chat's cache next to its keep-warm state. */
export interface KeepWarmView extends KeepWarmStatus {
  cache: { lastActivityAt: number; ttlMs: number | null; ttlBasis: string; cachedTokens: number } | null;
  auto: { minutes: number };
}

export function loadKeepWarm(sessionId: string, signal?: AbortSignal): Promise<KeepWarmView> {
  return sessionFetch<KeepWarmView>(`${ENDPOINT}?sessionId=${encodeURIComponent(sessionId)}`, signal ? { signal } : undefined);
}

/** Keeps the chat warm for `minutes` from now; 0 stops it. */
export function setKeepWarm(sessionId: string, minutes: number): Promise<KeepWarmView> {
  return sessionFetch<KeepWarmView>(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, minutes }),
  });
}
