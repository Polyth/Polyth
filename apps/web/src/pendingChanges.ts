import { extractChangedFiles, usableToolPath as usablePath } from "@polyth/contracts/tool-edits";
import type { GitStatus } from "@polyth/session/web-api";

// The edit-tool rule is shared with server-side readers of the event log.
export { extractChangedFiles };

/** Equal paths, or the longer ends with `"/" + shorter` so `foo.ts` never matches `barfoo.ts`. */
function pathsShareSegmentSuffix(left: string, right: string): boolean {
  if (left === right) return true;
  const [longer, shorter] = left.length >= right.length ? [left, right] : [right, left];
  return longer.endsWith(`/${shorter}`);
}

/** Prefer the longest dirty path when a session write matches several (`pkg/src/a.ts` over `src/a.ts`). */
function longestMatchingDirtyPath(sessionPath: string, dirtyPaths: readonly string[]): string | undefined {
  let best: string | undefined;
  for (const dirty of dirtyPaths) {
    if (!pathsShareSegmentSuffix(sessionPath, dirty)) continue;
    if (best === undefined || dirty.length > best.length) best = dirty;
  }
  return best;
}

export function gitChangedFiles(status: GitStatus): string[] {
  const paths = new Set<string>();
  for (const file of [...status.staged, ...status.unstaged, ...status.untracked, ...status.conflicted]) {
    const path = usablePath(file.path);
    if (path) paths.add(path);
  }
  return [...paths];
}

interface PendingChangeSource {
  source: "git" | "tools";
  paths: string[];
  dirtyPaths: string[];
}

function usableToolPaths(toolPaths: readonly string[]): string[] {
  return [...new Set(toolPaths.map((path) => usablePath(path)).filter((path): path is string => path !== null))];
}

/** Map an OpenCode absolute path onto the git-relative form once it leaves the dirty set. */
function relativizeToRepo(path: string, repoRoot: string): string {
  const normalized = path.replaceAll("\\", "/");
  const root = repoRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!root) return normalized;
  if (normalized === root) return ".";
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1);
  return normalized;
}

/** Union of edit-tool paths from every tool message in the active render model. */
export function sessionEditedPaths(
  messages: readonly { kind: string; changedFiles?: readonly string[] }[],
): string[] {
  const paths = new Set<string>();
  for (const message of messages) {
    if (message.kind !== "tool") continue;
    for (const file of message.changedFiles ?? []) {
      const path = usablePath(file);
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

/**
 * Session edit-tool paths are the source of truth. Git dirt is not a filter
 * for inclusion: leftover worktree files this session did not write never
 * appear, and empty session tools hide the control even when git is dirty.
 * After commit/push, session files stay listed with `source: "tools"`.
 * `ignoredArtifacts` stand under their answer instead: Git never commits them.
 * They are relative to `checkout`, the folder this chat writes in; a path
 * outside it is one from a checkout the chat has left.
 */
export function selectPendingChanges(
  status: GitStatus | null,
  toolPaths: readonly string[],
  repoRoot?: string | null,
  ignoredArtifacts: readonly string[] = [],
  checkout = repoRoot,
): PendingChangeSource {
  const sessionPaths = usableToolPaths(toolPaths).filter((path) => {
    const here = relativizeToRepo(path, checkout ?? "");
    const left = /^(?:\/|[a-z]:\/)/i.test(here);
    return !ignoredArtifacts.some((artifact) => here === artifact || (left && here.endsWith(`/${artifact}`)));
  });
  if (sessionPaths.length === 0) return { source: status ? "git" : "tools", paths: [], dirtyPaths: [] };
  if (!status) return { source: "tools", paths: sessionPaths, dirtyPaths: [] };
  const dirty = gitChangedFiles(status);
  const paths: string[] = [];
  const dirtyPaths: string[] = [];
  const seen = new Set<string>();
  for (const sessionPath of sessionPaths) {
    const match = longestMatchingDirtyPath(sessionPath, dirty);
    const display = match
      ?? (repoRoot ? relativizeToRepo(sessionPath, repoRoot) : sessionPath);
    if (seen.has(display)) continue;
    seen.add(display);
    paths.push(display);
    if (match !== undefined) dirtyPaths.push(display);
  }
  return { source: dirtyPaths.length > 0 ? "git" : "tools", paths, dirtyPaths };
}
