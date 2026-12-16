import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useStore } from "../../../apps/web/src/store.ts";
import { getGitRepositorySelection, subscribeGitRepositorySelection } from "./gitPrefs.ts";
import { gitChangedCount, useGitStatus } from "./gitStatusStore.ts";
import { useNotGitFolders } from "./notGitFolders.ts";
import { resolveSourceControlTarget } from "./sourceControlRepositories.ts";

/**
 * The number of changed files Source control shows for this chat, read from
 * the very status entry the Git view reads (same session, same repository).
 * The view's poll therefore keeps the count fresh while it is open, and a
 * multi-repository project rooted in a plain folder counts the repository the
 * view opens on instead of a folder that has no Git. With every repository
 * chosen the count follows the one the view would open on by default.
 */
export function useSourceControlChangeCount(
  projectId: string | null,
  viewSessionId: string | null,
  poll: boolean | "turn",
): number {
  const project = useStore((state) => projectId ? state.projectRegistry.projects.find((candidate) => candidate.id === projectId) ?? null : null);
  const viewSession = useStore((state) => viewSessionId ? state.sessions.find((candidate) => candidate.id === viewSessionId) ?? null : null);
  const notGitPaths = useNotGitFolders();
  const readSelection = useCallback(
    () => projectId ? getGitRepositorySelection(projectId, viewSessionId) : undefined,
    [projectId, viewSessionId],
  );
  const storedRepositoryId = useSyncExternalStore(subscribeGitRepositorySelection, readSelection, readSelection);
  const target = useMemo(() => {
    const resolved = resolveSourceControlTarget({ project, viewSessionId, viewSession, notGitPaths, storedRepositoryId });
    return resolved.allRepositoriesSelected
      ? resolveSourceControlTarget({ project, viewSessionId, viewSession, notGitPaths, storedRepositoryId: undefined })
      : resolved;
  }, [notGitPaths, project, storedRepositoryId, viewSession, viewSessionId]);
  const status = useGitStatus(projectId, poll, target.sessionId, target.repositoryId, !target.workspaceInvalid);
  return target.workspaceInvalid ? 0 : gitChangedCount(status);
}
