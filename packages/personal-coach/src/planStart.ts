import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CoachProfile, CoachStore } from "./index.ts";
import {
  configureCoachReminders,
  readCoachReminders,
  type CoachScheduleService,
} from "./onboarding.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachProposalReviewStore } from "./proposals.ts";
import type { PersonalCoachService } from "./service.ts";

export interface CoachPlanStartResult {
  profile: CoachProfile;
  accepted: string[];
  skipped: string[];
  reminders: { evening: boolean; weekly: boolean; schedule: "ok" | "unavailable" };
}

const EVENING_MINUTE = 21 * 60;
const WEEKLY_DAY = 0;
const WEEKLY_MINUTE = 18 * 60;

/**
 * "Start the plan": the person's one explicit consent to an active coaching
 * rhythm. It accepts the listed proposals that are still pending, marks the
 * profile active and complete, fills the unset reminder defaults and sets up
 * the evening wrap-up and the weekly review. Everything is idempotent: a
 * second call accepts nothing new, keeps the consent instant and re-saves the
 * two Schedule tasks in place.
 */
export function startCoachPlan(input: {
  store: CoachStore;
  review: CoachProposalReviewStore;
  schedule: CoachScheduleService | undefined;
  projectId: string;
  userId: string;
  projectName?: string;
  proposalIds: readonly string[];
}): CoachPlanStartResult {
  const { store, review } = input;
  const accepted: string[] = [];
  const skipped: string[] = [];
  for (const id of [...new Set(input.proposalIds)]) {
    const proposal = review.getProposal(id);
    if (!proposal || proposal.status !== "pending") { skipped.push(id); continue; }
    try {
      review.accept(id);
      accepted.push(id);
    } catch {
      skipped.push(id);
    }
  }

  const before = store.reminderPrefs();
  const prefs = store.setReminderPrefs({
    ...(before.taskLeadMinutes === null ? { taskLeadMinutes: 10 } : {}),
    ...(before.practiceLeadMinutes === null ? { practiceLeadMinutes: 10 } : {}),
    ...(before.quietHours === null ? { quietHours: { startMinute: 1320, endMinute: 420 } } : {}),
  });

  const timeZone = store.profile().timeZone;
  let scheduleState: "ok" | "unavailable" = "unavailable";
  if (input.schedule) {
    try {
      const current = readCoachReminders(input.schedule, input.projectId, input.userId, timeZone, prefs.enabled);
      configureCoachReminders(input.schedule, input.projectId, input.userId, {
        timeZone,
        // The coach does not start a morning chat on its own; an existing choice stays.
        dailyCheckIn: current.dailyCheckIn,
        weeklyReview: current.weeklyReview.enabled
          ? current.weeklyReview
          : { enabled: true, day: WEEKLY_DAY, minuteOfDay: WEEKLY_MINUTE },
        eveningWrapUp: current.eveningWrapUp?.enabled
          ? current.eveningWrapUp
          : { enabled: true, minuteOfDay: EVENING_MINUTE },
      }, input.projectName, prefs.enabled);
      scheduleState = "ok";
    } catch {
      scheduleState = "unavailable";
    }
  }

  const profile = store.updateProfile({ rhythm: "active", onboardingState: "complete" });
  return {
    profile,
    accepted,
    skipped,
    reminders: { evening: scheduleState === "ok", weekly: scheduleState === "ok", schedule: scheduleState },
  };
}

/** `POST /api/personal-coach/plan/start` `{ projectId, proposalIds }`. */
export function personalCoachPlanStartRoute(deps: {
  coach: Pick<PersonalCoachService, "coachProject" | "forProject" | "reviewForProject">;
  schedule(): CoachScheduleService | undefined;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
}): RouteHandler {
  return async (request) => {
    if (request.path !== "/api/personal-coach/plan/start" || request.method !== "POST") return false;
    const projectId = await coachProjectIdOf(request, deps.coach);
    const body = await request.body();
    const ids = body.proposalIds;
    if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== "string" || !id || id.length > 200)) {
      throw Object.assign(new Error("proposalIds must be a list of proposal ids"), { code: "invalid-input" });
    }
    const project = await deps.coach.coachProject(request.space, projectId);
    const store = await deps.coach.forProject(request.space, projectId);
    const review = await deps.coach.reviewForProject(request.space, projectId);
    const schedule = deps.schedule();
    if (schedule) await deps.ensureCapabilities(request.space, projectId);
    request.json(200, startCoachPlan({
      store,
      review,
      schedule,
      projectId,
      userId: request.space.userId,
      ...(project.name ? { projectName: project.name } : {}),
      proposalIds: ids as string[],
    }));
    return true;
  };
}
