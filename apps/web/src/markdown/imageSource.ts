// Image sources of rendered Markdown and chat blocks, resolved against the
// workspace the document belongs to. The URL policy itself is sanitize.ts;
// this adds the one thing it cannot know: where the checkouts are.
import { workspaceFileRoots } from "../resources/resolveFile.ts";
import { getState } from "../store.ts";
import { sanitizeImageSrc } from "./sanitize.ts";

interface WorkspaceImageContext {
  projectId?: string;
  sessionId?: string | null;
  repositoryId?: string | null;
}

const ABSOLUTE_LOCAL_RE = /^\s*(?:\/(?!\/)|file:)/i;

/** `sanitizeImageSrc` for a document of a project. An agent that writes the
 *  full path of a picture it just made (`/work/app/shots/a.png`) means the
 *  file in its own checkout, so such a path is served as the checkout's
 *  relative one. The store is read only for an absolute source, which is the
 *  rare case, so a document does not subscribe to it. */
export function workspaceImageSrc(src: string, context: WorkspaceImageContext = {}): string | null {
  const direct = sanitizeImageSrc(src, context);
  if (direct !== null || !context.projectId || !ABSOLUTE_LOCAL_RE.test(src)) return direct;
  const state = getState();
  const project = state.projectRegistry.projects.find((row) => row.id === context.projectId);
  const session = context.sessionId ? state.sessions.find((row) => row.id === context.sessionId) : undefined;
  const roots = workspaceFileRoots(project, session);
  return roots.length === 0 ? null : sanitizeImageSrc(src, { ...context, roots });
}
