// What the session service says of an agent's session before it is archived,
// and the deletion of a light check's session that found nothing.
import type { SessionProjection, SessionService } from "@polyth/contracts";
import { AGENT_SESSION_PURPOSE } from "./agentSession.ts";
import type { SessionState } from "./agentLibrarian.ts";
import type { ScheduleRunRecord, ScheduleTask } from "./index.ts";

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

/**
 * A light check found nothing and nobody has anything in its session, as its
 * record tells: the run began that session itself, reported `quiet` for good
 * and carried no words of the person.
 */
export function leavesNothing(
  task: Pick<ScheduleTask, "history" | "lastSessionId" | "sessionId" | "target">, run: ScheduleRunRecord,
): boolean {
  const { sessionId } = run;
  return run.light === true && run.trigger === "heartbeat" && !!sessionId && !run.continued
    && run.status === "ok" && run.signal === "quiet" && !run.lateReport
    // It reported something after all, or asked for it.
    && !run.repeat && !run.needs?.length
    && !run.stopped && !run.steered && !run.input && !run.attachments?.length && !run.carried?.length && !run.feedback
    && ![task.lastSessionId, task.sessionId, task.target?.sessionId].includes(sessionId)
    && !(task.history ?? []).some((other) => other.runId !== run.runId && other.sessionId === sessionId);
}

/** How often a session that changed while it was looked at is looked at again. */
const DELETE_ATTEMPTS = 3;

/**
 * Delete the session of a light check that left nothing (`leavesNothing`).
 * False when it is not surely this run's own, holds anything else, or cannot
 * be deleted; throws when deleting failed. It cannot be undone, so the
 * session's own log must say so too, and it must not change meanwhile.
 */
export async function deleteLightSession(
  task: ScheduleTask,
  run: ScheduleRunRecord,
  projectionOf: (sessionId: string) => Promise<SessionProjection | undefined>,
  sessions: () => Promise<Pick<SessionService, "events" | "queueList" | "snapshot" | "delete" | "list">>,
): Promise<boolean> {
  const { sessionId } = run;
  const service = await sessions();
  if (!sessionId || !service.delete) return false;
  for (let attempt = 1; ; attempt += 1) {
    if (!leavesNothing(task, run)) return false;
    const projection = await projectionOf(sessionId);
    if ((await agentSessionState(task, sessionId, projection, async () => service))?.state !== "idle" || !projection) return false;
    if (!(projection.createdAt >= run.startedAt) || projection.parentId || projection.forkOf || projection.draft?.trim()) return false;
    // Files of its own could go with it.
    if (projection.isolation || projection.worktreePath || projection.workspace?.repositories.some((row) => row.isolation)) return false;
    const events = await service.events(sessionId, 0);
    const markers = events.filter((event) => event.type === "schedule/run-started");
    if (markers.length !== 1 || (markers[0]!.data as { runId?: unknown }).runId !== run.runId) return false;
    // The first message is the wake itself; another one shown is the person's.
    const [wake, ...later] = events.filter((event) => event.type === "user/message");
    if ((wake && wake.seq < markers[0]!.seq)
      || later.some((event) => (event.data as { hiddenUserMessage?: unknown }).hiddenUserMessage !== true)) return false;
    if ((await service.list(task.projectId)).some((other) => other.parentId === sessionId || other.forkOf === sessionId)) return false;
    if (!leavesNothing(task, run) || run.sessionId !== sessionId) return false;
    try {
      await service.delete(sessionId, { expectedLastEventSeq: events.at(-1)!.seq, expectedUpdatedAt: projection.updatedAt });
      return true;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== "conflict" || attempt >= DELETE_ATTEMPTS) throw error;
    }
  }
}
