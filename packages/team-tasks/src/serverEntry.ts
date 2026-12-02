import type { RemoteAccessPolicy, RouteHandler } from "@polyth/contracts";
import { REMOTE_CAPABILITY } from "@polyth/contracts";
import type { ServerPackage, ServerPackageHost } from "@polyth/plugins";
import { TEAM_TASKS_PACKAGE_ID, TEAM_TASKS_PATH } from "./model.ts";
import { createTeamTasksService, type TeamTasksQuery } from "./service.ts";

const BODY_MAX = 64 * 1024;

// Paired devices reach tasks exactly as far as their session grants do.
export const TEAM_TASKS_REMOTE_ACCESS: RemoteAccessPolicy = {
  routeScopes: [TEAM_TASKS_PACKAGE_ID],
  http: [
    { methods: ["GET"], path: TEAM_TASKS_PATH, capability: REMOTE_CAPABILITY.coreSessionsRead, mutation: false },
    // Creating also posts a message in the conversation.
    { methods: ["POST"], path: TEAM_TASKS_PATH, capability: REMOTE_CAPABILITY.coreSessionsMessage, mutation: true, maxBodyBytes: BODY_MAX },
    ...["start", "stage"].map((action) => ({
      methods: ["POST"] as const,
      path: `${TEAM_TASKS_PATH}/:id/${action}`,
      capability: REMOTE_CAPABILITY.coreSessionsControl,
      mutation: true,
      maxBodyBytes: BODY_MAX,
    })),
  ],
};

const ACTION_PATH = new RegExp(`^${TEAM_TASKS_PATH}/([A-Za-z0-9-]{1,64})/(start|stage)$`);
const STATUS: Record<string, number> = { "invalid-input": 400, forbidden: 403, "not-found": 404, conflict: 409 };

const publicError = (cause: unknown): { status: number; code: string; message: string } => {
  const code = (cause as { code?: unknown } | null)?.code;
  if (typeof code === "string" && STATUS[code]) return { status: STATUS[code], code, message: (cause as Error).message };
  console.error("[polyth] team tasks failed", cause);
  return { status: 503, code: "unavailable", message: "Tasks are unavailable" };
};

const queryOf = (url: URL): TeamTasksQuery => {
  const conversationId = url.searchParams.get("conversationId");
  const sessionId = url.searchParams.get("sessionId");
  const mine = url.searchParams.get("mine") === "1";
  if (Number(Boolean(conversationId)) + Number(Boolean(sessionId)) + Number(mine) !== 1) {
    throw Object.assign(new Error("Ask by conversationId, sessionId or mine=1"), { code: "invalid-input" });
  }
  if (conversationId) return { conversationId };
  return sessionId ? { sessionId } : { mine: true };
};

export default function registerPackage(host: ServerPackageHost): ServerPackage {
  const service = createTeamTasksService({
    storage: (space) => host.spaceStorage(space),
    forSpace: (space) => host.forSpace(space),
    append: (sessionId, type, data, opts) => host.events.append(sessionId, type, data, opts),
  });

  const routes: RouteHandler = async (request) => {
    const { path, method, space, url, json } = request;
    if (path !== TEAM_TASKS_PATH && !path.startsWith(`${TEAM_TASKS_PATH}/`)) return false;
    const action = ACTION_PATH.exec(path);
    try {
      if (path === TEAM_TASKS_PATH && method === "GET") {
        // `me` tells the interface which of a task's people is the reader.
        json(200, { tasks: await service.list(space, queryOf(url)), me: space.userId });
        return true;
      }
      if (method !== "POST" || (path !== TEAM_TASKS_PATH && !action)) return false;
      const body = await request.body();
      if (!action) {
        json(200, { task: await service.create(space, body) });
        return true;
      }
      const [, id, verb] = action;
      json(200, {
        task: verb === "start"
          ? await service.start(space, id!, body.sessionId)
          : await service.move(space, id!, body.stage),
      });
      return true;
    } catch (cause) {
      const error = publicError(cause);
      json(error.status, { error: error.code, message: error.message });
      return true;
    }
  };

  return { remoteAccess: TEAM_TASKS_REMOTE_ACCESS, routes };
}
