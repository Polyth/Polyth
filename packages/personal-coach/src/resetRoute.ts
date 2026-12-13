import type { RouteHandler } from "@polyth/contracts";
import { configureCoachReminders, type CoachScheduleService } from "./onboarding.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { PersonalCoachService } from "./service.ts";

/**
 * Reset one Coach project's durable coaching state (other Coach projects of the
 * person are untouched). Existing Polyth session transcripts are deliberately
 * not deleted by this endpoint.
 */
export function personalCoachResetRoute(
  deps: {
    coach: PersonalCoachService;
    schedule(): CoachScheduleService | undefined;
  },
): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/reset" || request.method !== "POST") return false;

    const projectId = await coachProjectIdOf(request, deps.coach);
    const project = await deps.coach.coachProject(request.space, projectId);
    const profile = (await deps.coach.forProject(request.space, projectId)).profile();
    const schedule = deps.schedule();
    if (schedule) {
      // Remove proactive work first. A failed DB reset may leave data intact,
      // but it must never leave old scheduled prompts running after a reset
      // request was accepted far enough to mutate cross-package state.
      configureCoachReminders(schedule, projectId, request.space.userId, {
        timeZone: profile.timeZone,
        dailyCheckIn: { enabled: false, minuteOfDay: 8 * 60 },
        weeklyReview: { enabled: false, day: 0, minuteOfDay: 18 * 60 },
        eveningWrapUp: { enabled: false, minuteOfDay: 21 * 60 },
      }, project.name);
    }

    request.json(200, await deps.coach.resetForProject(request.space, projectId));
    return true;
  };
}
