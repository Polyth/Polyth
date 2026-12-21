// Organized session list: worktree grouping, labels, attention badges,
// inline rename, archive entry, bulk archive/restore with partial-failure
// reporting. All mutations go through the REST org endpoints.
import {
  useEffect, useId, useMemo, useRef, useState,
  type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode,
} from "react";
import type { SessionProjection, WorkspaceLabel } from "@polyth/contracts";
import { api, errorChangesOf, errorCodeOf, type Worktree } from "@polyth/session/web-api";
import {
  getState, openArchivedSessions, openSessionMove, openSessionSharing, overlaySessionProjection, setSidebarOpen, setUiError, startFreshSession, useStore,
} from "../../store.ts";
import { canManageSession, sharingMarkerLabel } from "../../sessionSharing.ts";
import { conversationUnread, hasMentionAttention, setSessionMuted, unreadBadgeText } from "../../sessionPeople.ts";
import { chatExitEntries, chatMuteEntry } from "../../chatExits.ts";
import { directPartner, isPeopleRoom, sessionDisplayTitle, teamSelfId, useTeamPerson } from "../../team.ts";
import { useHasArchivedSessions } from "../../useHasArchivedSessions.ts";
import { chatReadByOthers, continuePrivately } from "../../privateRoom.ts";
import { exportSessionMarkdown, openSession, prefetchSessionTail, deleteSession, restoreSession, forkSession, ensureSessionsListed, refreshSessions, withOptimisticSessionChange } from "../../init.ts";
import { markSessionPerformance } from "../../sessionPerformance.ts";
import { collectSessionSummaries } from "../../sessionSummaryPages.ts";
import { useSessionSummaryPages } from "../../useSessionSummaryPages.ts";
import { resolveSessionStatus, type SessionRowStatus } from "../../sessionStatus.ts";
import { useNowTick } from "../../nowTicker.ts";
import { sessionLeadMark, sessionLeadState, type SessionLeadMark } from "../../sessionLead.ts";
import { fmtSessionElapsed, fullSessionTitle } from "../../format.ts";
import { draftTitleSource, sessionDraftMark } from "../../sessionDraft.ts";
import { friendlyError } from "../../settings.ts";
import { setFailureError } from "../../errorReport.ts";
import {
  archiveSessionWithPolicy,
  confirmSessionDelete,
  sessionVerbs,
  needsDestructiveConfirm,
  renameSessionTitle,
  toggleSessionPin,
  type ArchiveSessionOptions,
} from "../../sessionActions.ts";
import { sessionCopyTarget } from "../../sessionLink.ts";
import { copyText, firstUserTextCached } from "../../utils.ts";
import { announce } from "../a11y/live.tsx";
import { namedBranch, worktreeLabel } from "../../worktreeSessions.ts";
import SlotHost from "../slots/SlotHost.ts";
import { useSessionMoveEntry } from "../sessionMoveEntry.ts";
import SessionHoverCard from "./SessionHoverCard.tsx";
import ProjectGlyph from "../ProjectGlyph.tsx";
import { SealGlyph } from "../StatusSeal.tsx";
import { sessionNeedsAttention, type SessionProjectMark } from "../../pinnedSessions.ts";
import {
  Button, Checkbox, Dialog, EmptyState, Menu, ResponsiveOverlay, TextInput,
  type MenuEntry,
} from "../ui/index.ts";
import {
  compareSessionNavigation,
  sessionMatchesDateFilter,
  sortPinnedSessions,
  EMPTY_SESSION_DATE_FILTER,
  type SessionDateFilter,
} from "../../sessionDates.ts";
import { Icon } from "../../icons.tsx";
import { useSessionKind } from "../../sessionKinds.ts";
import { PackageGlyph } from "../settings/packageIcons.tsx";
import UiIcon from "../ui/Icon.tsx";
import Badge from "../ui/Badge.tsx";
import { ArchiveIcon, AwaitingIcon, ChevronRightIcon, CopyIcon, EditIcon, FolderIcon, ForkIcon, LinkIcon, LockIcon, MarkdownIcon, MentionIcon, NewWindowIcon, PeopleIcon, PinIcon, SharedIcon, SplitViewIcon, TagIcon, TimerIcon } from "../ui/icons.ts";
import { getLocale, tr } from "../../i18n/index.ts";
import {
  arrangeSessions, BUILTIN_GROUPINGS, getVisibleSessionCount, isIsolatedSession, sessionGroupsOf, setVisibleSessionCount,
  SESSION_MAIN_WORKTREE_KEY, useSessionGrouping, useSessionSortMode, useSidebarViewMode,
} from "../../sidebarPrefs.ts";
import { errorFeedback, successFeedback, tapFeedback } from "../../haptics.ts";
import { horizontalDistance, SESSION_SWIPE_REVEAL, type GesturePoint } from "../../mobileGestures.ts";
import { useShiftArmed } from "../../useShiftArmed.ts";
import { useShellMode } from "../../responsiveShell.ts";
import { companionSessionId, openSessionInSplit, useSessionSplit, useSessionSplitPresented } from "../../sessionSplit.ts";
import { isSecondaryWindow, openChatWindow, useChatWindowSessions } from "../../secondWindow.ts";
import { draggedFileProject, endDragSessionFile, getDragSessionFile, SESSION_FILE_MIME, setDragPlace, setDragSession, setDragSessionFile } from "../../dnd.ts";
import {
  arrangeContainers,
  containerHolds,
  containerKeyOf,
  pinnedFirst,
  revealContainer,
  setContainerOpen,
  useContainerOpen,
  useSessionContainers,
  type ContainerNode,
} from "../../sessionContainers.ts";
import { ContainerOlderRow, pageQueryOf } from "./ContainerOlderRow.tsx";
import { beginSessionMoveDrag, canMoveSession, canMoveSessionAnywhere, endSessionMoveDrag, useCheckoutDropOver, useDraggedSession } from "../../sessionMove.ts";
import { useInlineRename } from "../input/inlineRename.ts";
import { useLaneSessions } from "../../workbench/profileNavigation.ts";
import { childrenByParent, isNavigatorRoot, listedAncestors } from "../../sessionTree.ts";
import { useSessionParentPending } from "../../sessionParents.ts";
import { sessionActivityState, subagentActivity, subagentActivityTone, type SubagentActivity } from "../../subagentActivity.ts";
import { SubagentCount, subagentActivityLabel } from "./SubagentCount.tsx";
import { RepositoryFilterChips, RepositoryMark, repositoryMarkLabel } from "./RepositoryFilter.tsx";
import { searchTerms } from "@polyth/session/search-text";
import { sessionMatchesSearch } from "../../chatSearchHits.ts";
import {
  filterRepositoriesOf, sessionMatchesRepositoryFilter, sessionRepositoryMark, useRepositoryFilter,
  type FilterRepository,
} from "../../repositoryFilter.ts";
import { foreignLeadingSections, projectHomeNavigator, useProjectNavigatorVersion } from "../../projectNavigator.ts";

const INLINE_LABEL_LIMIT = 6;
const isManagedIsolationBranch = (branch: string | null | undefined): boolean =>
  branch?.startsWith("polyth/isolate/") === true;

/** Live states the project glyph keeps in sight: a running chat rings it and
 *  the others tint a dot at its corner in the seal tones (a reply, an
 *  approval, a failure, a runtime to confirm: `--seal-*`), an unread result in
 *  the unread dot's accent and a provider-limit pause in quiet ink. */
const PROJECT_LEAD_RING: ReadonlySet<SessionLeadMark> = new Set(["working", "reconciling", "opening"]);
const PROJECT_LEAD_DOT: Partial<Record<SessionLeadMark, string>> = {
  "needs-reply": "question",
  "needs-approval": "permission",
  "epoch-pending": "runtime",
  "rate-limited": "paused",
  failed: "failed",
  unknown: "unknown",
  unread: "result",
};

/** Every row of the Pinned group is pinned, so its pin would say nothing: the
 *  state column carries the project's glyph instead. Decorative; the row's
 *  description names the project and its state. */
function ProjectLeadMark({ projectMark, mark }: { projectMark: SessionProjectMark; mark: SessionLeadMark | null }) {
  const { project, monogram } = projectMark;
  const ring = mark !== null && PROJECT_LEAD_RING.has(mark) ? mark : undefined;
  const dot = mark ? PROJECT_LEAD_DOT[mark] : undefined;
  return (
    <span className="session-lead-project" data-ring={ring} aria-hidden="true">
      {/* A project without an icon goes by its initial on a disc of its
          colour: every such project would otherwise show the same folder. */}
      {monogram
        ? (
          <span
            className="session-lead-monogram"
            style={project.color ? { "--project-mark": project.color } as CSSProperties : undefined}
          >{monogram}</span>
        )
        : <ProjectGlyph project={project} />}
      {dot && <span className={`session-lead-project-dot ${dot}`} />}
    </span>
  );
}

/** Leading state mark. Every row reserves this one fixed slot so titles
 *  align down the list whatever the state; an idle row leaves it empty and a
 *  pinned one at rest shows its pin. `mark` comes from sessionLeadMark, the
 *  same decision that sets the row's `data-lead`. */
export function LeadMark({ mark, projectMark, kindIcon }: { mark: SessionLeadMark | null; projectMark?: SessionProjectMark; kindIcon?: string }) {
  if (projectMark) return <ProjectLeadMark projectMark={projectMark} mark={mark} />;
  switch (mark) {
    // A package's session kind (a Creative Studio video): its icon names
    // what the chat is, like a conversation's people glyph.
    case "kind":
      return <span className="session-lead-mark kind" aria-hidden="true"><PackageGlyph icon={kindIcon} size={16} strokeWidth={1.8} /></span>;
    case "people":
      return <span className="session-lead-mark people" aria-hidden="true"><UiIcon icon={PeopleIcon} size="sm" /></span>;
    case "opening":
      return <span className="ui-spinner ui-spinner--sm" aria-hidden="true" />;
    case "working":
    case "reconciling":
      return <span className={`session-lead-spinner ${mark}`} aria-hidden="true" />;
    // The seal, as on the project's rail tile and tree row (StatusSeal.tsx).
    case "needs-reply":
      return <span className="session-lead-mark reply status-seal" data-kind="question" aria-hidden="true"><SealGlyph kind="question" /></span>;
    case "needs-approval":
      // A shield, never a check: a check reads as "done" next to finished work.
      return <span className="session-lead-mark approval status-seal" data-kind="permission" aria-hidden="true"><SealGlyph kind="permission" /></span>;
    case "failed":
      return <span className="session-lead-mark failed status-seal" data-kind="failed" aria-hidden="true"><SealGlyph kind="failed" /></span>;
    case "epoch-pending":
      return <span className="session-lead-mark epoch-pending status-seal" data-kind="runtime" aria-hidden="true"><SealGlyph kind="runtime" /></span>;
    case "unknown":
      return <span className="session-lead-mark unknown" aria-hidden="true">?</span>;
    case "rate-limited":
      return <span className="session-lead-mark rate-limited" aria-hidden="true"><UiIcon icon={TimerIcon} size="sm" /></span>;
    case "awaiting":
      return <span className="session-lead-mark awaiting" aria-hidden="true"><UiIcon icon={AwaitingIcon} size="sm" /></span>;
    case "unread":
      return <span className="session-lead-dot" aria-hidden="true" />;
    case "pin":
      // Decorative: the row's description names the pin (see pinnedId).
      return <span className="session-lead-pin" aria-hidden="true"><Icon.pin /></span>;
    default:
      return null;
  }
}

const statusDescription = (status: SessionRowStatus, opening: boolean): string | undefined => {
  if (opening) return tr("common.loading");
  if (status.kind === "working") {
    return tr("sidebar.sessionlist.agentWorkingForValue", { value: fmtSessionElapsed(status.elapsedMs) });
  }
  return status.kind === "regular" || status.kind === "resume-ready" ? undefined : status.label;
};

/** Running clock: the one piece of status that is a measurement, so it sits
 *  in the trailing meta column rather than the leading state slot. */
export function ElapsedBadge({ status }: { status: SessionRowStatus }) {
  if (status.kind !== "working") return null;
  return <span className="session-elapsed" aria-hidden="true">{fmtSessionElapsed(status.elapsedMs)}</span>;
}

export interface SubagentDisclosure {
  /** Listed direct children and what their subtrees are doing. */
  activity: SubagentActivity;
  expanded: boolean;
  onToggle: () => void;
}

/** Chats titled by their first user message, by id. Narrow subscription: rows
 *  only need each session's derived title, so the fingerprint changes only
 *  when a derived title appears or changes. Selecting the whole events map
 *  re-rendered every list on each streamed chunk of every session (the
 *  per-array WeakMap cache keeps the selector cheap, and the store LRU bounds
 *  the entry count). */
export function useEventsTitles(): ReadonlyMap<string, string> {
  const titlesFingerprint = useStore((st) => {
    let out = "";
    for (const id in st.events) {
      const text = firstUserTextCached(st.events[id]);
      if (text !== undefined) out += `${id}\u0000${text}\u0001`;
    }
    return out;
  });
  return useMemo(() => {
    const events = getState().events;
    const titles = new Map<string, string>();
    for (const id in events) {
      const text = firstUserTextCached(events[id]);
      if (text !== undefined) titles.set(id, text);
    }
    return titles;
  }, [titlesFingerprint]);
}

export interface RowProps {
  s: SessionProjection;
  activeSessionId: string | null;
  labels: WorkspaceLabel[];
  eventsTitle: string | undefined;
  opening: boolean;
  selectMode: boolean;
  selected: boolean;
  onToggleSelect: (id: string) => void;
  onChanged: () => void;
  onOpen: (id: string) => void;
  onTogglePin: (session: SessionProjection) => void;
  projectName?: string;
  branch?: string | null;
  workspacePath?: string | null;
  contextLabel?: string;
  pinnedWorktreeLabel?: string;
  /** Shift-key customization mode (desktop): hovering the row reveals the
   *  Archive/Delete quick actions without opening the menu. */
  shiftQuick: boolean;
  /** Present when this session has delegated children in the list. */
  subagents?: SubagentDisclosure;
  /** A subset session's repositories (absent for a whole-project session);
   *  `active` is the chip the list is narrowed to, if any. */
  repositoryMark?: { repositories: FilterRepository[]; active?: string };
  /** The project has another checkout (a linked worktree or its main one) the
   *  chat could be dragged to. */
  otherCheckouts?: boolean;
  /** The project draws folders a dragged row can be filed in. */
  fileable?: boolean;
  /** A row of the navigator's Pinned group above the projects: its project's
   *  glyph takes the state column. */
  projectMark?: SessionProjectMark;
}

export function SessionRow({
  s, activeSessionId, labels, eventsTitle, opening, selectMode, selected,
  onToggleSelect, onChanged, onOpen, onTogglePin,
  projectName, branch, workspacePath, contextLabel, pinnedWorktreeLabel, shiftQuick, subagents, repositoryMark,
  otherCheckouts = false, fileable = false, projectMark,
}: RowProps) {
  const statusId = useId();
  const repositoryMarkId = useId();
  const pinnedId = useId();
  const projectMarkId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [labelPickerOpen, setLabelPickerOpen] = useState(false);
  const [labelQuery, setLabelQuery] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(s.title);
  const [swipeRevealed, setSwipeRevealed] = useState(false);
  const [swipeX, setSwipeX] = useState<number | null>(null);
  const sessionBtnRef = useRef<HTMLButtonElement>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  // Menus opened from the row itself (context menu, long-press, Shift+F10)
  // return focus to the row button; trigger-opened menus fall back to the
  // trigger inside ui/Menu.
  const menuReturnRef = useRef<HTMLElement | null>(null);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressOpenedRef = useRef(false);
  const swipeStartRef = useRef<GesturePoint | null>(null);
  const swipeConsumedRef = useRef(false);
  const now = useNowTick(s.status === "working");
  const rowStatus = resolveSessionStatus(s, now);
  // Split view needs room for two chats; the phone shell never offers it.
  const splitAvailable = useShellMode() !== "phone" && s.id !== activeSessionId;
  // A chat in a window of its own is a desktop/browser affordance: a phone
  // would only open another tab of the same app.
  const windowAvailable = useShellMode() !== "phone" && !isSecondaryWindow();
  // Where else this chat is on screen: beside the focused chat, or in a
  // window of its own (secondWindow.ts presence).
  const splitCompanion = companionSessionId(useSessionSplit());
  const besideMark = useSessionSplitPresented() && splitCompanion === s.id;
  const windowMark = useChatWindowSessions().has(s.id);
  const openInWindow = () => {
    if (!openChatWindow(s.id, s.projectId ?? null)) setUiError(tr("window.blocked"));
  };
  // Dragging a row is a mouse gesture; touch keeps its long-press menu.
  const rowDragPointer = useShellMode() !== "phone"
    && typeof matchMedia === "function" && matchMedia("(pointer: fine)").matches;
  const splitDraggable = splitAvailable && !selectMode && rowDragPointer;
  const conversation = s.purpose === "conversation";
  const kind = useSessionKind(s.purpose);
  const unreadMessages = conversationUnread(s);

  const cancelLongPress = () => {
    if (longPressTimerRef.current !== null) clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = null;
  };
  const startLongPress = () => {
    cancelLongPress();
    if (selectMode) return;
    longPressOpenedRef.current = false;
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = null;
      longPressOpenedRef.current = true;
      menuReturnRef.current = sessionBtnRef.current;
      setMenuOpen(true);
    }, 550);
  };
  const startSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "touch" || !event.isPrimary || renaming || selectMode || !canManageSession(s)) return;
    swipeStartRef.current = { x: event.clientX, y: event.clientY };
    swipeConsumedRef.current = false;
  };
  const moveSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current;
    if (!start || event.pointerType !== "touch") return;
    const dx = horizontalDistance(start, { x: event.clientX, y: event.clientY });
    if (dx === null) return;
    cancelLongPress();
    swipeConsumedRef.current = true;
    const base = swipeRevealed ? -96 : 0;
    setSwipeX(Math.max(-96, Math.min(0, base + dx)));
  };
  const finishSwipe = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = swipeStartRef.current;
    swipeStartRef.current = null;
    if (!start || event.pointerType !== "touch") {
      setSwipeX(null);
      return;
    }
    const distance = horizontalDistance(start, { x: event.clientX, y: event.clientY });
    const next = distance !== null
      ? (swipeRevealed ? -96 : 0) + distance
      : (swipeRevealed ? -96 : 0);
    const revealed = next <= -SESSION_SWIPE_REVEAL;
    if (revealed !== swipeRevealed) tapFeedback();
    setSwipeRevealed(revealed);
    setSwipeX(null);
  };
  const cancelSwipe = () => {
    swipeStartRef.current = null;
    setSwipeX(null);
  };

  useEffect(() => () => cancelLongPress(), []);

  // Shift-hover quick actions are deliberate (modifier held), so they skip the
  // soft "confirm archive" preference prompt. Live agent activity still asks.
  const quickArchive = async (options?: ArchiveSessionOptions) => {
    const label = s.title || tr("sidebar.sessionlist.session");
    void archiveSessionWithPolicy(s, options)
      .then((archived) => {
        if (!archived) return;
        successFeedback();
        setSwipeRevealed(false);
        announce(tr("sidebar.sessionlist.archivedValue", { label: label }));
        onChanged();
      })
      .catch((e) => {
        errorFeedback();
        setFailureError(friendlyError(tr("common.error"), e), e, "Archive chat");
      });
  };

  const performDelete = () => {
    const label = sessionDisplayTitle(s) || tr("sidebar.sessionlist.session");
    void deleteSession(s.id)
      .then(() => {
        successFeedback();
        setSwipeRevealed(false);
        announce(tr("sidebar.sessionlist.deletedValue", { label: label }));
        onChanged();
      })
      .catch((e) => {
        errorFeedback();
        setFailureError(friendlyError(tr("common.error"), e), e, "Delete chat");
      });
  };

  const quickDelete = async () => {
    if (!await confirmSessionDelete(s, { warnRunning: true })) return;
    performDelete();
  };

  // Shift-hover quick delete: deliberate (modifier held), so it skips the
  // confirmation unless the session is still active or owns a workspace.
  const shiftQuickDelete = async () => {
    if (s.isolation || needsDestructiveConfirm(s)) {
      if (!await confirmSessionDelete(s, { warnRunning: true })) return;
    }
    performDelete();
  };

  const doRename = async () => {
    const t = title.trim();
    setRenaming(false);
    if (!t || t === s.title) return;
    try {
      const renamed = await renameSessionTitle(s.id, s.title, t);
      if (!renamed) return;
      announce(tr("sidebar.sessionlist.sessionRenamedToValue", { t: renamed }));
      onChanged();
    } catch (e) {
      setFailureError(friendlyError(tr("common.error"), e), e, "Rename chat");
    }
  };

  const renameKeys = useInlineRename({
    editing: renaming,
    commit: () => void doRename(),
    cancel: () => { setTitle(s.title); setRenaming(false); },
  });

  const toggleLabel = async (labelId: string) => {
    const cur = s.labelIds ?? [];
    const next = cur.includes(labelId) ? cur.filter((x) => x !== labelId) : [...cur, labelId];
    try {
      await withOptimisticSessionChange(
        s.id,
        { kind: "patch", patch: { labelIds: next } },
        () => api.organizeSession(s.id, { labelIds: next }),
      );
      onChanged();
    } catch (e) {
      setFailureError(friendlyError(tr("sidebar.sessionlist.couldnTUpdateSessionLabels"), e), e, "Update chat labels");
    }
  };
  const copyTarget = sessionCopyTarget(typeof location === "undefined" ? null : location.origin, s.projectId, s.id);
  const copySession = async () => {
    setMenuOpen(false);
    if (await copyText(copyTarget.text)) {
      announce(tr(copyTarget.link ? "sidebar.sessionlist.sessionLinkCopied" : "sidebar.sessionlist.sessionIdCopied"));
    } else {
      setUiError(tr("questioncards.copyFailedClipboardUnavailable"));
    }
  };
  const toggleMute = async () => {
    try {
      await setSessionMuted(s.id, !s.muted);
      onChanged();
    } catch (e) {
      setFailureError(friendlyError(tr("common.error"), e), e, "Mute chat");
    }
  };
  // A direct chat reads as the other person wherever it is listed.
  const directPerson = useTeamPerson(s.directPeople ? directPartner(s, teamSelfId()) : undefined);
  const displayTitle = directPerson?.name ?? fullSessionTitle(s.title, eventsTitle ?? draftTitleSource(s));
  const draftMark = sessionDraftMark(s, s.id === activeSessionId);
  const draftLabel = tr("sidebar.sessionlist.draft");
  const leadDescription = conversation ? undefined : statusDescription(rowStatus, opening);
  // One decision for the state column's mark and the row's data-lead flag.
  const leadMark = sessionLeadMark({ status: rowStatus, opening, conversation, pinned: s.pinned !== undefined, kind: kind !== undefined });
  const pinnedLabel = tr("sidebar.sessionlist.pinnedChats");
  const actionsLabel = tr("sidebar.sessionlist.actionsForValue", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") });
  const checkedLabels = s.labelIds ?? [];
  const normalizedLabelQuery = labelQuery.trim().toLocaleLowerCase(getLocale());
  const visibleLabels = normalizedLabelQuery === ""
    ? labels
    : labels.filter((label) => label.name.toLocaleLowerCase(getLocale()).includes(normalizedLabelQuery));
  const labelEntries: MenuEntry[] = labels.length > INLINE_LABEL_LIMIT
    ? [{
        id: "labels",
        label: tr("sidebar.sessionlist.labelsMenu"),
        icon: TagIcon,
        onSelect: () => {
          setLabelQuery("");
          setLabelPickerOpen(true);
        },
      }]
    : labels.map((l): MenuEntry => ({
        id: `label-${l.id}`,
        label: l.name,
        kind: "checkbox",
        checked: checkedLabels.includes(l.id),
        swatch: l.color,
        onSelect: () => void toggleLabel(l.id),
      }));
  // Rename, archive, delete and sharing changes need manage access; a chat
  // shared with less offers only what the reader may do.
  const manage = canManageSession(s);
  const verbs = sessionVerbs(s, manage);
  const projects = getState().projectRegistry.projects;
  // To another project, or to another checkout of this one.
  const movable = canMoveSession(s, projects) || (otherCheckouts && canMoveSessionAnywhere(s, projects));
  // Moving works from the open chat's row too, which can't open beside itself.
  const moveDraggable = movable && !selectMode && rowDragPointer;
  // Any row, the open chat's too, can be dropped on one of its project's folders.
  const fileDraggable = fileable && !selectMode && rowDragPointer;
  const rowDraggable = splitDraggable || moveDraggable || fileDraggable;
  // A conversation is shared by nature; its lead mark already says so.
  const sharedLabel = conversation || !chatReadByOthers(s) ? undefined : sharingMarkerLabel(s.sharing);
  const closeRowMenu = () => {
    setMenuOpen(false);
    requestAnimationFrame(() => (menuReturnRef.current ?? menuTriggerRef.current)?.focus());
  };
  // Project, folder, checkout and isolated workspace: one Move to list.
  const moveEntry = useSessionMoveEntry({
    sessionId: s.id,
    status: s.status,
    toProject: movable ? () => openSessionMove(s.id) : undefined,
    closeMenu: closeRowMenu,
    icon: true,
  });
  const menuEntries: MenuEntry[] = [
    ...(verbs.rename ? [{ id: "rename", label: tr("common.rename"), icon: EditIcon, onSelect: () => { setTitle(s.title); setRenaming(true); } } satisfies MenuEntry] : []),
    ...(!s.isolation ? [{
      id: "fork",
      label: tr("sidebar.sessionlist.fork"),
      icon: ForkIcon,
      onSelect: () => void forkSession(s.id).catch((e) => setFailureError(friendlyError(tr("common.error"), e), e, "Fork chat")),
    } satisfies MenuEntry] : []),
    // Someone else can read this chat: take the next words somewhere they can't.
    ...(chatReadByOthers(s) && s.sharing?.access !== "view" ? [{
      id: "continue-private",
      label: tr("privateRoom.continue"),
      icon: LockIcon,
      onSelect: () => void continuePrivately(s),
    } satisfies MenuEntry] : []),
    ...(splitAvailable ? [{
      id: "split",
      label: tr("split.openBeside"),
      icon: SplitViewIcon,
      onSelect: () => { prefetchSessionTail(s.id); openSessionInSplit(s.id); },
      ...(rowDragPointer ? { hint: tr("split.altClickHint") } : {}),
    } satisfies MenuEntry] : []),
    ...(windowAvailable ? [{
      id: "new-window",
      label: tr("window.openChat"),
      icon: NewWindowIcon,
      onSelect: openInWindow,
      ...(rowDragPointer ? { hint: tr("window.shiftClickHint") } : {}),
    } satisfies MenuEntry] : []),
    ...moveEntry,
    { id: "copy", label: tr(copyTarget.link ? "sidebar.sessionlist.copySessionLink" : "sidebar.sessionlist.copySessionId"), icon: copyTarget.link ? LinkIcon : CopyIcon, onSelect: () => void copySession() },
    { id: "export-markdown", label: tr("sidebar.sessionlist.exportMarkdown"), icon: MarkdownIcon, onSelect: () => void exportSessionMarkdown(s.id) },
    {
      id: "pin",
      label: s.pinned ? tr("sidebar.sessionlist.unpin") : tr("sidebar.sessionlist.pinToTop"),
      icon: PinIcon,
      onSelect: () => onTogglePin(s),
    },
    ...(s.sharing && verbs.share ? [{
      id: "share",
      label: manage ? tr("sharing.share") : tr("sharing.whoHasAccess"),
      icon: SharedIcon,
      onSelect: () => openSessionSharing(s.id),
    } satisfies MenuEntry] : []),
    ...chatMuteEntry(s, () => void toggleMute(), { icon: true }),
    ...chatExitEntries(s, { manage, canArchive: verbs.archive, canDelete: verbs.delete, icons: true }, {
      archive: () => void quickArchive(),
      restore: () => void restoreSession(s.id).then(onChanged).catch((e) => setFailureError(friendlyError(tr("common.error"), e), e, "Restore chat")),
      remove: () => void quickDelete(),
      run: (action) => void action().then(onChanged).catch((e) => setFailureError(friendlyError(tr("common.error"), e), e, "Update chat")),
    }),
    ...(labels.length > 0 ? [{ heading: tr("sidebar.sessionlist.labels") }] : []),
    ...labelEntries,
  ];
  const openRowMenu = () => {
    menuReturnRef.current = sessionBtnRef.current;
    setMenuOpen(true);
  };

  return (
    <div
      className={`session-row ${rowStatus.kind}${draftMark ? " draft" : ""}${contextLabel ? " search-result" : ""} ${s.id === activeSessionId ? "active" : ""} ${s.status === "archived" ? "archived" : ""}${s.pinned ? " pinned" : ""}${menuOpen ? " menu-open" : ""}${shiftQuick && !renaming ? " shift-quick" : ""}${selectMode ? " selecting" : ""}${subagents ? " has-subagents" : ""}${subagents?.expanded ? " subagents-open" : ""}`}
      style={swipeX === null ? undefined : { "--session-swipe-x": `${swipeX}px` } as CSSProperties}
      data-swipe={swipeX !== null ? "dragging" : swipeRevealed ? "revealed" : "closed"}
      data-lead={sessionLeadState(leadMark, selectMode)}
      data-draft-landing={s.id}
      onPointerDown={startSwipe}
      onPointerMove={moveSwipe}
      onPointerUp={finishSwipe}
      onPointerCancel={cancelSwipe}
      onContextMenu={(event) => {
        event.preventDefault();
        openRowMenu();
      }}
    >
      {selectMode && (
        <input
          type="checkbox"
          className="session-check"
          checked={selected}
          aria-label={tr("sidebar.sessionlist.selectValue", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })}
          onChange={() => onToggleSelect(s.id)}
        />
      )}
      {renaming ? (
        <input
          className="session-rename-input"
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          {...renameKeys}
        />
      ) : (
        <SessionHoverCard
          title={displayTitle}
          projectName={projectName}
          branch={branch}
          path={workspacePath}
          isolated={isIsolatedSession(s)}
          repositories={repositoryMark?.repositories}
          {...(leadDescription ? { status: { label: leadDescription, tone: opening ? "working" as const : rowStatus.kind } } : {})}
        >
          <button
            ref={sessionBtnRef}
            className="session-btn"
            aria-describedby={[leadDescription ? statusId : "", s.pinned ? pinnedId : "", projectMark ? projectMarkId : "", repositoryMark ? repositoryMarkId : ""].filter(Boolean).join(" ") || undefined}
            aria-current={s.id === activeSessionId ? "true" : undefined}
            aria-expanded={swipeRevealed}
            aria-busy={opening || undefined}
            aria-label={selectMode
              ? tr("sidebar.sessionlist.selectValue", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })
              : tr("sidebar.sessionlist.openValue", { displayTitle: draftMark ? `${displayTitle}, ${draftLabel}` : displayTitle })}
            aria-pressed={selectMode ? selected : undefined}
            onPointerEnter={() => prefetchSessionTail(s.id)}
            onPointerDown={(event) => {
              if (event.pointerType === "touch") prefetchSessionTail(s.id);
            }}
            onClick={(event) => {
              if (longPressOpenedRef.current || swipeConsumedRef.current) {
                event.preventDefault();
                longPressOpenedRef.current = false;
                swipeConsumedRef.current = false;
                return;
              }
              if (swipeRevealed) {
                event.preventDefault();
                setSwipeRevealed(false);
                return;
              }
              // While selecting, the whole row is the selection target: a
              // click on the title toggles the row instead of opening it.
              if (selectMode) {
                onToggleSelect(s.id);
                return;
              }
              // Shift-click opens the chat in a window of its own, as a
              // browser opens a link; Alt-click shows it beside the open one.
              if (event.shiftKey && windowAvailable) {
                event.preventDefault();
                openInWindow();
                return;
              }
              if (event.altKey && splitAvailable) {
                event.preventDefault();
                prefetchSessionTail(s.id);
                openSessionInSplit(s.id);
                return;
              }
              markSessionPerformance("session_click", s.id);
              onOpen(s.id);
            }}
            onDoubleClick={() => { if (verbs.rename && !selectMode) { setTitle(s.title); setRenaming(true); } }}
            // A row dragged onto the workspace opens beside the open chat.
            // Dragged onto a project row, it moves there; onto a folder, it
            // is filed there.
            draggable={rowDraggable ? true : undefined}
            onDragStart={rowDraggable ? (event) => {
              if (splitDraggable) {
                setDragSession(event.dataTransfer, s.id);
                prefetchSessionTail(s.id);
              }
              if (moveDraggable) beginSessionMoveDrag(event.dataTransfer, s);
              if (fileDraggable) setDragSessionFile(event.dataTransfer, s);
              const moves = moveDraggable || fileDraggable;
              event.dataTransfer.effectAllowed = splitDraggable && moves ? "linkMove" : moves ? "move" : "link";
            } : undefined}
            onDragEnd={rowDraggable ? () => {
              if (moveDraggable) endSessionMoveDrag();
              endDragSessionFile();
            } : undefined}
            onTouchStart={startLongPress}
            onTouchEnd={cancelLongPress}
            onTouchCancel={cancelLongPress}
            onTouchMove={cancelLongPress}
            onKeyDown={(event) => {
              if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                openRowMenu();
              } else if (subagents && (event.key === "ArrowRight" || event.key === "ArrowLeft")
                && subagents.expanded !== (event.key === "ArrowRight")) {
                event.preventDefault();
                subagents.onToggle();
              }
            }}
          />
        </SessionHoverCard>
      )}
      {/* The open button above is the row's full-size hit surface; this body
          only paints. Keeping it outside the button lets the subagent
          disclosure sit right after the title as a real, separate control.
          Fixed columns: state mark | title (+ disclosure) | meta. */}
      {!renaming && (
        <span className="session-row-body">
          <span className="session-lead" id={statusId}>
            {leadDescription && <span className="sr-only">{leadDescription}</span>}
            <LeadMark mark={leadMark} projectMark={projectMark} kindIcon={kind?.icon} />
          </span>
          {/* Pinned-ness is named here whatever the state column shows, since
              live state hides the lead pin. */}
          {s.pinned && <span className="sr-only" id={pinnedId}>{pinnedLabel}</span>}
          {projectMark && <span className="sr-only" id={projectMarkId}>{tr("sidebar.sessionlist.projectValue", { name: projectMark.name })}</span>}
          <span className="session-title">
            <span className="session-title-text" data-private="">{displayTitle}</span>
            {subagents && (
              <button
                type="button"
                className="session-subagent-toggle"
                data-activity={subagentActivityTone(subagents.activity)}
                aria-expanded={subagents.expanded}
                aria-label={`${subagents.expanded ? tr("sidebar.sessionlist.collapse") : tr("sidebar.sessionlist.expand")}: ${subagentActivityLabel(subagents.activity)}`}
                title={subagentActivityLabel(subagents.activity)}
                onClick={subagents.onToggle}
              >
                <Icon.chevronRight />
                <SubagentCount activity={subagents.activity} className="session-subagent-count" />
              </button>
            )}
          </span>
          {contextLabel && <span className="session-search-context">{contextLabel}</span>}
          <span className="session-status-zone">
            {pinnedWorktreeLabel && !conversation && rowStatus.kind === "regular" && (
              <span
                className="session-worktree-label"
                title={pinnedWorktreeLabel}
                aria-label={pinnedWorktreeLabel}
              >
                <Icon.branch />
                {pinnedWorktreeLabel.length <= 12 && <span>{pinnedWorktreeLabel}</span>}
              </span>
            )}
            {repositoryMark && (
              <RepositoryMark id={repositoryMarkId} repositories={repositoryMark.repositories} active={repositoryMark.active} />
            )}
            {!conversation && <ElapsedBadge status={rowStatus} />}
            {besideMark && (
              <span className="session-place-mark" role="img" title={tr("split.markBeside")} aria-label={tr("split.markBeside")}>
                <UiIcon icon={SplitViewIcon} size="sm" />
              </span>
            )}
            {windowMark && (
              <span className="session-place-mark" role="img" title={tr("window.markOpen")} aria-label={tr("window.markOpen")}>
                <UiIcon icon={NewWindowIcon} size="sm" />
              </span>
            )}
            {draftMark && <span aria-hidden="true" className="session-draft-slot"><Badge tone="accent" className="session-draft-mark">{draftLabel}</Badge></span>}
            <span className="session-identity">
              <SlotHost
                slot="session.list.badges"
                context={{ sessionId: s.id, questions: s.attention?.questions ?? 0, permissions: s.attention?.permissions ?? 0 }}
              />
              {unreadMessages > 0 && (
                <span
                  className="session-unread-count"
                  role="img"
                  title={tr("sidebar.sessionlist.unreadMessages", { count: unreadMessages })}
                  aria-label={tr("sidebar.sessionlist.unreadMessages", { count: unreadMessages })}
                >{unreadBadgeText(unreadMessages)}</span>
              )}
              {hasMentionAttention(s) && (
                <span
                  className="session-mention-badge"
                  role="img"
                  title={tr("sidebar.sessionlist.mentionedYou")}
                  aria-label={tr("sidebar.sessionlist.mentionedYou")}
                ><UiIcon icon={MentionIcon} size="sm" /></span>
              )}
              {sharedLabel && (
                <span className="session-shared-icon" title={sharedLabel} aria-label={sharedLabel} role="img">
                  <UiIcon icon={SharedIcon} size="sm" />
                </span>
              )}
            </span>
          </span>
        </span>
      )}
      {!renaming && (
        <Menu
          label={actionsLabel}
          title={[displayTitle, pinnedWorktreeLabel, repositoryMark ? repositoryMarkLabel(repositoryMark.repositories) : ""].filter(Boolean).join(" · ")}
          align="end"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          returnFocusRef={menuReturnRef}
          flat
          compact
          entries={menuEntries}
          footer={<SlotHost slot="sidebar.session.actions" context={{
            sessionId: s.id,
            status: s.status,
            closeMenu: closeRowMenu,
          }} />}
        >
          {(trigger) => (
            <button
              {...trigger}
              ref={(node) => {
                menuTriggerRef.current = node;
                const ref = trigger.ref;
                if (typeof ref === "function") ref(node);
                else if (ref && typeof ref === "object") ref.current = node;
              }}
              type="button"
              className="session-menu-trigger"
              title={actionsLabel}
              aria-label={actionsLabel}
              onClick={() => {
                menuReturnRef.current = null;
                tapFeedback();
                setSwipeRevealed(false);
                trigger.onClick();
              }}
            >
              <Icon.more />
            </button>
          )}
        </Menu>
      )}
      <ResponsiveOverlay
        open={labelPickerOpen}
        title={tr("sidebar.sessionlist.labels")}
        desktop="dialog"
        dialogSize="sm"
        anchorRef={menuTriggerRef}
        align="end"
        side="down"
        className="session-label-picker"
        restoreFocusRef={menuTriggerRef}
        onClose={() => setLabelPickerOpen(false)}
      >
        <TextInput
          className="session-label-search"
          type="search"
          value={labelQuery}
          placeholder={tr("sidebar.sessionlist.searchLabels")}
          aria-label={tr("sidebar.sessionlist.searchLabels")}
          onChange={(event) => setLabelQuery(event.target.value)}
        />
        {visibleLabels.length > 0 ? (
          <div className="session-label-options">
            {visibleLabels.map((label) => (
              <Checkbox
                key={label.id}
                className="session-label-option"
                checked={checkedLabels.includes(label.id)}
                onChange={() => void toggleLabel(label.id)}
                label={(
                  <span className="session-label-option-copy">
                    <span className="session-label-swatch" style={{ background: label.color }} aria-hidden="true" />
                    <span>{label.name}</span>
                  </span>
                )}
              />
            ))}
          </div>
        ) : (
          <EmptyState
            variant="compact"
            title={tr("sidebar.sessionlist.noLabelsMatch")}
          />
        )}
      </ResponsiveOverlay>
      {!renaming && manage && (swipeX !== null || swipeRevealed || shiftQuick) && (
        <span className="session-quick">
          {s.status !== "archived" && verbs.archive && (
            <button
              className="session-quick-btn"
              title={tr("sidebar.sessionlist.archiveValue2", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })}
              aria-label={tr("sidebar.sessionlist.archiveValue2", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })}
              onClick={shiftQuick && swipeX === null && !swipeRevealed
                ? () => void quickArchive({ deliberate: true })
                : () => void quickArchive()}
            ><Icon.download /></button>
          )}
          <button
            className="session-quick-btn danger"
            title={tr("sidebar.sessionlist.deleteValue", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })}
            aria-label={tr("sidebar.sessionlist.deleteValue", { value: sessionDisplayTitle(s) || tr("sidebar.sessionlist.session") })}
            onClick={shiftQuick && swipeX === null && !swipeRevealed ? shiftQuickDelete : quickDelete}
          >✕</button>
        </span>
      )}
    </div>
  );
}

export default function SessionList({
  projectId,
  query = "",
  attentionOnly = false,
  selectMode = false,
  selectedSessionIds = new Set<string>(),
  onToggleSelected = () => {},
  searchMode = false,
  searchProjectName = "",
  dateFilter = EMPTY_SESSION_DATE_FILTER,
  leadingExclude,
  pinnedAbove = false,
  hidden,
  quietWhenEmpty = false,
}: {
  projectId: string;
  query?: string;
  attentionOnly?: boolean;
  selectMode?: boolean;
  selectedSessionIds?: ReadonlySet<string>;
  onToggleSelected?: (id: string) => void;
  searchMode?: boolean;
  searchProjectName?: string;
  dateFilter?: SessionDateFilter;
  /** `sidebar.project.leading` contributions not drawn here (hidden, or
   *  shown under their action row). */
  leadingExclude?: readonly string[];
  /** The navigator draws every pinned chat in its Pinned group above the
   *  projects (`PinnedSessions`), so this list leaves its own out. They still
   *  count as listed, so their subagents stay with them instead of turning
   *  into rows of this list. Search results keep theirs. */
  pinnedAbove?: boolean;
  /** Chats of this project another part of the navigator already shows (a
   *  direct chat is its person's row in Team). */
  hidden?: (session: SessionProjection) => boolean;
  /** Say nothing when there is no chat to list, instead of "No chats yet". */
  quietWhenEmpty?: boolean;
}) {
  const sessionsRaw = useStore((st) => st.sessions);
  const pendingSends = useStore((st) => st.pendingSends);
  const activeSessionId = useStore((st) => st.activeSessionId);
  // While a package page (an agent) owns the canvas, no chat row is current.
  const pageOpen = useStore((st) => st.activePage !== null);
  const currentSessionId = pageOpen ? null : activeSessionId;
  const sessions = useMemo(
    () => sessionsRaw.map((session) => overlaySessionProjection(session, pendingSends) ?? session),
    // The overlay derives attention from cached events only for the open session.
    [sessionsRaw, pendingSends, activeSessionId],
  );
  const project = useStore((st) => st.projectRegistry.projects.find((candidate) => candidate.id === projectId));
  // A project whose template keeps its own menu (projectNavigator.ts) lists no
  // chats here: only its package's rows. A search lists them as usual.
  useProjectNavigatorVersion();
  const homeNav = searchMode ? undefined : projectHomeNavigator(project);
  // Repository chips: a multi-repository project's list can be narrowed to the
  // chats scoped to one repository (repositoryFilter.ts).
  const filterRepositories = useMemo(() => filterRepositoriesOf(project), [project]);
  const storedRepositoryFilter = useRepositoryFilter(projectId, project);
  const activeRepository = filterRepositories.length > 0 ? storedRepositoryFilter : undefined;
  const projectRepositoryIds = useMemo(() => filterRepositories.map((repository) => repository.id), [filterRepositories]);
  const openingSessionId = useStore((st) => st.openingSessionId);
  const eventsTitles = useEventsTitles();
  const relativeTime = useStore((st) => st.settings.relativeTime);
  const defaultVisibleSessionCount = useStore((st) => st.settings.defaultVisibleSessionCount);
  const grouping = useSessionGrouping();
  const sessionSort = useSessionSortMode();
  const containerDefinition = useSessionContainers();
  const containerOpen = useContainerOpen();
  const [containerDropOver, setContainerDropOver] = useState<string | null>(null);
  // A right-click on a folder heading opens the package's menu for it.
  const [containerMenuAsk, setContainerMenuAsk] = useState<{ key: string; count: number } | null>(null);
  // A drag that ends anywhere (dropped, cancelled with Escape) lets go of the
  // folder it lit up; dragleave alone misses a cancel.
  const folderDropLit = containerDropOver !== null;
  useEffect(() => {
    if (!folderDropLit) return;
    const clear = () => setContainerDropOver(null);
    window.addEventListener("dragend", clear, true);
    window.addEventListener("drop", clear, true);
    return () => {
      window.removeEventListener("dragend", clear, true);
      window.removeEventListener("drop", clear, true);
    };
  }, [folderDropLit]);
  const shellMode = useShellMode();
  const sidebarViewMode = useSidebarViewMode();
  // The project rail now renders in compact drawers too, so pagination follows
  // the persisted presentation regardless of shell width. The account setting
  // supplies the baseline; project-local expansion is restored separately.
  const sessionViewMode = sidebarViewMode;
  const initialVisibleSessions = defaultVisibleSessionCount;
  const [labels, setLabels] = useState<WorkspaceLabel[]>([]);
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [collapsed, setCollapsed] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [expandedSubagents, setExpandedSubagents] = useState<ReadonlySet<string>>(new Set());
  // How many delegated children each parent lists; absent = one batch.
  const [childCounts, setChildCounts] = useState<ReadonlyMap<string, number>>(new Map());
  const summaryQuery = useMemo(() => {
    const from = dateFilter.mode === "date" ? dateFilter.date : dateFilter.mode === "range" ? dateFilter.from : "";
    const to = dateFilter.mode === "date" ? dateFilter.date : dateFilter.mode === "range" ? dateFilter.to : "";
    return { projectId, query: query || undefined, attentionOnly, archived: false,
      ...(from ? { fromTime: new Date(`${from}T00:00:00`).getTime() } : {}),
      ...(to ? { toTime: new Date(`${to}T23:59:59.999`).getTime() } : {}),
      // The server applies the chip too, so a page is never mostly hidden rows.
      ...(activeRepository ? { repositoryId: activeRepository } : {}),
    };
  }, [projectId, query, attentionOnly, dateFilter, activeRepository]);
  const pages = useSessionSummaryPages(summaryQuery);
  const [visibleCounts, setVisibleCounts] = useState<ReadonlyMap<string, number>>(() => new Map());
  const [removeTarget, setRemoveTarget] = useState<Worktree | null>(null);
  const [removalSessions, setRemovalSessions] = useState<SessionProjection[] | null>(null);
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removePhase, setRemovePhase] = useState<"confirm" | "dirty">("confirm");
  const [dirtyChanges, setDirtyChanges] = useState(0);
  useEffect(() => {
    setRemovalSessions(null);
    if (!removeTarget) return;
    const controller = new AbortController();
    void collectSessionSummaries(api.listSessionSummaries, { projectId, worktreePath: removeTarget.path }, controller.signal)
      .then((rows) => { if (!controller.signal.aborted) setRemovalSessions(rows.filter((row) => !isIsolatedSession(row))); })
      .catch((error) => { if (!controller.signal.aborted) setFailureError(friendlyError(tr("sidebar.sessionlist.couldnTRemoveTheWorktree"), error), error, "Remove worktree"); });
    return () => controller.abort();
  }, [projectId, removeTarget]);
  // Shift-key customization mode is a desktop mouse-only affordance: shift+hover
  // reveals Archive/Delete on a row. Landscape-wide tablets still use
  // shellMode "wide", but useShiftArmed refuses any-pointer:coarse devices so
  // a virtual/bluetooth Shift cannot paint every row as if the modifier were
  // held; compact/touch shells keep swipe + menu only.
  const shiftArmed = useShiftArmed();
  const shiftQuick = shiftArmed && shellMode === "wide" && !selectMode;

  useEffect(() => {
    setVisibleCounts(new Map());
  }, [projectId, sessionViewMode, initialVisibleSessions]);
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (hydratedRef.current) return;
    hydratedRef.current = true;
    if (projectSessions.length === 0) void ensureSessionsListed(projectId);
  }, [projectId]);
  // Worktrees appear and disappear outside this sidebar — created by the Git
  // UI, by an agent, by a shell. The server bumps this project's topology
  // revision when that happens, so the list re-reads without a reload.
  const worktreeTopology = useStore((st) => st.worktreeTopology[projectId] ?? 0);
  // The people room holds chats between people: no folder, so no worktrees.
  const peopleRoom = useStore((st) =>
    isPeopleRoom(st.projectRegistry.projects.find((candidate) => candidate.id === projectId)));
  const reloadOrg = () => {
    void api.listLabels().then(setLabels);
    if (!peopleRoom) void api.listWorktrees(projectId).then(setWorktrees);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(reloadOrg, [projectId, worktreeTopology, peopleRoom]);

  const onChanged = () => {
    void refreshSessions(projectId);
    reloadOrg();
  };

  const laneSessions = useLaneSessions(sessions);
  const projectSessions = useMemo(
    () => laneSessions
      .filter((s) => s.projectId === projectId && !hidden?.(s))
      .sort(compareSessionNavigation),
    [laneSessions, projectId, hidden],
  );
  const projectSessionsById = useMemo(
    () => new Map(projectSessions.map((session) => [session.id, session])),
    [projectSessions],
  );
  const terms = useMemo(() => searchTerms(query), [query]);
  const matchesFilters = (session: SessionProjection) => {
    if (terms.length && !sessionMatchesSearch(session, terms)) return false;
    if (activeRepository && !sessionMatchesRepositoryFilter(session, activeRepository, projectRepositoryIds, projectSessionsById)) return false;
    if (!sessionMatchesDateFilter(session, dateFilter)) return false;
    return !attentionOnly || sessionNeedsAttention(session);
  };
  const matchingActive = projectSessions.filter((s) => s.status !== "archived" && matchesFilters(s));
  const mainWorktree = worktrees.find((worktree) => worktree.isMain);
  const linkedWorktrees = worktrees.filter((worktree) => !worktree.isMain && !isManagedIsolationBranch(worktree.branch)).length;
  // A chat of this project dragged from a worktree may land on the main
  // checkout even when no chat lives there yet: the drop strip shows mid-drag.
  const draggedSession = useDraggedSession();
  const checkoutDropOver = useCheckoutDropOver(projectId);
  const mainDropOffered = !!draggedSession && draggedSession.projectId === projectId && !!draggedSession.worktreePath;
  const checkoutDropProps = (key: string) => ({
    "data-session-drop-checkout": key,
    "data-session-drop-checkout-project": projectId,
    "data-session-drop-over": checkoutDropOver === key ? "true" : undefined,
  });
  const worktreeKey = (session: SessionProjection): string =>
    !session.worktreePath || session.worktreePath === mainWorktree?.path || isIsolatedSession(session)
      ? SESSION_MAIN_WORKTREE_KEY
      : session.worktreePath;

  const visibleCountFor = (key: string): number => visibleCounts.get(key)
    ?? getVisibleSessionCount(projectId, sessionViewMode, initialVisibleSessions, key);
  const updateVisibleCount = (key: string, next: number): void => {
    setVisibleCounts((previous) => {
      const updated = new Map(previous);
      updated.set(key, next);
      return updated;
    });
    setVisibleSessionCount(projectId, sessionViewMode, next, key);
  };

  // A package's containers (session folders) hold their chats at the top of
  // the project; the rest stay loose in the worktree lists below. A search
  // lists flat results instead.
  const containers = containerDefinition && !searchMode ? containerDefinition.containersOf(projectId) : null;
  const filedIn = containers && containerDefinition ? containerKeyOf(containers, containerDefinition) : null;
  // Pinned chats belong to one project-level section, rather than their
  // individual worktree buckets. This keeps them at the top even when their
  // worktree is collapsed or appears later in the list. A pinned chat filed in
  // a folder is listed in that folder instead, pinned to its top: a chat moved
  // into a folder always shows there.
  const allPinned = sortPinnedSessions(matchingActive);
  const pinned = filedIn ? allPinned.filter((session) => filedIn(session) === undefined) : allPinned;
  const pinnedFiled = filedIn ? allPinned.filter((session) => filedIn(session) !== undefined) : [];
  const unpinnedActive = matchingActive.filter((session) => session.pinned === undefined);
  const orderedActive = [...allPinned, ...unpinnedActive];

  // Delegated children (subagents, workflow units) ride inside their listed
  // parent's disclosure and never take a row, or a page slot, of their own.
  // A pinned child keeps its pinned row instead.
  const unpinnedChildren = useMemo(
    () => unpinnedActive.filter((session) => !!session.parentId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [unpinnedActive.map((session) => `${session.id}>${session.parentId ?? ""}`).join(",")],
  );
  const parentPending = useSessionParentPending(unpinnedChildren);
  const listedIds = new Set(matchingActive.map((session) => session.id));
  const nestedChildren = new Map([...childrenByParent(matchingActive)]
    .map(([parentId, children]) => [parentId, children.filter((child) => child.pinned === undefined)] as const)
    .filter(([, children]) => children.length > 0));
  const navigatorRoots = unpinnedActive.filter((session) => isNavigatorRoot(session, listedIds, parentPending));
  const containerLayout = containers && filedIn
    ? arrangeContainers(containers, [...pinnedFiled, ...navigatorRoots], filedIn)
    : null;
  // A row can be dragged onto a folder whenever the project draws one.
  const fileable = !!containerDefinition?.drop && !!containers && containers.length > 0;
  const unpinnedRoots = containerLayout ? containerLayout.loose : navigatorRoots;
  // A narrowed list hides the containers with nothing that matches.
  const listNarrowed = attentionOnly || !!activeRepository || dateFilter.mode === "date" || dateFilter.mode === "range";
  const listedById = new Map(matchingActive.map((session) => [session.id, session]));
  // The open chat may be a nested child: its ancestors open around it and its
  // top ancestor holds a visible slot.
  const activeAncestors = listedAncestors(activeSessionId, listedById);
  const activeRootId = activeAncestors.at(-1) ?? activeSessionId;
  const activeAncestorsKey = activeAncestors.join(",");
  useEffect(() => {
    if (!activeAncestorsKey) return;
    setExpandedSubagents((previous) => {
      const missing = activeAncestorsKey.split(",").filter((id) => !previous.has(id));
      return missing.length ? new Set([...previous, ...missing]) : previous;
    });
  }, [activeSessionId, activeAncestorsKey]);

  const allByWorktree = new Map<string, SessionProjection[]>();
  for (const session of unpinnedRoots) {
    const key = worktreeKey(session);
    allByWorktree.set(key, [...(allByWorktree.get(key) ?? []), session]);
  }
  // Grouped then sorted before paging, so the first page holds the leading groups.
  for (const [key, grouped] of allByWorktree) allByWorktree.set(key, arrangeSessions(grouped, grouping, sessionSort));

  const selectedActive = unpinnedRoots.find((session) => session.id === activeRootId);
  const visibleByWorktree = new Map<string, SessionProjection[]>();
  for (const [key, sessionsForWorktree] of allByWorktree) {
    const limit = searchMode ? sessionsForWorktree.length : visibleCountFor(key);
    let visible = sessionsForWorktree.slice(0, limit);
    if (
      !searchMode
      && selectedActive
      && worktreeKey(selectedActive) === key
      && !visible.some((session) => session.id === selectedActive.id)
    ) {
      visible = visible.length > 0
        ? [...visible.slice(0, -1), selectedActive]
        : [selectedActive];
    }
    visibleByWorktree.set(key, arrangeSessions(visible, grouping, sessionSort));
  }
  // A remembered expansion can exceed the first summary page after a reload;
  // keep paging until the primary checkout can fill the count the user chose.
  const mainLoadedCount = allByWorktree.get(SESSION_MAIN_WORKTREE_KEY)?.length ?? 0;
  const mainWantedCount = searchMode ? 0 : visibleCountFor(SESSION_MAIN_WORKTREE_KEY);
  const autoPageFailedRef = useRef(false);
  useEffect(() => { autoPageFailedRef.current = false; }, [summaryQuery]);
  useEffect(() => {
    if (autoPageFailedRef.current || !pages.hasMore || pages.busy || mainWantedCount <= mainLoadedCount) return;
    void pages.more().then((ok) => { if (!ok) autoPageFailedRef.current = true; });
  }, [pages.hasMore, pages.busy, mainWantedCount, mainLoadedCount]);
  const archived = projectSessions.filter((s) => s.status === "archived" && matchesFilters(s));
  const hasArchived = useHasArchivedSessions(projectId, !searchMode);
  const sessionsForRemoval = removalSessions ?? [];

  // A project's checkout is its root, not another branch in the navigation.
  // Only linked worktrees get their own expandable subtrees.
  const mainSessions = visibleByWorktree.get(SESSION_MAIN_WORKTREE_KEY) ?? [];
  const allMainSessions = allByWorktree.get(SESSION_MAIN_WORKTREE_KEY) ?? [];
  const knownWorktreePaths = new Set(worktrees.filter((worktree) => !worktree.isMain).map((worktree) => worktree.path));
  const allWorktreeGroups = [
    ...worktrees.filter((worktree) => !worktree.isMain).map((worktree) => ({
      key: worktree.path,
      label: namedBranch(worktree.branch) || worktreeLabel(null, worktree.path),
      sessions: visibleByWorktree.get(worktree.path) ?? [],
      allSessions: allByWorktree.get(worktree.path) ?? [],
      worktree,
    })),
    ...[...allByWorktree.entries()]
      .filter(([path]) => path !== SESSION_MAIN_WORKTREE_KEY && !knownWorktreePaths.has(path))
      .map(([path, allSessions]) => ({
        key: path,
        label: worktreeLabel(allSessions[0]?.branch ?? null, path),
        sessions: visibleByWorktree.get(path) ?? [],
        allSessions,
        worktree: null,
      })),
  ];
  // Narrowed to one repository, a linked worktree without a matching chat
  // would only be an empty heading.
  const worktreeGroups = activeRepository
    ? allWorktreeGroups.filter((group) => group.allSessions.length > 0)
    : allWorktreeGroups;

  const togglePin = async (session: SessionProjection) => {
    try {
      await toggleSessionPin(
        session,
        projectSessions.filter((candidate) => candidate.status !== "archived" && candidate.pinned !== undefined),
      );
      successFeedback();
      onChanged();
    } catch (error) {
      setFailureError(friendlyError(tr("common.error"), error), error, "Update chat");
    }
  };

  const groupLabelContext = { relativeTime, locale: getLocale(), now: Date.now() };
  const groupHeading = (label: string | null) => label && (
    <div className="session-date-divider" role="separator" aria-label={label}>
      <span>{label}</span>
    </div>
  );

  const row = (
    s: SessionProjection,
    contextLabel?: string,
    pinnedWorktreeLabel?: string,
    subagents?: SubagentDisclosure,
  ) => {
    const checkout = s.worktreePath
      ? worktrees.find((worktree) => worktree.path === s.worktreePath)
      : mainWorktree;
    const markedRepositories = sessionRepositoryMark(s, filterRepositories);
    return (
      <SessionRow
        key={s.id}
        s={s}
        activeSessionId={currentSessionId}
        labels={labels}
        eventsTitle={eventsTitles.get(s.id)}
        opening={openingSessionId === s.id}
        selectMode={selectMode}
        selected={selectedSessionIds.has(s.id)}
        onToggleSelect={onToggleSelected}
        onChanged={onChanged}
        // The compact drawer closes only after activation resolves;
        // a failure leaves it open with the existing error path.
        onOpen={(id) => void openSession(id).then(() => {
          if (getState().sidebarOpen) setSidebarOpen(false);
        })}
        onTogglePin={(session) => void togglePin(session)}
        projectName={project?.name || searchProjectName}
        branch={s.branch ?? checkout?.branch}
        workspacePath={s.worktreePath ?? checkout?.path ?? project?.path}
        contextLabel={contextLabel}
        pinnedWorktreeLabel={pinnedWorktreeLabel}
        shiftQuick={shiftQuick}
        subagents={subagents}
        repositoryMark={markedRepositories ? { repositories: markedRepositories, active: activeRepository } : undefined}
        otherCheckouts={linkedWorktrees > 0}
        fileable={fileable}
      />
    );
  };
  const repositoryChips = filterRepositories.length > 0 && (
    <RepositoryFilterChips projectId={projectId} repositories={filterRepositories} active={activeRepository} />
  );

  const worktreeNameForSession = (session: SessionProjection): string => {
    const key = worktreeKey(session);
    // A branch name is never translated; "Main" names the checkout only when
    // its branch is unknown. An isolated chat's own branch is internal.
    if (key === SESSION_MAIN_WORKTREE_KEY) {
      return (!isIsolatedSession(session) && namedBranch(session.branch))
        || namedBranch(mainWorktree?.branch)
        || tr("sidebar.sessionlist.mainWorktree");
    }
    return namedBranch(session.branch)
      || namedBranch(worktrees.find((worktree) => worktree.path === key)?.branch)
      || worktreeLabel(null, key);
  };
  const startInWorktree = (key: string) => {
    startFreshSession(projectId, key === "__main__" ? {} : { worktreePath: key });
    if (getState().sidebarOpen) setSidebarOpen(false);
  };
  const subagentsExpanded = (id: string): boolean => expandedSubagents.has(id);
  const setChildCount = (parentId: string, count: number, focus: "more" | "less"): void => {
    setChildCounts((previous) => new Map(previous).set(parentId, count));
    // The button that was pressed may unmount; keep focus on its sibling.
    requestAnimationFrame(() => {
      const scope = [...document.querySelectorAll<HTMLElement>("[data-children-pager]")]
        .find((node) => node.dataset.childrenPager === parentId);
      const target = scope?.querySelector<HTMLElement>(`[data-children-${focus}]`)
        ?? scope?.querySelector<HTMLElement>("button");
      target?.focus();
    });
  };
  const renderNode = (
    item: SessionProjection,
    contextLabel?: string,
    pinnedWorktreeLabel?: string,
    seen: ReadonlySet<string> = new Set(),
  ): ReactNode => {
    const children = (nestedChildren.get(item.id) ?? []).filter((child) => !seen.has(child.id));
    const expanded = subagentsExpanded(item.id);
    const subagents = children.length > 0 ? {
      // Folded or open, the pill says whether anything below is working or
      // waiting for a person; a grandchild counts for its listed child.
      activity: subagentActivity(children, {
        idOf: (session) => session.id,
        childrenOf: (session) => nestedChildren.get(session.id) ?? [],
        stateOf: sessionActivityState,
      }),
      expanded,
      onToggle: () => setExpandedSubagents((previous) => {
        const next = new Set(previous);
        if (next.has(item.id)) next.delete(item.id);
        else next.add(item.id);
        return next;
      }),
    } : undefined;
    const path = new Set([...seen, item.id]);
    // One batch of children, plus any child that is, or holds, the open chat.
    const batch = Math.max(1, initialVisibleSessions);
    const childCount = Math.max(batch, childCounts.get(item.id) ?? batch);
    const holdsActive = (child: SessionProjection): boolean =>
      child.id === activeSessionId || activeAncestors.includes(child.id);
    const shownChildren = children.filter((child, index) => index < childCount || holdsActive(child));
    const hasMoreChildren = shownChildren.length < children.length;
    return (
      <div className="session-subagent-parent" key={item.id}>
        {row(item, contextLabel, pinnedWorktreeLabel, subagents)}
        {expanded && children.length > 0 && (
          <div className="session-subagent-children">
            {shownChildren.map((child) => renderNode(child, undefined, undefined, path))}
            {(hasMoreChildren || childCount > batch) && (
              <div className="session-pagination" data-children-pager={item.id}>
                {hasMoreChildren && (
                  <button
                    type="button"
                    className="show-more-sessions ui-meta ui-ellipsis"
                    data-children-more
                    onClick={() => setChildCount(item.id, childCount + batch, "more")}
                  >
                    {tr("sidebar.sessionlist.showMoreSessions")}
                  </button>
                )}
                {childCount > batch && (
                  <button
                    type="button"
                    className="show-less-sessions ui-meta ui-ellipsis"
                    data-children-less
                    onClick={() => setChildCount(item.id, Math.max(batch, childCount - batch), "less")}
                  >
                    {tr("sidebar.sessionlist.showLessSessions")}
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };
  const sessionTree = (roots: readonly SessionProjection[]) => {
    return sessionGroupsOf(roots, grouping, groupLabelContext).map((group) => (
      <div className="session-date-group" key={group.key}>
        {groupHeading(group.label)}
        {group.sessions.map((session) => renderNode(session))}
      </div>
    ));
  };
  const plainGrouping = BUILTIN_GROUPINGS.find((candidate) => candidate.id === "none") ?? grouping;
  // A container (session folder) heading in the worktree heading's form:
  // +/− sign, folder glyph, name and count, with the package's actions
  // (`sidebar.container.actions`) on hover. Its chats keep the sort but no
  // "Group by" headings. A chat dragged onto the folder (its heading or its
  // open rows) is filed there; the innermost folder under the pointer takes
  // it, and its heading lights up.
  const containerSection = (node: ContainerNode<SessionProjection>): ReactNode => {
    if (listNarrowed && node.total === 0) return null;
    const key = node.container.key;
    const open = containerOpen(projectId, key, containerHolds(node, (session) => session.id === activeRootId));
    const drop = containerDefinition?.drop;
    const folderId = containerDefinition?.folderIdOf?.(projectId, key);
    return (
      <div
        className="session-worktree-group session-container"
        key={key}
        data-container={key}
        data-depth={node.depth > 0 ? Math.min(node.depth, 3) : undefined}
        onDragOver={(event) => {
          // Only this project's chats: another project's chat goes on to the
          // project row's move target around this list.
          if (!drop || draggedFileProject() !== projectId || !Array.from(event.dataTransfer.types).includes(SESSION_FILE_MIME)) return;
          event.preventDefault();
          event.stopPropagation();
          event.dataTransfer.dropEffect = "move";
          if (containerDropOver !== key) setContainerDropOver(key);
        }}
        onDragLeave={(event) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
          setContainerDropOver((over) => (over === key ? null : over));
        }}
        onDrop={(event) => {
          setContainerDropOver(null);
          if (draggedFileProject() !== projectId) return;
          endDragSessionFile();
          const sessionId = getDragSessionFile(event.dataTransfer);
          const session = sessionId ? projectSessions.find((candidate) => candidate.id === sessionId) : undefined;
          if (!drop || !session) return;
          event.preventDefault();
          event.stopPropagation();
          if (containerDefinition?.containerOf(session) !== key) drop(projectId, key, [session.id]);
          revealContainer(projectId, key);
        }}
      >
        <div
          className="session-worktree-head session-container-head"
          data-session-drop-over={containerDropOver === key ? "true" : undefined}
          onContextMenu={(event) => {
            event.preventDefault();
            setContainerMenuAsk((ask) => ({ key, count: (ask?.count ?? 0) + 1 }));
          }}
          onKeyDown={(event) => {
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
            event.preventDefault();
            setContainerMenuAsk((ask) => ({ key, count: (ask?.count ?? 0) + 1 }));
          }}
          // A folder dragged onto the composer is mentioned there (dnd.ts).
          draggable={folderId ? true : undefined}
          onDragStart={folderId ? (event) => {
            // The folder's own buttons are not handles for it.
            if ((event.target as Element).closest?.(".session-container-actions")) {
              event.preventDefault();
              return;
            }
            setDragPlace(event.dataTransfer, { place: "folder", projectId, folderId }, node.container.label);
            event.dataTransfer.effectAllowed = "link";
          } : undefined}
        >
          <button
            type="button"
            className="session-worktree-toggle session-container-toggle"
            aria-expanded={open}
            onClick={() => setContainerOpen(projectId, key, !open)}
          >
            <span className="session-worktree-toggle-sign" aria-hidden="true">{open ? "−" : "+"}</span>
            <UiIcon icon={FolderIcon} size="sm" />
            <span className="session-worktree-name ui-ellipsis">{node.container.label}</span>
            {node.total > 0 && <span className="session-container-count ui-meta" aria-hidden="true">{node.total}</span>}
          </button>
          <span className="session-worktree-actions session-container-actions">
            <SlotHost
              slot="sidebar.container.actions"
              context={{
                projectId, containerKey: key, surface: "desktop", expand: () => setContainerOpen(projectId, key, true),
                ...(containerMenuAsk?.key === key ? { menuRequest: containerMenuAsk.count } : {}),
              }}
            />
          </span>
        </div>
        {open && (
          <div className="session-worktree-sessions session-container-sessions">
            {node.children.map(containerSection)}
            {pinnedFirst(node.items, (items) => arrangeSessions(items, plainGrouping, sessionSort)).map((session) => renderNode(session))}
            <ContainerOlderRow
              className="session-container-older"
              query={containerDefinition?.pageQuery ? pageQueryOf(summaryQuery, containerDefinition.pageQuery(projectId, key)) : undefined}
              listMore={pages.hasMore}
              listBusy={pages.busy}
            />
          </div>
        )}
      </div>
    );
  };
  const datedRows = (
    items: readonly SessionProjection[],
    render: (session: SessionProjection) => ReturnType<typeof row> = (session) => row(session),
  ) => sessionGroupsOf(arrangeSessions(items, grouping, sessionSort), grouping, groupLabelContext).map((group) => (
    <div className="session-date-group" key={group.key}>
      {groupHeading(group.label)}
      {group.sessions.map(render)}
    </div>
  ));
  const sessionPagination = (
    key: string,
    allSessions: readonly SessionProjection[],
    visibleSessions: readonly SessionProjection[],
  ) => {
    const hasRemotePage = key === SESSION_MAIN_WORKTREE_KEY && pages.hasMore;
    if (searchMode || (allSessions.length === 0 && !hasRemotePage)) return null;
    const visibleIds = new Set(visibleSessions.map((session) => session.id));
    const hasHiddenSessions = allSessions.some((session) => !visibleIds.has(session.id));
    const visibleCount = visibleCountFor(key);
    if (!hasHiddenSessions && !hasRemotePage && visibleCount <= initialVisibleSessions) return null;
    return (
      <div className="session-pagination" data-worktree={key}>
        {(hasHiddenSessions || hasRemotePage) && (
          <button
            type="button"
            className="show-more-sessions ui-meta ui-ellipsis"
            disabled={pages.busy && hasRemotePage}
            onClick={() => {
              const nextCount = visibleCount + initialVisibleSessions;
              updateVisibleCount(key, hasRemotePage ? nextCount : Math.min(nextCount, allSessions.length));
              if (hasRemotePage && nextCount >= allSessions.length) void pages.more();
            }}
          >
            {tr("sidebar.sessionlist.showMoreSessions")}
          </button>
        )}
        {visibleCount > initialVisibleSessions && (
          <button
            type="button"
            className="show-less-sessions ui-meta ui-ellipsis"
            onClick={() => updateVisibleCount(
              key,
              Math.max(initialVisibleSessions, visibleCount - initialVisibleSessions),
            )}
          >
            {tr("sidebar.sessionlist.showLessSessions")}
          </button>
        )}
      </div>
    );
  };

  if (searchMode) {
    const results = [...orderedActive, ...archived].sort(compareSessionNavigation);
    const pinnedResults = results.filter((session) => session.pinned !== undefined);
    const datedResults = results.filter((session) => session.pinned === undefined);
    const searchRow = (session: SessionProjection) => row(
      session,
      `${searchProjectName} · ${worktreeNameForSession(session)}`,
    );
    return (
      <div className="session-org session-search-mode">
        {/* A search keeps a chosen chip, so it stays in sight to undo. */}
        {activeRepository && repositoryChips}
        {pinnedResults.length > 0 && (
          <div className="session-pinned" aria-label={tr("sidebar.sessionlist.pinnedChats")}>
            <div className="session-date-divider session-pinned-divider" role="separator">
              <span>{tr("sidebar.sessionlist.pinnedChats")}</span>
            </div>
            {pinnedResults.map(searchRow)}
          </div>
        )}
        {datedRows(datedResults, searchRow)}
        {results.length === 0 && <div className="empty session-list-empty">{tr("sidebar.sessionlist.noMatchingSessions")}</div>}
        {pages.hasMore && <button className="show-more-sessions ui-meta ui-ellipsis" disabled={pages.busy} onClick={() => void pages.more()}>{tr("sidebar.sessionlist.showMoreSessions")}</button>}
      </div>
    );
  }

  if (homeNav) {
    return (
      <div className="session-org">
        <SlotHost
          slot="sidebar.project.leading"
          exclude={foreignLeadingSections(homeNav)}
          context={{
            projectId,
            activeSessionId: currentSessionId,
            query: "",
            attentionOnly,
            placement: "project",
            onNavigate: () => { if (getState().sidebarOpen) setSidebarOpen(false); },
          }}
        />
      </div>
    );
  }

  return (
    <div className="session-org">
      {repositoryChips}
      <SlotHost
        slot="sidebar.project.leading"
        {...(leadingExclude ? { exclude: leadingExclude } : {})}
        context={{
          projectId,
          activeSessionId: currentSessionId,
          query: query.trim().toLowerCase(),
          attentionOnly,
          placement: "project",
          // As a chat row does, an opened row closes the compact drawer.
          onNavigate: () => { if (getState().sidebarOpen) setSidebarOpen(false); },
        }}
      />
      {pinned.length > 0 && !pinnedAbove && (
        <div className="session-pinned" aria-label={tr("sidebar.sessionlist.pinnedChats")}>
          <div className="session-date-divider session-pinned-divider" role="separator">
            <span>{tr("sidebar.sessionlist.pinnedChats")}</span>
          </div>
          {pinned.map((session) => renderNode(
            session,
            undefined,
            isIsolatedSession(session) ? undefined : worktreeNameForSession(session),
          ))}
        </div>
      )}
      {containerLayout && containerLayout.roots.length > 0 && (
        <div className="session-containers">
          {containerLayout.roots.map(containerSection)}
        </div>
      )}
      {mainDropOffered && (
        <div className="session-checkout-drop" {...checkoutDropProps("main")}>
          <Icon.branch />
          <span>{tr("sidebar.sessionlist.moveToMainCheckout", {
            branch: mainWorktree?.branch || tr("sidebar.sessionlist.mainWorktree"),
          })}</span>
        </div>
      )}
      {(mainSessions.length > 0 || pages.hasMore) && (
        <div className="session-project-sessions session-worktree-sessions">
          {sessionTree(mainSessions)}
          {sessionPagination(SESSION_MAIN_WORKTREE_KEY, allMainSessions, mainSessions)}
        </div>
      )}
      {worktreeGroups.map((group) => {
        const isCollapsed = collapsed.get(group.key) ?? group.sessions.length === 0;
        const managedIsolation = isManagedIsolationBranch(group.worktree?.branch)
          || group.sessions.some(isIsolatedSession);
        return (
          <div key={group.key} className="session-worktree-group" data-worktree={group.key}>
            <div
              className="session-worktree-head"
              // A chat dragged here moves into this worktree (the Git package confirms).
              {...(group.worktree && !group.worktree.isMain && !managedIsolation ? checkoutDropProps(group.key) : {})}
            >
              <button
                className="session-worktree-toggle"
                aria-expanded={!isCollapsed}
                aria-label={tr("sidebar.sessionlist.valueValueWorktree", {
                  value: isCollapsed
                    ? tr("sidebar.sessionlist.expand")
                    : tr("sidebar.sessionlist.collapse"),
                  label: group.label,
                })}
                onClick={() => setCollapsed((prev) => {
                  const next = new Map(prev);
                  next.set(group.key, !isCollapsed);
                  return next;
                })}
              >
                <span className="session-worktree-toggle-sign" aria-hidden="true">{isCollapsed ? "+" : "−"}</span>
                <Icon.branch />
                <span className="session-worktree-name ui-ellipsis">{group.label}</span>
              </button>
              {!managedIsolation && <span className="session-worktree-actions">
                <button
                  title={tr("sidebar.sessionlist.newSessionInValue", { label: group.label })}
                  aria-label={tr("sidebar.sessionlist.newSessionInValue", { label: group.label })}
                  onClick={() => startInWorktree(group.key)}
                ><Icon.plus /></button>
                {group.worktree && !group.worktree.isMain && (
                  <button
                    className="danger"
                    title={tr("sidebar.sessionlist.deleteValueWorktreeAndIts", { label: group.label })}
                    aria-label={tr("sidebar.sessionlist.deleteValueWorktreeAndAll", { label: group.label })}
                    onClick={() => {
                      setDeleteBranch(false);
                      setRemovePhase("confirm");
                      setDirtyChanges(0);
                      setRemoveTarget(group.worktree);
                    }}
                  ><Icon.trash /></button>
                )}
              </span>}
            </div>
            {!isCollapsed && (
              <div className="session-worktree-sessions">
                {sessionTree(group.sessions)}
                {group.sessions.length === 0 && <div className="empty session-list-empty">{tr("sidebar.sessionlist.noMatchingSessions")}</div>}
                {sessionPagination(group.key, group.allSessions, group.sessions)}
              </div>
            )}
          </div>
        );
      })}

      {pinnedAbove && pinned.length > 0 && unpinnedRoots.length === 0 && !pages.hasMore && (
        <div className="empty session-list-empty">{tr("sidebar.sessionlist.allPinnedAbove")}</div>
      )}
      {matchingActive.length === 0 && !quietWhenEmpty && (
        <div className="empty session-list-empty">
          {/* A first chat is not a filter miss. */}
          {projectSessions.some((session) => session.status !== "archived")
            ? tr("sidebar.sessionlist.noMatchingSessions")
            : tr("sidebar.sessionlist.noChatsYet")}
        </div>
      )}

      {hasArchived && (
        <button
          type="button"
          className="session-archive-entry"
          aria-haspopup="dialog"
          aria-label={tr("archivedsessions.openForValue", { value: project?.name || project?.path || "" })}
          onClick={() => {
            openArchivedSessions(projectId);
            if (getState().sidebarOpen) setSidebarOpen(false);
          }}
        >
          <UiIcon icon={ArchiveIcon} size="sm" />
          <span>{tr("archivedsessions.entry")}</span>
          <UiIcon icon={ChevronRightIcon} size="sm" className="session-archive-entry-chevron" />
        </button>
      )}
      {removeTarget && (
        <Dialog
          title={tr("sidebar.sessionlist.deleteWorktreeAndItsSessions")}
          onClose={() => {
            if (removeBusy) return;
            setRemovePhase("confirm");
            setDirtyChanges(0);
            setRemoveTarget(null);
          }}
          footer={(
            <>
              <Button
                size="sm"
                disabled={removeBusy}
                onClick={() => {
                  setRemovePhase("confirm");
                  setDirtyChanges(0);
                  setRemoveTarget(null);
                }}
              >{tr("common.cancel")}</Button>
              <span className="header-spacer" />
              <Button
                size="sm"
                variant="danger"
                busy={removeBusy}
                disabled={removalSessions === null}
                onClick={() => {
                  const force = removePhase === "dirty";
                  const path = removeTarget.path;
                  const sessionIds = sessionsForRemoval.map((session) => session.id);
                  setRemoveBusy(true);
                  void api.removeWorktree(projectId, path, deleteBranch, force)
                    .then(async (result) => {
                      setRemoveTarget(null);
                      setRemovePhase("confirm");
                      setDirtyChanges(0);
                      onChanged();
                      let cleanupFailed = false;
                      for (const id of sessionIds) {
                        try { await deleteSession(id); } catch { cleanupFailed = true; }
                      }
                      if (result.metadataCleanupFailed || result.branchCleanupFailed || cleanupFailed) {
                        setUiError(tr("sidebar.sessionlist.couldnTCleanUpSessionsAfterRemovingTheWorktree"));
                      }
                    })
                    .catch((error) => {
                      if (!force && errorCodeOf(error) === "worktree-dirty") {
                        setRemovePhase("dirty");
                        setDirtyChanges(errorChangesOf(error));
                        return;
                      }
                      setFailureError(friendlyError(tr("sidebar.sessionlist.couldnTRemoveTheWorktree"), error), error, "Remove worktree");
                    })
                    .finally(() => setRemoveBusy(false));
                }}
              >
                {removeBusy ? tr("sidebar.sessionlist.deleting") : tr("sidebar.sessionlist.deleteWorktree")}
              </Button>
            </>
          )}
        >
          <p className="muted worktree-remove-path">
            {tr("sidebar.sessionlist.deleteValueWorktree", { value: worktreeLabel(removeTarget.branch, removeTarget.path) })}
            <br />{removeTarget.path}
          </p>
          <p className="muted">{tr("gitview.theLinkedWorktreeAtValue", { path: removeTarget.path })}</p>
          {removePhase === "dirty" && (
            <p className="muted" role="alert">
              {dirtyChanges > 0
                ? tr("gitview.destroyDirtyWorktreeValue", { count: dirtyChanges })
                : tr("gitview.destroyDirtyWorktree")}
            </p>
          )}
          <div className="worktree-remove-options">
            <Checkbox checked disabled onChange={() => {}} label={tr("sidebar.sessionlist.deleteTheLocalWorktreeCheckout")} />
            <Checkbox
              checked
              disabled
              onChange={() => {}}
              label={removalSessions === null ? tr("common.loading") : sessionsForRemoval.length === 1
                ? tr("sidebar.sessionlist.permanentlyDeleteOneSessionIn")
                : tr("sidebar.sessionlist.permanentlyDeleteValueSessionsIn", { count: sessionsForRemoval.length })}
            />
            <Checkbox
              checked={deleteBranch}
              onChange={setDeleteBranch}
              label={`${tr("sidebar.sessionlist.alsoDeleteItsDedicatedBranch")}${removeTarget.branch ? ` (${removeTarget.branch})` : ""}`}
            />
          </div>
        </Dialog>
      )}
    </div>
  );
}
