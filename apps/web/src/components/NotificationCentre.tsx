// NTF-01 notification centre surfaces: the header bell and the right-rail
// panel. Both are contributed through the slot registry (app.header.actions
// and workspace.right.tabs) — App.tsx, Header.tsx, and ContextRail.tsx are
// never edited and never enumerate them. All merge/mutation logic lives in
// ../notificationCentre.ts; records are the server's canonical, already
// redacted payloads and are rendered as-is (never re-templated here), except
// that a limit notice reads as a reached limit on the reader's own clock.
import { useMemo, useState } from "react";
import type { NotificationKind as CentreKind, NotificationRecord } from "@polyth/contracts";
import { liveNoticeActions, liveNoticeTap, performNoticeAction } from "../noticeActions.ts";
import { registerSlot } from "../slots.ts";
import { toggleRailPlugin, useStore } from "../store.ts";
import { openSession } from "../init.ts";
import { useUiSettings } from "../uiPrefs.ts";
import {
  bellBadge, bellName, canOpenNotification, centreRows, notificationBody, notificationCentre,
  notificationKindLabel, notificationOriginLabel, notificationWhen, useNotificationCentre, type NotificationCentre,
} from "../notificationCentre.ts";
import { notificationSource, openNotificationRecord } from "../notificationTarget.ts";
import { defineWidgetPlugin, registerWidgetPlugin } from "../widgets/catalog.ts";
import { tr } from "../i18n/index.ts";
import { RAIL_ICONS } from "../railIcons.ts";
import { Button, BellIcon, BotIcon, Icon, IconButton } from "./ui/index.ts";
import NotificationGlyph from "../notify/NotificationGlyph.tsx";
import { personInitials, personToneInSession } from "../sessionPeople.ts";
import type { NotificationKind as NoticeKind } from "../notify/store.ts";

/** A centre record reads in the same kind language as the transient stack. */
export const CENTRE_NOTICE_KIND: Readonly<Record<CentreKind, NoticeKind>> = {
  completed: "success",
  failed: "error",
  question: "hint",
  permission: "warning",
  subagent: "info",
  mention: "mention",
  message: "message",
  reminder: "reminder",
};

/** The rail-surface id the workspace.right.tabs slot bridge derives for the
 *  panel — what the bell toggles and hosts persist as the open surface. */
export const NOTIFICATION_SURFACE_ID = "slot:notification-centre";

/** Header bell: global unread badge + rail toggle. Global inbox — available
 *  with or without an active session. The badge caps at 99+ visually while the
 *  accessible name always carries the exact count. */
export function NotificationBell({ centre = notificationCentre }: { centre?: NotificationCentre }) {
  const { unread } = useNotificationCentre(centre);
  const open = useStore((s) => s.railPlugin) === NOTIFICATION_SURFACE_ID;
  const badge = bellBadge(unread);
  return (
    <span className={`header-action notification-bell${open ? " active" : ""}`}>
      <IconButton
        icon={BellIcon}
        size="md"
        variant="ghost"
        label={bellName(unread)}
        title={tr("notificationcentre.notifications")}
        pressed={open}
        aria-expanded={open}
        onClick={() => toggleRailPlugin(NOTIFICATION_SURFACE_ID)}
      />
      {badge !== null && <span className="notification-badge" aria-hidden="true">{badge}</span>}
    </span>
  );
}

function NotificationRow({
  record, alive, onActivate,
}: {
  record: NotificationRecord;
  alive: boolean;
  onActivate: (record: NotificationRecord) => void;
}) {
  // A package's buttons sit beside the row button, never inside it (no nested
  // interactive content); the row reserves their space at its bottom edge.
  const actions = liveNoticeActions(record);
  const [busy, setBusy] = useState<string | null>(null);
  const press = (actionId: string): void => {
    setBusy(actionId);
    void performNoticeAction(record.id, actionId).catch(() => undefined).finally(() => setBusy(null));
  };
  return (
    <li className={actions.length > 0 ? "ntc-item ntc-item--actions" : "ntc-item"}>
      {/* A real <button>: pointer and Enter/Space share this one handler. */}
      <button
        className={`ntc-row${record.read ? "" : " unread"}`}
        data-kind={CENTRE_NOTICE_KIND[record.kind]}
        disabled={!alive}
        onClick={() => onActivate(record)}
      >
        {/* Unread is a tone dot plus a stronger title and sr-only text — never color alone. */}
        <span className="ntc-dot" aria-hidden="true" />
        {/* A person's message shows who wrote it: their monogram in the colour
            the chat gives them. */}
        {record.author
          ? (
            <span className="person-mark ntc-glyph ntc-person" data-person-tone={personToneInSession(record.sessionId, record.author.userId)} aria-hidden="true">
              {personInitials(record.author.name || record.author.userId)}
            </span>
          )
          // An agent's notice wears the agent mark in the kind's tone, so it
          // never reads as a person's chat finishing.
          : record.origin
            ? (
              <NotificationGlyph kind={CENTRE_NOTICE_KIND[record.kind]} className="ntc-glyph ntc-agent">
                <Icon icon={BotIcon} size="md" />
              </NotificationGlyph>
            )
            : <NotificationGlyph kind={CENTRE_NOTICE_KIND[record.kind]} className="ntc-glyph" />}
        {/* The date rides the meta line, not a column of its own: a trailing
            no-wrap date takes ~100px and leaves the title a sliver of a narrow rail panel. */}
        <span className="ntc-main">
          <span className="ntc-title">{record.title}</span>
          {record.body !== "" && <span className="ntc-body">{notificationBody(record)}</span>}
          <span className="ntc-meta">
            {record.origin && <span className="ntc-kind ntc-origin">{notificationOriginLabel(record.origin, record.title)}</span>}
            <span className={`ntc-kind kind-${record.kind}`}>{notificationKindLabel(record)}</span>
            {record.joinedSpace && <span className="ntc-kind ntc-source">{notificationSource(record.joinedSpace)}</span>}
            {!record.read && <span className="sr-only">{tr("notificationcentre.unread")}</span>}
            <time className="ntc-time" dateTime={new Date(record.ts).toISOString()}>{notificationWhen(record.ts)}</time>
          </span>
          {record.acted?.message && <span className="ntc-acted">{record.acted.message}</span>}
          {!alive && <span className="ntc-gone">{tr("notificationcentre.sessionNoLongerAvailable")}</span>}
        </span>
      </button>
      {actions.length > 0 && (
        <div className="ntc-actions" role="group" aria-label={record.title}>
          {actions.map((action, index) => (
            <Button
              key={action.id}
              size="sm"
              variant={index === 0 ? "primary" : "quiet"}
              busy={busy === action.id}
              disabled={busy !== null}
              onClick={() => press(action.id)}
            >{action.title}</Button>
          ))}
        </div>
      )}
    </li>
  );
}

/** Rail panel: newest first, mark-read on open, read-all, confirmed clear.
 *  Rows navigate only while the session registry still contains the target
 *  session in the same project; dead rows stay visible but disabled. */
export function NotificationCentrePanel({
  centre = notificationCentre,
  open = openSession,
}: {
  centre?: NotificationCentre;
  /** Injectable navigation seam (tests); production uses init.openSession. */
  open?: (sessionId: string) => Promise<void>;
}) {
  const state = useNotificationCentre(centre);
  const sessions = useStore((s) => s.sessions);
  const projects = useStore((s) => s.projectRegistry.projects);
  const projectIds = useMemo(() => new Set(projects.map((project) => project.id)), [projects]);
  const historyOn = useUiSettings().notificationCentreHistory;
  const [confirmClear, setConfirmClear] = useState(false);
  const rows = centreRows(state.items, historyOn);

  const activate = (record: NotificationRecord): void => {
    const marked = record.read ? undefined : centre.markRead([record.id]);
    const tap = liveNoticeTap(record);
    if (tap) {
      // A package's body tap opens what it names; the row is marked read as any opening is.
      void marked?.catch(() => {});
      void performNoticeAction(record.id, tap).catch(() => undefined);
      return;
    }
    // Switching to a joined Space reloads the page: the row is marked read first.
    // A package's notice about a project, with no chat, opens that project.
    const opened = record.joinedSpace || record.settings || (!record.sessionId && record.projectId)
      ? Promise.resolve(marked).catch(() => {}).then(() => openNotificationRecord(record, open))
      : openNotificationRecord(record, open);
    void opened.catch(() => {});
  };

  return (
    <div className="notification-centre">
      <div className="ntc-toolbar">
        <Button
          size="sm"
          variant="ghost"
          disabled={state.unread === 0}
          onClick={() => void centre.markAllRead()}
        >{tr("notificationcentre.markAllRead")}</Button>
        {!confirmClear && (
          <Button
            size="sm"
            variant="ghost"
            disabled={state.items.length === 0}
            onClick={() => setConfirmClear(true)}
          >{tr("notificationcentre.clearNotifications")}</Button>
        )}
        {confirmClear && (
          <>
            <Button
              size="sm"
              variant="danger"
              className="ntc-confirm"
              onClick={() => { setConfirmClear(false); void centre.clear(); }}
            >{tr("notificationcentre.confirmClear")}</Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(false)}>{tr("common.cancel")}</Button>
          </>
        )}
      </div>
      {state.error !== null && (
        <div className="ntc-error" role="alert">
          <span>{state.error}</span>
          <Button size="sm" onClick={() => void centre.catchUp()}>{tr("common.retry")}</Button>
        </div>
      )}
      {state.loading && rows.length === 0 && <div className="rail-empty">{tr("notificationcentre.loadingNotifications")}</div>}
      {!state.loading && state.error === null && rows.length === 0 && (
        <div className="rail-empty">
          {state.items.length > 0
            ? tr("notificationcentre.noUnreadNotifications")
            : tr("notificationcentre.nothingHereYetCompletionFailureQuestionAnd")}
        </div>
      )}
      {rows.length > 0 && (
        <ul className="ntc-list">
          {rows.map((record) => (
            <NotificationRow
              key={record.id}
              record={record}
              alive={canOpenNotification(record, sessions, projectIds)}
              onActivate={activate}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

const NOTIFICATION_WIDGET_PLUGIN = defineWidgetPlugin({
  id: "notification-centre",
  name: tr("notificationcentre.notifications"),
  widgets: [
    {
      id: "notification.bell",
      title: tr("notificationcentre.notifications"),
      description: tr("notificationcentre.openTheNotificationCentreAndSeeUnread"),
      kind: "mini-widget",
      defaultSlot: "app.header.actions",
      // ...or the top, right or Project rail, where it stays this bell with
      // its unread count (railPlacement.ts), or either end of the optional
      // status bar.
      supportedSlots: [
        "app.header.actions", "app.header.center", "workspace.rail", "sidebar.rail",
        "app.statusbar.leading", "app.statusbar.trailing",
      ],
      defaultVisible: true,
      defaultSize: { w: 1, h: 1 },
      resizable: false,
      audience: "simple",
      order: 20,
      render: () => <NotificationBell />,
    },
  ],
});

let installed = false;

/** Idempotent boot registration. The bell is a layout-managed header widget;
 * the notification panel remains a slot contribution for the rail bridge. */
export function installNotificationCentre(): void {
  if (installed) return;
  installed = true;
  registerWidgetPlugin(NOTIFICATION_WIDGET_PLUGIN);
  registerSlot(
    "workspace.right.tabs",
    "notification-centre",
    () => <NotificationCentrePanel />,
    0,
    {
      title: tr("notificationcentre.notifications"),
      // The built-in capability gives the panel its rail placement, so the
      // rail editor lists it and it can be removed like any other launcher.
      capabilityId: "notification-centre",
      icon: RAIL_ICONS["notification-centre"],
    },
  );
}
