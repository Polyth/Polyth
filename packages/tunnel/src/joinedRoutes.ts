// `/api/tunnel/joined`: a signed-in person manages the other Polyth servers
// THEY joined. Deliberately absent from TUNNEL_REMOTE_ACCESS: a paired device,
// a command-line token or an internal service never acts here.
import type { RouteHandler, RouteRequest } from "@polyth/contracts";
import { JoinedError, type JoinedSpaces } from "./joinedSpaces.ts";

const BASE = "/api/tunnel/joined";
const TICKET_LIMIT = 16 * 1024;

const UNREACHABLE = "The other Polyth server is not reachable right now. Check that it is running and online, then try again.";
const LINK_GONE = "That link no longer works: it expired or was already used, or its owner cancelled it (closing the pairing window or making a newer invitation does that). Ask the owner for a new link.";
const NOT_APPROVED = "The owner of that server did not approve in time, so the link expired. Ask for a new link and join while the owner has the pairing window open.";

/** What the Link client's error codes mean to the person pairing. */
const CLIENT_ERRORS: Readonly<Record<string, readonly [number, string]>> = {
  "pairing-invalid": [400, "That pairing link is not valid."],
  "pairing-expired": [410, LINK_GONE],
  "pairing-claimed": [409, "That pairing link was already used."],
  "pairing-rejected": [409, "The other server rejected the pairing."],
  "pairing-cancelled": [409, "The pairing was cancelled."],
  "pairing-storage-failed": [500, "The pairing could not be saved."],
  "host-identity-mismatch": [409, "The server that answered is not the one in the pairing link."],
  "device-unknown": [404, "unknown server"],
  "device-revoked": [409, "The other server revoked this connection."],
  // The client runs here: these are this server's problem, not the other one's.
  "link-client-start-failed": [503, "The Polyth Link client on this server could not start. It may be older than this Polyth: update or rebuild it, then try again."],
  "link-client-exited": [503, "The Polyth Link client on this server stopped. Try again."],
};

type Step = "parse" | "begin" | "confirm" | "cancel" | "manage";

/** Codes whose meaning depends on the step that met them. */
const STEP_ERRORS: Readonly<Partial<Record<Step, Readonly<Record<string, readonly [number, string]>>>>> = {
  // An older host drops the connection without a reason when the link was
  // cancelled, rejected, expired or claimed; it answered, so it is reachable.
  begin: {
    "transport-protocol-error": [410, LINK_GONE],
  },
  // Waiting for the owner: a host lets an unapproved pairing go when the link
  // expires, which reaches the client as a lost or silent connection.
  confirm: {
    "transport-timeout": [410, NOT_APPROVED],
    "transport-protocol-error": [410, NOT_APPROVED],
    "transport-outcome-unknown": [410, NOT_APPROVED],
    "link-client-timeout": [410, NOT_APPROVED],
  },
};

/** What a code from the Link client means at this step. */
export function joinErrorFor(step: Step, code: string): readonly [number, string] {
  return STEP_ERRORS[step]?.[code] ?? CLIENT_ERRORS[code] ?? [503, UNREACHABLE];
}

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

function requirePerson({ principal, ingress }: Pick<RouteRequest, "principal" | "ingress">): void {
  if (principal.kind === "anonymous") throw fail("unauthorized", "authentication required");
  const person = ingress.kind === "public-http"
    && (principal.kind === "ui-session" || (principal.kind === "local-user" && ingress.loopback));
  if (!person) throw fail("forbidden", "not allowed");
}

async function field(request: RouteRequest, name: string, limit: number): Promise<string> {
  const value = (await request.body())[name];
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw fail("invalid-input", `${name} is required`);
  }
  return value.trim();
}

export function joinedRoutes(joined: JoinedSpaces): RouteHandler {
  const answer = async (request: RouteRequest, work: () => unknown, step: Step = "manage"): Promise<void> => {
    try {
      request.json(200, await work());
    } catch (error) {
      if (error instanceof JoinedError) {
        request.json(error.status, { error: error.code, message: error.message });
        return;
      }
      const code = (error as { code?: unknown }).code;
      if (typeof code !== "string" || !/^(?:pairing|host|device|transport|relay|direct|proxy|request|link-client)-/.test(code)) throw error;
      // The code alone: no link, ticket or server address reaches the log.
      console.warn("[polyth-link] joining another server failed", { step, code });
      const [status, message] = joinErrorFor(step, code);
      request.json(status, { error: code, message });
    }
  };

  return async (request) => {
    const { path, method } = request;
    if (path !== BASE && !path.startsWith(`${BASE}/`)) return false;
    requirePerson(request);
    const userId = request.space.userId;
    if (path === BASE && method === "GET") {
      await answer(request, () => joined.overview(userId));
      return true;
    }
    const pair = method === "POST" ? path.slice(BASE.length).match(/^\/pair\/(parse|begin|confirm|cancel)$/)?.[1] : undefined;
    if (pair === "parse" || pair === "begin") {
      const ticket = await field(request, "ticket", TICKET_LIMIT);
      await answer(request, () => joined[pair](userId, ticket), pair);
      return true;
    }
    if (pair === "confirm" || pair === "cancel") {
      const attemptId = await field(request, "attemptId", 128);
      await answer(request, async () => {
        if (pair === "confirm") return joined.confirm(userId, attemptId);
        await joined.cancel(userId, attemptId);
        return { ok: true };
      }, pair);
      return true;
    }
    const connectionId = path.slice(BASE.length).match(/^\/([A-Za-z0-9_-]{1,128})$/)?.[1];
    if (connectionId && method === "PATCH") {
      const label = (await request.body()).label;
      // An empty label goes back to the other server's own name.
      if (typeof label !== "string" || label.length > 80) throw fail("invalid-input", "label is required");
      await answer(request, async () => ({ server: await joined.rename(userId, connectionId, label.trim()) }));
      return true;
    }
    const spaceLabel = path.slice(BASE.length).match(/^\/([A-Za-z0-9_-]{1,128})\/spaces\/([A-Za-z0-9_-]{1,64})$/);
    if (spaceLabel && method === "PATCH") {
      const label = (await request.body()).label;
      // Empty clears it; the same bound as a server name.
      if (typeof label !== "string" || label.length > 400) throw fail("invalid-input", "label is required");
      await answer(request, async () => ({ space: joined.setSpaceLabel(userId, spaceLabel[1]!, spaceLabel[2]!, label) }));
      return true;
    }
    if (connectionId && method === "DELETE") {
      await answer(request, async () => {
        await joined.remove(userId, connectionId);
        return { ok: true };
      });
      return true;
    }
    request.json(404, { error: "not-found", message: "unknown route" });
    return true;
  };
}
