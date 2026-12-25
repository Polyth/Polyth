// What the session service says of an agent's session before it is archived.
import type { SessionProjection, SessionService } from "@polyth/contracts";
import { AGENT_SESSION_PURPOSE } from "./agentSession.ts";
import type { SessionState } from "./agentLibrarian.ts";
import type { ScheduleTask } from "./index.ts";

/** Its first events hold the marker of the run that made it. */
const FIRST_EVENTS = 100;

/**
 * The state of `sessionId`, undefined when it is not a session the agents
 * package made for this agent. `sessions` acts as the agent's owner.
 */
export async function agentSessionState(
  task: Pick<ScheduleTask, "id" | "projectId" | "spaceId">,
  sessionId: string,
  projection: SessionProjection | undefined,
  sessions: () => Promise<Pick<SessionService, "events" | "queueList" | "snapshot">>,
): Promise<SessionState | undefined> {
  if (!projection) return { state: "gone" };
  if (projection.projectId !== task.projectId || projection.purpose !== AGENT_SESSION_PURPOSE) return undefined;
  if (task.spaceId && projection.spaceId && projection.spaceId !== task.spaceId) return undefined;
  const service = await sessions();
  const events = await service.events(sessionId, 0, { beforeSeq: FIRST_EVENTS + 1, limit: FIRST_EVENTS });
  const made = events.find((event) => event.type === "schedule/run-started");
  if ((made?.data as { taskId?: unknown } | undefined)?.taskId !== task.id) return undefined;
  if (projection.status === "archived") return { state: "archived" };
  const now = await service.snapshot(sessionId);
  // Something works in it now, or is about to.
  const running = !["idle", "finished", "failed"].includes(now.status)
    || Boolean(now.resume || now.backgroundWork)
    || Boolean((await service.queueList?.(sessionId))?.length);
  const held = Boolean(now.paused || now.pinned || now.attention?.questions || now.attention?.permissions);
  return running || held
    ? { state: "busy", ...(running ? { running } : {}) }
    : { state: "idle", lastAt: Math.max(now.updatedAt, now.lastTurnAt ?? 0) };
}
