import type { Project, ProjectService, SpaceContext } from "@polyth/contracts";
import { COACH_TEMPLATE_ID } from "../src/template.ts";

export const COACH_PROJECT = "coach-1";

/** Where the project id goes, by the one rule the server enforces: a query
 * parameter for GET/DELETE, a body field otherwise. */
export function scoped(
  target: string,
  method: string,
  input: Record<string, unknown>,
  projectId: string | null = COACH_PROJECT,
): { url: URL; body: Record<string, unknown> } {
  const url = new URL(`http://local${target}`);
  if (projectId === null) return { url, body: input };
  if (method === "GET" || method === "DELETE") {
    url.searchParams.set("projectId", projectId);
    return { url, body: input };
  }
  return { url, body: { ...input, projectId } };
}

export const coachRow = (id: string, spaceId: string, name = "Coach"): Project => ({
  id,
  path: `/data/${id}`,
  name,
  createdAt: 1,
  spaceId,
  composition: { version: 1, directions: ["wellbeing"], packageOverrides: {}, template: COACH_TEMPLATE_ID },
});

export const ordinaryRow = (id: string, spaceId: string): Project => ({
  id, path: `/data/${id}`, name: id, createdAt: 1, spaceId,
});

/**
 * A fake `host.forSpace(space).projects`: each person sees only the projects
 * listed for them, like a private template's projects on the real host.
 */
export function fakeProjects(visible: Record<string, Project[]>): (space: SpaceContext) => ProjectService {
  return (space) => ({
    get: async (id: string) => (visible[space.userId] ?? []).find((project) => project.id === id),
    list: async () => visible[space.userId] ?? [],
  }) as unknown as ProjectService;
}

/** A route/test resolver over one fixed Coach project per Space. */
export const notFoundShape = (cause: unknown): { code: unknown; message: unknown } => ({
  code: (cause as { code?: unknown }).code,
  message: (cause as { message?: unknown }).message,
});
