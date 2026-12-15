// Who may hold the live `/ws` stream. Command-line tokens are HTTP-only
// (long-poll replaces live sockets). A `joined-server` token (another Polyth
// server carrying one person's own UI) needs the live stream; its socket
// re-checks the token before every delivery, so it never outlives the token's
// revocation. The two functions below are the whole rule, used by the listener
// in indexCore.ts.
import type { AuthPrincipal } from "@polyth/contracts";

/** The upgrade is allowed for an authenticated caller that is not a
 *  command-line (`device` / `automation`) token. */
export function mayOpenWebSocket(resolution: { authenticated: boolean; principal: AuthPrincipal }): boolean {
  return resolution.authenticated
    && (resolution.principal.kind !== "access-token" || resolution.principal.tokenKind === "joined-server");
}

/** What a live socket's principal is right now; null closes the socket.
 *  A paired device never keeps a plain HTTP-channel socket; a token is read
 *  again (revoked, expired or its account's epoch bumped: null). */
export function refreshWebSocketPrincipal(
  auth: { refreshPrincipal(principal: AuthPrincipal): AuthPrincipal | null },
  principal: AuthPrincipal,
): AuthPrincipal | null {
  return principal.kind === "paired-device" ? null
    : principal.kind === "access-token" ? auth.refreshPrincipal(principal)
    : principal;
}
