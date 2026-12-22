import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import type { CoachProfile, CoachStore } from "./index.ts";
import { planStarted, planStartedLine, type LineSaid } from "./lines.ts";
import { applyPlanMoments } from "./moments.ts";
import { lineSaidDto, localeOf } from "./talkRoutes.ts";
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
  /** The hours are agreed after this, in the conversation: until then nothing is scheduled. */
  hoursLater?: boolean;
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

  if (input.hoursLater) {
    return { profile: store.updateProfile({ onboardingState: "complete" }), accepted, skipped, reminders: { evening: false, weekly: false } };
  }

  const before = store.reminderPrefs();
  store.setReminderPrefs({
    ...(before.taskLeadMinutes === null ? { taskLeadMinutes: 10 } : {}),
    ...(before.practiceLeadMinutes === null ? { practiceLeadMinutes: 10 } : {}),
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

/**
 * The same consent given in the conversation. The person agreed to the plan
 * they saw: other suggestions made before it leave with it. The answer brings
 * the question when to write; pressed twice, it starts once.
 */
export function startPlanInTalk(input: {
  store: CoachStore; review: CoachProposalReviewStore; proposalIds: readonly string[]; locale: string; now: number;
}): CoachPlanStartResult & { line: LineSaid["line"] } {
  const { store, review, now } = input;
  const ctx = { store, locale: input.locale, now };
  const again = planStarted(store);
  if (again) return { profile: store.profile(), accepted: [], skipped: [...input.proposalIds], reminders: { evening: false, weekly: false }, line: planStartedLine(ctx, again).line };
  const conflict = (text: string): Error => Object.assign(new Error(text), { code: "conflict" });
  if (store.lastLine() && !store.getIntake()?.health) throw conflict("the health question comes before the plan");
  if (!input.proposalIds.some((id) => ["pending", "accepted"].includes(review.getProposal(id)?.status ?? ""))) throw conflict("this plan is no longer offered");
  const result = startCoachPlan({ store, review, proposalIds: input.proposalIds, hoursLater: true });
  for (const { id } of store.listProposals("pending")) store.setProposalStatus(id, "expired");
  const ids = [...new Set(input.proposalIds)].filter((id) => review.getProposal(id)?.status === "accepted");
  return { ...result, line: planStartedLine(ctx, { ids, at: now }).line };
}

/** `POST /api/personal-coach/plan/start` `{ projectId, proposalIds, inTalk?, locale? }`. */
export function personalCoachPlanStartRoute(deps: {
  coach: Pick<PersonalCoachService, "coachProject" | "forProject" | "reviewForProject">;
  ensureCapabilities(space: SpaceContext, projectId: string): void | Promise<void>;
  now?: () => number;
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
    if (body.inTalk === true) {
      const { line, ...result } = startPlanInTalk({ store, review, proposalIds: ids as string[], locale: localeOf(store, body.locale), now: (deps.now ?? Date.now)() });
      request.json(200, { ...result, line: lineSaidDto(store, line, (deps.now ?? Date.now)()) });
      return true;
    }
    const result = startCoachPlan({ store, review, proposalIds: ids as string[] });
    request.json(200, result);
    return true;
  };
}
