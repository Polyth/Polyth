// The chats an agent opened, as its task page lists them: what needs the
// person first, then what goes on, then what is over.
import { useEffect, useMemo, useState } from "react";
import type { SessionProjection } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { tr } from "../../../apps/web/src/i18n/index.ts";
import { resolveSessionStatus } from "../../../apps/web/src/sessionStatus.ts";
import { useStore, type AppState } from "../../../apps/web/src/store.ts";
import { openedApart, openedByAgent } from "../src/agentOpened.ts";
import { AGENTS_PACKAGE_ID } from "../src/agentSession.ts";
import { dayLabel } from "./agentDates.ts";

export interface OpenedRow {
  id: string;
  title: string;
  note: string;
  /** Only the person moves it on, or it broke. */
  tone?: "asks" | "failed";
  /** Nothing is left to do about it. */
  settled?: true;
}

const GOES_ON: ReadonlySet<string> = new Set(["working", "rate-limited", "awaiting", "reconciling"]);

/** In the words of the chat list; what the list does not say is whether its changes came back. */
function standing(chat: SessionProjection): Omit<OpenedRow, "id" | "title"> {
  const { kind, label } = resolveSessionStatus(chat);
  if (kind === "needs-approval" || kind === "needs-reply") return { note: label, tone: "asks" };
  if (kind === "failed") return { note: label, tone: "failed" };
  if (chat.paused) return { note: tr("agents.statePaused") };
  if (GOES_ON.has(kind)) return { note: label };
  if (openedApart(chat)) return { note: tr("agents.opened.notMerged"), tone: "asks" };
  const merge = chat.isolationMerge;
  return {
    note: `${merge ? tr("timeline.mergedIntoBranch", { branch: merge.targetBranch }) : tr("notificationcentre.completed")} · ${dayLabel(merge?.at ?? chat.lastTurnAt ?? chat.updatedAt)}`,
    settled: true,
  };
}

/** `placeOf` names the project of a chat that stands in another one. */
export function openedRows(chats: readonly SessionProjection[], placeOf: (chat: SessionProjection) => string = () => ""): OpenedRow[] {
  const rank = (row: OpenedRow): number => (row.tone ? 0 : row.settled ? 2 : 1);
  return chats
    .filter((chat) => chat.status !== "archived")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((chat) => {
      const row = standing(chat);
      const place = placeOf(chat);
      return { id: chat.id, title: chat.title, ...row, note: place ? `${place} · ${row.note}` : row.note };
    })
    .sort((a, b) => rank(a) - rank(b));
}

/** Every chat this agent opened, whichever project it stands in. The chats the
 *  app holds change as they work; the list adds the ones it has not loaded. */
export function useOpenedChats(agentId: string): readonly SessionProjection[] {
  const [listed, setListed] = useState<readonly SessionProjection[]>([]);
  useEffect(() => {
    const leaving = new AbortController();
    api.listSessionSummaries({ openedBy: { source: AGENTS_PACKAGE_ID, id: agentId }, archived: false, limit: 50 }, leaving.signal)
      // An older joined server knows no such filter and answers with every chat.
      .then((page) => setListed(page.sessions.filter((chat) => openedByAgent(chat, agentId))))
      .catch(() => undefined);
    return () => { leaving.abort(); setListed([]); };
  }, [agentId]);
  // The same array until one of them changed, or every chat's step would draw the page anew.
  const held = useStore(useMemo(() => {
    let last: SessionProjection[] = [];
    return (state: AppState) => {
      const now = state.sessions.filter((chat) => openedByAgent(chat, agentId));
      if (now.length !== last.length || now.some((chat, index) => chat !== last[index])) last = now;
      return last;
    };
  }, [agentId]));
  return useMemo(() => {
    const rows = new Map([...listed, ...held].map((chat) => [chat.id, chat]));
    return [...rows.values()];
  }, [listed, held]);
}
