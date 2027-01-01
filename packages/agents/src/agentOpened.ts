// The chats an agent opened while it worked. They are the project's own: the
// person reads, steers and merges them, and only `openedBy` leads from one back
// to its agent. Browser-safe: no Node imports.
import { liveBackgroundWork, sessionMentionToken, type SessionProjection } from "@polyth/contracts";
import { AGENTS_PACKAGE_ID } from "./agentSession.ts";

export type OpenedChat = Pick<SessionProjection,
  "id" | "title" | "status" | "updatedAt" | "lastTurnAt" | "attention" | "paused" | "resume" | "waits" | "backgroundWork"
  | "isolation" | "isolationSummary" | "isolationMerge" | "openedBy">;

export const openedByAgent = (chat: Pick<OpenedChat, "openedBy">, agentId: string): boolean =>
  chat.openedBy?.source === AGENTS_PACKAGE_ID && chat.openedBy.id === agentId;

/** Its work is still in a copy of the project of its own. */
export const openedApart = (chat: Pick<OpenedChat, "isolation" | "isolationSummary">): boolean =>
  (chat.isolationSummary ?? chat.isolation?.kind) === "git-worktree";

/** Where a chat stands, for the agent that opened it. Nothing is left to do
 *  about a settled one. */
function standing(chat: OpenedChat): { settled?: true; words: string } {
  const asked = (chat.attention?.permissions ?? 0) + (chat.attention?.questions ?? 0) > 0;
  if (asked || chat.status === "waiting") return { words: "waits for the user's answer" };
  if (chat.status === "working" || chat.status === "reconciling" || liveBackgroundWork(chat)) return { words: "working" };
  if (chat.resume || chat.paused) return { words: "paused" };
  if (chat.status === "failed") return { words: "stopped with an error" };
  if (chat.waits?.length) return { words: "waits for other work and goes on by itself" };
  if (openedApart(chat)) return { words: "ended; its changes are not merged yet" };
  return { settled: true, words: chat.isolationMerge ? `ended and merged into ${chat.isolationMerge.targetBranch}` : "ended" };
}

const TOLD_CHATS = 8;

/** What a run is told of them: a new conversation every chat that still needs
 *  something, a going one those that moved since its last run (`since`). */
export function openedLines(chats: readonly OpenedChat[], since?: number): string[] {
  const told = chats
    .map((chat) => ({ chat, ...standing(chat) }))
    .filter(({ chat, settled }) => (since === undefined ? !settled : chat.updatedAt > since));
  if (!told.length) return [];
  return [
    "",
    since === undefined
      ? "Chats you opened that are not settled (they stand in the project's list, where the user reads, steers and merges them; do not open a second one for the same work):"
      : "Chats you opened that moved since your last run:",
    ...told.slice(0, TOLD_CHATS).map(({ chat, words }) => `- ${sessionMentionToken(chat.id, chat.title)}: ${words}`),
    ...(told.length > TOLD_CHATS ? [`- and ${told.length - TOLD_CHATS} more`] : []),
  ];
}
