import type { RouteHandler } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";

/**
 * `PUT /api/personal-coach/commitments/:id/reminder` with `{ projectId, at }`:
 * set (an ISO-8601 instant) or clear (`null`) the optional notice on one task.
 * The project is resolved like every other Coach route, so a foreign or
 * non-Coach project gets the same `not-found`.
 */
export function personalCoachTaskReminderRoutes(service: CoachStoreResolver): RouteHandler {
  return async (request) => {
    const match = request.path.match(/^\/api\/personal-coach\/commitments\/([^/]+)\/reminder$/);
    if (!match || request.method !== "PUT") return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);
    const input = await request.body();
    request.json(200, store.setReminder(decodeURIComponent(match[1]!), input.at as string | null));
    return true;
  };
}
