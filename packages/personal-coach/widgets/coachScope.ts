import type { CoachJourneyApi } from "./journeyApi.ts";
import { createCoachClient, type CoachClient } from "./store.ts";

export interface CoachEntry {
  projectId: string;
  api: CoachJourneyApi;
  client: CoachClient;
}

/**
 * One API + client per Coach project, made on first use. A client holds the
 * state of exactly one project, so switching projects switches clients: a
 * response that arrives for the project the person left lands in that
 * project's own client and is never shown in the new one. Entries are disposed
 * with the package.
 */
export function createCoachScope(input: {
  makeApi(projectId: string): CoachJourneyApi;
  openSession(sessionId: string): Promise<void>;
  friendlyError(action: string, cause: unknown): string;
  navigationToken?(): unknown;
  /** True for a project the Coach template made, as the host reports it now. */
  isCoachProject(projectId: string | null | undefined): boolean;
}) {
  const entries = new Map<string, CoachEntry>();
  return {
    isCoachProject: (projectId: string | null | undefined): projectId is string =>
      typeof projectId === "string" && input.isCoachProject(projectId),
    entry(projectId: string): CoachEntry {
      let entry = entries.get(projectId);
      if (!entry) {
        const api = input.makeApi(projectId);
        entry = {
          projectId,
          api,
          client: createCoachClient({
            api,
            openSession: input.openSession,
            friendlyError: input.friendlyError,
            ...(input.navigationToken ? { navigationToken: input.navigationToken } : {}),
          }),
        };
        entries.set(projectId, entry);
      }
      return entry;
    },
    refreshAll(): void { for (const { client } of entries.values()) void client.refresh(); },
    dispose(): void {
      for (const { client } of entries.values()) client.dispose();
      entries.clear();
    },
  };
}

export type CoachScope = ReturnType<typeof createCoachScope>;
