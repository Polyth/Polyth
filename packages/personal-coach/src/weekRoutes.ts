import type { RouteHandler, SpaceContext } from "@polyth/contracts";
import { coachProjectIdOf } from "./projectScope.ts";
import type { CoachStoreResolver } from "./routes.ts";
import type { CoachProposalReviewStore } from "./proposals.ts";
import type { CoachLaunch } from "./sessionRoute.ts";
import {
  applyWeekProposal, ensureWeeksSafe, weekDetail, weekDiscussText, weekDiscussShown, weekListItem, weekProposalIds,
} from "./weeks.ts";

interface WeekResolver extends CoachStoreResolver {
  reviewForProject(space: SpaceContext, projectId: unknown): Promise<CoachProposalReviewStore>;
}

const notFound = (what: string): Error => Object.assign(new Error(`${what} not found`), { code: "not-found" });
const LIST_DEFAULT = 12;
const LIST_MAX = 52;

/**
 * The weekly summary (`weeks.ts`). Every route acts in the Coach project named
 * by `projectId`; a foreign or unknown project is `not-found` before anything
 * is read, and a week id is looked up only in that project's own store.
 *
 * - `GET /weeks?projectId&limit`: newest first, short list form. Looking builds
 *   a week that is due and was not built (the server was off at its moment).
 * - `GET /weeks/:id`: the cards, with the current status of each proposal.
 * - `POST /weeks/:id/accept`: accepts the week's still-pending proposals.
 * - `POST /weeks/:id/discuss`: one message into the person's one coach thread
 *   (`sendToCoachThread`), the summary hidden and a short line visible. The only model turn of the summary.
 */
export function personalCoachWeekRoutes(
  service: WeekResolver,
  launch: CoachLaunch,
  now: () => number = Date.now,
): RouteHandler {
  return async (request) => {
    const { path, method, url, json } = request;
    if (path !== "/api/personal-coach/weeks" && !path.startsWith("/api/personal-coach/weeks/")) return false;
    const projectId = await coachProjectIdOf(request, service);
    const store = await service.forProject(request.space, projectId);

    if (path === "/api/personal-coach/weeks") {
      if (method !== "GET") return false;
      const raw = url.searchParams.get("limit");
      const limit = raw === null || raw === "" ? LIST_DEFAULT : Math.trunc(Number(raw));
      if (!Number.isFinite(limit) || limit < 1) throw Object.assign(new Error("limit must be a positive number"), { code: "invalid-input" });
      ensureWeeksSafe(store, now());
      json(200, { weeks: store.listWeeks(Math.min(limit, LIST_MAX)).map((week) => weekListItem(store, week)) });
      return true;
    }

    const match = /^\/api\/personal-coach\/weeks\/([^/]+)(?:\/(accept|discuss))?$/.exec(path);
    if (!match) return false;
    let id: string;
    try { id = decodeURIComponent(match[1]!); } catch { id = ""; }
    const action = match[2];
    const week = store.getWeek(id);

    if (!action) {
      if (method !== "GET") return false;
      if (!week) throw notFound("week");
      json(200, weekDetail(store, week));
      return true;
    }
    if (method !== "POST") return false;
    if (!week) throw notFound("week");

    if (action === "accept") {
      const review = await service.reviewForProject(request.space, projectId);
      const accepted: string[] = [];
      const skipped: { id: string; status: string }[] = [];
      for (const proposalId of weekProposalIds(week.payload)) {
        const proposal = review.getProposal(proposalId);
        if (!proposal) { skipped.push({ id: proposalId, status: "missing" }); continue; }
        if (proposal.status !== "pending") { skipped.push({ id: proposalId, status: proposal.status }); continue; }
        try {
          const decided = review.accept(proposalId);
          try { applyWeekProposal(store, decided.proposal); } catch { /* the plan revision stands; the practice is left as it is */ }
          accepted.push(proposalId);
        } catch {
          skipped.push({ id: proposalId, status: "failed" });
        }
      }
      // Recorded after the proposals, once per week; also person activity (`lastActivityAt`).
      const done = store.acceptWeek(week.id);
      json(200, { id: done.id, acceptedAt: done.acceptedAt, accepted, skipped });
      return true;
    }

    const result = await launch(request.space, projectId, {
      thread: true,
      text: weekDiscussText(week),
      displayText: weekDiscussShown(store.locale()),
      clientId: `week-${week.id}`,
    });
    json(200, { sessionId: result.sessionId, ...(result.startError ? { startError: result.startError } : {}) });
    return true;
  };
}
