import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CoachProfile, CoachStore } from "./index.ts";
import { applyPlanMoments } from "./moments.ts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachProposalReviewStore } from "./proposals.ts";
import type { PersonalCoachService } from "./service.ts";

export interface CoachPlanStartResult {
  profile: CoachProfile;
  accepted: string[];
  skipped: string[];
  reminders: { evening: boolean; weekly: boolean };
}

/**
 * "Start the plan": the person's one explicit consent to an active coaching
 * rhythm. It accepts the listed proposals that are still pending, marks the
 * profile active and complete, fills the unset reminder defaults and sets up
 * the evening and Sunday coach moments (the morning is left as the person has it).
 * Everything is idempotent: a second call accepts nothing new, keeps the consent
 * instant and keeps the times the person chose.
 */
export function startCoachPlan(input: {
  store: CoachStore;
  review: CoachProposalReviewStore;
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
  store.setReminderPrefs({
    ...(before.taskLeadMinutes === null ? { taskLeadMinutes: 10 } : {}),
    ...(before.practiceLeadMinutes === null ? { practiceLeadMinutes: 10 } : {}),
    ...(before.quietHours === null ? { quietHours: { startMinute: 1320, endMinute: 420 } } : {}),
  });

  applyPlanMoments(store);

  const profile = store.updateProfile({ rhythm: "active", onboardingState: "complete" });
  return {
    profile,
    accepted,
    skipped,
    reminders: { evening: true, weekly: true },
  };
}

/** `POST /api/personal-coach/plan/start` `{ projectId, proposalIds }`. */
export function personalCoachPlanStartRoute(deps: {
  coach: Pick<PersonalCoachService, "coachProject" | "forProject" | "reviewForProject">;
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
    await deps.coach.coachProject(request.space, projectId);
    const store = await deps.coach.forProject(request.space, projectId);
    const review = await deps.coach.reviewForProject(request.space, projectId);
    await deps.ensureCapabilities(request.space, projectId);
    const result = startCoachPlan({ store, review, proposalIds: ids as string[] });
    request.json(200, result);
    return true;
  };
}
