import type { AuthPrincipal, RequestIngress } from "@polyth/contracts";

/** The device a principal is, mirroring the server's `presenceDeviceKey`
 *  without importing it. `null`: no stable key, so no sharing. */
export function deviceKeyOf(principal: AuthPrincipal, ingress: RequestIngress): string | null {
  switch (principal.kind) {
    case "paired-device":
      return principal.deviceEndpointId ? `device:${principal.deviceEndpointId}` : null;
    case "ui-session":
      return principal.rememberedDeviceId ? `browser:${principal.rememberedDeviceId}` : null;
    case "local-user":
      return ingress.kind === "public-http" && ingress.loopback ? "local" : null;
    default:
      return null;
  }
}

/** A stable string identity of the gateway principal: kind, user and the
 *  device or session. A ticket is bound to it so it cannot be lent. */
export function principalKeyOf(principal: AuthPrincipal): string {
  const user = (principal as { userId?: string }).userId ?? "";
  switch (principal.kind) {
    case "paired-device": return `paired-device|${user}|${principal.deviceEndpointId}`;
    case "ui-session": return `ui-session|${user}|${principal.sessionId}`;
    case "local-user": return `local-user|${user}|${principal.sessionId ?? ""}`;
    case "access-token": return `access-token|${user}|${principal.tokenId}`;
    case "internal-service": return `internal-service|${principal.serviceId}`;
    default: return "anonymous";
  }
}
