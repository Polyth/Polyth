import type { RouteHandler } from "@polyth/contracts";
import type { AuthService } from "../auth.ts";

/** Public: a watch that is being connected has nothing to show but its code. */
export const WATCH_CLAIM_PATH = "/api/watch-claim";

/**
 * `POST /api/watch-claim {code, name?}` → `{token}`: an Apple Watch without a
 * phone trades the one-time code its person reads on their Link page for a
 * credential of its own. The tunnel makes both (`CompanionTokenResolver`) and
 * bounds how often a wrong code may be tried.
 *
 * `DELETE /api/watch-claim {token}`: that watch gives the credential up, when
 * its person disconnects it there. Holding it is all the right this needs, and
 * the answer never tells whether it was a good one.
 */
export function watchClaimRoutes(auth: Pick<AuthService, "claimCompanion" | "releaseCompanion">): RouteHandler {
  return async (rc) => {
    if (rc.path !== WATCH_CLAIM_PATH || (rc.method !== "POST" && rc.method !== "DELETE")) return false;
    const { ingress, req } = rc;
    rc.res.setHeader("cache-control", "no-store");
    // A credential travels here: over TLS or on this computer only, and never
    // to or from a web page.
    const confidential = ingress.kind === "public-http" && (ingress.secure || ingress.loopback);
    if (!confidential || req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      rc.json(403, { error: "forbidden", message: "not allowed" });
      return true;
    }
    const input = await rc.body();
    if (rc.method === "DELETE") {
      if (typeof input.token === "string") auth.releaseCompanion(input.token);
      rc.json(200, { ok: true });
      return true;
    }
    const token = auth.claimCompanion({
      code: typeof input.code === "string" ? input.code.replace(/\D/g, "") : "",
      label: typeof input.name === "string" ? input.name : "",
    });
    if (token) rc.json(200, { token });
    else rc.json(403, { error: "code-refused", message: "This code does not work. Make a new one in Polyth." });
    return true;
  };
}
