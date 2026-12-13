/** Browser-safe: imported by both entries. Never import Node APIs here. */

/** The project template that makes a project a Coach project. Registered by
 * the server and web entries under this one id. */
export const COACH_TEMPLATE_ID = "personal-coach.coach";

/** The page a Coach project opens on (registered with `host.pages`). */
export const COACH_HOME_PAGE_ID = "personal-coach.home";

/** The canonical project id grammar (`packages/server/src/projects.ts`). A
 * project id becomes a path component of the Coach store, so it must match
 * this before it is used and may never be `.` or `..`. */
export const COACH_PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;

export const isCoachProjectIdShape = (value: unknown): value is string =>
  typeof value === "string" && COACH_PROJECT_ID_PATTERN.test(value) && !value.includes("..");
