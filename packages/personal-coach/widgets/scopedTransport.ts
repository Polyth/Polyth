import { createApiTransport, type ApiTransport } from "@polyth/web-sdk";

/** The calls a Coach API makes. */
export type CoachTransport = Pick<ApiTransport, "get" | "post" | "put" | "patch" | "delete">;

const withQuery = (path: string, projectId: string): string =>
  `${path}${path.includes("?") ? "&" : "?"}projectId=${encodeURIComponent(projectId)}`;

/**
 * Every Coach call acts in ONE Coach project: `projectId` is a query parameter
 * on GET/DELETE and a body field otherwise (the server's single scoping rule).
 * An API made from this transport can never reach another project's data.
 */
export function createCoachTransport(projectId: string, base: CoachTransport = createApiTransport()): CoachTransport {
  const scoped = (body: unknown): Record<string, unknown> => ({
    ...(body && typeof body === "object" ? body as Record<string, unknown> : {}),
    projectId,
  });
  return {
    get: (path, init) => base.get(withQuery(path, projectId), init),
    delete: (path, _body, init) => base.delete(withQuery(path, projectId), undefined, init),
    post: (path, body, init) => base.post(path, scoped(body), init),
    put: (path, body, init) => base.put(path, scoped(body), init),
    patch: (path, body, init) => base.patch(path, scoped(body), init),
  };
}
