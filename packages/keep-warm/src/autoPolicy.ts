// The automatic keep-warm policy: pure, browser-safe. After a person's turn,
// how long past that turn is the chat's prompt cache worth keeping warm?
//
// Measured on session histories: Claude Code writes a 1-hour cache and people
// pause after a turn for p50 6 min, p75 46 min, p90 7.5 h. Keeping warm 2 h
// after a turn rescues ~8% of pauses at ~0.4 keep-alives per pause, and each
// keep-alive saves ~3x its cost; past 2 h the marginal value falls to about
// break-even. For 5-minute caches anything past ~10-15 min loses money.
import type { SessionCacheFacts } from "@polyth/usage/session-cache";

/** Choices of the Space setting, in minutes past the turn; 0 = off. */
export const AUTO_KEEP_WARM_OPTIONS = [0, 30, 60, 120, 240, 480] as const;
export const AUTO_KEEP_WARM_DEFAULT_MINUTES = 120;
/** Caches shorter than this are "short" (5-minute tiers). */
export const SHORT_CACHE_TTL_MS = 30 * 60_000;
/** Short caches are kept at most this long past the turn: longer costs more than it saves. */
export const SHORT_CACHE_MAX_MINUTES = 10;
/** A smaller cached prefix is cheaper to re-write than to keep alive. */
export const AUTO_MIN_CACHED_TOKENS = 20_000;

export type AutoKeepWarmSkip = "off" | "no-cache" | "unknown-ttl" | "small-cache" | "within-ttl";

export const isAutoKeepWarmMinutes = (value: unknown): value is (typeof AUTO_KEEP_WARM_OPTIONS)[number] =>
  typeof value === "number" && (AUTO_KEEP_WARM_OPTIONS as readonly number[]).includes(value);

/**
 * When the automatic period ends for a chat whose turn just completed, or why
 * nothing should be armed. The window counts from the turn's last cache
 * activity. `within-ttl`: the cache itself outlives the window (a 1 h cache
 * with a 30 or 60 min window), so there is nothing to send.
 */
export function autoKeepWarmUntil(
  minutes: number,
  facts: SessionCacheFacts | null,
): { until: number } | { skip: AutoKeepWarmSkip } {
  if (!(minutes > 0)) return { skip: "off" };
  if (!facts) return { skip: "no-cache" };
  const { health } = facts;
  if (health.ttlMs === null) return { skip: "unknown-ttl" };
  if (health.cachedTokens < AUTO_MIN_CACHED_TOKENS) return { skip: "small-cache" };
  const effective = health.ttlMs < SHORT_CACHE_TTL_MS ? Math.min(minutes, SHORT_CACHE_MAX_MINUTES) : minutes;
  const until = health.lastActivityAt + effective * 60_000;
  if (health.lastActivityAt + health.ttlMs >= until) return { skip: "within-ttl" };
  return { until };
}
