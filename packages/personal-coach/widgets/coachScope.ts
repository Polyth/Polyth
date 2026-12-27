import type { CoachJourneyApi } from "./journeyApi.ts";
import { createStandingStream, standingSource, type StandingRequest, type StandingStream } from "@polyth/standing-chat/widgets";
import { createCoachPlace, type CoachPlace } from "./place.ts";
import { createCoachTransport, type CoachTransport } from "./scopedTransport.ts";
import { createCoachClient, type CoachClient } from "./store.ts";

export interface CoachEntry {
  projectId: string;
  api: CoachJourneyApi;
  client: CoachClient;
  /** The conversation: it outlives the page, with the reader's place and draft. */
  stream: StandingStream;
  /** The section of the page in sight. */
  place: CoachPlace;
}

/** The standing routes through the coach's own way of asking its server. */
export const standingRequest = (transport: CoachTransport): StandingRequest => (path, init) =>
  (init?.method === "POST" ? transport.post(path, init.body) : transport.get(path, init?.signal ? { signal: init.signal } : undefined));

/**
 * One API + client per Coach project, made on first use. A client holds the
 * state of exactly one project, so switching projects switches clients: a
 * response that arrives for the project the person left lands in that
 * project's own client and is never shown in the new one. Entries are disposed
 * with the package.
 */
export function createCoachScope(input: {
  makeApi(projectId: string): CoachJourneyApi;
  makeTransport?(projectId: string): CoachTransport;
  openSession(sessionId: string): Promise<void>;
  /** Shows that project's conversation page. */
  openCoach?(projectId: string): void;
  friendlyError(action: string, cause: unknown): string;
  navigationToken?(): unknown;
  /** The chats of a project's matters, as its list names them. */
  onMatters?(sessionIds: string[]): void;
  /** True for a project the Coach template made, as the host reports it now. */
  isCoachProject(projectId: string | null | undefined): boolean;
}) {
  const entries = new Map<string, CoachEntry>();
  const asked = new Set<string>();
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
          place: createCoachPlace(),
          stream: createStandingStream(standingSource(standingRequest((input.makeTransport ?? createCoachTransport)(projectId)), "/api/personal-coach/standing", undefined, { matters: true })),
          client: createCoachClient({
            api,
            openSession: input.openSession,
            ...(input.openCoach ? { openThread: () => input.openCoach!(projectId) } : {}),
            friendlyError: input.friendlyError,
            ...(input.navigationToken ? { navigationToken: input.navigationToken } : {}),
          }),
        };
        entries.set(projectId, entry);
      }
      return entry;
    },
    /** Read once, for a project the navigator shows and nobody has opened yet. */
    learnMatters(projectId: string): void {
      if (!input.onMatters || asked.has(projectId)) return;
      asked.add(projectId);
      standingSource(standingRequest((input.makeTransport ?? createCoachTransport)(projectId)), "/api/personal-coach/standing", undefined, { matters: true })
        .matters!.list().then((matters) => input.onMatters!(matters.map(({ sessionId }) => sessionId)), () => { asked.delete(projectId); });
    },
    /** The conversation reads itself again when it is on screen; what stands beside it is read here. */
    refreshAll(): void { for (const { client } of entries.values()) void client.refresh(); },
    dispose(): void {
      for (const { client } of entries.values()) client.dispose();
      entries.clear();
    },
  };
}

export type CoachScope = ReturnType<typeof createCoachScope>;
