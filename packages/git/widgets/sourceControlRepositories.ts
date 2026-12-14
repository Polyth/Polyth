import {
  resolveWorkspaceContext,
  type ProjectWorkspaceSource,
  type WorkspaceRepository,
} from "@polyth/contracts/workspace";

type SessionWorkspaceSource = NonNullable<Parameters<typeof resolveWorkspaceContext>[1]>;

/** A repository Source control can show. `outsideSession` marks a project
 * repository the open chat did not select: it is read and changed through the
 * project's own checkout, never through the chat's workspace. */
export type SourceControlRepository = WorkspaceRepository & { outsideSession?: true };

/**
 * Every repository of a multi-repository project, the chat's own first.
 *
 * A chat's workspace is a snapshot of the repositories it chose, but Source
 * control is the project's view: the rest stay reachable too. `null` means the
 * chat's workspace could not be resolved (it then fails closed, as before).
 */
export function sourceControlRepositories(
  project: ProjectWorkspaceSource,
  session: SessionWorkspaceSource | null,
): SourceControlRepository[] | null {
  let rows: readonly WorkspaceRepository[];
  try { rows = resolveWorkspaceContext(project, session).repositories; } catch { return null; }
  if (!session || !project.repositories || project.repositories.length < 2) return [...rows];
  const inSession = new Set(rows.map((row) => row.repositoryId));
  const outside = resolveWorkspaceContext(project, null).repositories
    .filter((row) => !inSession.has(row.repositoryId))
    .map((row): SourceControlRepository => ({ ...row, outsideSession: true }));
  return [...rows, ...outside];
}

/**
 * The rows Source control can work with. A multi-repository project may be
 * rooted in a plain folder that holds its repositories; that folder is a
 * workspace member (chats run there, Files shows it) but has no Git, so it is
 * dropped from Source control once a status read has said so. When nothing
 * else is left the rows stay as they are and the view explains the folder.
 */
export function sourceControlGitRepositories(
  rows: readonly SourceControlRepository[],
  notGitPaths: ReadonlySet<string>,
): readonly SourceControlRepository[] {
  if (rows.length < 2 || notGitPaths.size === 0) return rows;
  const git = rows.filter((row) => !notGitPaths.has(row.path));
  return git.length > 0 ? git : rows;
}

export interface SourceControlTargetInput {
  project: ProjectWorkspaceSource | null;
  /** The open chat, `null` without one. */
  viewSessionId: string | null | undefined;
  viewSession: SessionWorkspaceSource | null;
  notGitPaths: ReadonlySet<string>;
  /** The stored repository choice: an id, `null` for every repository, `undefined` for none. */
  storedRepositoryId: string | null | undefined;
}

export interface SourceControlTarget {
  /** The chat's workspace could not be resolved; Source control fails closed. */
  workspaceInvalid: boolean;
  workspaceRows: readonly SourceControlRepository[];
  repositoryRows: readonly SourceControlRepository[];
  primaryRepositoryId: string | null;
  /** `null` = every repository, `undefined` = none to choose. */
  selectedRepositoryId: string | null | undefined;
  allRepositoriesSelected: boolean;
  outsideSession: boolean;
  /** The status key's session: `null` for a repository outside the chat. */
  sessionId: string | null | undefined;
  /** The status key's repository (absent for a project without an inventory). */
  repositoryId: string | undefined;
}

const NO_ROWS: readonly SourceControlRepository[] = [];

/**
 * Which checkout Source control reads. The Git view and the rail's change
 * count both go through this, so they share one status entry: the view's poll
 * keeps the rail's count fresh, and a multi-repository project rooted in a
 * plain folder counts the repository the view shows, not that folder.
 */
export function resolveSourceControlTarget(input: SourceControlTargetInput): SourceControlTarget {
  const { project, viewSessionId, viewSession, notGitPaths, storedRepositoryId } = input;
  const workspace = project ? sourceControlRepositories(project, viewSession) : null;
  const workspaceInvalid = project !== null && (workspace === null || (viewSessionId !== null && viewSessionId !== undefined && viewSession === null));
  const workspaceRows = workspace ?? NO_ROWS;
  const repositoryRows = sourceControlGitRepositories(workspaceRows, notGitPaths);
  let primaryRepositoryId: string | null = null;
  if (workspace && project) {
    if (project.primaryRepositoryId) primaryRepositoryId = project.primaryRepositoryId;
    else {
      const root = workspaceRows.find((repository) => repository.path === project.path);
      primaryRepositoryId = root?.repositoryId ?? (workspaceRows.length === 1 ? workspaceRows[0]!.repositoryId : null);
    }
  }
  let selectedRepositoryId: string | null | undefined;
  if (repositoryRows.length === 0) selectedRepositoryId = undefined;
  else if (storedRepositoryId === null && repositoryRows.length > 1) selectedRepositoryId = null;
  else if (storedRepositoryId && repositoryRows.some((repository) => repository.repositoryId === storedRepositoryId)) selectedRepositoryId = storedRepositoryId;
  else selectedRepositoryId = defaultSourceControlRepository(repositoryRows, primaryRepositoryId, viewSession?.workspace?.executionRepositoryId);
  const allRepositoriesSelected = !workspaceInvalid && selectedRepositoryId === null && repositoryRows.length > 1;
  const outsideSession = !allRepositoriesSelected
    && repositoryRows.some((repository) => repository.repositoryId === selectedRepositoryId && repository.outsideSession);
  // Preserve the legacy API shape for projects without an explicit inventory.
  const repositoryId = workspaceInvalid
    ? "__invalid_workspace__"
    : allRepositoriesSelected ? undefined : project?.repositories ? (selectedRepositoryId ?? undefined) : undefined;
  return {
    workspaceInvalid,
    workspaceRows,
    repositoryRows,
    primaryRepositoryId,
    selectedRepositoryId,
    allRepositoriesSelected,
    outsideSession,
    sessionId: outsideSession ? null : viewSessionId,
    repositoryId,
  };
}

/** The repository Source control opens on without a stored choice: one of the
 * chat's own, never one outside it while it has any. The primary wins when the
 * chat has it, then the chat's execution repository. */
export function defaultSourceControlRepository(
  rows: readonly SourceControlRepository[],
  primaryRepositoryId: string | null | undefined,
  executionRepositoryId: string | null | undefined,
): string | undefined {
  const own = rows.filter((row) => !row.outsideSession);
  const ownHas = (id: string | null | undefined): id is string => !!id && own.some((row) => row.repositoryId === id);
  if (ownHas(primaryRepositoryId)) return primaryRepositoryId;
  if (ownHas(executionRepositoryId)) return executionRepositoryId;
  return own[0]?.repositoryId ?? primaryRepositoryId ?? rows[0]?.repositoryId;
}
