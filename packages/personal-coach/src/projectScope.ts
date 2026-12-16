import type { RouteRequest, SpaceContext } from "@polyth/contracts";
import { coachProjectNotFound } from "./service.ts";

const memoized = new WeakSet<object>();

/** Let a handler read the body more than once: the project id comes from the
 * body of a POST/PUT/PATCH, and the route reads the rest of it afterwards. */
function memoizeBody(request: RouteRequest): void {
  if (memoized.has(request)) return;
  memoized.add(request);
  const read = request.body.bind(request);
  let pending: ReturnType<RouteRequest["body"]> | undefined;
  request.body = () => (pending ??= read());
}

/**
 * The ONE place a Coach route learns which project it acts in: `projectId` is
 * a query parameter for GET/DELETE and a body field otherwise. It is checked
 * with `rc.space` against the Coach project predicate; a missing, unknown,
 * foreign or non-Coach project all throw the identical `not-found`.
 */
export async function coachProjectIdOf(
  request: RouteRequest,
  coach: { coachProject(space: SpaceContext, projectId: unknown): Promise<{ id: string }> },
): Promise<string> {
  let raw: unknown;
  if (request.method === "GET" || request.method === "DELETE" || request.method === "HEAD") {
    raw = request.url.searchParams.get("projectId") ?? undefined;
  } else {
    memoizeBody(request);
    try { raw = (await request.body()).projectId; } catch { throw coachProjectNotFound(); }
  }
  const project = await coach.coachProject(request.space, raw);
  return project.id;
}
