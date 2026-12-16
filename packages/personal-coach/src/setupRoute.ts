import type { RouteHandler } from "@polyth/contracts";
import { configureCoachReminders, type CoachScheduleService } from "./onboarding.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachSessionDeps } from "./sessionRoute.ts";
import { completeCoachSetup, parseCoachSetup } from "./setup.ts";

export function personalCoachSetupRoute(
  deps: CoachSessionDeps & { schedule(): CoachScheduleService | undefined },
): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/setup" || request.method !== "POST") return false;
    const projectId = await coachProjectIdOf(request, deps.coach);
    const input = parseCoachSetup(await request.body());
    const project = await deps.coach.coachProject(request.space, projectId);
    const store = await deps.coach.forProject(request.space, projectId);
    const schedule = deps.schedule();
    // Finishing without reminders requires no model or running backend.
    let configure: ((value: typeof input) => void) | undefined;
    if (schedule) {
      if (input.dailyCheckIn || input.weeklyReview) {
        await deps.ensureCapabilities(request.space, projectId);
      }
      configure = (value) => { configureCoachReminders(schedule, projectId, request.space.userId, {
        timeZone: value.timeZone,
        dailyCheckIn: { enabled: value.dailyCheckIn, minuteOfDay: value.dailyMinuteOfDay },
        weeklyReview: { enabled: value.weeklyReview, day: value.weeklyDay, minuteOfDay: value.weeklyMinuteOfDay },
      }, project.name, store.reminderPrefs().enabled); };
    }
    request.json(200, completeCoachSetup(store, input, configure));
    return true;
  };
}
