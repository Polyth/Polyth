// Deleting an account for good (Spaces §14.5): what the instance owner does
// when someone should be gone, not merely unable to sign in.
import type { SpaceContext } from "@polyth/contracts";
import type { RouteHandler } from "../http.ts";
import { canonicalSecurity } from "../runtimeSecurity.ts";

const denied = (message: string, code = "forbidden"): Error => Object.assign(new Error(message), { code });
const codeOf = (cause: unknown): unknown => (cause as { code?: unknown } | null)?.code;

/**
 * `POST /api/accounts/:id/delete`, instance owner only, with a recent sign-in
 * because it can't be undone. Unlisted in the remote policy, so a paired device
 * is denied.
 *
 * In order: the account is disabled, so nobody signs in while it goes; then
 * everything the person owned is erased, while their ownership can still be
 * read; then identity removes what signs in, belongs or is listed, and frees
 * the login. An erase that leaves something answers `erase-incomplete` with
 * the account disabled and still listed, and the owner can run it again.
 */
export function accountDeletionRoutes(deps: {
  /** Answers how many things it could not erase. */
  erase(userId: string): Promise<{ failed: number }>;
}): RouteHandler {
  return async (rc) => {
    const match = rc.path.match(/^\/api\/accounts\/([^/]+)\/delete$/);
    if (!match || rc.method !== "POST") return false;
    const security = canonicalSecurity();
    if (!security) throw denied("Accounts need canonical identity", "unsupported");
    const space = rc.space as SpaceContext & { instanceOwner?: boolean };
    if (space.instanceOwner !== true) throw denied("Only the instance owner can do this");
    const target = decodeURIComponent(match[1]!);
    let actorId: string;
    try {
      actorId = security.http.requireRecentHuman(rc.req).userId;
    } catch (cause) {
      // The settings page asks for the password and retries on exactly this.
      if (codeOf(cause) === "reauth-required") {
        rc.json(403, { error: "reauth-required", message: "Sign in again to confirm this action" });
        return true;
      }
      throw denied("Only a signed-in browser session can delete an account");
    }
    try {
      security.identity.accounts.deletion.begin(actorId, target);
    } catch (cause) {
      if (codeOf(cause) === "last-owner") {
        const spaces = (cause as { spaces?: unknown }).spaces;
        rc.json(409, {
          error: "last-owner",
          message: "Make someone else an owner of their Spaces first",
          spaces: Array.isArray(spaces) ? spaces.filter((name) => typeof name === "string") : [],
        });
        return true;
      }
      throw cause;
    }
    const { failed } = await deps.erase(target);
    if (failed > 0) {
      security.control.transaction(() => security.control.audit(actorId, "identity.private-data-erase-incomplete", target));
      rc.json(500, { error: "erase-incomplete", message: "Some of this person's data couldn't be erased. Try again." });
      return true;
    }
    security.identity.accounts.deletion.finish(actorId, target);
    rc.json(200, { ok: true });
    return true;
  };
}
