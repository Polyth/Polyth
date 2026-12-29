import type { Disposable, RemoteAccessPolicy, RouteHandler } from "@polyth/contracts";
import { AGENT_BETA_READ_ONLY_MESSAGE, agentBetaEnabled } from "@polyth/harness-runtime";
import { CORE_REMOTE_ACCESS, validateRemoteAccessPolicy, type OwnedRemotePolicy } from "./remotePolicy.ts";

export function agentBetaBlocksPackageRoute(
  owner: string,
  request: Pick<Parameters<RouteHandler>[0], "method" | "path">,
  enabled = agentBetaEnabled(),
): boolean {
  if (!enabled || request.method === "GET" || request.method === "HEAD") return false;
  if (owner === "commands") {
    return request.path === "/api/commands"
      || request.path === "/api/snippets"
      || request.path === "/api/skills"
      || request.path.startsWith("/api/skills/");
  }
  return owner === "editor" && request.path === "/api/editor/language/rename-apply";
}

/**
 * Outside /api a contributed route is offered the SPA shell, static assets and
 * other packages' own ingress, where an anonymous visitor has no tenant. One
 * that reads `rc.space` there is simply not applicable: the next one gets its
 * turn. Anything already written, and every /api path, keeps the real failure.
 */
export function declinesWithoutTenant(error: unknown, request: Pick<Parameters<RouteHandler>[0], "path" | "res">): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return (code === "unauthorized" || code === "forbidden") && !request.path.startsWith("/api/") && !request.res?.headersSent;
}

export interface RouteRegistry {
  add(handler: RouteHandler): Disposable;
  add(id: string, handler: RouteHandler, remoteAccess?: RemoteAccessPolicy): Disposable;
  handler: RouteHandler;
  policies(): OwnedRemotePolicy[];
}

export function createRouteRegistry(): RouteRegistry {
  const handlers = new Map<string | symbol, {
    handler: RouteHandler;
    remoteAccess?: RemoteAccessPolicy;
    owner: string;
  }>();

  const policies = (): OwnedRemotePolicy[] => {
    const out: OwnedRemotePolicy[] = [];
    for (const entry of handlers.values()) {
      if (entry.remoteAccess) out.push({ owner: entry.owner, policy: entry.remoteAccess });
    }
    return out;
  };

  return {
    add(idOrHandler: string | RouteHandler, maybeHandler?: RouteHandler, remoteAccess?: RemoteAccessPolicy) {
      const id = typeof idOrHandler === "string" ? idOrHandler : Symbol("plugin-route");
      const handler = typeof idOrHandler === "string" ? maybeHandler! : idOrHandler;
      const owner = typeof idOrHandler === "string" ? idOrHandler : "anonymous";
      if (remoteAccess) {
        validateRemoteAccessPolicy(owner, remoteAccess, [
          { owner: "core", policy: CORE_REMOTE_ACCESS },
          ...policies().filter((entry) => entry.owner !== owner),
        ]);
      }
      handlers.set(id, { handler, remoteAccess, owner });
      return {
        dispose() {
          const current = handlers.get(id);
          if (current?.handler === handler) handlers.delete(id);
        },
      };
    },
    policies,
    async handler(request) {
      for (const entry of handlers.values()) {
        if (agentBetaBlocksPackageRoute(entry.owner, request)) {
          request.json(403, {
            error: { code: "forbidden", message: AGENT_BETA_READ_ONLY_MESSAGE },
          });
          return true;
        }
        try {
          if (await entry.handler(request)) return true;
        } catch (error) {
          if (!declinesWithoutTenant(error, request)) throw error;
        }
      }
      return false;
    },
  };
}
