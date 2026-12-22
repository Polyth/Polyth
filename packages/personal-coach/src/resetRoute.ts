import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { PersonalCoachService } from "./service.ts";

/**
 * Reset one Coach project's durable coaching state (other Coach projects of the
 * person are untouched). The coach moments are cleared with it (off again).
 * Its matters go too: their records and results, and their chats are archived.
 * The conversation itself is let go of, not deleted: its chat stays in the list of chats.
 */
export function personalCoachResetRoute(
  deps: {
    coach: PersonalCoachService;
    /** Re-read the project's next moment after its settings changed. */
    refresh?(projectId: string): void | Promise<void>;
    /** The chats of its matters: their records go with the reset, so they are put away too. */
    matterChats?(space: SpaceContext, projectId: string): Promise<string[]>;
    archive?(space: SpaceContext, sessionId: string): Promise<unknown>;
  },
): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/reset" || request.method !== "POST") return false;

    const projectId = await coachProjectIdOf(request, deps.coach);
    await deps.coach.coachProject(request.space, projectId);
    const chats = await deps.matterChats?.(request.space, projectId) ?? [];
    const result = await deps.coach.resetForProject(request.space, projectId);
    // The reset stands even when a chat cannot be put away.
    for (const id of chats) await deps.archive?.(request.space, id).catch(() => undefined);
    request.json(200, result);
    return true;
  };
}
