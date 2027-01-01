import type { McpInstallationDto } from "@polyth/contracts/capability-installations";
import { createApiTransport } from "@polyth/web-sdk";

export const api = createApiTransport();

export const queryFor = (projectId?: string): string =>
  projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";

/** A personal server's URLs never carry a project; Space ones may. */
export const serversPath = (personal: boolean, projectId?: string, suffix = ""): string =>
  personal ? `/api/mcp/personal/servers${suffix}` : `/api/mcp/servers${suffix}${queryFor(projectId)}`;

/** One server where it is kept: a shared server seen from a project stays the Space's. */
export const serverPath = (server: McpInstallationDto, suffix = ""): string =>
  serversPath(server.scope === "person", server.projectId, `/${encodeURIComponent(server.id)}${suffix}`);

export const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);
