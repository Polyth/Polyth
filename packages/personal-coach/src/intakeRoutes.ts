import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CoachStore } from "./index.ts";
import { mergeIntake } from "./intake.ts";
import { coachProjectIdOf } from "./projectScope.ts";

interface CoachIntakeResolver {
  coachProject(space: SpaceContext, projectId: unknown): Promise<{ id: string }>;
  forProject(space: SpaceContext, projectId: unknown): Promise<CoachStore>;
}

/** `GET` / `PUT /api/personal-coach/intake`: the person's intake answers. */
export function personalCoachIntakeRoutes(service: CoachIntakeResolver, opts: { now?: () => number } = {}): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/intake") return false;
    if (request.method !== "GET" && request.method !== "PUT") return false;
    const store = await service.forProject(request.space, await coachProjectIdOf(request, service));
    if (request.method === "GET") {
      request.json(200, { intake: store.getIntake() });
      return true;
    }
    const input = await request.body();
    request.json(200, { intake: store.setIntake(mergeIntake(store.getIntake(), input.intake, (opts.now ?? Date.now)())) });
    return true;
  };
}
