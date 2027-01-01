import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import { configureMoments, quietAround, readMomentSettings } from "./moments.ts";
import type { CoachReminderSettings } from "./onboarding.ts";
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

const CHECK_INS = [["dailyCheckIn", "daily"], ["weeklyReview", "weekly"], ["eveningWrapUp", "evening"]] as const;

/** The check-ins as the form sends them, flat; they may also come as this route answers them. */
const flatCheckIns = (input: Record<string, unknown>): Record<string, unknown> => Object.assign({}, input, ...CHECK_INS.map(([name, short]) => {
  const one = input[name] as { enabled?: unknown; day?: unknown; minuteOfDay?: unknown } | undefined;
  return one && typeof one === "object" ? { [name]: one.enabled, [`${short}Day`]: one.day, [`${short}MinuteOfDay`]: one.minuteOfDay } : {};
}));

const rhythmOf = (store: { profile(): { rhythm?: string } }): { rhythm?: string } => {
  const rhythm = store.profile().rhythm;
  return rhythm ? { rhythm } : {};
};

interface CoachReminderRouteDeps {
  coach: PersonalCoachService;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
  /** The one-time move off Schedule, tried again on a read (idempotent). */
  migrate?(space: SpaceContext, projectId: string): void | Promise<void>;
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
    await deps.coach.coachProject(request.space, projectId);
    const store = await deps.coach.forProject(request.space, projectId);
    await deps.migrate?.(request.space, projectId);
    const answer = (): void => {
      request.json(200, { settings: readMomentSettings(store), prefs: store.reminderPrefs(), ...rhythmOf(store) });
    };
    if (request.method === "GET" && !prefsPath) {
      answer();
      return true;
    }
    if (request.method !== "PUT") return false;

    if (prefsPath) {
      const input = await request.body();
      store.setReminderPrefs({
        ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        ...(input.taskLeadMinutes !== undefined ? { taskLeadMinutes: input.taskLeadMinutes } : {}),
        ...(input.practiceLeadMinutes !== undefined ? { practiceLeadMinutes: input.practiceLeadMinutes } : {}),
        ...(input.quietHours !== undefined ? { quietHours: input.quietHours } : {}),
      });
      // The master switch is a gate when a moment comes due: the settings stay as they are.
        answer();
      return true;
    }

    const profile = store.profile();
    if (profile.onboardingState !== "complete") {
      throw fail("conflict", "Finish Personal Coach setup before enabling scheduled check-ins");
    }
    const input = flatCheckIns(await request.body());
    const current = readMomentSettings(store);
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

    configureMoments(store, settings);
    // An hour chosen inside the quiet ones moves them: it would be held there without a word.
    const chosen = [
      [settings.dailyCheckIn, current.dailyCheckIn], [settings.weeklyReview, current.weeklyReview], [settings.eveningWrapUp, current.eveningWrapUp],
    ].flatMap(([next, before]) => (next?.enabled && (!before?.enabled || before.minuteOfDay !== next.minuteOfDay) ? [next.minuteOfDay] : []));
    const quiet = store.reminderPrefs().quietHours;
    const around = chosen.reduce(quietAround, quiet);
    if (around !== quiet) store.setReminderPrefs({ quietHours: around });
    answer();
    return true;
  };
}
