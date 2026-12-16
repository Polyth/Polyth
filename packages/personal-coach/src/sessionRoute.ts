import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { ServerPackageHost } from "@polyth/plugins";
import { buildCoachContext } from "./context.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { PersonalCoachService } from "./service.ts";
import { createCoachSessionFlow } from "./sessionFlow.ts";

export interface CoachSessionDeps {
  coach: PersonalCoachService;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
}

/** "Ask Coach": the chat is created IN the Coach project named by `projectId`. */
export function personalCoachSessionRoute(
  host: Pick<ServerPackageHost, "pluginId" | "forSpace" | "events">,
  deps: CoachSessionDeps,
): RouteHandler {
  const launch = createCoachSessionFlow({
    store: (space, projectId) => deps.coach.forProject(space, projectId),
    sessions: (space) => host.forSpace(space).sessions,
    prepare: deps.ensureCapabilities,
    context: async (sessionId, store) => {
      await host.events.append(sessionId, "package/context", {
        packageId: host.pluginId,
        title: "Personal Coach state",
        text: buildCoachContext(store),
      }, { producerPlugin: host.pluginId });
    },
  });
  return async (request) => {
    if (request.method !== "POST") return false;
    if (request.path === "/api/personal-coach/intake/plan") {
      const projectId = await coachProjectIdOf(request, deps.coach);
      try {
        request.json(200, await launch.plan(request.space, projectId, await request.body()));
      } catch (cause) {
        if ((cause as { code?: string }).code !== "intake-incomplete") throw cause;
        request.json(409, { error: "intake-incomplete" });
      }
      return true;
    }
    if (request.path !== "/api/personal-coach/session") return false;
    const projectId = await coachProjectIdOf(request, deps.coach);
    request.json(200, await launch(request.space, projectId, await request.body()));
    return true;
  };
}
