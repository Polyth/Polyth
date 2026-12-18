import type { RouteHandler } from "@polyth/contracts";
import { configureMoments } from "./moments.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachSessionDeps } from "./sessionRoute.ts";
import { completeCoachSetup, parseCoachSetup } from "./setup.ts";

export function personalCoachSetupRoute(
  deps: CoachSessionDeps,
): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/setup" || request.method !== "POST") return false;
    const projectId = await coachProjectIdOf(request, deps.coach);
    const input = parseCoachSetup(await request.body());
    await deps.coach.coachProject(request.space, projectId);
    const store = await deps.coach.forProject(request.space, projectId);
    if (input.dailyCheckIn || input.weeklyReview) await deps.ensureCapabilities(request.space, projectId);
    const profile = completeCoachSetup(store, input, (value) => configureMoments(store, {
      timeZone: value.timeZone,
      dailyCheckIn: { enabled: value.dailyCheckIn, minuteOfDay: value.dailyMinuteOfDay },
      weeklyReview: { enabled: value.weeklyReview, day: value.weeklyDay, minuteOfDay: value.weeklyMinuteOfDay },
    }));
    request.json(200, profile);
    return true;
  };
}
