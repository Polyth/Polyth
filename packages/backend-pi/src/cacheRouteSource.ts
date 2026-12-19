/**
 * A Pi extension that lets chats with the same Polyth instructions share the
 * provider's prompt cache.
 *
 * OpenCode routes each request by `x-opencode-session`, which Pi sets to its
 * own session id, so every chat lands on its own backend and no chat can read
 * the cached head another chat wrote, even when the bytes are identical.
 * Measured 2026-12-19 on opencode-go/deepseek-v4.1-flash with Polyth's
 * instructions in the system prompt: 0 cached tokens on a new chat's first
 * request with per-session keys; 28,928 of 61,049 (cost halved) with one key.
 *
 * The key comes from `POLYTH_PI_CACHE_ROUTE` (a hash of the Space and the
 * instruction text; see serverEntry.ts). The header is only replaced where Pi
 * already sends it, so no other provider receives it.
 */
export const PI_CACHE_ROUTE_SOURCE = [
  "const HEADER = \"x-opencode-session\";",
  "export default function polythCacheRoute(pi) {",
  "  const key = process.env.POLYTH_PI_CACHE_ROUTE;",
  "  if (!key) return;",
  "  pi.on(\"before_provider_headers\", (event) => {",
  "    const headers = event?.headers;",
  "    if (!headers) return;",
  "    const name = Object.keys(headers).find((entry) => entry.toLowerCase() === HEADER);",
  "    if (name === undefined || headers[name] === null || headers[name] === undefined) return;",
  "    headers[name] = key;",
  "  });",
  "}",
  "",
].join("\n");
