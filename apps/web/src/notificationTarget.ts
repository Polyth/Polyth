// Where a notification leads. A notice from a Space joined on another server
// names that server's project and session, so opening it switches to the Space
// first and lands on the session's URL there. A notice about this server (an
// invitation was used) opens Settings instead.
import type { NotificationRecord } from "@polyth/contracts";
import { notificationCentre, type NotificationCentre } from "./notificationCentre.ts";
import { formatAppUrl } from "./router.ts";
import { getSpacesState, switchSpace } from "./spaces.ts";
import { openNoticeTarget } from "./noticeActions.ts";
import { clearTheWay, openedByPackage } from "./noticeLanding.ts";
import { openSettingsPage } from "./store.ts";
import { requestTimelineTail } from "./timelineTail.ts";

type Target = Pick<NotificationRecord, "sessionId" | "projectId" | "joinedSpace" | "settings" | "origin">;

/** Opens a notice's chat in front of everything, at its newest message. */
export function openNoticeSession(sessionId: string, open: (sessionId: string) => Promise<void>): Promise<void> {
  clearTheWay();
  requestTimelineTail(sessionId);
  return open(sessionId);
}

export function openNotificationRecord(record: Target, open: (sessionId: string) => Promise<void>): Promise<void> {
  clearTheWay();
  if (record.settings) {
    const { pageId, itemId } = record.settings;
    openSettingsPage(pageId, itemId ? { itemId } : undefined);
    return Promise.resolve();
  }
  const joined = record.joinedSpace;
  // A notice about a project and no chat (a package's reminder) opens the project.
  if (!joined && !record.sessionId && record.projectId) return openNoticeTarget({ projectId: record.projectId });
  if (!joined || joined.id === getSpacesState().activeSpaceId) {
    const session = () => openNoticeSession(record.sessionId, open);
    // An agent's run is read on the agent's page; its bare session is the fallback.
    return record.origin && !joined ? openedByPackage(record).then((opened) => (opened ? undefined : session())) : session();
  }
  return switchSpace(joined.id, formatAppUrl(record.projectId, record.sessionId));
}

/** For an alert that carries only a session id (OS and push notifications):
 *  the inbox row of that session says where it lives. */
export function openNotifiedSession(
  sessionId: string,
  open: (sessionId: string) => Promise<void>,
  centre: NotificationCentre = notificationCentre,
): Promise<void> {
  const record = centre.getState().items.findLast((item) => item.sessionId === sessionId);
  return record ? openNotificationRecord(record, open) : openNoticeSession(sessionId, open);
}

/** "<Space> · <server>" of a joined Space's notice; the server once, when the
 *  Space already goes by its server's name. */
export const notificationSource = (joined: NonNullable<NotificationRecord["joinedSpace"]>): string => {
  const same = joined.name.trim().toLocaleLowerCase() === joined.serverLabel.trim().toLocaleLowerCase();
  return [joined.name, same ? "" : joined.serverLabel].filter(Boolean).join(" · ");
};
