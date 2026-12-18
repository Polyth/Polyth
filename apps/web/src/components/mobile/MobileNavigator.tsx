import {
  createContext, Fragment, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { switchWorkbenchNavigation, useLaneSessions, useWorkbenchNavigation } from "../../workbench/profileNavigation.ts";
import { projectIsolationLevel, type SessionProjection } from "@polyth/contracts";
import { createPortal, flushSync } from "react-dom";
import {
  getState,
  openArchivedSessions,
  openSessionMove,
  openSessionSharing,
  openWorktreeSessionDialog,
  setOverlay,
  setSidebarOpen,
  setUiError,
  startFreshSession,
  useStore,
} from "../../store.ts";
import {
  deleteSession,
  ensureSessionsListed,
  openSession,
  refreshSessions,
  removeProject,
  renameProject,
  restoreSession,
} from "../../init.ts";
import { resolveSessionStatus, sessionWorkingSince } from "../../sessionStatus.ts";
import { useNowTick } from "../../nowTicker.ts";
import { sessionLeadMark, sessionLeadState, type SessionLeadMark } from "../../sessionLead.ts";
import { canMoveSession } from "../../sessionMove.ts";
import { draftTitleSource, sessionDraftMark } from "../../sessionDraft.ts";
import { fullSessionTitle } from "../../format.ts";
import { projectSessionStatusCounts } from "../../mobileIsland.ts";
import { Icon } from "../../icons.tsx";
import { isImeComposing } from "../input/editorCore.ts";
import ProjectGlyph from "../ProjectGlyph.tsx";
import { ServerZonesTree } from "../sidebar/ServerZones.tsx";
import { ActiveSpaceHeading, SpaceZonesTree } from "../sidebar/SpaceZones.tsx";
import { useOpenSpaceProjects, useRememberedSpaceOrder } from "../../spaceZones.ts";
import { soloPersonalProject } from "../../personalProject.ts";
import { chatReadByOthers, offersPrivateRoom, privateRoomOf, rootProjectId, rootProjects, startPrivateChat } from "../../privateRoom.ts";
import { searchTerms } from "@polyth/session/search-text";
import { messageOnlyHits, projectMatchesSearch, sessionMatchesSearch, useChatSearchHits } from "../../chatSearchHits.ts";
import { ChatSearchMessageHits, type OpenChatSearchHit } from "../ChatSearchMessageHits.tsx";
import { openSearchHit } from "../SessionSearchRows.tsx";
import PrivateRoomGroup, { useRoomChatsListed } from "../PrivateRoomGroup.tsx";
import ProjectAppearanceDialog from "../ProjectAppearanceDialog.tsx";
import ConversationCreateDialog from "../ConversationCreateDialog.tsx";
import SharedChatDialog from "../SharedChatDialog.tsx";
import { getLocale, tr } from "../../i18n/index.ts";
import { friendlyError } from "../../settings.ts";
import TeamSection from "../team/TeamSection.tsx";
import { directPartner, homeProjectFor, sessionDisplayTitle, teamSelfId, useShowDisabledPeopleEntry, useTeamPerson, watchTeam } from "../../team.ts";
import { useSessionSummaryPages } from "../../useSessionSummaryPages.ts";
import { useHasArchivedSessions } from "../../useHasArchivedSessions.ts";
import { confirmAlert, type AlertOrigin } from "../../alerts.ts";
import {
  archiveSessionWithPolicy,
  confirmSessionDelete,
  sessionVerbs,
  renameSessionTitle,
  toggleSessionPin,
} from "../../sessionActions.ts";
import { selectionFeedback, successFeedback, tapFeedback } from "../../haptics.ts";
import { copyText } from "../../utils.ts";
import { sessionCopyTarget } from "../../sessionLink.ts";
import { canManageSession, sharingMarkerLabel } from "../../sessionSharing.ts";
import { conversationUnread, hasMentionAttention, unreadBadgeText } from "../../sessionPeople.ts";
import { archiveChatForMe, chatExitEntries, chatExitVerbs, chatMuteEntry, toggleChatMute } from "../../chatExits.ts";
import { motionDurationMs, motionIsReduced, scheduleSurfaceExit } from "../../motionPresence.ts";
import { attachNavigatorPins, rememberedDockLine, type NavigatorPins, type PinEdge } from "./navigatorPins.ts";
import NavigatorAllProjects, { type AllProjectsFrame, type AllProjectsRequest } from "./NavigatorAllProjects.tsx";
import { swipeZoneInHost, useSwipePeek } from "../../shellSwipe.ts";
import { animateSettle, attachSwipeSurface } from "../../swipeSurface.ts";
import { useUiSettings } from "../../uiPrefs.ts";
import { presentSettingsFrom } from "../../settingsPresentation.ts";
import { announce } from "../a11y/live.tsx";
import { useModalSurface } from "../a11y/Dialog.tsx";
import UiIcon from "../ui/Icon.tsx";
import Badge from "../ui/Badge.tsx";
import SlotHost from "../slots/SlotHost.ts";
import { useSessionMoveEntry } from "../sessionMoveEntry.ts";
import { excludedSections, navigatorSectionEntries, topSections, useNavigatorSections } from "../sidebar/navigatorSections.ts";
import { NavigatorTopSections } from "../sidebar/NavigatorTopSections.tsx";
import { RepositoryFilterChips, RepositoryMark, repositoryMarkLabel } from "../sidebar/RepositoryFilter.tsx";
import {
  filterRepositoriesOf, newChatOptions, sessionMatchesRepositoryFilter, sessionRepositoryMark, useRepositoryFilters,
  type FilterRepository,
} from "../../repositoryFilter.ts";
import {
  AddProjectIcon,
  ArchiveIcon,
  BellIcon,
  ChatIcon,
  CheckIcon,
  CloseIcon,
  CopyIcon,
  DeleteIcon,
  EditIcon,
  LinkIcon,
  LockIcon,
  MentionIcon,
  MoreIcon,
  NewChatIcon,
  PeopleIcon,
  PinIcon,
  SelectIcon,
  SessionIcon,
  SettingsIcon,
  SharedIcon,
  FolderIcon,
  FolderOpenIcon,
} from "../ui/icons.ts";
import {
  arrangeContainers,
  containerKeyOf,
  pinnedFirst,
  containerHolds,
  setContainerOpen,
  useContainerOpen,
  useSessionContainers,
  type ContainerNode,
} from "../../sessionContainers.ts";
import { ContainerOlderRow, pageQueryOf } from "../sidebar/ContainerOlderRow.tsx";
import { activeJoinedSpace, activeSpace, getSpacesState, loadSpaces, useSpaces } from "../../spaces.ts";
import { spaceName } from "../spaceMenu.tsx";
import { canSwitchMobileServer, switchMobileServer } from "../../nativeConnections.ts";
import { MobileStatusIcon, type MobileStatusKind } from "./MobileStatusIcon.tsx";
import { Menu, type MenuEntry } from "../ui/index.ts";
import SessionDateFilterControls from "../sidebar/SessionDateFilterControls.tsx";
import SessionSelectionBar from "../sidebar/SessionSelectionBar.tsx";
import { useSessionArrangementEntries } from "../sidebar/sessionArrangementEntries.ts";
import { useEscape } from "../../useEscape.ts";
import {
  compareSessionNavigation,
  EMPTY_SESSION_DATE_FILTER,
  sessionDateFilterActive,
  sessionMatchesDateFilter,
  type SessionDateFilter,
} from "../../sessionDates.ts";
import {
  buildSessionTree,
  includeSessionTreeContext,
  isNavigatorRoot,
  type SessionTreeNode,
} from "../../sessionTree.ts";
import { useSessionParentPending } from "../../sessionParents.ts";
import { sessionActivityState, subagentActivity, subagentActivityTone, type SubagentActivity } from "../../subagentActivity.ts";
import { SubagentCount, subagentActivityLabel } from "../sidebar/SubagentCount.tsx";
import {
  applyManualProjectOrder,
  arrangeSessions,
  permuteManualProjects,
  PINNED_PROJECTS_CHOICES,
  sessionGroupsOf,
  setPinnedProjects,
  arrangeProjectOrder,
  setProjectSortMode,
  usePinnedProjects,
  useProjectOrder,
  useProjectSortMode,
  useSessionGrouping,
  useSessionSortMode,
  BUILTIN_GROUPINGS,
  type ProjectSortMode,
} from "../../sidebarPrefs.ts";
import { activityByProject, useRecentlyActiveProjects, useSpaceActivity } from "../../projectRecency.ts";
import { orderProjectsByAttention, statusPriority } from "../../projectAttentionOrder.ts";
import { useExpandedProjects } from "../../expandedProjects.ts";
import { guardedProjectAddAllowed, limitedProjectAddAllowed, useAccountLimits, useGuardrails } from "../../guardrails.ts";
import {
  readNavigatorState,
  SHOW_ALL_PROJECTS_KEY,
  writeNavigatorState,
} from "../../navigatorState.ts";
import { ARRANGE_LIST_LIFT_MS, useArrange, type ArrangeItem } from "../../workspaceArrange.ts";
import {
  availableRowSwipeActions, fullSwipeAction, isCommitting, releaseVelocity, revealProgress,
  rubberBandOffset, settleDuration, settleRowSwipe, swipeOwnership, trayWidth,
  type RowSwipeActionId, type VelocitySample,
} from "./sessionRowSwipe.ts";
import { useSessionKind } from "../../sessionKinds.ts";
import { PackageGlyph } from "../settings/packageIcons.tsx";
import "./MobileNavigator.css";

const LONG_PRESS_MS = 550;
/** Holding a pinned stack this long opens All projects under the finger
 *  (quicker than a row's menu: the finger goes on to choose). */
const STACK_HOLD_MS = 350;
/** Moving further first is a scroll of the list (on the bottom stack, a slide
 *  through the projects), not a hold. */
const STACK_HOLD_SLOP = 8;
/** A drag this long keeps the tap that follows it from opening the chat. */
const SWIPE_THRESHOLD = 38;
/** Longest slide of an archived row off its side (a fast flick goes quicker). */
const ARCHIVE_SLIDE_MS = 200;
/** Share of that slide after which the row's slot starts folding shut, so
 *  the slide and the fold read as one motion rather than two steps. */
const ARCHIVE_FOLD_LEAD = 0.4;
const FOLD_EASE_FALLBACK = "cubic-bezier(0.2, 0.8, 0.3, 1)";
const SWIPE_ACTION_ICONS = { pin: PinIcon, archive: ArchiveIcon, mute: BellIcon, delete: DeleteIcon } as const;

function swipeActionLabel(id: RowSwipeActionId, session: SessionProjection, archiveForMe: boolean): string {
  if (id === "pin") return session.pinned ? tr("sidebar.sessionlist.unpin") : tr("sidebar.sessionlist.pinToTop");
  if (id === "archive") return archiveForMe ? tr("chatExits.archiveForMe") : tr("common.archive");
  if (id === "mute") {
    const conversation = session.purpose === "conversation";
    return session.muted
      ? tr(conversation ? "sidebar.sessionlist.unmuteConversation" : "chatExits.unmuteChat")
      : tr(conversation ? "sidebar.sessionlist.muteConversation" : "chatExits.muteChat");
  }
  return tr("common.delete");
}

/** How long after the navigator comes up the current chat's project is kept
 *  in place while session lists are still arriving. */
const REVEAL_WINDOW_MS = 1500;
/** How often the open navigator re-reads the time for its date headings.
 *  Running rows tick their own label (`WorkingClock`). */
const NAVIGATOR_CLOCK_MS = 60_000;

/** Scrolls the list so the project — and the current chat's row, when it is
 *  listed — is in view. Already in view, nothing moves; otherwise the
 *  project's row leads the list, pulled up further only when the chat would
 *  still sit below the fold. Instant: the drawer is arriving, not scrolling. */
function revealProjectInList(scroller: HTMLElement, section: HTMLElement, row: HTMLElement | null, pins: NavigatorPins | null): void {
  const style = getComputedStyle(scroller);
  // With pinned projects the section comes to rest on its dock line, under
  // the folded cards of the projects before it.
  const padTop = pins ? pins.dockFor(section) : Number.parseFloat(style.paddingTop) || 0;
  const padBottom = Number.parseFloat(style.paddingBottom) || 0;
  const box = scroller.getBoundingClientRect();
  const offset = (rect: DOMRect) => ({
    top: rect.top - box.top + scroller.scrollTop,
    bottom: rect.bottom - box.top + scroller.scrollTop,
  });
  const head = offset((section.firstElementChild ?? section).getBoundingClientRect());
  const target = row ? offset(row.getBoundingClientRect()) : head;
  const viewTop = scroller.scrollTop + padTop;
  const viewBottom = scroller.scrollTop + scroller.clientHeight - padBottom;
  if (head.top >= viewTop && target.bottom <= viewBottom) return;
  let next = head.top - padTop;
  if (target.bottom - next > scroller.clientHeight - padBottom) next = target.bottom - scroller.clientHeight + padBottom;
  const max = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.min(max, Math.max(0, next));
}


/** Projects whose session list the user opened up with "Show more". */
function loadShowAll(): ReadonlySet<string> {
  try {
    const raw = JSON.parse(readNavigatorState(SHOW_ALL_PROJECTS_KEY) ?? "[]") as unknown;
    if (Array.isArray(raw)) return new Set(raw.filter((value): value is string => typeof value === "string"));
  } catch {
    // Best-effort UI persistence only.
  }
  return new Set();
}

function workingDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}

/** A working row's running clock. It ticks by itself on the shared one-second
 *  clock, so the navigator around it is not rendered again every second. */
function WorkingClock({ since }: { since: number }) {
  const now = useNowTick(true);
  return <span className="mobile-nav-duration" aria-hidden="true">{workingDuration(now - since)}</span>;
}

function statusIcon(kind: MobileStatusKind) {
  return <MobileStatusIcon kind={kind} />;
}

/** Leading state mark. Every row reserves its slot so titles align down the
 *  list whatever the state; an idle row leaves it empty and a pinned one at
 *  rest shows its pin. Decorative: the open button's accessible name already
 *  carries the status label and pinned-ness. `mark` comes from
 *  sessionLeadMark, the same decision that sets the row's `data-lead`. */
function leadMark(mark: SessionLeadMark | null, kindIcon?: string) {
  switch (mark) {
    case "kind":
      return <span className="mobile-nav-session-state ui-meta is-kind"><PackageGlyph icon={kindIcon} size={16} strokeWidth={1.8} /></span>;
    case "people":
      return <span className="mobile-nav-session-state ui-meta is-conversation"><UiIcon icon={PeopleIcon} size="sm" /></span>;
    case "opening":
      return <span className="ui-spinner ui-spinner--sm" />;
    case "working":
      return <span className="mobile-nav-running-ring" />;
    case "needs-reply":
      return <span className="mobile-nav-session-state ui-meta is-attention is-question">{statusIcon(mark)}</span>;
    case "epoch-pending":
    case "reconciling":
    case "unknown":
      return <span className="mobile-nav-session-state ui-meta is-attention">{statusIcon(mark)}</span>;
    case "needs-approval":
      return <span className="mobile-nav-session-state ui-meta is-attention is-approval">{statusIcon(mark)}</span>;
    case "failed":
      return <span className="mobile-nav-session-state ui-meta is-failed">{statusIcon(mark)}</span>;
    case "rate-limited":
      return <span className="mobile-nav-session-state ui-meta is-limited">{statusIcon(mark)}</span>;
    case "awaiting":
      return <span className="mobile-nav-session-state ui-meta is-awaiting">{statusIcon(mark)}</span>;
    case "unread":
      return <span className="mobile-nav-unread-dot" />;
    case "pin":
      return <span className="mobile-nav-lead-pin"><Icon.pin /></span>;
    default:
      return null;
  }
}

/** Multi-select state for the rows; rows are rendered recursively, so the
 *  navigator shares it instead of threading it through every tree level. */
const RowSelection = createContext<{
  active: boolean;
  ids: ReadonlySet<string>;
  toggle: (id: string) => void;
}>({ active: false, ids: new Set(), toggle: () => {} });

function SessionRow({
  session,
  active,
  now,
  pinnedSessions,
  onChanged,
  treeDepth = 0,
  childActivity,
  childrenExpanded = false,
  onToggleChildren,
  repositoryMark,
}: {
  session: SessionProjection;
  active: boolean;
  now: number;
  pinnedSessions: SessionProjection[];
  onChanged: () => void;
  treeDepth?: number;
  /** Listed direct children and what their subtrees are doing. */
  childActivity?: SubagentActivity;
  childrenExpanded?: boolean;
  onToggleChildren?: () => void;
  /** A subset session's repositories, and the project's active chip. */
  repositoryMark?: { repositories: FilterRepository[]; active?: string };
}) {
  const childCount = childActivity?.total ?? 0;
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(session.title);
  const [swipeX, setSwipeX] = useState(0);
  // A finger is moving the row: it tracks 1:1 until the finger lets go.
  const [rowDragging, setRowDragging] = useState(false);
  // The finger is past the commit threshold: the side's first action grows.
  const [swipeCommitting, setSwipeCommitting] = useState(false);
  // Settle time of the transition that finishes a release (velocity-aware).
  const [settleMs, setSettleMs] = useState(220);
  // The tray action whose tile takes the whole tray while the row leaves.
  const [leavingAction, setLeavingAction] = useState<RowSwipeActionId | null>(null);
  const quickActions = useUiSettings();
  const swipeRef = useRef<HTMLDivElement>(null);
  const foldRef = useRef<Animation | null>(null);
  const swipeVisualRef = useRef(0);
  const swipeRawRef = useRef<number | null>(null);
  const swipeSamplesRef = useRef<VelocitySample[]>([]);
  const swipeCommittingRef = useRef(false);
  const swipeRowWidthRef = useRef(320);
  const swipeBusyRef = useRef(false);
  const swipeSettledRef = useRef(0);
  const swipedOpenAtStart = useRef(false);
  const swipedDuringTouch = useRef(false);
  const longPressOpenedRef = useRef(false);
  const rowButtonRef = useRef<HTMLButtonElement>(null);
  const menuReturnRef = useRef<HTMLElement | null>(null);
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const unread = (session.attention?.unread ?? 0) > 0;
  const rowStatus = resolveSessionStatus(session, now);
  const conversation = session.purpose === "conversation";
  const unreadMessages = conversationUnread(session);
  const draftLine = draftTitleSource(session);
  // A direct chat reads as the other person wherever it is listed.
  const directPerson = useTeamPerson(session.directPeople ? directPartner(session, teamSelfId()) : undefined);
  const displayTitle = directPerson?.name ?? (draftLine
    ? fullSessionTitle(session.title, draftLine)
    : session.title || tr("sidebar.sessionlist.newSession"));
  const draftMark = sessionDraftMark(session, active);
  const draftLabel = tr("sidebar.sessionlist.draft");
  const opening = useStore((state) => state.openingSessionId === session.id);
  const selection = useContext(RowSelection);
  const selecting = selection.active;
  // One decision for the status slot's mark and the row's data-lead flag.
  const kind = useSessionKind(session.purpose);
  const rowLead = sessionLeadMark({ status: rowStatus, opening, conversation, pinned: session.pinned !== undefined, kind: kind !== undefined });
  const selected = selecting && selection.ids.has(session.id);

  useEffect(() => setTitle(session.title), [session.title]);
  useEffect(() => () => {
    if (pressTimer.current) clearTimeout(pressTimer.current);
  }, []);

  /** Bring the row home. `ms` is the settle time; the swipe tray closes with it. */
  const closeSwipe = (ms = 220) => {
    swipeBusyRef.current = false;
    swipeSettledRef.current = 0;
    swipeVisualRef.current = 0;
    swipeCommittingRef.current = false;
    setSwipeCommitting(false);
    setLeavingAction(null);
    setSettleMs(ms);
    setSwipeX(0);
  };

  /** Slide the row the rest of the way off toward `sign`'s side; the tray
   *  grows with it and `action`'s tile takes the whole of it. */
  const slideOff = (sign: 1 | -1, action: RowSwipeActionId, ms: number) => {
    const width = swipeRef.current?.getBoundingClientRect().width || swipeRowWidthRef.current;
    swipeBusyRef.current = true;
    swipeSettledRef.current = 0;
    swipeVisualRef.current = sign * width;
    setLeavingAction(action);
    setSettleMs(ms);
    setSwipeX(swipeVisualRef.current);
  };

  /** Fold the row's slot shut, its height and its fill together, so the rows
   *  below rise with it; resolves once it is closed. `delay` lets the fold
   *  start while a slide is still under way. Reduced motion skips it. */
  const foldSlot = (delay: number): Promise<void> => {
    const slot = swipeRef.current;
    if (!slot || typeof slot.animate !== "function") return Promise.resolve();
    const duration = motionDurationMs("--motion-surface");
    if (duration <= 0) return Promise.resolve();
    const height = `${slot.getBoundingClientRect().height}px`;
    const easing = globalThis.getComputedStyle?.(document.documentElement)
      .getPropertyValue("--motion-ease").trim() || FOLD_EASE_FALLBACK;
    foldRef.current?.cancel();
    const fold = slot.animate(
      [
        { height, minHeight: height, opacity: 1 },
        { opacity: 0, offset: 0.75 },
        { height: "0px", minHeight: "0px", opacity: 0 },
      ],
      // Held closed until the archive takes the row out of the list.
      { duration, delay, easing, fill: "forwards" },
    );
    foldRef.current = fold;
    // The clock backs the animation up: the archive must still run if the
    // row is unmounted mid-fold (the Navigator closed) and its end never fires.
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay + duration + 100);
      void fold.finished.then(() => {}, () => {}).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  };

  /** Open a folded slot again (the archive did not happen). */
  const unfoldSlot = () => {
    const fold = foldRef.current;
    foldRef.current = null;
    if (!fold) return;
    fold.reverse();
    void fold.finished.then(() => fold.cancel(), () => {});
  };

  const clearPress = () => {
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = null;
  };

  // The drawer closes at once; its close animation covers the session surface's
  // placeholder delay, after which a slow open shows the loading layer.
  const openCurrent = () => {
    setSidebarOpen(false);
    void openSession(session.id).catch((error) => {
      setUiError(friendlyError(tr("common.error"), error));
    });
  };

  const commitRename = async () => {
    setRenaming(false);
    try {
      const renamed = await renameSessionTitle(session.id, session.title, title);
      if (renamed) onChanged();
      else setTitle(session.title);
    } catch (error) {
      setTitle(session.title);
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  // Archive as one motion. `sign`: the side a swipe or a tray tap sends the
  // row off toward (0 from the menu: the row folds where it stands).
  // `origin`: the control it was asked from; a confirmation opens there as a
  // card, as Delete's does. A tap or a menu pick asks first and only then
  // moves the row; a committed full swipe is already leaving, so it carries on
  // and any confirmation waits over its slot. Once confirmed the slot folds
  // shut while the slide finishes, and the list drops the row only when the
  // slot is closed, so the rows below rise with the same motion instead of
  // jumping after it. A declined confirmation or a failed request brings the
  // row back; a declined tray tap leaves the tray open, like Delete.
  const archive = async (
    sign: 1 | -1 | 0,
    { slideMs = ARCHIVE_SLIDE_MS, origin, committed = false }: { slideMs?: number; origin?: AlertOrigin; committed?: boolean } = {},
  ) => {
    let slid = false;
    let started = performance.now();
    const leave = () => {
      if (sign === 0 || slid) return;
      slid = true;
      started = performance.now();
      slideOff(sign, "archive", slideMs);
    };
    if (committed) leave();
    const beforeArchive = () => {
      leave();
      const foldAt = sign === 0 ? performance.now() : started + slideMs * ARCHIVE_FOLD_LEAD;
      return foldSlot(Math.max(0, foldAt - performance.now()));
    };
    try {
      // Someone who cannot archive the chat for everyone archives it for
      // themselves: nobody else's list changes, so nothing asks first.
      const archived = verbs.archive
        ? await archiveSessionWithPolicy(session, { ...(origin ? { origin } : {}), beforeArchive })
        : await beforeArchive().then(() => archiveChatForMe(session)).then(() => true);
      if (archived) {
        onChanged();
        return;
      }
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    }
    unfoldSlot();
    if (slid) closeSwipe(220);
  };

  // `origin`: the Delete control's rect, so the confirmation opens there.
  const remove = async (origin?: AlertOrigin) => {
    if (!await confirmSessionDelete(session, { origin })) return;
    try {
      await deleteSession(session.id);
      onChanged();
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const togglePin = async () => {
    // The row moves optimistically; close the swipe tray with it.
    closeSwipe();
    try {
      await toggleSessionPin(session, pinnedSessions);
      successFeedback();
      onChanged();
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const copyTarget = sessionCopyTarget(typeof location === "undefined" ? null : location.origin, session.projectId, session.id);
  const copySession = async () => {
    if (await copyText(copyTarget.text)) {
      successFeedback();
      announce(tr(copyTarget.link ? "sidebar.sessionlist.sessionLinkCopied" : "sidebar.sessionlist.sessionIdCopied"));
    } else {
      setUiError(tr("questioncards.copyFailedClipboardUnavailable"));
    }
  };

  const toggleMute = async () => {
    try {
      await toggleChatMute(session);
      onChanged();
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  // Rename, archive and delete need manage access to a shared chat.
  const manage = canManageSession(session);
  const verbs = sessionVerbs(session, manage);
  const exits = chatExitVerbs(session, manage);
  const direct = session.directPeople !== undefined;
  // Quick actions the row can offer on each swipe side, per the user's setting.
  const swipeContext = { conversation, manage, direct, muteable: exits.mute, archiveForMe: !verbs.archive && exits.archiveForMe };
  const leadingActions = availableRowSwipeActions(quickActions.rowSwipeLeading, swipeContext);
  const trailingActions = availableRowSwipeActions(quickActions.rowSwipeTrailing, swipeContext);
  const leadTray = trayWidth(leadingActions.length);
  const trailTray = trayWidth(trailingActions.length);
  const leadCommit = fullSwipeAction(leadingActions, quickActions.rowSwipeFull);
  const trailCommit = fullSwipeAction(trailingActions, quickActions.rowSwipeFull);
  const sharedLabel = conversation || !chatReadByOthers(session) ? undefined : sharingMarkerLabel(session.sharing);
  const closeRowMenu = () => {
    setMenuOpen(false);
    requestAnimationFrame(() => rowButtonRef.current?.focus());
  };
  // Project, folder, checkout and isolated workspace: one Move to list.
  const moveEntry = useSessionMoveEntry({
    sessionId: session.id,
    status: session.status,
    toProject: canMoveSession(session, getState().projectRegistry.projects) ? () => openSessionMove(session.id) : undefined,
    closeMenu: closeRowMenu,
    icon: true,
  });
  const entries: MenuEntry[] = [
    ...(verbs.rename ? [{
      id: "rename",
      label: tr("common.rename"),
      icon: EditIcon,
      onSelect: () => {
        setTitle(session.title);
        setRenaming(true);
      },
    } satisfies MenuEntry] : []),
    {
      id: "copy",
      label: tr(copyTarget.link ? "sidebar.sessionlist.copySessionLink" : "sidebar.sessionlist.copySessionId"),
      icon: copyTarget.link ? LinkIcon : CopyIcon,
      onSelect: () => void copySession(),
    },
    {
      id: "pin",
      label: session.pinned ? tr("sidebar.sessionlist.unpin") : tr("sidebar.sessionlist.pinToTop"),
      icon: PinIcon,
      onSelect: () => void togglePin(),
    },
    ...(session.sharing && verbs.share ? [{
      id: "share",
      label: manage ? tr("sharing.share") : tr("sharing.whoHasAccess"),
      icon: SharedIcon,
      onSelect: () => openSessionSharing(session.id),
    } satisfies MenuEntry] : []),
    ...moveEntry,
    ...chatMuteEntry(session, () => void toggleMute(), { icon: true }),
    ...chatExitEntries(session, { manage, canArchive: verbs.archive, canDelete: verbs.delete, icons: true }, {
      archive: (origin) => void archive(0, origin ? { origin } : {}),
      restore: () => void restoreSession(session.id).then(onChanged).catch((error) => setUiError(friendlyError(tr("common.error"), error))),
      remove: (origin) => void remove(origin),
      run: (action) => void action().then(onChanged).catch((error) => setUiError(friendlyError(tr("common.error"), error))),
    }),
  ];

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (
      event.pointerType !== "touch"
      || renaming
      || selecting
      || swipeBusyRef.current
      || (event.target instanceof Element && event.target.closest(".mobile-nav-subagent-toggle"))
    ) return;
    pointerStart.current = { x: event.clientX, y: event.clientY };
    swipeRawRef.current = null;
    swipeSamplesRef.current = [];
    swipeRowWidthRef.current = event.currentTarget.getBoundingClientRect().width || 320;
    swipedOpenAtStart.current = swipeSettledRef.current !== 0;
    swipedDuringTouch.current = false;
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
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
    clearPress();
    if (Math.abs(dx) <= Math.abs(dy)) return;
    // Signed along the inline axis: positive reveals the leading tray, negative
    // the trailing one. A direction with no tray belongs to the Navigator (it
    // closes) unless a tray is already open.
    const inline = document.documentElement.dir === "rtl" ? -dx : dx;
    const base = swipedOpenAtStart.current ? swipeSettledRef.current : 0;
    if (base === 0 && ((inline > 0 && leadTray === 0) || (inline < 0 && trailTray === 0) || inline === 0)) return;
    let raw = base + inline;
    if ((raw > 0 && leadTray === 0) || (raw < 0 && trailTray === 0)) raw = 0;
    const tray = raw >= 0 ? leadTray : trailTray;
    const canCommit = raw >= 0 ? leadCommit !== null : trailCommit !== null;
    const rowWidth = swipeRowWidthRef.current;
    if (Math.abs(dx) >= SWIPE_THRESHOLD) swipedDuringTouch.current = true;
    swipeRawRef.current = raw;
    swipeSamplesRef.current = [...swipeSamplesRef.current.slice(-7), { x: raw, t: event.timeStamp }];
    const committing = isCommitting(raw, canCommit, rowWidth);
    if (committing !== swipeCommittingRef.current) {
      swipeCommittingRef.current = committing;
      setSwipeCommitting(committing);
      if (committing) tapFeedback();
    }
    const visual = rubberBandOffset(raw, tray, canCommit, rowWidth);
    swipeVisualRef.current = visual;
    setRowDragging(true);
    setSwipeX(visual);
  };

  const runCommit = (action: RowSwipeActionId, sign: 1 | -1, velocity: number) => {
    swipeBusyRef.current = true;
    if (action === "archive") {
      // The row carries on off the side at the release speed; it comes back
      // if the archive did not happen.
      successFeedback();
      const remaining = sign * swipeRowWidthRef.current - swipeVisualRef.current;
      const towardSide = Math.sign(velocity) === sign;
      void archive(sign, {
        slideMs: towardSide ? Math.min(ARCHIVE_SLIDE_MS, settleDuration(remaining, velocity)) : ARCHIVE_SLIDE_MS,
        committed: true,
        ...(swipeRef.current ? { origin: swipeRef.current.getBoundingClientRect() } : {}),
      });
      return;
    }
    if (action === "pin") void togglePin();
    else {
      successFeedback();
      closeSwipe();
      void toggleMute();
    }
  };

  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearPress();
    pointerStart.current = null;
    setRowDragging(false);
    const raw = swipeRawRef.current;
    swipeRawRef.current = null;
    if (raw === null) return;
    const side = raw >= 0 ? 1 : -1;
    const tray = side === 1 ? leadTray : trailTray;
    const action = side === 1 ? leadCommit : trailCommit;
    const velocity = releaseVelocity(swipeSamplesRef.current, event.timeStamp);
    const settle = settleRowSwipe({
      raw, velocity, tray, rowWidth: swipeRowWidthRef.current,
      canCommit: action !== null, openAtStart: swipedOpenAtStart.current,
    });
    if (settle === "commit" && action) {
      runCommit(action, side, velocity);
      return;
    }
    swipeCommittingRef.current = false;
    setSwipeCommitting(false);
    const target = settle === "open" ? side * tray : 0;
    setSettleMs(settleDuration(target - swipeVisualRef.current, velocity));
    swipeSettledRef.current = target;
    swipeVisualRef.current = target;
    setSwipeX(target);
  };

  // `button`: the tapped tray button; an Archive or Delete confirmation opens over it.
  const runTrayAction = (id: RowSwipeActionId, button: HTMLElement) => {
    if (id === "pin") void togglePin();
    else if (id === "archive") void archive(swipeX < 0 ? -1 : 1, { origin: button.getBoundingClientRect() });
    else if (id === "mute") {
      closeSwipe();
      void toggleMute();
    } else void remove(button.getBoundingClientRect());
  };

  return (
    <div
      ref={swipeRef}
      className={`mobile-nav-session-swipe${swipeX !== 0 ? " is-swiped" : ""}${rowDragging ? " is-dragging" : ""}${leavingAction ? " is-leaving" : ""}`}
      // At rest the row owns only the directions that have a tray; a swipe the
      // other way closes the Navigator (so with no trailing actions, a swipe
      // toward the inline start still closes it). Once a tray shows, the drag
      // back is the row's too. Outside rows the Navigator keeps both.
      data-owns-swipe={swipeOwnership(leadTray, trailTray, swipeX !== 0)}
      style={{
        "--mobile-nav-tree-depth": treeDepth,
        "--swipe-settle": `${settleMs}ms`,
      } as CSSProperties}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={() => {
        clearPress();
        pointerStart.current = null;
        setRowDragging(false);
        swipedOpenAtStart.current = false;
        swipedDuringTouch.current = false;
        swipeRawRef.current = null;
        closeSwipe();
      }}
    >
      <div className="mobile-nav-session-underlay" aria-hidden={swipeX === 0 || undefined}>
        {(["leading", "trailing"] as const).map((side) => {
          const actions = side === "leading" ? leadingActions : trailingActions;
          if (actions.length === 0) return null;
          const showing = side === "leading" ? swipeX > 0 : swipeX < 0;
          const tray = side === "leading" ? leadTray : trailTray;
          // The tile that takes the tray: the side's first action past the
          // commit threshold, the one being run while the row leaves.
          const takingId = (showing && leavingAction) || actions[0];
          return (
            <div
              key={side}
              className={`mobile-nav-swipe-tray is-${side}${showing && (swipeCommitting || leavingAction) ? " is-committing" : ""}`}
              style={{
                inlineSize: showing ? Math.abs(swipeX) : 0,
                "--swipe-progress": showing ? revealProgress(swipeX, tray) : 0,
              } as CSSProperties}
            >
              {actions.map((id) => (
                <button
                  key={id}
                  type="button"
                  className={`mobile-nav-swipe-action is-${id}${id === takingId ? " is-taking" : ""}`}
                  tabIndex={showing ? 0 : -1}
                  aria-label={swipeActionLabel(id, session, swipeContext.archiveForMe)}
                  onClick={(event) => runTrayAction(id, event.currentTarget)}
                >
                  <UiIcon icon={SWIPE_ACTION_ICONS[id]} size="md" />
                </button>
              ))}
            </div>
          );
        })}
      </div>
      <div
        className={`mobile-nav-session-row${active ? " is-active" : ""}${draftMark ? " is-draft" : ""}${selecting ? " is-selecting" : ""}${selected ? " is-selected" : ""}${session.pinned ? " is-pinned" : ""}${unread ? " is-unread" : ""}${rowStatus.kind === "failed" ? " is-failed" : ""}${childCount > 0 ? " has-subagents" : ""}`}
        data-lead={sessionLeadState(rowLead, selecting)}
        data-draft-landing={session.id}
        style={{ transform: `translateX(${document.documentElement.dir === "rtl" ? -swipeX : swipeX}px)` }}
      >
        {renaming ? (
          <input
            className="mobile-nav-inline-rename"
            ref={(node) => { if (node) menuReturnRef.current = node; }}
            autoFocus
            value={title}
            aria-label={tr("common.rename")}
            onChange={(event) => setTitle(event.target.value)}
            onBlur={() => void commitRename()}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "Enter") void commitRename();
              if (event.key === "Escape") { setTitle(session.title); setRenaming(false); }
            }}
          />
        ) : (
          <>
            {/* The open button is the row's full-size tap surface; the body
                after it only paints, so the subagent disclosure can sit right
                after the title as a separate control. Fixed columns:
                state mark | title (+ disclosure) | meta. */}
            <button
              ref={(node) => {
                rowButtonRef.current = node;
                if (node) menuReturnRef.current = node;
              }}
              className="mobile-nav-session-main"
              aria-label={`${displayTitle}, ${draftMark ? `${draftLabel}, ` : ""}${repositoryMark ? `${repositoryMarkLabel(repositoryMark.repositories)}, ` : ""}${session.pinned ? `${tr("sidebar.sessionlist.pinnedChats")}, ` : ""}${rowStatus.label}`}
              aria-current={active ? "page" : undefined}
              aria-busy={opening || undefined}
              aria-pressed={selecting ? selected : undefined}
              onClick={() => {
                if (selecting) {
                  selection.toggle(session.id);
                  return;
                }
                if (longPressOpenedRef.current) {
                  longPressOpenedRef.current = false;
                  return;
                }
                if (swipeBusyRef.current) return;
                if (swipedOpenAtStart.current || swipedDuringTouch.current || swipeSettledRef.current !== 0) {
                  swipedOpenAtStart.current = false;
                  swipedDuringTouch.current = false;
                  closeSwipe();
                  return;
                }
                openCurrent();
              }}
            />
            <span className="mobile-nav-session-body">
              <span className="mobile-nav-session-lead" aria-hidden="true">
                {selecting
                  ? <span className={`mobile-nav-select-mark${selected ? " is-selected" : ""}`}>{selected && <UiIcon icon={CheckIcon} size="sm" />}</span>
                  : leadMark(rowLead, kind?.icon)}
              </span>
              <span className="mobile-nav-session-heading">
                {/* dir="auto": a title in the other script direction truncates
                    at its own end, so it keeps its first words. */}
                <span className="mobile-nav-session-title" dir="auto" data-private="">{displayTitle}</span>
                {childActivity && childCount > 0 && (
                  <button
                    type="button"
                    className="mobile-nav-subagent-toggle"
                    data-activity={subagentActivityTone(childActivity)}
                    aria-expanded={childrenExpanded}
                    aria-label={`${childrenExpanded ? tr("sidebar.sessionlist.collapse") : tr("sidebar.sessionlist.expand")}: ${subagentActivityLabel(childActivity)}`}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      onToggleChildren?.();
                    }}
                  >
                    <Icon.chevronRight />
                    <SubagentCount activity={childActivity} className="mobile-nav-subagent-count" />
                  </button>
                )}
              </span>
              {/* Meta: running clock, then identity (package badges) always
                  last so those icons line up at the trailing edge. A pinned
                  chat's pin lives in the status slot. */}
              <span className="mobile-nav-session-trailing">
                {repositoryMark && (
                  <RepositoryMark repositories={repositoryMark.repositories} active={repositoryMark.active} />
                )}
                {!conversation && rowStatus.kind === "working" && <WorkingClock since={sessionWorkingSince(session)} />}
                {draftMark && <span aria-hidden="true" className="session-draft-slot"><Badge tone="accent" className="session-draft-mark">{draftLabel}</Badge></span>}
                <span className="mobile-nav-session-flags">
                  <SlotHost
                    slot="session.list.badges"
                    context={{ sessionId: session.id, questions: session.attention?.questions ?? 0, permissions: session.attention?.permissions ?? 0 }}
                  />
                  {unreadMessages > 0 && (
                    <span
                      className="session-unread-count"
                      role="img"
                      aria-label={tr("sidebar.sessionlist.unreadMessages", { count: unreadMessages })}
                      title={tr("sidebar.sessionlist.unreadMessages", { count: unreadMessages })}
                    >{unreadBadgeText(unreadMessages)}</span>
                  )}
                  {hasMentionAttention(session) && (
                    <span
                      className="mobile-nav-mention-badge"
                      role="img"
                      aria-label={tr("sidebar.sessionlist.mentionedYou")}
                      title={tr("sidebar.sessionlist.mentionedYou")}
                    ><UiIcon icon={MentionIcon} size="sm" /></span>
                  )}
                  {sharedLabel && (
                    <span className="mobile-nav-shared-icon" role="img" aria-label={sharedLabel} title={sharedLabel}>
                      <UiIcon icon={SharedIcon} size="sm" />
                    </span>
                  )}
                </span>
              </span>
            </span>
          </>
        )}
        <Menu
          label={tr("sidebar.sessionlist.actionsForValue", { value: sessionDisplayTitle(session) || tr("sidebar.sessionlist.session") })}
          entries={entries}
          align="end"
          phonePresentation="popover"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          returnFocusRef={menuReturnRef}
          flat
          footer={<SlotHost slot="sidebar.session.actions" context={{
            sessionId: session.id,
            status: session.status,
            closeMenu: closeRowMenu,
          }} />}
        >
          {(trigger) => (
            <button className="mobile-nav-more" aria-label={tr("common.more")} {...trigger}>
              <UiIcon icon={MoreIcon} />
            </button>
          )}
        </Menu>
      </div>
    </div>
  );
}

/** Server pages of one project narrowed to a repository chip. The phone's own
 *  pages cover every project at once, so a chip that matches few chats would
 *  otherwise wait on pages of rows it hides. Offers more once every loaded
 *  match is shown. */
function RepositoryFilterPages({ projectId, repositoryId, query, attentionOnly, from, to, enabled, offerMore }: {
  projectId: string;
  repositoryId: string;
  query: string;
  attentionOnly: boolean;
  from: string;
  to: string;
  enabled: boolean;
  offerMore: boolean;
}) {
  const pages = useSessionSummaryPages({ projectId, repositoryId, query: query || undefined, attentionOnly, archived: false,
    ...(from ? { fromTime: new Date(`${from}T00:00:00`).getTime() } : {}),
    ...(to ? { toTime: new Date(`${to}T23:59:59.999`).getTime() } : {}),
  }, enabled);
  if (!offerMore || !pages.hasMore) return null;
  return (
    <div className="mobile-nav-pagination">
      <button type="button" className="mobile-nav-more-sessions" disabled={pages.busy} onClick={() => void pages.more()}>
        {tr("sidebar.sessionlist.showMoreSessions")}
        <Icon.chevronDown />
      </button>
    </div>
  );
}

/** Doorway to a project's archive view; hidden while the project has none. */
function MobileArchiveLink({ projectId }: { projectId: string }) {
  if (!useHasArchivedSessions(projectId)) return null;
  return (
    <button
      type="button"
      className="mobile-nav-more-sessions mobile-nav-archive-link"
      aria-haspopup="dialog"
      onClick={() => { openArchivedSessions(projectId); setSidebarOpen(false); }}
    >
      <UiIcon icon={ArchiveIcon} size="sm" />
      {tr("archivedsessions.entry")}
    </button>
  );
}

/** The toolbar's title: the Space this list belongs to. In the native app it
 *  opens the server menu (paired servers and Add server). Spaces are not
 *  chosen here: the list shows every Space's projects (spaceZones.ts). The
 *  page never learns a paired server's name (the native menu keeps those),
 *  so the Space names the place. */
function NavigatorPlace() {
  const spaces = useSpaces();
  useEffect(() => {
    if (getSpacesState().status === "idle") void loadSpaces();
  }, []);
  const currentSpace = activeSpace(spaces) ?? activeJoinedSpace(spaces);
  const name = spaces.status === "ready"
    ? (currentSpace ? spaceName(currentSpace) : "")
    : spaces.status === "error" ? "Polyth" : "";
  const label = <span className="mobile-nav-place-name" dir="auto">{name}</span>;
  if (!canSwitchMobileServer()) return <span className="mobile-nav-place">{label}</span>;
  return (
    <button
      type="button"
      className="mobile-nav-place"
      aria-haspopup="menu"
      onClick={(event) => { tapFeedback(); switchMobileServer(event.currentTarget); }}
    >
      {label}
      <span className="sr-only">{tr("sidebar.switchServer")}</span>
      <Icon.chevronDown />
    </button>
  );
}

/** A project's inline name field. It owns the text being typed, so a
 *  keystroke re-renders only the field, not the whole Navigator. It takes
 *  focus while it mounts (still inside the tap that opened it, so the phone
 *  keyboard comes up) without scrolling: the Navigator is a fixed layer and
 *  the field already sits at the top of it. */
function ProjectRenameField({ initial, fieldRef, onDone }: {
  initial: string;
  fieldRef: (node: HTMLInputElement | null) => void;
  /** The name to save, or null to keep the current one. Called once. */
  onDone: (name: string | null) => void;
}) {
  const [value, setValue] = useState(initial);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const doneRef = useRef(false);
  const finish = (name: string | null) => {
    if (doneRef.current) return;
    doneRef.current = true;
    onDone(name);
  };
  useLayoutEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <input
      className="mobile-nav-project-rename"
      ref={(node) => { inputRef.current = node; fieldRef(node); }}
      value={value}
      aria-label={tr("common.rename")}
      onChange={(event) => setValue(event.target.value)}
      onBlur={() => finish(value)}
      onKeyDown={(event) => {
        if (isImeComposing(event)) return;
        if (event.key === "Enter") finish(value);
        if (event.key === "Escape") finish(null);
      }}
    />
  );
}

/** How long after launch, and then how long at most for an idle moment, the
 *  closed drawer waits before it is built parked (see `parked` below). */
const NAVIGATOR_PREWARM_DELAY_MS = 2500;
const NAVIGATOR_PREWARM_IDLE_MS = 10_000;

export default function MobileNavigator() {
  const guardrails = useGuardrails();
  const accountLimits = useAccountLimits();
  const drawerOpen = useStore((state) => state.sidebarOpen);
  const [drawerMounted, setDrawerMounted] = useState(drawerOpen);
  // How the drawer leaves: back off its own edge, or held in place and covered
  // by Settings arriving from the same side (settingsPresentation.ts).
  const [drawerExit, setDrawerExit] = useState<"leave" | "covered">("leave");
  // Mounted, inert and off-screen while a swipe from Chat pulls it in.
  const peeking = useSwipePeek("navigator");
  // After its first showing the drawer is never torn down: closed, it stays
  // mounted, parked off-screen with its content skipped by the browser
  // (`is-parked`, content-visibility: hidden), so the next opening only
  // slides in what is already built and styled. Building it fresh restyled
  // the whole list on every opening: seconds on an old Android phone.
  const parked = !drawerOpen && !drawerMounted && !peeking;
  const shownOnceRef = useRef(drawerOpen);
  // The first opening is warm too: a few seconds after launch, once the
  // browser is idle, the drawer is built parked, in an interruptible render.
  const [prewarmed, setPrewarmed] = useState(false);
  useEffect(() => {
    if (shownOnceRef.current) return;
    let idle = 0;
    const build = () => startTransition(() => setPrewarmed(true));
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") idle = window.requestIdleCallback(build, { timeout: NAVIGATOR_PREWARM_IDLE_MS });
      else build();
    }, NAVIGATOR_PREWARM_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      if (idle) window.cancelIdleCallback(idle);
    };
  }, []);
  if (drawerOpen || peeking || prewarmed) shownOnceRef.current = true;
  // While parked the drawer renders the tree it parked with: nothing in it
  // changes on screen, and React skips the whole subtree.
  const parkedTreeRef = useRef<ReactNode>(null);
  const swipeZone = swipeZoneInHost(useUiSettings().swipeNavigation);
  const swipeZoneRef = useRef(swipeZone);
  swipeZoneRef.current = swipeZone;
  const registry = useStore((state) => state.projectRegistry);
  const workspaceId = useStore((state) => state.activeProjectId);
  // On screen, a private room is its project; only its chats differ.
  const activeRoom = registry.projects.find((candidate) => candidate.id === workspaceId && candidate.parentProjectId !== undefined);
  // A chat with people belongs to no project: the list stays where the person was.
  const activeProjectId = activeRoom?.parentProjectId ?? homeProjectFor(registry.projects, workspaceId);
  useEffect(watchTeam, []);
  useRoomChatsListed();
  const storeSessionId = useStore((state) => state.activeSessionId);
  // While a package page (an agent) owns the canvas, no chat row is current.
  const pageOpen = useStore((state) => state.activePage !== null);
  const activeSessionId = pageOpen ? null : storeSessionId;
  const sessions = useLaneSessions(useStore((state) => state.sessions));
  // A purpose lane (Playground, Monitoring…) lists only its own chats. Opening
  // one of its chats switches the phone into that lane, and the header's lane
  // switch is hidden on a phone, so the navigator must name the lane and lead
  // back to ordinary chats; otherwise every project expands to nothing.
  const workbenchNavigation = useWorkbenchNavigation();
  const laneProfile = workbenchNavigation.profiles.find((profile) =>
    profile.id === workbenchNavigation.activeProfileId && profile.sessionPurpose);
  const relativeTime = useStore((state) => state.settings.relativeTime);
  const defaultVisibleSessionCount = useStore((state) => state.settings.defaultVisibleSessionCount);
  const projects = rootProjects(registry.projects) as typeof registry.projects;
  // Only the personal project: its chats list open, with no project row.
  const soloPersonal = registry.status === "ready" ? soloPersonalProject(projects) : null;
  const [query, setQuery] = useState("");
  const [searchMode, setSearchMode] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const endSelection = () => {
    setSelectedIds(new Set());
    setSelectMode(false);
  };
  // Escape (and Android Back, through the escape stack) ends the selection first.
  useEscape(selectMode, endSelection);
  const rowSelection = useMemo(() => ({
    active: selectMode,
    ids: selectedIds,
    toggle: (id: string) => setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    }),
  }), [selectMode, selectedIds]);
  const [attentionOnly, setAttentionOnly] = useState(false);
  const [dateFilter, setDateFilter] = useState<SessionDateFilter>(EMPTY_SESSION_DATE_FILTER);
  const from = dateFilter.mode === "date" ? dateFilter.date : dateFilter.from;
  const to = dateFilter.mode === "date" ? dateFilter.date : dateFilter.to;
  const pages = useSessionSummaryPages({ query, attentionOnly, archived: false,
    ...(from ? { fromTime: new Date(`${from}T00:00:00`).getTime() } : {}),
    ...(to ? { toTime: new Date(`${to}T23:59:59.999`).getTime() } : {}),
  }, drawerOpen || peeking);
  const sort = useProjectSortMode();
  const setSort = (mode: ProjectSortMode) => setProjectSortMode(mode);
  const projectOrder = useProjectOrder();
  const grouping = useSessionGrouping();
  const sessionSort = useSessionSortMode();
  const containerDefinition = useSessionContainers();
  const containerOpen = useContainerOpen();
  const plainGrouping = BUILTIN_GROUPINGS.find((candidate) => candidate.id === "none") ?? grouping;
  const arrangementEntries = useSessionArrangementEntries();
  // Package sections (agents) the list options can hide. The phone has no
  // action rows, so nothing moves under one.
  const navSections = useNavigatorSections();
  const disabledPeopleEntry = useShowDisabledPeopleEntry();
  const hiddenSections = excludedSections(navSections.sections, navSections.state, []);
  // Shared with the desktop tree and other Spaces' groups (expandedProjects.ts).
  const [expandedProjects, setExpandedProjects] = useExpandedProjects(activeProjectId);
  const [showAllProjects, setShowAllProjects] = useState<ReadonlySet<string>>(loadShowAll);
  // The project whose ⋯ menu is open: controlled, so a package's create entry
  // (`sidebar.project.create`, placement "menu") can close it without the
  // menu handing focus back to ⋯ over the field the entry just opened.
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null);
  const [expandedSubagents, setExpandedSubagents] = useState<ReadonlySet<string>>(new Set());
  const [renamingProjectId, setRenamingProjectId] = useState<string | null>(null);
  const [appearanceProjectId, setAppearanceProjectId] = useState<string | null>(null);
  const [conversationProjectId, setConversationProjectId] = useState<string | null>(null);
  const [sharedChatProjectId, setSharedChatProjectId] = useState<string | null>(null);
  // The project-name field while one is open. A project menu closing hands
  // focus back here instead of to its ⋮, which would blur the field it just
  // opened and save the unchanged name at once.
  const projectRenameRef = useRef<HTMLElement | null>(null);
  const [now, setNow] = useState(Date.now());
  const navRef = useRef<HTMLElement>(null);
  const navScrollRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const searchToggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (drawerOpen) {
      // Reopened before a swiped-away drawer unmounted: it is no longer parked.
      const nav = navRef.current;
      if (nav?.getAttribute("data-swipe-handoff") === "close") nav.removeAttribute("data-swipe-handoff");
      setDrawerMounted(true);
      setDrawerExit("leave");
      return;
    }
    if (!drawerMounted) return;
    // Covered by Settings, the drawer stays until Settings has fully arrived.
    return scheduleSurfaceExit(() => setDrawerMounted(false), drawerExit === "covered" ? "--motion-stack" : "--motion-surface");
  }, [drawerMounted, drawerOpen, drawerExit]);

  // Swipe toward the inline start to close: the drawer follows the finger and
  // a release either hands its position to the exit or springs it back.
  const closeSwipeOn = drawerOpen && swipeZone !== null;
  useEffect(() => {
    if (!closeSwipeOn) return;
    return attachSwipeSurface({
      surface: () => navRef.current,
      direction: "toward-start",
      zone: () => swipeZoneRef.current ?? "edge",
      enabled: () => swipeZoneRef.current !== null
        && getState().sidebarOpen
        && navRef.current?.dataset.arrangeDragging !== "true"
        // A finger holding a stack scrubs All projects instead.
        && !allProjectsOpenRef.current,
      motion: "--motion-surface",
      begin: ({ rtl }) => {
        const nav = navRef.current;
        if (!nav) return null;
        nav.setAttribute("data-swiping", "true");
        const at = (travel: number): string => `translate3d(${-travel * (rtl ? -1 : 1)}px, 0, 0)`;
        const clear = (): void => {
          nav.removeAttribute("data-swiping");
          nav.style.removeProperty("transform");
        };
        return {
          paint(travel) {
            nav.style.transform = at(travel);
          },
          // The release runs on the compositor from the finger's own speed;
          // closing the drawer for real follows under it (swipeSurface.ts).
          settle(settle) {
            return animateSettle(nav, settle, (travel) => ({ transform: at(travel) }));
          },
          cancel() {
            clear();
            // Sprang home: keep the entrance animation from replaying.
            nav.setAttribute("data-swipe-handoff", "rest");
          },
          commit() {
            // Already off-screen (or, with motion off, simply gone): the
            // closing state parks it there instead of playing its exit.
            nav.setAttribute("data-swipe-handoff", "close");
            flushSync(() => setSidebarOpen(false));
            clear();
          },
        };
      },
    });
  }, [closeSwipeOn]);

  useModalSurface({
    enabled: true,
    // Keep focus/background scroll ownership through the visual exit; the
    // canonical store is already closed and pointer input is disabled.
    // A peek is not open: it stays inert until the swipe commits.
    open: drawerOpen || drawerMounted,
    onClose: () => setSidebarOpen(false),
    containerRef: navRef,
    // Parked, the drawer keeps itself out of reach without `inert` (see the
    // focus guard below): removing inert restyled every row on each opening.
    inertWhenClosed: false,
    // The drawer itself takes focus: it must open silently, without raising
    // the keyboard through an autofocused search input (same contract as
    // Sheet's data-sheet-focus).
    initialFocus: "[data-drawer-focus]",
  });

  // Remembered across drawer remounts, reloads and, in the mobile app, launches.

  useEffect(() => {
    writeNavigatorState(SHOW_ALL_PROJECTS_KEY, JSON.stringify([...showAllProjects]));
  }, [showAllProjects]);

  useEffect(() => {
    if (!drawerOpen || !activeProjectId) return;
    void ensureSessionsListed(workspaceId ?? activeProjectId);
  }, [drawerOpen, activeProjectId, workspaceId]);

  const hasWorking = sessions.some((session) => session.status === "working");
  useEffect(() => {
    if (!drawerOpen || !hasWorking) return;
    // Running rows tick their own clock (`WorkingClock`). `now` is left for
    // what changes by the day: the date headings of the list.
    const timer = window.setInterval(() => setNow(Date.now()), NAVIGATOR_CLOCK_MS);
    return () => window.clearInterval(timer);
  }, [drawerOpen, hasWorking]);

  useEffect(() => {
    if (drawerOpen) setNow(Date.now());
    else {
      setQuery("");
      setSearchMode(false);
    }
  }, [drawerOpen]);

  // Keep the selected delegated session reachable in the collapsed tree. This
  // mirrors the isolated-section behavior: navigation should not activate a
  // child that is hidden behind each of its ancestor disclosures.
  useEffect(() => {
    if (!activeSessionId) return;
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const ancestors = new Set<string>();
    const seen = new Set<string>();
    let parentId = byId.get(activeSessionId)?.forkOf ? undefined : byId.get(activeSessionId)?.parentId;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      ancestors.add(parentId);
      const next = byId.get(parentId);
      parentId = next?.forkOf ? undefined : next?.parentId;
    }
    if (ancestors.size === 0) return;
    setExpandedSubagents((current) => {
      const next = new Set(current);
      let changed = false;
      for (const ancestor of ancestors) {
        if (next.has(ancestor)) continue;
        next.add(ancestor);
        changed = true;
      }
      return changed ? next : current;
    });
  }, [activeSessionId, sessions]);

  // The chat on screen belongs to the project it was created in. Each time the
  // navigator comes up (tap or swipe peek), and when the chat changes while it
  // is up, that project unfolds and is scrolled into view, so the chat is found
  // where it lives. A fold or scroll the user makes afterwards stands.
  const shown = drawerOpen || peeking;
  // A chat in Only me lives under its project: a room has no row of its own to unfold.
  const currentProjectId = rootProjectId(registry.projects, (activeSessionId
    ? sessions.find((session) => session.id === activeSessionId)?.projectId
    : undefined) ?? activeProjectId);
  const revealRef = useRef<{ projectId: string; sessionId: string | null; until: number } | null>(null);
  useEffect(() => {
    if (!shown || !currentProjectId) {
      revealRef.current = null;
      return;
    }
    setExpandedProjects((current) => current.has(currentProjectId) ? current : new Set(current).add(currentProjectId));
    // Rows arrive with the session lists; keep placing the project while they
    // do, but only briefly, so late loads never yank a list being read.
    revealRef.current = { projectId: currentProjectId, sessionId: activeSessionId, until: Date.now() + REVEAL_WINDOW_MS };
  }, [shown, currentProjectId, activeSessionId]);
  useLayoutEffect(() => {
    const reveal = revealRef.current;
    const scroller = navScrollRef.current;
    if (!reveal || !scroller) return;
    if (Date.now() > reveal.until) {
      revealRef.current = null;
      return;
    }
    const section = [...scroller.querySelectorAll<HTMLElement>("[data-project-id]")]
      .find((element) => element.dataset.projectId === reveal.projectId);
    if (!section) return;
    const row = reveal.sessionId
      ? section.querySelector<HTMLElement>(".mobile-nav-session-row.is-active")
      : null;
    revealProjectInList(scroller, section, row, pinsRef.current);
  });
  // The user's own touch, wheel or key in the list ends the placement.
  const endReveal = () => { revealRef.current = null; };

  const projectSessions = useMemo(() => {
    const result = new Map<string, SessionProjection[]>();
    for (const session of sessions) {
      if (session.status === "archived") continue;
      const list = result.get(session.projectId) ?? [];
      list.push(session);
      result.set(session.projectId, list);
    }
    for (const list of result.values()) list.sort(compareSessionNavigation);
    return result;
  }, [sessions]);
  // An open project with no rows asks for them once, as the tree's list does
  // when it mounts: after a launch or on entering another Space, an open
  // project shows its chats rather than "No sessions".
  const askedLists = useRef<{ projects: readonly unknown[]; ids: Set<string> }>({ projects, ids: new Set() });
  useEffect(() => {
    if (!drawerOpen) return;
    if (askedLists.current.projects !== projects) askedLists.current = { projects, ids: new Set() };
    const asked = askedLists.current.ids;
    for (const project of projects) {
      if (!expandedProjects.has(project.id) || projectSessions.has(project.id) || asked.has(project.id)) continue;
      asked.add(project.id);
      void ensureSessionsListed(project.id);
    }
  }, [drawerOpen, expandedProjects, projectSessions, projects]);
  const sessionsById = useMemo(() => new Map(sessions.map((session) => [session.id, session])), [sessions]);
  // Each multi-repository project's chosen repository chip (repositoryFilter.ts).
  const repositoryFilters = useRepositoryFilters(projects);
  // Delegated children ride inside their parent; a child whose parent has not
  // loaded yet is withheld while that parent is read.
  const delegatedChildren = useMemo(
    () => sessions.filter((session) => session.status !== "archived" && !!session.parentId),
    [sessions],
  );
  const parentPending = useSessionParentPending(delegatedChildren);

  // Every project in the chosen sort. The list on screen is a filtered view of
  // it, and a move saves it whole, so projects a filter hides keep their slots.
  //
  // This keeps its own "recent" rule on purpose: the phone puts projects that
  // need attention first, which permanent tests guard (mobileNavigator,
  // projectArrange). Manual and name order are the sidebar's, so a drag lands
  // in the same list the sidebar saves; "frequent" is the new-chat ranking.
  const spaceId = useSpaces().activeSpaceId ?? "";
  // Ties keep the order the person last saw this Space in (spaceZones.ts).
  const rememberedProjects = useRememberedSpaceOrder(projects);
  const frequentProjects = useRecentlyActiveProjects(rememberedProjects, sort === "frequent", spaceId);
  // The Space's recent chats stand in for the ones not loaded, so a project
  // does not jump when its chats load (projectRecency.ts).
  const recentActivity = useSpaceActivity(spaceId, sort === "recent");
  const sortedProjects = useMemo(() => {
    const projects = rememberedProjects;
    if (sort === "manual") return applyManualProjectOrder(projects, projectOrder);
    if (sort === "frequent") return frequentProjects;
    if (sort === "name") return [...projects].sort((a, b) => (a.name || a.path).localeCompare(b.name || b.path));
    const unloaded = activityByProject(recentActivity, sessionsById);
    return orderProjectsByAttention(projects, (projectId) => [
      ...(projectSessions.get(projectId) ?? []),
      ...(unloaded.get(projectId) ?? []),
    ].filter((session) => sessionMatchesDateFilter(session, dateFilter)));
  }, [dateFilter, frequentProjects, projectOrder, projectSessions, recentActivity, rememberedProjects, sessionsById, sort]);
  // The open Space's group follows the same "In the navigator" choice and
  // keeps the same order as it does while another Space is open.
  const orderedProjects = useOpenSpaceProjects(sortedProjects, activeProjectId ?? null);

  const searchTermList = useMemo(() => searchTerms(query), [query]);
  // The same query asks the one chat search for chats that match only in
  // their messages; the list shows them under the matching chats, each with
  // its excerpts, the way the full search does.
  const chatHits = useChatSearchHits(query);
  const searchingMessages = searchMode && (chatHits.pending || messageOnlyHits(chatHits.results).length > 0);
  const openFoundChat: OpenChatSearchHit = (sessionId, seq) => {
    setSidebarOpen(false);
    void openSearchHit(sessionId, seq).catch((error) => {
      setUiError(friendlyError(tr("common.error"), error));
    });
  };
  const visibleProjects = useMemo(() => {
    return orderedProjects.filter((project) => {
      const room = privateRoomOf(registry.projects, project.id);
      const list = [...projectSessions.get(project.id) ?? [], ...(room ? projectSessions.get(room.id) ?? [] : [])];
      const dated = list.filter((session) => sessionMatchesDateFilter(session, dateFilter));
      if (sessionDateFilterActive(dateFilter) && dated.length === 0) return false;
      const hasAttention = dated.some((session) => statusPriority(session) <= 1 || (session.attention?.unread ?? 0) > 0);
      if (attentionOnly && !hasAttention) return false;
      if (!searchTermList.length) return true;
      if (projectMatchesSearch(project, searchTermList)) return true;
      return dated.some((session) => sessionMatchesSearch(session, searchTermList));
    });
  }, [attentionOnly, dateFilter, orderedProjects, projectSessions, searchTermList, registry.projects]);

  // Projects move by direct manipulation (workspaceArrange.ts, the engine the
  // Workspace editor uses): a still press lifts a project's row, the copy
  // follows the finger while the other projects glide aside, the list scrolls
  // near its edges, and the order is saved once, on landing. Any sort allows
  // it: moving a project is choosing the custom order, so a move made under
  // "Recent activity" or "Project name" keeps that order and switches to it.
  const reorderable = !searchMode && query.trim() === "";
  const saveProjectMove = (shown: readonly string[]) => {
    const custom = sort === "manual";
    arrangeProjectOrder(permuteManualProjects(orderedProjects.map((project) => project.id), shown));
    if (!custom) setProjectSortMode("manual");
    announce(tr(custom ? "sidebar.projectsReordered" : "sidebar.projectsReorderedCustom"));
  };
  const arrangeItems = useMemo<ArrangeItem[]>(
    () => visibleProjects.map((project) => ({ id: project.id, shape: "row" })),
    [visibleProjects],
  );
  const arrange = useArrange({
    items: arrangeItems,
    enabled: reorderable && drawerOpen,
    touchLiftMs: ARRANGE_LIST_LIFT_MS,
    scroller: () => navScrollRef.current,
    ghostHost: () => navRef.current,
    // Only the row is lifted; the held project folds its chats while it is up.
    ghostSource: (item) => item.querySelector<HTMLElement>(":scope > .mobile-nav-project-head"),
    onCommit: (next) => saveProjectMove(next),
  });
  const scrollRef = useCallback((element: HTMLDivElement | null) => {
    navScrollRef.current = element;
    setPinScroller(element);
    arrange.engine.listRef(element);
  }, [arrange.engine]);
  const shownProjects = useMemo(() => {
    if (!arrange.draggingId) return visibleProjects;
    const byId = new Map(visibleProjects.map((project) => [project.id, project]));
    return arrange.order.flatMap((id) => byId.get(id) ?? []);
  }, [arrange.draggingId, arrange.order, visibleProjects]);
  // Pinned projects ("both edges", navigatorPins.ts): the passed projects
  // stack under the toolbar, the ones ahead wait on the bottom edge. Off while
  // a search lists everything open, while a project is being moved, and for
  // the lone personal project, which has no header to pin.
  const pinMax = usePinnedProjects();
  const pinsEnabled = pinMax > 0 && !searchMode && !arrange.draggingId && soloPersonal === null && registry.status === "ready";
  const [pinLayer, setPinLayer] = useState<HTMLDivElement | null>(null);
  const [pinShield, setPinShield] = useState<HTMLDivElement | null>(null);
  const [pinScroller, setPinScroller] = useState<HTMLDivElement | null>(null);
  const pinsRef = useRef<NavigatorPins | null>(null);
  const jumpToProjectRef = useRef<(projectId: string) => void>(() => {});
  useEffect(() => {
    if (!pinsEnabled || !pinScroller || !pinLayer || !pinShield) return;
    // Parked (off-screen, still laid out) the pins measure and dock too, so a
    // prewarmed drawer opens with its headers already on their lines.
    const pins = attachNavigatorPins(pinScroller, pinLayer, pinShield, { max: pinMax });
    pinsRef.current = pins;
    return () => {
      pins.detach();
      if (pinsRef.current === pins) pinsRef.current = null;
    };
  }, [pinsEnabled, pinScroller, pinLayer, pinShield, pinMax]);
  // Parked, the drawer is off-screen, transparent, aria-hidden and has no
  // dialog role, so taps, assistive technology and the open-surface checks
  // (shellSwipe.ts transientSurfaceOpen and friends) pass it by. Keyboard
  // focus is the one way in: it is sent back where it came from.
  useEffect(() => {
    const nav = navRef.current;
    if (!parked || !nav) return;
    const guard = (event: FocusEvent) => {
      const from = event.relatedTarget instanceof HTMLElement && !nav.contains(event.relatedTarget) ? event.relatedTarget : null;
      if (from) from.focus({ preventScroll: true });
      else (event.target as HTMLElement | null)?.blur();
    };
    nav.addEventListener("focusin", guard);
    return () => nav.removeEventListener("focusin", guard);
  }, [parked]);
  // Back from parked, the pins measure the list as it is now.
  useLayoutEffect(() => {
    if (!parked) pinsRef.current?.refresh();
  }, [parked]);

  // All projects (NavigatorAllProjects.tsx), from a stack: a tap on its "+k",
  // or a hold on it, whose finger then scrubs the rows.
  const [allProjects, setAllProjects] = useState<{ request: AllProjectsRequest; frame: AllProjectsFrame; here: string | null } | null>(null);
  const allProjectsOpenRef = useRef(false);
  allProjectsOpenRef.current = allProjects !== null;
  const stackHoldRef = useRef<{ pointerId: number; x: number; y: number; timer: number; engaged: boolean; edge: PinEdge } | null>(null);
  // A finger sliding over the bottom stack turns it into a wheel of the
  // projects (navigatorPins.ts); lifted on another one, the list goes there.
  const stackSlideRef = useRef<{ pointerId: number; focus: string | null } | null>(null);
  // The click that ends a hold, a slide (or a "+k" tap) is not a tap on a card.
  const swallowStackClickRef = useRef(false);
  const openAllProjects = (edge: PinEdge, pointerId: number | null) => {
    const scroller = navScrollRef.current;
    if (!scroller) return;
    const style = getComputedStyle(scroller);
    setAllProjects({
      request: { edge, pointerId },
      frame: {
        top: scroller.offsetTop,
        left: scroller.offsetLeft,
        width: scroller.clientWidth,
        height: scroller.clientHeight,
        padTop: Number.parseFloat(style.paddingTop) || 0,
        padBottom: Number.parseFloat(style.paddingBottom) || 0,
      },
      here: pinsRef.current?.inView() ?? null,
    });
  };
  const cancelStackHold = () => {
    const hold = stackHoldRef.current;
    if (hold) window.clearTimeout(hold.timer);
    stackHoldRef.current = null;
  };
  /** Ends a slide: `commit` sends the list to the project the finger left in
   *  focus, if it is another one than where it started. */
  const endStackSlide = (commit: boolean) => {
    const slide = stackSlideRef.current;
    if (!slide) return;
    stackSlideRef.current = null;
    const target = pinsRef.current?.slideEnd(commit) ?? null;
    if (target) jumpToProjectRef.current(target);
  };
  useEffect(() => {
    if (!pinsEnabled || !drawerOpen) {
      cancelStackHold();
      endStackSlide(false);
      setAllProjects(null);
    }
  }, [pinsEnabled, drawerOpen]);
  // Once a hold has opened the panel, or a slide has begun, the finger's
  // moves are theirs: the list under the stack must not scroll. Registered up
  // front, as iOS only lets a listener that existed at touchstart cancel a move.
  useEffect(() => {
    if (!pinShield) return;
    const keep = (event: TouchEvent) => {
      if ((stackHoldRef.current?.engaged || stackSlideRef.current) && event.cancelable) event.preventDefault();
    };
    pinShield.addEventListener("touchmove", keep, { passive: false });
    return () => pinShield.removeEventListener("touchmove", keep);
  }, [pinShield]);

  const moveProjectBy = (id: string, delta: -1 | 1) => {
    const shown = visibleProjects.map((project) => project.id);
    const index = shown.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= shown.length) return;
    [shown[index], shown[target]] = [shown[target]!, shown[index]!];
    arrange.engine.animateNextLayout();
    saveProjectMove(shown);
  };

  // The field grows out of the search tool. Its input takes focus inside the
  // tap itself (flushSync lifts the field's inert first): iOS raises the
  // keyboard only for focus a gesture asked for.
  const openSearch = () => {
    flushSync(() => setSearchMode(true));
    searchRef.current?.focus({ preventScroll: true });
  };
  // Closing hands focus back to the tool the field came from. Escape and
  // Android Back close the field before the drawer. A tap on Back hands it
  // back quietly: focus leaving a text field reads as keyboard focus, so the
  // tool would otherwise light its ring after every touch close.
  const closeSearch = (quiet = false) => {
    flushSync(() => {
      setSearchMode(false);
      setQuery("");
    });
    searchToggleRef.current?.focus({ preventScroll: true, focusVisible: !quiet } as FocusOptions);
  };
  useEscape(searchMode, () => closeSearch());

  if (parked && !shownOnceRef.current) return null;
  const dialogs = (
    <>
      {appearanceProjectId && (() => {
        const target = projects.find((project) => project.id === appearanceProjectId);
        return target ? <ProjectAppearanceDialog project={target} onClose={() => setAppearanceProjectId(null)} /> : null;
      })()}
      {conversationProjectId && (
        <ConversationCreateDialog
          open
          projectId={conversationProjectId}
          onClose={() => setConversationProjectId(null)}
        />
      )}
      {sharedChatProjectId && (
        <SharedChatDialog
          open
          projectId={sharedChatProjectId}
          onClose={() => setSharedChatProjectId(null)}
        />
      )}
    </>
  );
  if (parked && parkedTreeRef.current) return <>{parkedTreeRef.current}{dialogs}</>;

  const toggleProject = (projectId: string) => {
    setExpandedProjects((current) => {
      const next = new Set(current);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
    void refreshSessions(projectId);
  };
  // `sidebar.project.create`'s openList: the row a package adds at the top of
  // the project's list must be in view.
  const openProjectList = (projectId: string) => {
    setExpandedProjects((current) => (current.has(projectId) ? current : new Set(current).add(projectId)));
    void refreshSessions(projectId);
  };

  // Each project's status pills, as its header shows them, for All projects
  // (filled while the sections render below).
  const allProjectPills = new Map<string, ReactNode>();

  // A card sends the list to its project, opened, its header pinned
  // in full with its chats right under it.
  jumpToProjectRef.current = (projectId: string) => {
    const scroller = navScrollRef.current;
    const pins = pinsRef.current;
    const section = scroller
      ? [...scroller.querySelectorAll<HTMLElement>(":scope > [data-project-id]")].find((element) => element.dataset.projectId === projectId)
      : undefined;
    if (!scroller || !pins || !section) return;
    endReveal();
    const top = pins.targetFor(section);
    if (!expandedProjects.has(projectId)) flushSync(() => toggleProject(projectId));
    scroller.scrollTo({ top, behavior: motionIsReduced() ? "auto" : "smooth" });
  };

  const refreshProject = (projectId: string) => {
    void refreshSessions(projectId).catch((error) => setUiError(friendlyError(tr("common.error"), error)));
  };

  const toggleSubagents = (sessionId: string) => {
    setExpandedSubagents((current) => {
      const next = new Set(current);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });
  };

  const saveProjectName = async (projectId: string, name: string | null) => {
    const next = name?.trim() ?? "";
    const current = projects.find((project) => project.id === projectId);
    setRenamingProjectId(null);
    if (!current || !next || next === current.name) return;
    try {
      await renameProject(projectId, next);
    } catch (error) {
      setUiError(friendlyError(tr("common.error"), error));
    }
  };

  const filterEntries: MenuEntry[] = [
    { heading: tr("sidebar.sortProjects") },
    {
      id: "recent",
      label: tr("sidebar.recentActivity"),
      kind: "radio",
      checked: sort === "recent",
      onSelect: () => setSort("recent"),
    },
    {
      id: "frequent",
      label: tr("sidebar.frequentlyUsed"),
      kind: "radio",
      checked: sort === "frequent",
      onSelect: () => setSort("frequent"),
    },
    {
      id: "name",
      label: tr("sidebar.projectName"),
      kind: "radio",
      checked: sort === "name",
      onSelect: () => setSort("name"),
    },
    {
      id: "manual",
      label: tr("sidebar.manualOrder"),
      kind: "radio",
      checked: sort === "manual",
      onSelect: () => setSort("manual"),
    },
    "separator",
    // How many projects stay pinned on each edge while the list scrolls.
    { heading: tr("sidebar.pinnedProjects") },
    ...PINNED_PROJECTS_CHOICES.map((count): MenuEntry => ({
      id: `pinned-projects:${count}`,
      label: count === 0 ? tr("sidebar.pinnedProjectsOff") : String(count),
      kind: "radio",
      checked: pinMax === count,
      onSelect: () => setPinnedProjects(count),
    })),
    "separator",
    { heading: tr("sidebarprefs.sessions") },
    {
      id: "attention",
      label: tr("sidebar.needsAttention"),
      kind: "checkbox",
      checked: attentionOnly,
      onSelect: () => setAttentionOnly((value) => !value),
    },
    ...arrangementEntries,
    ...(navSections.sections.length === 0 && !disabledPeopleEntry ? [] : [
      "separator" as const,
      { heading: tr("sidebar.showInList") },
      ...navigatorSectionEntries(navSections.sections, navSections.state),
      ...(disabledPeopleEntry ? [{
        id: "team-disabled",
        label: tr("team.showDisabled"),
        kind: "checkbox" as const,
        checked: disabledPeopleEntry.checked,
        onSelect: disabledPeopleEntry.toggle,
      }] : []),
    ]),
  ];

  // Sort and filters live in the search field; a choice away from the default
  // also marks the search tool, so it shows while the field is closed.
  const listFiltered = attentionOnly || sort !== "recent" || sessionDateFilterActive(dateFilter);

  // Remote paging continues the session lists the user has opened. With every
  // project collapsed there is no list to continue, so a footer link would read
  // as loading more projects; hide it until a session list is on screen.
  const showRemotePages = searchMode
    || visibleProjects.some((project) => expandedProjects.has(project.id));

  const drawerState = drawerOpen ? "open" : peeking ? "peek" : parked ? "parked" : "closing";
  const drawerClass = drawerState === "open" ? "" : drawerState === "peek" ? " is-peeking" : ` is-${drawerState}`;
  const drawer = (
    <>
      <div className={`mobile-nav-backdrop${drawerClass}`} aria-hidden="true" />
      <nav
        ref={navRef}
        id="polyth-session-drawer"
        className={`mobile-navigator${drawerClass}`}
        data-drawer-state={drawerState}
        data-drawer-exit={drawerState === "closing" && drawerExit === "covered" ? "covered" : undefined}
        // A peek is a picture following the finger until the swipe opens it.
        inert={peeking}
        aria-hidden={peeking || parked || undefined}
        role={parked ? undefined : "dialog"}
        aria-modal={parked ? undefined : "true"}
        aria-label={tr("sidebar.projectsAndSessions")}
        tabIndex={-1}
        data-drawer-focus=""
      >
        <h2 className="sr-only">{tr("sidebar.projectsAndSessions")}</h2>
        {/* One bar, two faces in the same place: the title and its tools, or
            the search field that grows out of the search tool. The face not
            in use is inert, so neither focus nor a tap can reach it. */}
        <div className={`mobile-nav-toolbar${searchMode ? " is-searching" : ""}`}>
          <div className="mobile-nav-toolbar-row" inert={searchMode}>
            <NavigatorPlace />
            <div className="mobile-nav-tools">
              <button
                ref={searchToggleRef}
                type="button"
                className="mobile-nav-tool mobile-nav-search-toggle"
                aria-label={tr("sidebar.searchProjectsWorktreesAndSessions")}
                aria-expanded={searchMode}
                aria-controls="mobile-nav-search"
                onClick={openSearch}
              >
                <Icon.search />
                {listFiltered && <span className="mobile-nav-filter-dot" />}
              </button>
              <button
                type="button"
                className={`mobile-nav-tool mobile-nav-select-toggle${selectMode ? " is-active" : ""}`}
                aria-label={selectMode ? tr("sidebar.cancelSessionSelection") : tr("sidebar.selectSessions")}
                aria-pressed={selectMode}
                onClick={() => (selectMode ? endSelection() : setSelectMode(true))}
              >
                <UiIcon icon={SelectIcon} size="lg" />
              </button>
              <button
                type="button"
                className="mobile-nav-tool"
                aria-label={tr("common.settings")}
                onClick={() => {
                  // Settings takes the drawer's place: in from the same side,
                  // and closed by the same swipe toward it.
                  presentSettingsFrom("start");
                  setDrawerExit("covered");
                  setSidebarOpen(false);
                  setOverlay("settings");
                }}
              >
                <Icon.gear />
              </button>
              <button
                type="button"
                className="mobile-nav-tool"
                aria-label={tr("sidebar.closeProjectsAndSessions")}
                onClick={() => setSidebarOpen(false)}
              >
                <Icon.close />
              </button>
            </div>
          </div>
          <div className="mobile-nav-search-bar" id="mobile-nav-search" inert={!searchMode}>
            <button
              type="button"
              className="mobile-nav-tool mobile-nav-search-back"
              aria-label={tr("common.back")}
              onClick={(event) => closeSearch(event.detail > 0)}
            >
              <Icon.back />
            </button>
            <div className="mobile-nav-search">
              <Icon.search />
              <input
                ref={searchRef}
                type="search"
                value={query}
                placeholder={tr("sidebar.searchSessions")}
                aria-label={tr("sidebar.searchProjectsWorktreesAndSessions")}
                onFocus={() => setSearchMode(true)}
                onChange={(event) => setQuery(event.target.value)}
              />
              {query && (
                <button
                  type="button"
                  className="mobile-nav-search-clear"
                  aria-label={tr("sidebar.clearSearch")}
                  onClick={() => { setQuery(""); searchRef.current?.focus(); }}
                >
                  <Icon.close />
                </button>
              )}
              <Menu
                label={tr("sidebar.listOptions")}
                title={tr("sidebar.listOptions")}
                align="end"
                entries={filterEntries}
                className="session-filter-menu"
                footer={<SessionDateFilterControls value={dateFilter} onChange={setDateFilter} />}
              >
                {(trigger) => (
                  <button
                    type="button"
                    className={`mobile-nav-filter${listFiltered ? " is-active" : ""}`}
                    aria-label={tr("sidebar.listOptions")}
                    {...trigger}
                  >
                    <Icon.sliders />
                    {listFiltered && <span className="mobile-nav-filter-dot" />}
                  </button>
                )}
              </Menu>
            </div>
          </div>
        </div>

        {laneProfile && (
          <div className="mobile-nav-lanes" role="group" aria-label={tr("header.workspaceView")}>
            <button type="button" className="mobile-nav-lane ui-ellipsis" aria-pressed={false} onClick={() => switchWorkbenchNavigation("chat")}>
              {tr("header.chat")}
            </button>
            <button type="button" className="mobile-nav-lane ui-ellipsis is-active" aria-pressed={true}>
              {laneProfile.label}
            </button>
          </div>
        )}

        {selectMode && <SessionSelectionBar selectedIds={selectedIds} onDone={endSelection} />}

        <RowSelection.Provider value={rowSelection}>
        <div
          ref={scrollRef}
          className="mobile-nav-scroll"
          // Pinned projects make the headers sticky (navigatorPins.ts). Part
          // of the list's first render, so it costs no second style pass.
          data-pins={pinsEnabled ? "" : undefined}
          data-arranging={arrange.draggingId ? "" : undefined}
          onPointerDownCapture={endReveal}
          onTouchStartCapture={endReveal}
          onWheelCapture={endReveal}
          onKeyDownCapture={endReveal}
        >
          {pinsEnabled && (
            // Over the pinned stacks a touch never presses a chat hidden under
            // a card; a tap opens the card's project. On the top stack a drag
            // scrolls the list; on the bottom one it slides through the
            // projects, and the list goes to the one the finger lifts on.
            <div className="mobile-nav-pin-shield" aria-hidden="true">
              <div
                ref={setPinShield}
                className="mobile-nav-pin-shield-hits"
                onPointerDown={(event) => {
                  cancelStackHold();
                  endStackSlide(false);
                  swallowStackClickRef.current = false;
                  if (event.pointerType === "mouse" && event.button !== 0) return;
                  const edge = pinsRef.current?.edgeAt(event.clientY);
                  if (!edge) return;
                  const hold = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, timer: 0, engaged: false, edge };
                  hold.timer = window.setTimeout(() => {
                    hold.engaged = true;
                    swallowStackClickRef.current = true;
                    tapFeedback();
                    openAllProjects(edge, hold.pointerId);
                  }, STACK_HOLD_MS);
                  stackHoldRef.current = hold;
                }}
                onPointerMove={(event) => {
                  const slide = stackSlideRef.current;
                  if (slide && slide.pointerId === event.pointerId) {
                    const focus = pinsRef.current?.slideMove(event.clientY, event.timeStamp) ?? null;
                    // A tick for each project the wheel brings into focus
                    // (not for the one it starts on).
                    if (focus && focus !== slide.focus) {
                      if (slide.focus !== null) selectionFeedback();
                      slide.focus = focus;
                    }
                    return;
                  }
                  const hold = stackHoldRef.current;
                  if (!hold || hold.engaged || hold.pointerId !== event.pointerId) return;
                  const dx = event.clientX - hold.x;
                  const dy = event.clientY - hold.y;
                  if (Math.hypot(dx, dy) <= STACK_HOLD_SLOP) return;
                  // Moving first is no hold: on the top stack a scroll, on the
                  // bottom one, upright, a slide through the projects (sideways
                  // stays the drawer's own swipe).
                  cancelStackHold();
                  if (hold.edge !== "bottom" || Math.abs(dy) <= Math.abs(dx)) return;
                  const pins = pinsRef.current;
                  // From where the finger is now, so the wheel's first frame
                  // shows the deck as it was.
                  if (!pins?.slideStart(event.clientY, event.timeStamp)) return;
                  // The wheel reaches above the stack: the finger stays its own.
                  (event.target as Element).setPointerCapture?.(event.pointerId);
                  swallowStackClickRef.current = true;
                  stackSlideRef.current = { pointerId: event.pointerId, focus: null };
                }}
                onPointerUp={(event) => {
                  if (stackSlideRef.current?.pointerId === event.pointerId) {
                    endStackSlide(true);
                    return;
                  }
                  const hold = stackHoldRef.current;
                  if (!hold || hold.pointerId !== event.pointerId) return;
                  if (hold.engaged) stackHoldRef.current = null;
                  else cancelStackHold();
                }}
                onPointerCancel={(event) => {
                  if (stackSlideRef.current?.pointerId === event.pointerId) endStackSlide(false);
                  if (stackHoldRef.current?.pointerId === event.pointerId) cancelStackHold();
                }}
                onLostPointerCapture={(event) => {
                  // Taken away mid-slide (the drawer's swipe, the system): no jump.
                  if (stackSlideRef.current?.pointerId === event.pointerId) endStackSlide(false);
                }}
                onClick={(event) => {
                  if (swallowStackClickRef.current) {
                    swallowStackClickRef.current = false;
                    return;
                  }
                  const pins = pinsRef.current;
                  const more = pins?.moreAt(event.clientX, event.clientY);
                  if (more) {
                    openAllProjects(more, null);
                    return;
                  }
                  const projectId = pins?.cardAt(event.clientY);
                  if (projectId) jumpToProjectRef.current(projectId);
                }}
                onContextMenu={(event) => event.preventDefault()}
              />
            </div>
          )}
          {!searchMode && registry.status === "ready" && (
            <NavigatorTopSections
              sections={topSections(navSections.sections, navSections.state)}
              className="mobile-nav-top-sections"
              context={{ activeSessionId, surface: "phone", onNavigate: () => setSidebarOpen(false) }}
            />
          )}
          {!searchMode && registry.status === "ready" && (
            <TeamSection
              layout="phone"
              onOpenChat={(id) => {
                setSidebarOpen(false);
                void openSession(id).catch((error) => setUiError(friendlyError(tr("common.error"), error)));
              }}
              onStartChat={() => {
                const home = projects.find((candidate) => candidate.id === activeProjectId) ?? projects[0];
                if (!home) return;
                if (getState().activeSessionId !== null) startFreshSession(home.id, newChatOptions(home));
                setSidebarOpen(false);
              }}
              renderChats={(roomId, hidden) => {
                const roomChats = projectSessions.get(roomId) ?? [];
                const pinnedSessions = roomChats.filter((session) => !!session.pinned);
                return roomChats
                  .filter((session) => session.status !== "archived" && !hidden(session))
                  .map((session) => (
                    <SessionRow
                      key={session.id}
                      session={session}
                      active={session.id === activeSessionId}
                      now={now}
                      pinnedSessions={pinnedSessions}
                      onChanged={() => refreshProject(session.projectId)}
                    />
                  ));
              }}
            />
          )}
          {visibleProjects.length === 0 && !searchingMessages && (
            <div className="mobile-nav-empty">{tr("sidebar.noMatchingSessions")}</div>
          )}
          {/* Every Space at once (spaceZones.ts), as on the desktop tree. */}
          {!searchMode && !selectMode && registry.status === "ready" && <SpaceZonesTree where="before" variant="phone" />}
          {!searchMode && !selectMode && registry.status === "ready" && <ActiveSpaceHeading />}
          {shownProjects.map((project, projectIndex) => {
            const roomSessions = projectSessions.get(privateRoomOf(registry.projects, project.id)?.id ?? "") ?? [];
            // A search reaches the private chats; otherwise they keep to their row.
            const all = [...projectSessions.get(project.id) ?? [], ...(searchMode ? roomSessions : [])];
            // A repository chip narrows this project's own chats; a delegated
            // child follows its parent, and the project's status pills still
            // count every chat, so work under another chip is never hidden.
            const filterRepositories = filterRepositoriesOf(project);
            const activeRepository = repositoryFilters.get(project.id);
            const filterRepositoryIds = filterRepositories.map((repository) => repository.id);
            const inRepository = (session: SessionProjection) => !activeRepository
              || session.projectId !== project.id
              || sessionMatchesRepositoryFilter(session, activeRepository, filterRepositoryIds, sessionsById);
            const repositoryMarkFor = (session: SessionProjection) => {
              const marked = session.projectId === project.id ? sessionRepositoryMark(session, filterRepositories) : undefined;
              return marked ? { repositories: marked, active: activeRepository } : undefined;
            };
            const datedAll = all.filter((session) => sessionMatchesDateFilter(session, dateFilter));
            const dated = activeRepository ? datedAll.filter(inRepository) : datedAll;
            const projectMatches = projectMatchesSearch(project, searchTermList);
            const matchingAll = searchTermList.length && !projectMatches
              ? datedAll.filter((session) => sessionMatchesSearch(session, searchTermList))
              : datedAll;
            const matching = activeRepository ? matchingAll.filter(inRepository) : matchingAll;
            // A package's containers (session folders) hold their chats above
            // the loose, paged list; a search lists flat results.
            const containers = containerDefinition && !searchMode ? containerDefinition.containersOf(project.id) : null;
            const filedIn = containers && containerDefinition
              ? containerKeyOf<SessionProjection>(containers, {
                containerOf: (session) => (session.projectId === project.id ? containerDefinition.containerOf(session) : undefined),
              })
              : null;
            // A pinned chat filed in a folder is listed there, on top; the
            // project's pinned rows keep the loose ones.
            const allPinned = matching.filter((session) => session.pinned !== undefined);
            const pinned = filedIn ? allPinned.filter((session) => filedIn(session) === undefined) : allPinned;
            const pinnedFiled = filedIn ? allPinned.filter((session) => filedIn(session) !== undefined) : [];
            const normal = matching.filter((session) => session.pinned === undefined);
            const expanded = searchMode || soloPersonal !== null || expandedProjects.has(project.id);
            const showAll = searchMode || showAllProjects.has(project.id);
            // Search/filter context can omit a parent while retaining its
            // child. Build the tree from the dated project set, then seed it
            // with matching/paged rows so the parent is rendered as context
            // without turning a search into the whole project list.
            const normalTreeItems = dated.filter((session) => session.pinned === undefined);
            // Only rows of their own take page slots: a delegated child rides
            // with its listed parent, pinned or not.
            const listedIds = new Set(matching.map((session) => session.id));
            const rootCandidates = normal.filter((session) => isNavigatorRoot(session, listedIds, parentPending));
            const containerLayout = containers && filedIn
              ? arrangeContainers(containers, [...pinnedFiled, ...rootCandidates], filedIn)
              : null;
            const listNarrowed = !!activeRepository || dateFilter.mode === "date" || dateFilter.mode === "range";
            const normalRoots = arrangeSessions(
              containerLayout ? containerLayout.loose : rootCandidates,
              grouping,
              sessionSort,
            );
            const visibleNormal = includeSessionTreeContext(
              normalTreeItems,
              showAll
                ? normalRoots
                : normalRoots.slice(0, Math.max(0, defaultVisibleSessionCount - pinned.length)),
            );
            const visibleNormalIds = new Set(visibleNormal.map((session) => session.id));
            const hiddenCount = normalRoots.filter((session) => !visibleNormalIds.has(session.id)).length;
            const pinnedTrees = buildSessionTree(includeSessionTreeContext(
              [...pinned, ...normalTreeItems],
              pinned,
              { ancestors: false },
            ));
            const { active: activeCount, waiting: waitingCount, unread: completedCount, failed: failedCount, limited: limitedCount } =
              projectSessionStatusCounts(searchMode ? matchingAll : [...matchingAll, ...roomSessions], now);
            // Counts are shown as status pills, never as concatenated words:
            // "3 active" only reads correctly in English.
            const statusLabel = [
              activeCount > 0 ? `${activeCount} ${tr("common.running")}` : "",
              waitingCount > 0 ? `${waitingCount} ${tr("sidebar.needsAttention")}` : "",
              failedCount > 0 ? `${failedCount} ${tr("common.error")}` : "",
              limitedCount > 0 ? `${limitedCount} ${tr("sessionStatus.resumesAfterLimit")}` : "",
              completedCount > 0 ? `${completedCount} ${tr("sidebar.sessionlist.unreadActivity")}` : "",
            ].filter(Boolean).join(", ");
            const pinnedSessions = all.filter((session) => !!session.pinned);
            // One line in both states: the pills sit beside the name instead
            // of under it, so expanding never moves the name and the row
            // stays vertically centred. Most urgent first: on a narrow phone
            // the pills that do not fit drop from the end. The pinned card
            // repeats them, so a project's state stays in sight in a stack.
            const statusPills = statusLabel ? (
            <span className="mobile-nav-project-statuses" aria-label={statusLabel}>
              {activeCount > 0 && (
                <span className="mobile-nav-project-status is-running" title={`${activeCount} ${tr("common.running")}`}>
                  {statusIcon("working")}
                  <span>{activeCount}</span>
                </span>
              )}
              {waitingCount > 0 && (
                <span className="mobile-nav-project-status is-waiting" title={`${waitingCount} ${tr("sidebar.needsAttention")}`}>
                  {statusIcon("waiting")}
                  <span>{waitingCount}</span>
                </span>
              )}
              {failedCount > 0 && (
                <span className="mobile-nav-project-status is-failed" title={`${failedCount} ${tr("common.error")}`}>
                  {statusIcon("failed")}
                  <span>{failedCount}</span>
                </span>
              )}
              {limitedCount > 0 && (
                <span className="mobile-nav-project-status is-limited" title={`${limitedCount} ${tr("sessionStatus.resumesAfterLimit")}`}>
                  {statusIcon("rate-limited")}
                  <span>{limitedCount}</span>
                </span>
              )}
              {completedCount > 0 && (
                <span className="mobile-nav-project-status is-complete" title={`${completedCount} ${tr("sidebar.sessionlist.unreadActivity")}`}>
                  {statusIcon("complete")}
                  <span>{completedCount}</span>
                </span>
              )}
            </span>
            ) : null;
            allProjectPills.set(project.id, statusPills);

            const renderNode = (node: SessionTreeNode<SessionProjection>, depth: number): ReactNode => {
              const expandedChildren = expandedSubagents.has(node.item.id);
              return (
                <div
                  className="mobile-nav-subagent-parent"
                  key={node.item.id}
                  style={{
                    "--mobile-nav-tree-depth": depth,
                    // Thread guide drops from this row's state mark.
                    "--mobile-nav-tree-line-left": `calc(${Math.min(depth, 3)} * var(--nav-tree-indent) + var(--nav-row-inset) + var(--nav-lead-col) / 2)`,
                  } as CSSProperties}
                >
                  <SessionRow
                    session={node.item}
                    active={node.item.id === activeSessionId}
                    now={now}
                    pinnedSessions={pinnedSessions}
                    onChanged={() => refreshProject(node.item.projectId)}
                    treeDepth={depth}
                    childActivity={subagentActivity(node.children, {
                      idOf: (child) => child.item.id,
                      childrenOf: (child) => child.children,
                      stateOf: (child) => sessionActivityState(child.item),
                    })}
                    childrenExpanded={expandedChildren}
                    onToggleChildren={() => toggleSubagents(node.item.id)}
                    repositoryMark={repositoryMarkFor(node.item)}
                  />
                  {expandedChildren && node.children.length > 0 && (
                    <div className="mobile-nav-subagent-children">
                      {node.children.map((child) => renderNode(child, depth + 1))}
                    </div>
                  )}
                </div>
              );
            };
            const renderTreeGroups = (items: readonly SessionProjection[]): ReactNode => {
              const roots = buildSessionTree(items);
              const rootById = new Map(roots.map((node) => [node.item.id, node]));
              const arranged = arrangeSessions(roots.map((node) => node.item), grouping, sessionSort);
              return sessionGroupsOf(arranged, grouping, { relativeTime, locale: getLocale(), now }).map((group) => {
                const label = group.label;
                return (
                  <div className="mobile-nav-date-group" key={group.key}>
                    {label && (
                      <div className="mobile-nav-date-divider" role="separator" aria-label={label}><span>{label}</span></div>
                    )}
                    {group.sessions.map((session) => {
                      const node = rootById.get(session.id);
                      return node ? renderNode(node, 0) : null;
                    })}
                  </div>
                );
              });
            };
            // A folder's chats keep the sort but no "Group by" headings.
            const renderFiled = (items: readonly SessionProjection[]): ReactNode => {
              const roots = buildSessionTree(includeSessionTreeContext([...pinnedFiled, ...normalTreeItems], items));
              const rootById = new Map(roots.map((node) => [node.item.id, node]));
              return pinnedFirst(roots.map((node) => node.item), (rest) => arrangeSessions(rest, plainGrouping, sessionSort)).map((session) => {
                const node = rootById.get(session.id);
                return node ? renderNode(node, 0) : null;
              });
            };
            const containerSection = (node: ContainerNode<SessionProjection>): ReactNode => {
              if (listNarrowed && node.total === 0) return null;
              const key = node.container.key;
              const open = containerOpen(project.id, key, containerHolds(node, (session) => session.id === activeSessionId));
              return (
                <div className="mobile-nav-container" key={key} data-container={key}>
                  <div className="mobile-nav-container-head">
                    <button
                      type="button"
                      className="mobile-nav-container-toggle"
                      aria-expanded={open}
                      onClick={() => setContainerOpen(project.id, key, !open)}
                    >
                      <UiIcon icon={open ? FolderOpenIcon : FolderIcon} size="sm" />
                      <span className="mobile-nav-container-name" dir="auto">{node.container.label}</span>
                      {node.total > 0 && <span className="mobile-nav-container-count" aria-hidden="true">{node.total}</span>}
                    </button>
                    <span className="mobile-nav-container-actions">
                      <SlotHost
                        slot="sidebar.container.actions"
                        context={{ projectId: project.id, containerKey: key, surface: "phone", expand: () => setContainerOpen(project.id, key, true) }}
                      />
                    </span>
                  </div>
                  {open && (
                    <div className="mobile-nav-container-body">
                      {node.children.map(containerSection)}
                      {renderFiled(node.items)}
                      <ContainerOlderRow
                        className="mobile-nav-container-older"
                        query={containerDefinition?.pageQuery ? pageQueryOf({
                          projectId: project.id,
                          attentionOnly,
                          archived: false,
                          ...(from ? { fromTime: new Date(`${from}T00:00:00`).getTime() } : {}),
                          ...(to ? { toTime: new Date(`${to}T23:59:59.999`).getTime() } : {}),
                          ...(activeRepository ? { repositoryId: activeRepository } : {}),
                        }, containerDefinition.pageQuery(project.id, key)) : undefined}
                        listMore={pages.hasMore}
                        listBusy={pages.busy}
                      />
                    </div>
                  )}
                </div>
              );
            };

            const projectEntries: MenuEntry[] = [
              {
                id: "conversation",
                label: tr("conversation.new"),
                icon: ChatIcon,
                onSelect: () => setConversationProjectId(project.id),
              },
              {
                // Shared from its first message, so the agent never reaches
                // the creator's personal notes (Spaces §14.6).
                id: "shared-chat",
                label: tr("sharing.newSharedChat"),
                icon: SharedIcon,
                onSelect: () => setSharedChatProjectId(project.id),
              },
              ...(offersPrivateRoom(project) ? [{
                id: "private-chat",
                label: tr("privateRoom.newChat"),
                icon: SessionIcon,
                onSelect: () => { void startPrivateChat(project); setSidebarOpen(false); },
              }] : []),
              {
                id: "rename",
                label: tr("common.rename"),
                icon: EditIcon,
                onSelect: () => setRenamingProjectId(project.id),
              },
              // A people room keeps a file, not a workspace, as its path (§14.9).
              ...(project.people ? [] : [{
                id: "copy-path",
                label: tr("sidebar.copyProjectPath"),
                icon: CopyIcon,
                onSelect: () => {
                  void copyText(project.path).then((copied) => copied
                    ? announce(tr("sidebar.projectPathCopied"))
                    : setUiError(tr("questioncards.copyFailedClipboardUnavailable")));
                },
              }]),
              ...(projectIsolationLevel(project.defaults) !== "off" ? [{
                id: "isolate",
                label: tr("sidebar.newSessionInWorktree"),
                icon: LockIcon,
                onSelect: () => openWorktreeSessionDialog(project.id),
              }] : []),
              {
                id: "appearance",
                label: tr("sidebar.projectSettings"),
                icon: SettingsIcon,
                onSelect: () => setAppearanceProjectId(project.id),
              },
              {
                id: "archived",
                label: tr("archivedsessions.title"),
                icon: ArchiveIcon,
                onSelect: () => { openArchivedSessions(project.id); setSidebarOpen(false); },
              },
              "separator",
              {
                id: "remove",
                label: tr("sidebar.closeProject"),
                icon: CloseIcon,
                danger: true,
                onSelect: () => {
                  void confirmAlert(tr("sidebar.closeValueThisRemovesItFrom", { name: project.name || project.path }), {
                    title: tr("sidebar.closeProject"),
                    confirmLabel: tr("sidebar.closeProject"),
                  }).then((ok) => { if (ok) void removeProject(project.id).catch((e) => setUiError(friendlyError(tr("common.error"), e))); });
                },
              },
            ];

            // The project's card in the pinned stacks: a picture of its
            // header (taps land on the real header, pinned under it, or on
            // the shield that sends the list to the project).
            const pinCard = pinLayer && pinsEnabled ? createPortal(
              <div className="mobile-nav-pin" data-pin-id={project.id}>
                {/* The same elements as the header, so every glyph lands on
                    the real one; the layer takes no touch and no focus. */}
                <div className="mobile-nav-project-head mobile-nav-pin-head">
                  <ProjectGlyph project={project} />
                  <button type="button" className="mobile-nav-project-main" tabIndex={-1}>
                    <span className="mobile-nav-project-name" dir="auto" data-private="">{project.name || project.path}</span>
                    {statusPills}
                  </button>
                  <span className="mobile-nav-pin-more ui-meta" hidden />
                  <div className="mobile-nav-project-actions">
                    <button type="button" className="mobile-nav-project-action" tabIndex={-1}><UiIcon icon={NewChatIcon} size="lg" /></button>
                    <button type="button" className="mobile-nav-project-action" aria-haspopup="menu" tabIndex={-1}><UiIcon icon={MoreIcon} size="lg" /></button>
                  </div>
                </div>
              </div>,
              pinLayer,
            ) : null;

            return (
              <Fragment key={project.id}>
              <section
                className={`mobile-nav-project${projectIndex > 0 ? " is-after-first" : ""}${project.id === activeProjectId ? " is-current" : ""}${expanded ? " is-expanded" : ""}${reorderable ? " is-reorderable" : ""}${arrange.draggingId === project.id ? " is-arrange-held" : ""}`}
                data-project-id={project.id}
                data-arrange-id={reorderable ? project.id : undefined}
              >
                {!soloPersonal && <div
                  className="mobile-nav-project-head"
                  style={pinsEnabled ? { "--nav-pin-top": rememberedDockLine(projectIndex, pinMax) } as CSSProperties : undefined}
                  onPointerDown={reorderable ? arrange.engine.itemProps(project.id).onPointerDown : undefined}
                >
                  {/* Same project mark as the desktop navigator: the chosen
                      icon and colour are project identity, not decoration. */}
                  <ProjectGlyph project={project} />
                  {renamingProjectId === project.id ? (
                    <ProjectRenameField
                      initial={project.name || project.path}
                      fieldRef={(node) => { projectRenameRef.current = node; }}
                      onDone={(name) => void saveProjectName(project.id, name)}
                    />
                  ) : (
                    <button
                      className="mobile-nav-project-main"
                      aria-expanded={expanded}
                      aria-keyshortcuts={reorderable ? "Alt+Shift+ArrowUp Alt+Shift+ArrowDown" : undefined}
                      onClick={() => {
                        // A pinned header folds or opens in place: its
                        // project first comes to rest on the dock line.
                        pinsRef.current?.alignIfPinned(project.id);
                        toggleProject(project.id);
                      }}
                      onKeyDown={(event) => {
                        if (!reorderable || !event.altKey || !event.shiftKey) return;
                        if (event.key === "ArrowUp") {
                          event.preventDefault();
                          moveProjectBy(project.id, -1);
                        } else if (event.key === "ArrowDown") {
                          event.preventDefault();
                          moveProjectBy(project.id, 1);
                        }
                      }}
                    >
                      <span className="mobile-nav-project-name" dir="auto" data-private="">{project.name || project.path}</span>
                      {statusPills}
                    </button>
                  )}
                  <div className="mobile-nav-project-actions" data-arrange-control="">
                    <button
                      className="mobile-nav-project-action"
                      aria-label={tr("sidebar.newChatInValue", { value: project.name || project.path })}
                      onClick={() => { startFreshSession(project.id, newChatOptions(project)); setSidebarOpen(false); }}
                    >
                      <UiIcon icon={NewChatIcon} size="lg" />
                    </button>
                    {/* A package's create action (New folder) is an entry at
                        the top of ⋯, not a third button: the header and its
                        pinned card keep the same two actions at every scroll. */}
                    <Menu
                      label={tr("sidebar.actionsForValue", { value: project.name || project.path })}
                      align="end"
                      entries={projectEntries}
                      returnFocusRef={projectRenameRef}
                      open={projectMenuId === project.id}
                      onOpenChange={(open) => setProjectMenuId((current) => (open ? project.id : current === project.id ? null : current))}
                      header={
                        <SlotHost
                          slot="sidebar.project.create"
                          context={{
                            projectId: project.id,
                            surface: "phone",
                            placement: "menu",
                            closeMenu: () => setProjectMenuId(null),
                            openList: () => openProjectList(project.id),
                          }}
                        />
                      }
                    >
                      {(trigger) => (
                        <button className="mobile-nav-project-action" aria-label={tr("common.more")} {...trigger}>
                          <UiIcon icon={MoreIcon} size="lg" />
                        </button>
                      )}
                    </Menu>
                  </div>
                </div>}

                {expanded && (
                  <div className="mobile-nav-project-body">
                    {!searchMode && (
                      <SlotHost
                        slot="sidebar.project.leading"
                        exclude={hiddenSections}
                        context={{ projectId: project.id, activeSessionId, surface: "phone", placement: "project", onNavigate: () => setSidebarOpen(false) }}
                      />
                    )}
                    {/* The chips filter chats only, so they sit below the
                        project's leading groups (agents) and directly above
                        its chats. A search keeps a chosen chip, so it stays
                        in sight to undo. */}
                    {filterRepositories.length > 0 && (!searchMode || activeRepository) && (
                      <RepositoryFilterChips projectId={project.id} repositories={filterRepositories} active={activeRepository} variant="phone" />
                    )}
                    {pinned.length > 0 && (
                      <div className="mobile-nav-pinned" aria-label={tr("sidebar.sessionlist.pinnedChats")}>
                        <div className="mobile-nav-date-divider is-pinned" role="separator">
                          <span><Icon.pin />{tr("sidebar.sessionlist.pinnedChats")}</span>
                        </div>
                        {pinnedTrees.map((node) => node.children.length > 0 ? renderNode(node, 0) : (
                          <SessionRow
                            key={node.item.id}
                            session={node.item}
                            active={node.item.id === activeSessionId}
                            now={now}
                            pinnedSessions={pinnedSessions}
                            onChanged={() => refreshProject(node.item.projectId)}
                            repositoryMark={repositoryMarkFor(node.item)}
                          />
                        ))}
                      </div>
                    )}
                    {containerLayout && containerLayout.roots.length > 0 && (
                      <div className="mobile-nav-containers">{containerLayout.roots.map(containerSection)}</div>
                    )}
                    {renderTreeGroups(visibleNormal)}
                    {pinned.length === 0 && visibleNormal.length === 0 && hiddenCount === 0 && !containerLayout?.roots.length && (
                      <p className="mobile-nav-project-empty">
                        {tr(soloPersonal ? "sidebar.sessionlist.noChatsYet" : "sidebar.sessionlist.noSessions")}
                      </p>
                    )}
                    {(hiddenCount > 0 || !searchMode) && (
                      <div className="mobile-nav-pagination">
                        {hiddenCount > 0 && (
                          <button
                            type="button"
                            className="mobile-nav-more-sessions"
                            onClick={() => setShowAllProjects((current) => new Set(current).add(project.id))}
                          >
                            {tr("sidebar.sessionlist.showMoreSessions")}
                            <Icon.chevronDown />
                          </button>
                        )}
                        {!searchMode && showAll && normal.length > 0 && (
                          <button
                            type="button"
                            className="mobile-nav-more-sessions"
                            onClick={() => setShowAllProjects((current) => {
                              const next = new Set(current);
                              next.delete(project.id);
                              return next;
                            })}
                          >
                            {tr("sidebar.sessionlist.showLessSessions")}
                            <Icon.chevronUp />
                          </button>
                        )}
                        {!searchMode && <MobileArchiveLink projectId={project.id} />}
                      </div>
                    )}
                    {activeRepository && (
                      <RepositoryFilterPages
                        projectId={project.id}
                        repositoryId={activeRepository}
                        query={query}
                        attentionOnly={attentionOnly}
                        from={from}
                        to={to}
                        enabled={drawerOpen || peeking}
                        offerMore={showAll && hiddenCount === 0}
                      />
                    )}
                    {!searchMode && !selectMode && (
                      <PrivateRoomGroup project={project} expanded={(roomId) => expandedProjects.has(roomId)} onToggle={toggleProject}>
                        {() => renderTreeGroups(roomSessions)}
                      </PrivateRoomGroup>
                    )}
                  </div>
                )}
              </section>
              {pinCard}
              </Fragment>
            );
          })}
          {/* The Spaces after the open one close the Space groups, so Add
              project stands in one place whichever Space is open. */}
          {!searchMode && !selectMode && registry.status === "ready" && <SpaceZonesTree where="after" variant="phone" />}
          {showRemotePages && pages.hasMore && <button className="mobile-nav-more-sessions" disabled={pages.busy} onClick={() => void pages.more()}>{tr("mobile.island.loadMore")}</button>}
          {searchMode && (
            <ChatSearchMessageHits
              hits={chatHits}
              onOpen={openFoundChat}
              className="mobile-nav-search-hits"
              headingClassName="mobile-nav-date-divider"
              linkClassName="mobile-nav-messages-row"
            />
          )}
          {/* Adding a project is rare next to the tools above, so it closes
              the list instead: a quiet row in the project grid. */}
          {!searchMode && !selectMode && registry.status === "ready"
            && guardedProjectAddAllowed(guardrails) && limitedProjectAddAllowed(accountLimits) && (
            <button
              type="button"
              className="mobile-nav-add-project"
              onClick={() => { setSidebarOpen(false); setOverlay("project-picker"); }}
            >
              <span className="mobile-nav-add-project-mark" aria-hidden="true">
                <UiIcon icon={AddProjectIcon} size="sm" />
              </span>
              <span className="mobile-nav-add-project-label">{tr("sidebar.addProject")}</span>
            </button>
          )}
          {/* The other paired servers, each a zone with the projects it
              listed on its last visit (serverZones.ts). */}
          {!searchMode && !selectMode && registry.status === "ready" && <ServerZonesTree />}
        </div>
        </RowSelection.Provider>
        {pinsEnabled && <div className="mobile-nav-pins" aria-hidden="true" ref={setPinLayer} />}
        {pinsEnabled && (
          <NavigatorAllProjects
            request={allProjects?.request ?? null}
            frame={allProjects?.frame ?? null}
            projects={shownProjects}
            pills={allProjectPills}
            hereId={allProjects?.here ?? null}
            onPick={(projectId) => {
              setAllProjects(null);
              jumpToProjectRef.current(projectId);
            }}
            onClose={() => setAllProjects(null)}
          />
        )}
      </nav>
    </>
  );
  parkedTreeRef.current = parked ? drawer : null;
  return <>{drawer}{dialogs}</>;
}
