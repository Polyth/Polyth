import type { RouteRequest } from "@polyth/contracts";
import { buildPath } from "./factsLoad.ts";
import type { CoachStore } from "./index.ts";

/**
 * `GET /api/personal-coach/path?projectId=[&goalId=]`. The caller has already
 * resolved the project through `coachProjectIdOf` and opened its store, so a
 * foreign or unknown project never reaches here (`not-found`); a `goalId` is
 * looked up in that same project's store and an unknown one is `not-found`.
 */
export function handlePath(
  request: RouteRequest,
  store: CoachStore,
  now: number,
  json: (status: number, body: unknown) => void,
): boolean {
  if (request.path !== "/api/personal-coach/path" || request.method !== "GET") return false;
  const goalId = request.url.searchParams.get("goalId") ?? undefined;
  if (goalId !== undefined && !store.getGoal(goalId)) {
    throw Object.assign(new Error("goal not found"), { code: "not-found" });
  }
  json(200, buildPath(store, now, goalId));
  return true;
}
