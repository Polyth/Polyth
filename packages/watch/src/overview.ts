import type { Project, SessionProjection } from "@polyth/contracts";
import { chatRow } from "./chat.ts";
import { ANSWER_MAX_BYTES, type WatchChatRow } from "./model.ts";

export const OVERVIEW_LIMIT = 30;

export interface WatchOverview {
  server?: string;
  projects: Array<{ id: string; name: string }>;
  chats: WatchChatRow[];
}

/** The most recently active top-level, non-archived chats and the projects
 *  they live in. `sessions` are already the caller's own Space's rows. */
export function buildOverview(sessions: readonly SessionProjection[], projects: readonly Project[], server?: string): WatchOverview {
  const names = new Map(projects.map((project) => [project.id, project.name]));
  const chats = sessions
    .filter((session) => !session.parentId && session.status !== "archived")
    .map((session) => chatRow(session, names.get(session.projectId)))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, OVERVIEW_LIMIT);
  const answer: WatchOverview = {
    ...(server ? { server } : {}),
    projects: projects.filter((project) => !project.people).slice(0, OVERVIEW_LIMIT)
      .map((project) => ({ id: project.id, name: project.name })),
    chats,
  };
  // Trim, never exceed: the oldest chats go first, then the last projects.
  while (Buffer.byteLength(JSON.stringify(answer)) > ANSWER_MAX_BYTES && (answer.chats.length || answer.projects.length)) {
    if (answer.chats.length) answer.chats.pop();
    else answer.projects.pop();
  }
  return answer;
}
