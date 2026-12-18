import type { RouteHandler } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { PersonalCoachService } from "./service.ts";

/**
 * Reset one Coach project's durable coaching state (other Coach projects of the
 * person are untouched). The coach moments are cleared with it (off again).
 * Existing Polyth session transcripts are deliberately not deleted by this endpoint.
 */
export function personalCoachResetRoute(
  deps: {
    coach: PersonalCoachService;
    /** Re-read the project's next moment after its settings changed. */
    refresh?(projectId: string): void | Promise<void>;
  },
): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/reset" || request.method !== "POST") return false;

    const projectId = await coachProjectIdOf(request, deps.coach);
    await deps.coach.coachProject(request.space, projectId);
    const result = await deps.coach.resetForProject(request.space, projectId);
    request.json(200, result);
    return true;
  };
}
