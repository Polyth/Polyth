// What goes with a deleted chat outside the session store: its file
// checkpoints and its isolated checkouts.
import type { Project, SessionProjection } from "@polyth/contracts";
import type { WorkspaceCheckpointService } from "@polyth/plugins";

export interface SessionIsolationCleanup {
  cleanupForSessionDelete(session: SessionProjection, release: (cwd: string) => Promise<void>): Promise<void>;
}

export function createSessionCleanup(deps: {
  checkpoints(): Pick<WorkspaceCheckpointService, "forget"> | undefined;
  isolation(): SessionIsolationCleanup | undefined;
  project(projectId: string): Promise<Project | undefined>;
}) {
  const isolated = (projection: SessionProjection) =>
    projection.isolation?.kind === "git-worktree" || projection.workspace?.repositories.some((row) => row.isolation) === true;
  /** Drops only this chat's own refs; git prunes the objects. A checkout may
   *  be gone by now, so the project's folder, which shares its refs, is asked
   *  as well. */
  const dropCheckpoints = async (projection: SessionProjection): Promise<void> => {
    const checkpoints = deps.checkpoints();
    if (!checkpoints) return;
    const project = await deps.project(projection.projectId).catch(() => undefined);
    if (!project || project.remote) return;
    for (const cwd of new Set([projection.isolation?.worktreePath, projection.worktreePath, project.path])) {
      if (!cwd) continue;
      await checkpoints.forget(projection.id, cwd).catch((error: unknown) => {
        console.warn(`[polyth] could not drop checkpoints of ${projection.id}`, error);
      });
    }
  };
  return {
    /** The session service calls this only for a chat with an isolated
     *  checkout, and it may still refuse the deletion. */
    beforeDelete: async ({ projection, releaseExecution }: { projection: SessionProjection; releaseExecution(cwd: string): Promise<void> }): Promise<void> => {
      if (!isolated(projection)) return;
      const isolation = deps.isolation();
      if (!isolation) throw Object.assign(new Error("git isolation cleanup is unavailable"), { code: "unsupported" });
      await isolation.cleanupForSessionDelete(projection, async (cwd) => {
        // Every check has passed once the execution is released, and the
        // checkout still exists.
        await releaseExecution(cwd);
        await dropCheckpoints(projection);
      });
    },
    /** Every chat, once it is gone for good. */
    afterDelete: dropCheckpoints,
  };
}
