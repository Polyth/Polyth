import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type Ref } from "react";
import { draftTitleSource } from "../../sessionDraft.ts";
import type { SessionEvent, SessionProjection } from "@polyth/contracts";
import { resolveModelContextLimit } from "@polyth/contracts/model-context";
import { resolveModelPresentation } from "@polyth/contracts/model-presentation";
import { displaySessionTitle, fmtDuration, fmtTokens, formatDate, isPlaceholderTitle } from "../../format.ts";
import { formatNumber, getLocaleSnapshot, subscribeLocale, tr } from "../../i18n/index.ts";
import {
  activeSessionsForIsland,
  buildIslandItems,
  eventsHaveCodeChanges,
  groupRecentSessionsByDay,
  hasWorktreeSession,
  ISLAND_RECENT_LIMIT,
  isIsolatedSession,
  notablePeers,
  recentSessionTimestamp,
  recentSessionsForIsland,
  sessionTitleOf,
  tasksForIsland,
  type IslandItem,
  type IslandTask,
} from "../../mobileIsland.ts";
import {
  deriveTaskProgressEvent,
  taskProgressSnapshot,
  taskProgressSnapshotKey,
  type TaskProgressEvent,
} from "../../mobileTaskProgress.ts";
import { useAttentionCue } from "../../mobileAttentionCue.ts";
import { resolveSessionStatus, type SessionRowStatus } from "../../sessionStatus.ts";
import { sessionOverviewMode } from "../../sessionOverviewMode.ts";
import {
  deleteSession,
  openSession,
  pollSessionTail,
  prefetchSessionTail,
  refreshSessions,
} from "../../init.ts";
import { openSessionSharing, setUiError, useActiveModel, useStore, workspaceProjectId } from "../../store.ts";
import { startChatInProject } from "../../projectNavigator.ts";
import { canManageSession, ownerName } from "../../sessionSharing.ts";
import { SessionSharingLine } from "../ShareSessionDialog.tsx";
import { useResolvedCapabilities } from "../../capabilities.ts";
import {
  hideMobileWorkspaceHome,
  showMobileWorkspaceHome,
  useMobileWorkspaceNavigation,
} from "../../mobileWorkspaceNavigation.ts";
import { copyText, firstUserTextCached } from "../../utils.ts";
import { sessionCopyTarget } from "../../sessionLink.ts";
import { scheduleSurfaceExit } from "../../motionPresence.ts";
import { Button, ComposeIcon, GlassIsland, IconButton, LayersIcon, Menu, MenuIcon, type MenuEntry } from "../ui/index.ts";
import { setHeroEditing, useHeroEditing } from "../../heroEditing.ts";
import SlotHost from "../slots/SlotHost.ts";
import { useSessionMoveEntry } from "../sessionMoveEntry.ts";
import SessionHeaderStatus from "../SessionHeaderStatus.tsx";
import Sheet, { SheetRow, SheetSection } from "./Sheet.tsx";
import { isImeComposing } from "../input/editorCore.ts";
import { archiveSessionWithPolicy, confirmSessionDelete, renameSessionTitle, sessionVerbs, toggleSessionPin } from "../../sessionActions.ts";
import type { AlertOrigin } from "../../alerts.ts";
import { directPartner, sessionDisplayTitle, teamSelfId, useTeamPerson } from "../../team.ts";
import { friendlyError } from "../../settings.ts";
import { useSessionSummaryPages } from "../../useSessionSummaryPages.ts";
import { errorFeedback, successFeedback, tapFeedback } from "../../haptics.ts";
import { announce } from "../a11y/live.tsx";
import {
  contextGaugeForTelemetry,
  contextHasSample,
  contextTelemetryStatus,
  formatContextPercent,
} from "../../reduce.ts";
import { useUiSettings } from "../../uiPrefs.ts";
import { POLYTH_MARK_SRC } from "../../brandAsset.ts";
import { MobileStatusIcon } from "./MobileStatusIcon.tsx";
import MobileSessionMenu from "./MobileSessionMenu.tsx";
import { openPhoneLayer, openPhoneNavigator } from "./openPhoneLayer.ts";
import SessionBack from "../SessionBack.tsx";
import {
  closeSessionStatusPopover,
  useSessionStatusPopover,
} from "../../sessionStatusPopover.ts";
import "./MobileSessionHeader.css";

const SESSION_TITLE_POLL_MS = 2_000;
/** Rows whose tails the island warms for code-change marks. Warms share the
 *  12-session event LRU with opened sessions, and Active can list hundreds of
 *  runtime-changed sessions — each an extra request on a phone link. */
const ISLAND_WARM_LIMIT = 10;
const TASK_ACTIVE_TITLE_MS = 1_600;
const TASK_COMPLETED_TITLE_MS = 950;
const TASK_ALL_COMPLETE_TITLE_MS = 1_200;
// Matches MobileNavigator's row long-press: same gesture opens the same kind
// of session submenu everywhere sessions are listed on phone.
const LONG_PRESS_MS = 550;

type TaskTitleTone = TaskProgressEvent["kind"];

interface TaskTitleCue {
  sessionId: string | undefined;
  key: string;
  text: string;
  tone: TaskTitleTone;
}

/**
 * Borrow the compact session title for task transitions that happen while the
 * reader is already in this session. The source is the normalized task
 * snapshot, not provider-specific task events, so TodoWrite-only harnesses get
 * the same behavior. Switching sessions seeds the baseline and never replays
 * an old task cue.
 */
function useTaskProgressTitle(sessionId: string | undefined, tasks: readonly IslandTask[]): TaskTitleCue | null {
  const snapshot = taskProgressSnapshot(tasks);
  const snapshotKey = taskProgressSnapshotKey(snapshot);
  const sessionRef = useRef(sessionId);
  const previousRef = useRef(snapshot);
  const [visible, setVisible] = useState<TaskTitleCue | null>(null);

  useEffect(() => {
    if (sessionRef.current !== sessionId) {
      sessionRef.current = sessionId;
      previousRef.current = snapshot;
      setVisible(null);
      return;
    }

    const previous = previousRef.current;
    previousRef.current = snapshot;
    const event = deriveTaskProgressEvent(previous, snapshot);
    if (!event) {
      setVisible(null);
      return;
    }

    const text = event.kind === "all-complete"
      ? `✓ ${tr("timeline.valueCompleteOfValue", { completed: event.completed, total: event.total })}`
      : event.kind === "completed"
        ? `✓ ${event.text}`
        : event.kind === "failed"
          ? `× ${event.text}`
          : `● ${event.text}`;
    const cue: TaskTitleCue = {
      sessionId,
      key: `${sessionId ?? "new"}:${event.key}:${snapshotKey}`,
      text,
      tone: event.kind,
    };
    setVisible(cue);

    if (event.kind === "failed") return;
    const duration = event.kind === "active"
      ? TASK_ACTIVE_TITLE_MS
      : event.kind === "all-complete"
        ? TASK_ALL_COMPLETE_TITLE_MS
        : TASK_COMPLETED_TITLE_MS;
    const timer = window.setTimeout(() => {
      setVisible((current) => current?.key === cue.key ? null : current);
    }, duration);
    return () => window.clearTimeout(timer);
  }, [sessionId, snapshotKey]);

  return visible?.sessionId === sessionId ? visible : null;
}

function SessionLiveIcon({ status }: { status: SessionRowStatus }) {
  const label = statusLabel(status);
  return (
    <span className={`mobile-island-live ${status.kind}`} title={label} aria-label={label}>
      <MobileStatusIcon kind={status.kind} />
    </span>
  );
}

function progressStep(tasks: IslandTask[]): number {
  const active = tasks.findIndex((task) => task.status === "active");
  if (active >= 0) return active + 1;
  const pending = tasks.findIndex((task) => task.status === "pending");
  if (pending >= 0) return pending + 1;
  return tasks.length;
}

function statusLabel(status: SessionRowStatus): string {
  switch (status.kind) {
    case "working": return tr("mobile.island.working");
    case "needs-approval": return tr("sidebar.sessionlist.approvalRequired");
    case "needs-reply": return tr("sidebar.sessionlist.replyNeeded");
    case "failed": return tr("common.error");
    case "rate-limited": return tr("sessionStatus.resumesAfterLimit");
    case "awaiting": return tr("sessionStatus.awaiting");
    case "epoch-pending": return tr("sessionStatus.runtimeChanged");
    case "resume-ready": return tr("sessionStatus.reconnectOnUse");
    case "reconciling": return tr("header.reconnecting");
    case "unknown": return tr("composer.unknown");
    case "unread": return tr("sidebar.sessionlist.unreadActivity");
    case "regular": return tr("sidebarprefs.idle");
  }
}

function locationMeta(session: SessionProjection): string {
  const worktree = hasWorktreeSession(session)
    ? session.branch?.trim() || tr("mobile.island.worktree")
    : "";
  const isolated = isIsolatedSession(session) ? tr("mobile.island.isolated") : "";
  return [worktree, isolated].filter(Boolean).join(" · ");
}

function contextMeta(
  gauge: ReturnType<typeof contextGaugeForTelemetry> | null | undefined,
  contextPercent: string | null | undefined,
): string {
  if (!gauge || (!gauge.known && !contextPercent && !contextHasSample(gauge))) return "";
  const prefix = gauge.quality === "estimated" ? "~" : "";
  const tokens = gauge.known && gauge.contextTokens !== null
    ? `${fmtTokens(gauge.inputTokens)} / ${fmtTokens(gauge.contextTokens)}`
    : contextHasSample(gauge)
      ? tr("context.tokens", { tokens: `${prefix}${fmtTokens(gauge.inputTokens)}` })
      : "";
  return [tr("capabilities.context"), tokens, contextPercent ?? ""].filter(Boolean).join(" · ");
}

/** One row of the "Recent" list. Long-press mirrors MobileNavigator's session
 *  row exactly: same 550ms hold, same entries (rename/copy id/pin/archive/
 *  delete), so both phone session lists behave the same way. */
function RecentSessionRow({
  item, itemStatus, itemTitle, rowLabel, meta, selected, timeLabel, pinnedSessions, onOpen, onChanged,
}: {
  item: SessionProjection;
  itemStatus: SessionRowStatus;
  itemTitle: string;
  rowLabel: string;
  meta?: string;
  selected?: boolean;
  timeLabel?: string;
  pinnedSessions: SessionProjection[];
  onOpen: () => void;
  onChanged: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(item.title);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  // A hold opens the menu; the click that ends it must not also open the session.
  const longPressOpenedRef = useRef(false);
  const rowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => setTitle(item.title), [item.title]);
  useEffect(() => () => {
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
  }, []);

  const clearPress = () => {
    if (pressTimer.current !== null) clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" || renaming) return;
    pointerStart.current = { x: event.clientX, y: event.clientY };
    longPressOpenedRef.current = false;
    clearPress();
    pressTimer.current = setTimeout(() => {
      pressTimer.current = null;
      longPressOpenedRef.current = true;
      tapFeedback();
      setMenuOpen(true);
    }, LONG_PRESS_MS);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pointerStart.current;
    if (!start || event.pointerType !== "touch") return;
    if (Math.abs(event.clientX - start.x) < 6 && Math.abs(event.clientY - start.y) < 6) return;
    clearPress();
  };
  const onPointerEnd = () => {
    clearPress();
    pointerStart.current = null;
  };

  const commitRename = async () => {
    setRenaming(false);
    try {
      const renamed = await renameSessionTitle(item.id, item.title, title);
      if (renamed) onChanged();
      else setTitle(item.title);
    } catch (error) {
      setTitle(item.title);
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  // `origin`: the chosen menu row's rect, so a confirmation opens there as a
  // card (as from the Navigator row menu), not as a bottom sheet.
  const archive = async (origin?: AlertOrigin) => {
    try {
      if (await archiveSessionWithPolicy(item, origin ? { origin } : {})) {
        successFeedback();
        onChanged();
      }
    } catch (error) {
      errorFeedback();
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const remove = async (origin?: AlertOrigin) => {
    if (!await confirmSessionDelete(item, { origin })) return;
    try {
      await deleteSession(item.id);
      successFeedback();
      onChanged();
    } catch (error) {
      errorFeedback();
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const togglePin = async () => {
    try {
      await toggleSessionPin(item, pinnedSessions);
      successFeedback();
      onChanged();
    } catch (error) {
      errorFeedback();
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const copyTarget = sessionCopyTarget(typeof location === "undefined" ? null : location.origin, item.projectId, item.id);
  const copySession = async () => {
    if (await copyText(copyTarget.text)) {
      successFeedback();
      announce(tr(copyTarget.link ? "sidebar.sessionlist.sessionLinkCopied" : "sidebar.sessionlist.sessionIdCopied"));
    } else {
      setUiError(tr("questioncards.copyFailedClipboardUnavailable"));
    }
  };

  const manage = canManageSession(item);
  const verbs = sessionVerbs(item, manage);
  const closeMenu = () => setMenuOpen(false);
  // Folder, checkout and isolated workspace: the packages' Move to list.
  const moveEntry = useSessionMoveEntry({ sessionId: item.id, status: item.status, closeMenu });
  const entries: MenuEntry[] = [
    ...(verbs.rename ? [{
      id: "rename",
      label: tr("common.rename"),
      onSelect: () => { setTitle(item.title); setRenaming(true); },
    } satisfies MenuEntry] : []),
    ...moveEntry,
    {
      id: "copy",
      label: tr(copyTarget.link ? "sidebar.sessionlist.copySessionLink" : "sidebar.sessionlist.copySessionId"),
      onSelect: () => void copySession(),
    },
    {
      id: "pin",
      label: item.pinned ? tr("sidebar.sessionlist.unpin") : tr("sidebar.sessionlist.pinToTop"),
      onSelect: () => void togglePin(),
    },
    ...(item.sharing && verbs.share ? [{
      id: "share",
      label: manage ? tr("sharing.share") : tr("sharing.whoHasAccess"),
      onSelect: () => openSessionSharing(item.id),
    } satisfies MenuEntry] : []),
    ...(manage ? [
      "separator",
      ...(verbs.archive ? [{
        id: "archive",
        label: tr("common.archive"),
        onSelect: (context) => void archive(context?.origin),
      } satisfies MenuEntry] : []),
      {
        id: "delete",
        label: tr("common.delete"),
        danger: true,
        onSelect: (context) => void remove(context?.origin),
      },
    ] satisfies MenuEntry[] : []),
  ];

  if (renaming) {
    return (
      <div className="sheet-row" role="presentation">
        <input
          className="mobile-island-rename-input"
          autoFocus
          value={title}
          aria-label={tr("common.rename")}
          onChange={(event) => setTitle(event.target.value)}
          onBlur={() => void commitRename()}
          onKeyDown={(event) => {
            if (isImeComposing(event)) return;
            if (event.key === "Enter") void commitRename();
            if (event.key === "Escape") { setTitle(item.title); setRenaming(false); }
          }}
        />
      </div>
    );
  }

  const time = recentSessionTimestamp(item);
  return (
    <Menu
      label={tr("sidebar.sessionlist.actionsForValue", { value: sessionDisplayTitle(item) || tr("sidebar.sessionlist.session") })}
      entries={entries}
      align="end"
      phonePresentation="popover"
      open={menuOpen}
      onOpenChange={setMenuOpen}
      returnFocusRef={rowRef}
      flat
      footer={<SlotHost slot="sidebar.session.actions" context={{
        sessionId: item.id,
        status: item.status,
        closeMenu,
      }} />}
    >
      {/* The row itself anchors the menu: it opens by hold or context menu,
          never by a tap, which opens the session. */}
      {(trigger) => (
        <div
          ref={(node) => {
            rowRef.current = node;
            const ref = trigger.ref as Ref<HTMLElement | null>;
            if (typeof ref === "function") ref(node);
            else if (ref && typeof ref === "object") (ref as { current: HTMLElement | null }).current = node;
          }}
          className={`mobile-island-session-entry${meta ? " has-meta" : ""}${selected ? " is-current" : ""}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          onContextMenu={(event) => {
            event.preventDefault();
            setMenuOpen(true);
          }}
        >
          <SheetRow
            title={itemTitle}
            meta={meta}
            icon={<SessionLiveIcon status={itemStatus} />}
            selected={selected}
            trailing={timeLabel ? <time className="mobile-island-row-time" dateTime={new Date(time).toISOString()}>{timeLabel}</time> : undefined}
            ariaLabel={[rowLabel, timeLabel].filter(Boolean).join(", ")}
            onClick={() => {
              if (longPressOpenedRef.current) {
                longPressOpenedRef.current = false;
                return;
              }
              onOpen();
            }}
          />
        </div>
      )}
    </Menu>
  );
}

export function SessionQuickAccessSheet({
  activeSession,
  gauge,
  contextPercent,
  sessionTitle,
  tasks,
  requests,
  recent,
  recentTotal,
  recentTotalIncomplete = false,
  hasMoreRecent,
  isLoadingMore,
  onLoadMore,
  pinnedSessions = [],
  onSessionChanged = () => {},
  events,
  closing = false,
  onClose,
  active = [],
  activeTotal,
}: {
  active?: SessionProjection[];
  activeTotal?: number;
  activeSession?: SessionProjection | null;
  gauge?: ReturnType<typeof contextGaugeForTelemetry> | null;
  contextPercent?: string | null;
  sessionTitle: string;
  tasks: IslandTask[];
  requests: IslandItem[];
  recent: SessionProjection[];
  recentTotal?: number;
  recentTotalIncomplete?: boolean;
  hasMoreRecent?: boolean;
  isLoadingMore?: boolean;
  onLoadMore?: () => void;
  pinnedSessions?: SessionProjection[];
  onSessionChanged?: () => void;
  events: Record<string, readonly SessionEvent[] | undefined>;
  closing?: boolean;
  onClose: () => void;
}) {
  const progressCopy = tr("mobile.island.tasks");
  const progressLabel = progressCopy === "Tasks" ? "Progress" : progressCopy;
  const currentStep = progressStep(tasks);
  const locale = useSyncExternalStore(subscribeLocale, getLocaleSnapshot, getLocaleSnapshot);
  const recentGroups = useMemo(() => groupRecentSessionsByDay(recent, locale), [recent, locale]);
  const activeIds = useMemo(() => new Set(active.map((item) => item.id)), [active]);
  const inlineRequests = requests.filter((request) => {
    const peerId = request.id.startsWith("peer:") ? request.id.slice(5) : null;
    return !peerId || !activeIds.has(peerId);
  });
  const showActiveSection = active.length > 0 || inlineRequests.length > 0;
  const showRecentSection = recent.length > 0 || recentTotal === 0;

  const recentSection = (
    <SheetSection title={`${tr("mobile.island.recent")} · ${formatNumber(recentTotal ?? recent.length)}${recentTotalIncomplete ? "+" : ""}`}>
      {recent.length === 0 ? (
        <p className="mobile-island-recent-empty ui-meta" role="status">{tr("mobile.island.noRecent")}</p>
      ) : (
        <div
          className="mobile-island-recent-scroll is-full-screen"
          role="region"
          aria-label={tr("mobile.island.recent")}
        >
          {recentGroups.map((group) => (
            <div className="mobile-island-recent-day" key={group.key}>
              <h4 className="mobile-island-recent-day-label ui-meta">{group.label}</h4>
              {group.sessions.map((item) => {
                const itemStatus = resolveSessionStatus(item);
                const itemTitle = sessionTitleOf(item, events);
                const location = locationMeta(item);
                const changed = eventsHaveCodeChanges(events[item.id]) ? tr("mobile.island.codeChanged") : "";
                const rowLabel = [itemTitle, statusLabel(itemStatus), location, changed].filter(Boolean).join(", ");
                const timeLabel = formatDate(recentSessionTimestamp(item), { timeStyle: "short" });
                return (
                  <RecentSessionRow
                    key={item.id}
                    item={item}
                    itemStatus={itemStatus}
                    itemTitle={itemTitle}
                    rowLabel={rowLabel}
                    meta={[location, changed].filter(Boolean).join(" · ")}
                    timeLabel={timeLabel}
                    pinnedSessions={pinnedSessions}
                    onOpen={() => {
                      void openSession(item.id);
                      onClose();
                    }}
                    onChanged={onSessionChanged}
                  />
                );
              })}
            </div>
          ))}
        </div>
      )}
      {onLoadMore && recentTotal !== undefined && (
        <div className="mobile-island-recent-more">
          {hasMoreRecent ? (
            <button
              type="button"
              className="mobile-island-load-more"
              onClick={onLoadMore}
              disabled={isLoadingMore}
              aria-busy={isLoadingMore}
            >
              {isLoadingMore ? tr("mobile.island.loadingMore") : tr("mobile.island.loadMore")}
            </button>
          ) : recentTotal > 0 ? (
            <p className="mobile-island-recent-end ui-meta" role="status">{tr("mobile.island.allRecentShown")}</p>
          ) : null}
        </div>
      )}
    </SheetSection>
  );

  const activeSection = showActiveSection ? (
    <SheetSection title={`${tr("mobile.island.active")} · ${formatNumber(activeTotal ?? active.length)}`}>
      <ul className="mobile-island-session-list" aria-label={tr("mobile.island.active")}>
        {inlineRequests.map((request) => {
          const peerId = request.id.startsWith("peer:") ? request.id.slice(5) : null;
          const requestKind = request.tone === "needs-approval" ? "needs-approval" : "needs-reply";
          const requestStatus = requestKind === "needs-approval"
            ? tr("sidebar.sessionlist.approvalRequired")
            : tr("sidebar.sessionlist.replyNeeded");
          const content = (
            <>
              <span className={`mobile-island-request-icon ${requestKind}`} aria-hidden="true">
                <MobileStatusIcon kind={requestKind} />
              </span>
              <span className="mobile-island-request-copy">
                <strong>{request.text}</strong>
                <small>{requestStatus}</small>
              </span>
            </>
          );
          return (
            <li className="mobile-island-request-entry" key={request.id}>
              {peerId ? (
                <button
                  type="button"
                  className="mobile-island-request-button"
                  aria-label={`${request.text}, ${requestStatus}`}
                  onClick={() => {
                    void openSession(peerId);
                    onClose();
                  }}
                >
                  {content}
                </button>
              ) : (
                <div className="mobile-island-request-button is-static" role="status" aria-label={`${request.text}, ${requestStatus}`}>
                  {content}
                </div>
              )}
            </li>
          );
        })}
        {active.map((item) => {
          const itemStatus = resolveSessionStatus(item);
          const itemTitle = sessionTitleOf(item, events);
          const isCurrent = item.id === activeSession?.id;
          const statusParts = [statusLabel(itemStatus)];
          if (itemStatus.kind === "working") statusParts.push(fmtDuration(itemStatus.elapsedMs));
          if (isCurrent) {
            statusParts.push(tr("mobile.island.current"));
            if (tasks.length > 0) statusParts.push(`${progressLabel} ${formatNumber(currentStep)}/${formatNumber(tasks.length)}`);
            statusParts.push(contextMeta(gauge, contextPercent));
          }
          statusParts.push(locationMeta(item));
          if (eventsHaveCodeChanges(events[item.id])) statusParts.push(tr("mobile.island.codeChanged"));
          const meta = statusParts.filter(Boolean).join(" · ");
          const rowLabel = [itemTitle, ...statusParts.filter(Boolean)].join(", ");
          return (
            <li key={item.id}>
              <RecentSessionRow
                item={item}
                itemStatus={itemStatus}
                itemTitle={itemTitle}
                rowLabel={rowLabel}
                meta={meta}
                selected={isCurrent}
                pinnedSessions={pinnedSessions}
                onOpen={() => {
                  void openSession(item.id);
                  onClose();
                }}
                onChanged={onSessionChanged}
              />
            </li>
          );
        })}
      </ul>
    </SheetSection>
  ) : null;

  return (
    <Sheet
      title={tr("header.polyth")}
      headerLeading={<img src={POLYTH_MARK_SRC} alt="" aria-hidden="true" />}
      origin="top"
      closing={closing}
      className="mobile-island-sheet mobile-island-sheet--full-screen"
      onClose={onClose}
    >
      {activeSession && (
        <section className="mobile-island-current-session" aria-label={tr("mobile.sessionmenu.sessionTitle")}>
          <span>{tr("mobile.sessionmenu.sessionTitle")}</span>
          <h2 data-private="">{sessionTitle}</h2>
          <SessionSharingLine session={activeSession} onOpen={onClose} />
        </section>
      )}
      {activeSection}
      {showRecentSection && recentSection}
    </Sheet>
  );
}

export default function MobileSessionHeader() {
  const { mobileSessionTitle } = useUiSettings();
  const TitleContainer = mobileSessionTitle === "button" ? GlassIsland : "div";
  const projectId = useStore(workspaceProjectId);
  const sidebarOpen = useStore((state) => state.sidebarOpen);
  const events = useStore((state) => state.events);
  const sessions = useStore((state) => state.sessions);
  const projectSessions = useMemo(
    () => projectId ? sessions.filter((candidate) => candidate.projectId === projectId) : [],
    [sessions, projectId],
  );
  const pinnedSessions = useMemo(() => projectSessions.filter((candidate) => !!candidate.pinned), [projectSessions]);
  const session = useStore((state) => state.sessions.find((candidate) => candidate.id === state.activeSessionId) ?? null);
  const conversation = session?.purpose === "conversation";
  const model = useActiveModel();
  const models = useStore((state) => state.models);
  const capabilities = useResolvedCapabilities();
  const workspaceNav = useMobileWorkspaceNavigation();
  // The new chat's edit mode borrows the actions island for its Done.
  const heroEditing = useHeroEditing();
  const [surface, setSurface] = useState<"island" | null>(null);
  const actionsIslandRef = useRef<HTMLDivElement | null>(null);
  const pages = useSessionSummaryPages({ projectId: projectId ?? undefined, archived: false }, surface === "island" && projectId !== null);
  const [recentVisibleLimit, setRecentVisibleLimit] = useState(ISLAND_RECENT_LIMIT);
  // Re-reads the title once the other person of a direct chat is known.
  useTeamPerson(session?.directPeople ? directPartner(session, teamSelfId()) : undefined);
  const title = session
    ? displaySessionTitle(sessionDisplayTitle(session), session.id, firstUserTextCached(events[session.id]) ?? draftTitleSource(session))
    : tr("mobile.island.newChat");

  const active = useMemo(
    () => activeSessionsForIsland(projectSessions, session?.id),
    [projectSessions, session?.id],
  );
  const recent = useMemo(
    () => recentSessionsForIsland(projectSessions, session?.id, recentVisibleLimit),
    [projectSessions, session?.id, recentVisibleLimit],
  );
  const recentTotal = useMemo(
    () => recentSessionsForIsland(projectSessions, session?.id, projectSessions.length).length,
    [projectSessions, session?.id],
  );
  const hasMoreRecent = recent.length < recentTotal || pages.hasMore;

  useEffect(() => {
    setRecentVisibleLimit(ISLAND_RECENT_LIMIT);
  }, [projectId, session?.id]);
  const unresolvedTitleIds = useMemo(
    () => [...active, ...recent]
      .filter((item) => isPlaceholderTitle(item.title, item.id)
        && (item.lastTurnAt !== undefined || item.status !== "idle"))
      .map((item) => item.id),
    [active, recent],
  );
  const unresolvedTitleIdsRef = useRef<readonly string[]>(unresolvedTitleIds);
  const peers = useMemo(
    () => notablePeers(projectSessions, session?.id, events),
    [projectSessions, session?.id, events],
  );

  useEffect(() => {
    for (const item of [...peers, ...active, ...recent].slice(0, ISLAND_WARM_LIMIT)) prefetchSessionTail(item.id);
  }, [peers, active, recent]);

  useEffect(() => {
    unresolvedTitleIdsRef.current = unresolvedTitleIds;
  }, [unresolvedTitleIds]);

  const statusPopover = useSessionStatusPopover();
  const overviewMode = sessionOverviewMode(surface === "island", statusPopover);
  const overviewOpen = overviewMode !== "closed";

  useEffect(() => {
    if (!overviewOpen || !projectId) return;
    let disposed = false;
    let timer: number | undefined;
    const poll = async (): Promise<void> => {
      // Projections carry native/generated titles; passive tails cover the
      // short interval where a new background session has a durable prompt
      // but its semantic title is still pending. Recursive scheduling avoids
      // overlapping reads on slow mobile links.
      await Promise.allSettled([
        refreshSessions(projectId),
        ...unresolvedTitleIdsRef.current.map((id) => pollSessionTail(id)),
      ]);
      if (!disposed) timer = window.setTimeout(() => void poll(), SESSION_TITLE_POLL_MS);
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [overviewOpen, projectId]);

  const labels = useMemo(() => ({
    task: tr("mobile.island.kindTask"),
    request: tr("mobile.island.kindRequest"),
    session: tr("mobile.island.kindSession"),
    peer: tr("mobile.island.kindPeer"),
    working: tr("mobile.island.working"),
    newChat: tr("mobile.island.newChat"),
  }), []);

  const overviewTasks = tasksForIsland(model.tasks, model.messages);
  const taskProgressTitle = useTaskProgressTitle(session?.id, overviewTasks);
  const displayedTitle = taskProgressTitle?.text ?? title;
  const { attentionCue, dismissAttentionCue } = useAttentionCue(session?.id, sessions, events);
  const activeTitleText = attentionCue ? `${attentionCue.sessionTitle} · ${attentionCue.label}` : displayedTitle;
  const items = buildIslandItems({
    sessionTitle: title,
    hasSession: session !== null,
    tasks: overviewTasks,
    permissions: model.permissions,
    questions: model.questions,
    secrets: model.secrets,
    peers,
    labels,
  });
  const requests = items.filter((item) => item.kind === "request");
  const runtimeFeatures = useStore((state) => session?.id ? state.runtimeFeatures[session.id] : undefined);
  const activeModel = model.contextUsage?.model ?? model.turn?.model ?? session?.model;
  const descriptor = resolveModelPresentation(activeModel, models, session?.resolvedHarnessId).descriptor;
  const contextTokens = resolveModelContextLimit(
    activeModel,
    models,
    session?.resolvedHarnessId,
  );
  const telemetryStatus = contextTelemetryStatus(runtimeFeatures?.telemetry);
  const gauge = contextGaugeForTelemetry(model, contextTokens, session?.contextWindow ?? null, telemetryStatus,
    { model: activeModel, harnessId: session?.resolvedHarnessId });
  const contextPercent = formatContextPercent(gauge);

  const modelName = descriptor?.name ?? activeModel?.modelID ?? null;
  const sessionStatus = session ? resolveSessionStatus(session) : null;

  useEffect(() => {
    if (statusPopover.open) setSurface(null);
  }, [statusPopover.open]);

  // Presentation-only: the overview sheet keeps its last frame mounted
  // through the exit animation instead of unmounting the instant the
  // semantic state closes.
  const [overviewMounted, setOverviewMounted] = useState(overviewOpen);

  useEffect(() => {
    if (overviewOpen) {
      setOverviewMounted(true);
      return;
    }
    if (!overviewMounted) return;
    return scheduleSurfaceExit(() => setOverviewMounted(false));
  }, [overviewMounted, overviewOpen]);

  const handleHeaderClick = () => {
    // A conversation has no agent status or model overview to show.
    if (conversation) return;
    if (attentionCue) {
      const targetId = attentionCue.sessionId;
      dismissAttentionCue();
      void openSession(targetId);
      return;
    }
    if (statusPopover.open) {
      closeSessionStatusPopover();
      setSurface("island");
      return;
    }
    setSurface((current) => current === "island" ? null : "island");
  };

  const presentWorkspaceNavigation = () => {
    setSurface(null);
    const remembered = workspaceNav.lastPackageId;
    const capability = remembered
      ? capabilities.find(({ descriptor: capabilityDescriptor }) => capabilityDescriptor.id === remembered && capabilityDescriptor.available())
      : undefined;
    if (capability) {
      hideMobileWorkspaceHome();
      capability.descriptor.open();
      return;
    }
    showMobileWorkspaceHome();
  };
  // The keyboard goes down before the Workspace (or its package) slides in.
  const openWorkspaceNavigation = () => openPhoneLayer(presentWorkspaceNavigation);

  return <>
    <div className="mobile-session-floats" data-title-mode={mobileSessionTitle} aria-label={tr("mobile.island.workspaceNavigation")}>
      <GlassIsland className="mobile-float-navigation">
        {/* A subagent's Back to its parent chat, an agent's to its page. */}
        {session && <SessionBack sessionId={session.id} presentation="island" />}
        <IconButton icon={MenuIcon} label={tr("mobile.island.openNavigation")} size="lg" variant="ghost" aria-expanded={sidebarOpen} data-draft-landing="navigator" onClick={openPhoneNavigator} />
      </GlassIsland>
      {mobileSessionTitle !== "hidden" && <TitleContainer
        className={`mobile-session-title-island${attentionCue ? ` attention-${attentionCue.kind}` : ""}`}
        data-attention={attentionCue ? attentionCue.kind : undefined}
        data-leading-indicator={attentionCue ? "true" : undefined}
      >
        <div className="mobile-session-title-row">
          <button
            type="button"
            className="mobile-session-selector"
            data-private=""
            data-conversation={conversation ? "" : undefined}
            aria-label={
              conversation
                ? title
                : attentionCue
                  ? `${attentionCue.sessionTitle} · ${attentionCue.label}`
                  : tr("mobile.island.openOverview", { label: title })
            }
            aria-haspopup={conversation ? undefined : "dialog"}
            aria-expanded={overviewOpen}
            onClick={handleHeaderClick}
          >
            {attentionCue && <span className={`mobile-island-dot ${attentionCue.kind}`} aria-hidden="true" />}
            <span
              key={
                attentionCue
                  ? `cue:${attentionCue.key}`
                  : (taskProgressTitle?.key ?? `title:${session?.id ?? "new"}`)
              }
              className={`mobile-island-text${
                attentionCue
                  ? ` attention-${attentionCue.kind}`
                  : (taskProgressTitle ? ` task-progress ${taskProgressTitle.tone}` : "")
              }`}
            >
              {/* Package status marks lead the name inside its own line of text, the
                  way a browser's address pill leads with its lock: they share the
                  title's baseline, centre with it as one group, wrap with it and are
                  never the part an ellipsis cuts off. */}
              <span className="mobile-island-title-text">
                {!attentionCue && (
                  <SessionHeaderStatus form="marks" context={{ projectId: projectId ?? null, sessionId: session?.id ?? null, workspaceMode: "chat" }} />
                )}
                {activeTitleText}
              </span>
              {/* What the chat is and whose: words, so they share one quiet line
                  under the title and never take room from the name. */}
              {!attentionCue && (
                <span className="mobile-island-context">
                  <SessionHeaderStatus form="words" context={{ projectId: projectId ?? null, sessionId: session?.id ?? null, workspaceMode: "chat" }} />
                  {!conversation && session?.sharing?.owner && (
                    <span className="mobile-island-owner" title={tr("sharing.sharedBy", { name: ownerName(session.sharing.owner) })}>
                      <span className="sr-only">{tr("sharing.sharedBy", { name: ownerName(session.sharing.owner) })}</span>
                      <span aria-hidden="true">{ownerName(session.sharing.owner)}</span>
                    </span>
                  )}
                </span>
              )}
            </span>
          </button>
        </div>
      </TitleContainer>}
      {attentionCue && <span className="sr-only" role="status" aria-live="assertive">{activeTitleText}</span>}
      {!attentionCue && taskProgressTitle && <span className="sr-only" role="status" aria-live="polite">{displayedTitle}</span>}
      {heroEditing ? <GlassIsland className="mobile-float-actions mobile-float-done">
        <Button variant="ghost" size="sm" onClick={() => setHeroEditing(false)}>{tr("common.done")}</Button>
      </GlassIsland> : <GlassIsland ref={actionsIslandRef} className="mobile-float-actions">
        <IconButton icon={ComposeIcon} label={tr("mobile.island.newSession")} size="lg" variant="ghost" disabled={!projectId} onClick={() => {
          hideMobileWorkspaceHome();
          if (projectId) startChatInProject(projectId);
        }} />
        {!(session && sessionStatus) && <IconButton icon={LayersIcon} label={tr("mobile.island.openTools")} size="lg" variant="ghost" data-workspace-trigger="" aria-expanded={workspaceNav.homeOpen} onClick={openWorkspaceNavigation} />}
        {session && <SlotHost slot="session.header.corner" context={{ sessionId: session.id, presentation: "island" }} />}
        {/* The open chat's menu (last, with the tools launcher inside); a new chat has
            nothing to act on yet, so it keeps the tools button. */}
        {session && sessionStatus && <MobileSessionMenu
          session={session}
          title={title}
          status={sessionStatus}
          meta={conversation ? "" : [
            statusLabel(sessionStatus),
            modelName,
            contextPercent ? `${tr("capabilities.context")} ${contextPercent}` : "",
          ].filter(Boolean).join(" · ")}
          pinnedSessions={pinnedSessions}
          onOpenOverview={conversation ? undefined : () => {
            closeSessionStatusPopover();
            setSurface("island");
          }}
          onChanged={() => { if (projectId) void refreshSessions(projectId); }}
          onOpenTools={openWorkspaceNavigation}
          anchorRef={actionsIslandRef}
        />}
      </GlassIsland>}
    </div>
    {(overviewOpen || overviewMounted) && (
      <SessionQuickAccessSheet
        active={active}
        activeTotal={active.length}
        activeSession={session}
        gauge={gauge}
        contextPercent={contextPercent}
        sessionTitle={title}
        tasks={overviewTasks}
        requests={requests}
        recent={recent}
        recentTotal={recentTotal}
        recentTotalIncomplete={pages.hasMore}
        hasMoreRecent={hasMoreRecent}
        isLoadingMore={pages.busy}
        onLoadMore={() => {
          setRecentVisibleLimit((current) => current + ISLAND_RECENT_LIMIT);
          if (recent.length >= recentTotal) void pages.more();
        }}
        pinnedSessions={pinnedSessions}
        onSessionChanged={() => { if (projectId) void refreshSessions(projectId); }}
        events={events}
        closing={!overviewOpen}
        onClose={() => {
          setSurface(null);
          closeSessionStatusPopover();
        }}
      />
    )}
  </>;
}
