// `/api/joined-servers`: a signed-in person manages the other Polyth servers
// THEY joined. Deliberately absent from the package's remote policy: a paired
// device, a command-line token or an internal service never acts here.
import type { RouteHandler, RouteRequest } from "@polyth/contracts";
import { hasInstanceOwnerAuthority } from "@polyth/contracts/instance-authority";
import { JoinedError, type JoinedSpaces } from "./joinedSpaces.ts";

export const JOINED_ROUTE_BASE = "/api/joined-servers";
const BASE = JOINED_ROUTE_BASE;
const INPUT_LIMIT = 16 * 1024;

type Step = "parse" | "begin" | "confirm" | "cancel" | "manage";

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

/** A transport's own refusal: an error carrying the HTTP status and a code its
 *  person-readable message explains (the transport knows what its codes mean). */
function transportRefusal(error: unknown): { status: number; code: string; message: string } | null {
  if (!(error instanceof Error)) return null;
  const { status, code } = error as { status?: unknown; code?: unknown };
  if (typeof code !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(code)) return null;
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) return null;
  return { status, code, message: error.message.slice(0, 400) };
}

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
      const refusal = transportRefusal(error);
      if (!refusal) throw error;
      // The code alone: no link, ticket or server address reaches the log.
      console.warn("[joined-servers] joining another server failed", { step, code: refusal.code });
      request.json(refusal.status, { error: refusal.code, message: refusal.message });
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
      const input = await field(request, "input", INPUT_LIMIT);
      // Only the instance owner may point this server at a private or local network.
      await answer(request, () => joined[pair](userId, input, { instanceOwner: hasInstanceOwnerAuthority(request) }), pair);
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
