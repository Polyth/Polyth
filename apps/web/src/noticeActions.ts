// Buttons on notifications (inbox row, in-app banner, web push). The page
// performs the press and handles the outcome; what the notice is about stays
// with the package that filed it (`ServerVoiceNotices.onAction`). Logic only:
// the host wires its navigation and toast in with `installNoticeActions`.
import type { NotificationActionOutcome, NotificationRecord } from "@polyth/contracts";

export type NoticeTarget = NonNullable<NotificationActionOutcome["open"]>;

export interface NoticeActionHost {
  /** POSTs the press; rejects on a network error or a non-200 answer. */
  post(notificationId: string, actionId: string): Promise<NotificationActionOutcome>;
  /** One short line, in the recipient's language. */
  toast(message: string): void;
  openSession(sessionId: string): Promise<void>;
  openProject(projectId: string): void;
  /** The inbox row, for the fallback target; undefined when it is unknown. */
  record(notificationId: string): Promise<Pick<NotificationRecord, "sessionId" | "projectId"> | undefined>;
  /** Hands an intent to package `packageId` (web-sdk `onPackageIntent`). */
  deliverIntent(packageId: string, intent: { projectId: string; intent: string }): void;
}

let host: NoticeActionHost | null = null;

/** Binds the page's navigation. Returns the function that unbinds it. */
export function installNoticeActions(next: NoticeActionHost): () => void {
  host = next;
  return () => { if (host === next) host = null; };
}

/** Opens the session, else the project; then, for a package intent, hands it over. */
export async function openNoticeTarget(target: NoticeTarget | { projectId: string; sessionId?: string }): Promise<void> {
  if (!host) return;
  const { projectId, sessionId } = target;
  if (sessionId) await host.openSession(sessionId);
  else if (projectId) host.openProject(projectId);
  const { packageId, intent } = target as NoticeTarget;
  if (packageId && intent) host.deliverIntent(packageId, { projectId, intent });
}

/** Where the notification itself leads: its chat, else its project. */
async function openNotificationItself(notificationId: string): Promise<void> {
  const row = await host?.record(notificationId).catch(() => undefined);
  if (row && (row.sessionId || row.projectId)) await openNoticeTarget({ projectId: row.projectId, ...(row.sessionId ? { sessionId: row.sessionId } : {}) });
}

/** Presses a button. `done`, `answered` and `stale` show the line and open
 *  what the outcome names; `expired`, `unavailable` and a failure open the
 *  notification's own target. Resolves to the outcome, undefined on failure. */
export async function performNoticeAction(notificationId: string, actionId: string): Promise<NotificationActionOutcome | undefined> {
  if (!host) return undefined;
  let outcome: NotificationActionOutcome;
  try {
    outcome = await host.post(notificationId, actionId);
  } catch {
    await openNotificationItself(notificationId).catch(() => undefined);
    return undefined;
  }
  if (outcome.status === "done" || outcome.status === "answered" || outcome.status === "stale") {
    if (outcome.message) host.toast(outcome.message);
    if (outcome.open) await openNoticeTarget(outcome.open).catch(() => undefined);
  } else {
    await openNotificationItself(notificationId).catch(() => undefined);
  }
  return outcome;
}

/** Buttons the banner offers for a row: unexpired, not yet decided. */
export function liveNoticeActions(record: Pick<NotificationRecord, "actions" | "actionsExpireAt" | "acted">, now = Date.now()): NonNullable<NotificationRecord["actions"]> {
  if (record.acted || !record.actions || record.actionsExpireAt === undefined || record.actionsExpireAt <= now) return [];
  return record.actions.slice(0, 2);
}

/** The action id a tap on the notice itself performs, while still live. */
export function liveNoticeTap(record: Pick<NotificationRecord, "noticeTap" | "actionsExpireAt" | "acted">, now = Date.now()): string | undefined {
  if (record.acted || !record.noticeTap || record.actionsExpireAt === undefined || record.actionsExpireAt <= now) return undefined;
  return record.noticeTap;
}

/** `?notice=<id>&noticeAction=<id>` and `?project=<id>` from the address: what
 *  to do once, then the params to strip. */
export function noticeBootParams(search: string): { notice?: { notificationId: string; actionId: string }; projectId?: string; cleaned: string } {
  const params = new URLSearchParams(search);
  const notificationId = params.get("notice") ?? "";
  const actionId = params.get("noticeAction") ?? "";
  const projectId = params.get("project") ?? "";
  for (const name of ["notice", "noticeAction", "project"]) params.delete(name);
  const rest = params.toString();
  return {
    ...(notificationId && actionId ? { notice: { notificationId, actionId } } : {}),
    ...(projectId ? { projectId } : {}),
    cleaned: rest ? `?${rest}` : "",
  };
}
