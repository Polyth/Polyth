import { realpath } from "node:fs/promises";
import { sep as pathSep } from "node:path";
import type { JsonObject, ProjectService, RewindFilesOutcome, RewindFilesUnavailableReason, SessionEvent, SessionProjection, WorkspaceCheckpointData } from "@polyth/contracts";
import { workspaceExecutionPath } from "@polyth/contracts/workspace";
import type { WorkspaceCheckpointService, WorkspaceCheckpointTurn, WorkspaceRestoreInput } from "@polyth/plugins";
import { effectiveHistory } from "@polyth/session";
import { cwdInsideRoot, rewindCheckpointTurns, WORKSPACE_CHECKPOINT_EVENT } from "../rewindFiles.ts";

export const CHECKPOINT_BEFORE_BUDGET_MS = 3_000;
export const CHECKPOINT_AFTER_BUDGET_MS = 5_000;

export interface CheckpointsDeps {
  checkpoints?: () => WorkspaceCheckpointService | undefined;
  projects: ProjectService;
  store: { events(sessionId: string): Promise<SessionEvent[]> };
  appendAndBroadcast: (sessionId: string, type: string, data: JsonObject, opts?: { ignorable?: boolean }) => Promise<SessionEvent>;
  turnActive: (sessionId: string) => boolean;
}

export function createCheckpoints(deps: CheckpointsDeps) {
  const { projects, store, appendAndBroadcast, turnActive } = deps;
  // ------------------------------------------------ workspace checkpoints
  // Every admitted turn is bracketed by two snapshots of the checkout: one
  // before the prompt reaches the runtime, one when the turn stops. A rollback
  // then puts back, file by file, what those turns changed (rewindFiles.ts,
  // `WorkspaceCheckpointService` in the git package).
  /** The turn whose `after` snapshot is still owed, per session. */
  const checkpointTurns = new Map<string, { promptSeq: number; cwd: string }>();
  /** An `after` snapshot being taken: a rollback waits for it. */
  const pendingAfterCheckpoints = new Map<string, Promise<void>>();

  const recordCheckpoint = async (
    sessionId: string,
    cwd: string,
    promptSeq: number,
    phase: "before" | "after",
  ): Promise<boolean> => {
    const service = deps.checkpoints?.();
    if (!service) return false;
    try {
      const result = await service.capture({
        cwd,
        sessionId,
        promptSeq,
        phase,
        budgetMs: phase === "before" ? CHECKPOINT_BEFORE_BUDGET_MS : CHECKPOINT_AFTER_BUDGET_MS,
      });
      // A checkout that is not a repository never records anything: every
      // turn of such a project would otherwise add two empty facts.
      if ("unavailable" in result && result.unavailable === "not-git") return false;
      const data: WorkspaceCheckpointData = "commit" in result
        ? {
            promptSeq,
            phase,
            commit: result.commit,
            root: result.root,
            ...(result.skipped.length > 0 ? { skipped: result.skipped } : {}),
            ...(result.skippedMore ? { skippedMore: result.skippedMore } : {}),
          }
        : { promptSeq, phase, unavailable: result.unavailable };
      await appendAndBroadcast(sessionId, WORKSPACE_CHECKPOINT_EVENT, data as unknown as JsonObject, { ignorable: true });
      return "commit" in result;
    } catch (error) {
      console.warn(`[polyth] workspace checkpoint (${phase}) failed for ${sessionId}`, error);
      return false;
    }
  };

  /** Before delivery: the snapshot must hold the files as they were before
   *  the agent saw the prompt. Bounded; a slow or failed snapshot only makes
   *  this turn's files unrestorable, it never blocks the send. */
  const checkpointBeforeTurn = async (sessionId: string, cwd: string | undefined, promptSeq: number | undefined): Promise<void> => {
    checkpointTurns.delete(sessionId);
    if (!cwd || promptSeq === undefined) return;
    if (await recordCheckpoint(sessionId, cwd, promptSeq, "before")) {
      checkpointTurns.set(sessionId, { promptSeq, cwd });
    }
  };

  const checkpointAfterTurn = async (sessionId: string, requestsOpen: boolean): Promise<void> => {
    const owed = checkpointTurns.get(sessionId);
    if (!owed) return;
    // A stop that leaves a request open may be followed by another stop of
    // the same turn; the newest `after` wins.
    if (!requestsOpen) checkpointTurns.delete(sessionId);
    const capture = recordCheckpoint(sessionId, owed.cwd, owed.promptSeq, "after").then(() => undefined);
    pendingAfterCheckpoints.set(sessionId, capture);
    try {
      await capture;
    } finally {
      if (pendingAfterCheckpoints.get(sessionId) === capture) pendingAfterCheckpoints.delete(sessionId);
    }
  };

  type RewindFilesContext =
    | { ok: true; service: WorkspaceCheckpointService; cwd: string; turns: WorkspaceCheckpointTurn[]; runningPromptSeq?: number }
    | { ok: false; reason: RewindFilesUnavailableReason };

  /** The session's checkout, resolved now: a checkpoint is only ever applied
   *  to the checkout it was taken in. */
  const checkpointCheckout = async (proj: SessionProjection, root: string | undefined): Promise<string | undefined> => {
    if (!root) return undefined;
    const project = await projects.get(proj.projectId);
    if (!project || project.remote) return undefined;
    try {
      const cwd = await realpath(workspaceExecutionPath(project, proj));
      return cwdInsideRoot(cwd, root, pathSep) ? cwd : undefined;
    } catch {
      return undefined;
    }
  };

  const rewindFilesContext = async (
    proj: SessionProjection,
    events: readonly SessionEvent[],
    atSeq: number,
  ): Promise<RewindFilesContext> => {
    const project = await projects.get(proj.projectId);
    if (!project) return { ok: false, reason: "error" };
    if (project.remote) return { ok: false, reason: "remote" };
    const service = deps.checkpoints?.();
    if (!service) return { ok: false, reason: "service-missing" };
    const found = rewindCheckpointTurns(effectiveHistory(events).events, events, atSeq, { running: turnActive(proj.id) });
    if (!found.ok) return found;
    const cwd = await checkpointCheckout(proj, found.root);
    if (!cwd) return { ok: false, reason: "no-snapshot" };
    return {
      ok: true,
      service,
      cwd,
      turns: found.turns,
      ...(found.runningPromptSeq !== undefined ? { runningPromptSeq: found.runningPromptSeq } : {}),
    };
  };

  /** Put back the files the turns from `atSeq` on changed. Throws when the
   *  rollback itself fails, so no marker is written. */
  const rollBackFiles = async (sessionId: string, proj: SessionProjection, atSeq: number): Promise<RewindFilesOutcome> => {
    if (turnActive(sessionId)) {
      throw Object.assign(new Error("stop the running turn before rolling back its files"), { code: "conflict" });
    }
    // A stop being processed owes its `after` snapshot; take it now rather
    // than reporting the newest turn as unsnapshotted.
    if (checkpointTurns.has(sessionId) && !pendingAfterCheckpoints.has(sessionId)) {
      await checkpointAfterTurn(sessionId, false);
    }
    await pendingAfterCheckpoints.get(sessionId);
    const context = await rewindFilesContext(proj, await store.events(sessionId), atSeq);
    if (!context.ok) return { mode: "unavailable", reason: context.reason, restored: 0, kept: 0 };
    if (context.runningPromptSeq !== undefined) {
      throw Object.assign(new Error("stop the running turn before rolling back its files"), { code: "conflict" });
    }
    return context.service.applyRewind({ cwd: context.cwd, sessionId, turns: context.turns });
  };


  const restoreFilesContext = async (
    proj: SessionProjection,
    rolled: RewindFilesOutcome,
  ): Promise<{ service: WorkspaceCheckpointService; input: WorkspaceRestoreInput } | undefined> => {
    const service = deps.checkpoints?.();
    if (!service || !rolled.undo || !rolled.rolled || !rolled.paths) return undefined;
    const cwd = await checkpointCheckout(proj, rolled.root);
    if (!cwd) return undefined;
    return { service, input: { cwd, undo: rolled.undo, rolled: rolled.rolled, paths: rolled.paths } };
  };

  return { checkpointBeforeTurn, checkpointAfterTurn, rewindFilesContext, rollBackFiles, restoreFilesContext };
}
