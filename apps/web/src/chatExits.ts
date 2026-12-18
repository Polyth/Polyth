// What a person can do about a chat they no longer want in their list without
// changing it for anyone else: archive it just for themselves, leave a chat
// that was shared with them by name, mute it, or ask whoever manages it to
// archive or delete it. The server decides each one; this only shapes the
// calls and the menu rows every chat menu shares.
import type { PersonChatRequestAction, SessionPerson, SessionProjection } from "@polyth/contracts";
import { confirmAlert, promptAlert, type AlertOrigin } from "./alerts.ts";
import { getLocale, tr } from "./i18n/index.ts";
import { restoreSession, withOptimisticSessionChange } from "./init.ts";
import { chatReadByOthers } from "./privateRoom.ts";
import {
  firstNamesList,
  leaveSession,
  personMessageOperationId,
  forgetPersonMessageOperation,
  postPersonMessage,
  setSessionArchivedForMe,
  setSessionMuted,
} from "./sessionPeople.ts";
import { loadSessionSharing } from "./sessionSharing.ts";
import { sessionDisplayTitle } from "./team.ts";
import type { MenuEntry } from "./components/ui/Menu.tsx";
import { ArchiveIcon, BellIcon, DeleteIcon, LeaveIcon, RestoreIcon, SendIcon, SessionIcon, SharedIcon } from "./components/ui/icons.ts";

export type ChatExitTarget = Pick<
  SessionProjection,
  "id" | "title" | "status" | "purpose" | "muted" | "sharing" | "directPeople" | "parentId" | "forkOf" | "projectId" | "archivedForMe"
>;

export interface ChatExitVerbs {
  /** Archive asks "For everyone" or "Just for me": the reader manages a chat
   *  other people read. */
  archiveChoice: boolean;
  /** Archive only in the reader's own list: they cannot archive it for
   *  everyone. A direct chat is listed on its person's row, so it has none. */
  archiveForMe: boolean;
  /** Bring back a chat the reader archived for themselves. */
  restoreForMe: boolean;
  /** Take themselves off a chat shared with them by name. */
  leave: boolean;
  /** Ask whoever manages the chat to archive or delete it. */
  ask: boolean;
  /** Silence its notifications for the reader. */
  mute: boolean;
}

/** Which of these a chat offers one reader. A delegated subagent follows the
 *  chat it was delegated from, so it offers none. */
export function chatExitVerbs(session: ChatExitTarget, manage: boolean): ChatExitVerbs {
  const direct = session.directPeople !== undefined;
  const delegated = Boolean(session.parentId && !session.forkOf) || session.sharing?.inherited === true;
  const archived = session.status === "archived";
  const archivedForMe = archived && session.archivedForMe === true;
  const readByOthers = session.purpose === "conversation" || chatReadByOthers(session);
  return {
    archiveChoice: manage && !direct && !delegated && !archived && readByOthers,
    archiveForMe: !archived && !delegated && !direct && !manage,
    restoreForMe: archivedForMe,
    leave: session.sharing?.canLeave === true,
    ask: !manage && !direct && !delegated && (!archived || archivedForMe) && session.sharing?.shared === true,
    mute: !delegated && (session.purpose === "conversation" || session.sharing?.shared === true || session.muted === true),
  };
}

const firstName = (person: SessionPerson): string => firstNamesList([person.name ?? person.userId], getLocale());

/** Archive in the reader's list only; the row moves to their Archived list
 *  at once and comes back if the server refuses. */
export function archiveChatForMe(session: Pick<SessionProjection, "id">): Promise<unknown> {
  return withOptimisticSessionChange(
    session.id,
    { kind: "patch", patch: { status: "archived", archivedForMe: true } },
    () => setSessionArchivedForMe(session.id, true),
  );
}

/** Restore from the Archived list: the reader's own archive when that is what
 *  hides the chat, else the chat's (which needs manage). */
export function restoreChat(session: Pick<SessionProjection, "id" | "archivedForMe">): Promise<unknown> {
  if (!session.archivedForMe) return restoreSession(session.id);
  return withOptimisticSessionChange(
    session.id,
    { kind: "patch", patch: { status: "idle", archivedForMe: undefined } },
    () => setSessionArchivedForMe(session.id, false),
  );
}

/** Ask, then leave; true when the person left. */
export async function leaveChat(
  session: Pick<SessionProjection, "id" | "title" | "directPeople">,
  { origin }: { origin?: AlertOrigin } = {},
): Promise<boolean> {
  const title = sessionDisplayTitle(session) || tr("sidebar.sessionlist.session");
  const confirmed = await confirmAlert(tr("chatExits.leaveMessage", { title }), {
    title: tr("chatExits.leaveTitle"),
    confirmLabel: tr("chatExits.leave"),
    ...(origin ? { origin } : {}),
  });
  if (!confirmed) return false;
  await withOptimisticSessionChange(session.id, { kind: "hide" }, () => leaveSession(session.id));
  return true;
}

/** Ask whoever manages the chat to archive or delete it, with an optional
 *  note; true when the request was sent. */
export async function askChatManager(
  session: Pick<SessionProjection, "id">,
  action: PersonChatRequestAction,
): Promise<boolean> {
  const approver = (await loadSessionSharing(session.id)).requestsGoTo;
  if (!approver) throw new Error(tr("chatExits.nobodyToAsk"));
  const name = firstName(approver);
  const note = await promptAlert(tr("chatExits.askMessage", { name }), {
    title: tr(action === "delete" ? "chatExits.askDeleteTitle" : "chatExits.askArchiveTitle", { name }),
    confirmLabel: tr("chatExits.sendRequest"),
    placeholder: tr("chatExits.notePlaceholder"),
  });
  if (note === null) return false;
  const text = note.trim();
  // One id per intent: a retried request is recorded once.
  const key = `chat-request\u0000${session.id}\u0000${action}\u0000${text}`;
  await postPersonMessage(session.id, { text, chatRequest: action, clientOperationId: personMessageOperationId(key) });
  forgetPersonMessageOperation(key);
  return true;
}

/** The Mute row, for every chat that offers it. */
export function chatMuteEntry(
  session: ChatExitTarget,
  toggle: () => void,
  { icon = false }: { icon?: boolean } = {},
): MenuEntry[] {
  if (!chatExitVerbs(session, true).mute) return [];
  const conversation = session.purpose === "conversation";
  const label = session.muted
    ? tr(conversation ? "sidebar.sessionlist.unmuteConversation" : "chatExits.unmuteChat")
    : tr(conversation ? "sidebar.sessionlist.muteConversation" : "chatExits.muteChat");
  return [{ id: "mute", label, ...(icon ? { icon: BellIcon } : {}), onSelect: toggle }];
}

export const toggleChatMute = (session: Pick<SessionProjection, "id" | "muted">): Promise<unknown> =>
  setSessionMuted(session.id, !session.muted);

export interface ChatExitHandlers {
  /** Archive for everyone, through the menu's own archive flow. */
  archive: (origin?: AlertOrigin) => void;
  /** Restore for everyone, through the menu's own restore flow. */
  restore: () => void;
  /** Delete, through the menu's own confirmation. */
  remove: (origin?: AlertOrigin) => void;
  /** Runs one of the personal exits and reports a failure the menu's way. */
  run: (action: () => Promise<unknown>) => void;
}

/** The menu's closing group: restore, archive (for everyone, for me or a
 *  choice of both), leave, ask and delete, as this reader may. Empty when
 *  none applies; otherwise it opens with a separator. */
export function chatExitEntries(
  session: ChatExitTarget,
  options: { manage: boolean; canArchive: boolean; canDelete: boolean; icons?: boolean },
  handlers: ChatExitHandlers,
): MenuEntry[] {
  const { manage, canArchive, canDelete, icons = false } = options;
  const verbs = chatExitVerbs(session, manage);
  const icon = (glyph: typeof ArchiveIcon) => icons ? { icon: glyph } : {};
  const archived = session.status === "archived";
  const forMe = (): void => handlers.run(() => archiveChatForMe(session));
  const ask = (action: PersonChatRequestAction): void => handlers.run(() => askChatManager(session, action));
  const entries: MenuEntry[] = [
    ...(verbs.restoreForMe
      ? [{ id: "restore", label: tr("common.restore"), ...icon(RestoreIcon), onSelect: () => handlers.run(() => restoreChat(session)) } satisfies MenuEntry]
      : archived && manage
        ? [{ id: "restore", label: tr("common.restore"), ...icon(RestoreIcon), onSelect: handlers.restore } satisfies MenuEntry]
        : []),
    ...(verbs.archiveChoice && canArchive
      ? [{
          id: "archive",
          label: tr("common.archive"),
          ...icon(ArchiveIcon),
          onSelect: () => {},
          entries: [
            { id: "archive-everyone", label: tr("chatExits.archiveForEveryone"), detail: tr("chatExits.archiveForEveryoneDetail"), ...icon(SharedIcon), onSelect: (context) => handlers.archive(context?.origin) },
            { id: "archive-me", label: tr("chatExits.archiveJustForMe"), detail: tr("chatExits.archiveJustForMeDetail"), ...icon(SessionIcon), onSelect: forMe },
          ],
        } satisfies MenuEntry]
      : !archived && canArchive
        ? [{ id: "archive", label: tr("common.archive"), ...icon(ArchiveIcon), onSelect: (context) => handlers.archive(context?.origin) } satisfies MenuEntry]
        : verbs.archiveForMe
          ? [{ id: "archive-me", label: tr("chatExits.archiveForMe"), ...icon(ArchiveIcon), onSelect: forMe } satisfies MenuEntry]
          : []),
    ...(verbs.leave
      ? [{ id: "leave", label: tr("chatExits.leaveMenu"), ...icon(LeaveIcon), onSelect: (context) => handlers.run(() => leaveChat(session, context ? { origin: context.origin } : {})) } satisfies MenuEntry]
      : []),
    ...(verbs.ask
      ? [{
          id: "ask",
          label: tr("chatExits.askMenu"),
          ...icon(SendIcon),
          onSelect: () => {},
          entries: [
            { id: "ask-archive", label: tr("chatExits.askArchive"), ...icon(ArchiveIcon), onSelect: () => ask("archive") },
            { id: "ask-delete", label: tr("chatExits.askDelete"), ...icon(DeleteIcon), onSelect: () => ask("delete") },
          ],
        } satisfies MenuEntry]
      : []),
    ...(canDelete
      ? [{ id: "delete", label: tr("common.delete"), ...icon(DeleteIcon), danger: true, onSelect: (context) => handlers.remove(context?.origin) } satisfies MenuEntry]
      : []),
  ];
  return entries.length > 0 ? ["separator", ...entries] : [];
}
