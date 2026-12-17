import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import {
  applyCoachMasterSwitch,
  configureCoachReminders,
  readCoachReminders,
  type CoachReminderSettings,
  type CoachScheduleService,
} from "./onboarding.ts";
import type { PersonalCoachService } from "./service.ts";

const fail = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const bool = (value: unknown, name: string): boolean => {
  if (typeof value !== "boolean") throw fail("invalid-input", `${name} must be a boolean`);
  return value;
};

const integer = (value: unknown, name: string, min: number, max: number): number => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw fail("invalid-input", `${name} must be an integer from ${min} to ${max}`);
  }
  return n;
};

const rhythmOf = (store: { profile(): { rhythm?: string } }): { rhythm?: string } => {
  const rhythm = store.profile().rhythm;
  return rhythm ? { rhythm } : {};
};

interface CoachReminderRouteDeps {
  coach: PersonalCoachService;
  schedule(): CoachScheduleService | undefined;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
}

/** User-facing reminder control for one Coach project; it can only address a
 * Coach project the caller can read. */
export function personalCoachReminderRoutes(
  deps: CoachReminderRouteDeps,
): RouteHandler {
  return async (request) => {
    const prefsPath = request.path === "/api/personal-coach/reminders/prefs";
    if (request.path !== "/api/personal-coach/reminders" && !prefsPath) return false;
    if (prefsPath && request.method !== "PUT") return false;
    const projectId = await coachProjectIdOf(request, deps.coach);
    const project = await deps.coach.coachProject(request.space, projectId);
    const schedule = deps.schedule();
    const store = await deps.coach.forProject(request.space, projectId);
    const answer = (): void => {
      const prefs = store.reminderPrefs();
      request.json(200, schedule
        ? {
            available: true,
            settings: readCoachReminders(schedule, projectId, request.space.userId, store.profile().timeZone, prefs.enabled),
            prefs,
            ...rhythmOf(store),
          }
        : { available: false, prefs, ...rhythmOf(store) });
    };
    if (request.method === "GET" && !prefsPath) {
      answer();
      return true;
    }
    if (request.method !== "PUT") return false;

    if (prefsPath) {
      const input = await request.body();
      const before = store.reminderPrefs();
      const next = store.setReminderPrefs({
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.taskLeadMinutes !== undefined ? { taskLeadMinutes: input.taskLeadMinutes } : {}),
        ...(input.practiceLeadMinutes !== undefined ? { practiceLeadMinutes: input.practiceLeadMinutes } : {}),
        ...(input.quietHours !== undefined ? { quietHours: input.quietHours } : {}),
      });
      if (schedule && next.enabled !== before.enabled) {
        applyCoachMasterSwitch(schedule, projectId, request.space.userId, next.enabled);
      }
      answer();
      return true;
    }

    if (!schedule) throw fail("unavailable", "Schedule package is unavailable");
    const profile = store.profile();
    if (profile.onboardingState !== "complete") {
      throw fail("conflict", "Finish Personal Coach setup before enabling scheduled check-ins");
    }
    const input = await request.body();
    const current = readCoachReminders(schedule, projectId, request.space.userId, profile.timeZone, store.reminderPrefs().enabled);
    const settings: CoachReminderSettings = {
      timeZone: profile.timeZone,
      dailyCheckIn: {
        enabled: bool(input.dailyCheckIn, "dailyCheckIn"),
        minuteOfDay: integer(input.dailyMinuteOfDay, "dailyMinuteOfDay", 0, 1439),
      },
      weeklyReview: {
        enabled: bool(input.weeklyReview, "weeklyReview"),
        day: integer(input.weeklyDay, "weeklyDay", 0, 6),
        minuteOfDay: integer(input.weeklyMinuteOfDay, "weeklyMinuteOfDay", 0, 1439),
      },
      // Absent evening fields leave the evening choice as it is.
      ...(input.eveningWrapUp !== undefined || input.eveningMinuteOfDay !== undefined
        ? {
            eveningWrapUp: {
              enabled: input.eveningWrapUp === undefined ? current.eveningWrapUp!.enabled : bool(input.eveningWrapUp, "eveningWrapUp"),
              minuteOfDay: input.eveningMinuteOfDay === undefined
                ? current.eveningWrapUp!.minuteOfDay
                : integer(input.eveningMinuteOfDay, "eveningMinuteOfDay", 0, 1439),
            },
          }
        : {}),
    };

    // Register the project's capabilities before Schedule can fire.
    await deps.ensureCapabilities(request.space, projectId);
    configureCoachReminders(schedule, projectId, request.space.userId, settings, project.name, store.reminderPrefs().enabled);
    answer();
    return true;
  };
}
