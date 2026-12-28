import {
  createElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent, type ReactNode, type TouchEvent as ReactTouchEvent,
} from "react";
import {
  getState, useStore, activateProject, openWorkspacePane, openWorktreeSessionDialog, setOverlay,
  overlaySessionProjection, setSidebarOpen, setUiError, startFreshSession, workspaceProjectId,
} from "../store.ts";
import {
  openSession, refreshSessions, removeProject, renameProject,
} from "../init.ts";
import { friendlyError } from "../settings.ts";
import { useSessionSummaryPages } from "../useSessionSummaryPages.ts";
import { useElementWidth } from "../useElementWidth.ts";
import { Icon } from "../icons.tsx";
import SessionList from "./sidebar/SessionList.tsx";
import PinnedSessions from "./sidebar/PinnedSessions.tsx";
import TeamSection from "./team/TeamSection.tsx";
import { homeProjectFor, useShowDisabledPeopleEntry, watchTeam } from "../team.ts";
import { filterRepositoriesOf, newChatOptions } from "../repositoryFilter.ts";
import { foreignLeadingSections, openProjectHome, pressProjectHome, projectHomeNavigator, projectHomePending, projectShowsOpen, startNewChat, startProjectChat, useProjectNavigatorVersion } from "../projectNavigator.ts";
import SessionDateFilterControls from "./sidebar/SessionDateFilterControls.tsx";
import NavigatorListOptions, { type ListOptionToggle } from "./sidebar/NavigatorListOptions.tsx";
import SessionSelectionBar from "./sidebar/SessionSelectionBar.tsx";
import { useSessionArrangementEntries } from "./sidebar/sessionArrangementEntries.ts";
import { useShellMode } from "../responsiveShell.ts";
import { useLaneSessions, useWorkbenchShellPresentation } from "../workbench/profileNavigation.ts";
import { addProjectStatus, EMPTY_PROJECT_RAIL_STATUS, projectRailStatus, type ProjectRailStatus } from "../sessionStatus.ts";
import { useProjectStatusContributions } from "../projectStatusSources.ts";
import { ProjectRailMarks, ProjectRailStatusLines, projectRailStatusLabel } from "./sidebar/ProjectRailStatus.tsx";
import { ProjectTreeStatus, ProjectTreeStatusLabel } from "./sidebar/ProjectTreeStatus.tsx";
import { useModalSurface } from "./a11y/Dialog.tsx";
import { isImeComposing } from "./input/editorCore.ts";
import SlotHost, { SlotBoundary, type SlotContext } from "./slots/SlotHost.ts";
import CustomizeZoneButton from "./CustomizeZoneButton.tsx";
import { ShellColumnAccount, ShellColumnFoot, ShellColumnHead, ShellDock } from "./ShellDock.tsx";
import { ProjectRailTools } from "./sidebar/ProjectRailTools.tsx";
import { OwnServerZoneHeading, ServerZonesRail, ServerZonesTree } from "./sidebar/ServerZones.tsx";
import { checkoutTargetKey, closePendingCheckoutMove, usePendingCheckoutMove, useSessionMoveDropZones } from "../sessionMove.ts";
import { SIDEBAR_RAIL_SLOT } from "../railPlacement.ts";
import { useSidebarExpanded } from "../sidebarPresentation.ts";
import { useUiSettings } from "../uiPrefs.ts";
import { attachSwipeSurface } from "../swipeSurface.ts";
import { swipeZoneInHost } from "../shellSwipe.ts";
import { guardedProjectAddAllowed, limitedProjectAddAllowed, useAccountLimits, useGuardrails } from "../guardrails.ts";
import {
  DEFAULT_NAVIGATOR_ACTIONS, NAVIGATOR_ACTIONS_VISIBLE_MAX,
  readNavigatorActions, setNavigatorSectionFolded, setNavigatorSectionHidden, setNavigatorSectionTop,
  subscribeNavigatorActions, writeNavigatorActions,
} from "../navigatorState.ts";
import {
  excludedSections, NAVIGATOR_SECTION_SLOT, navigatorSectionEntries, topSections, useNavigatorSections, type NavigatorSection,
} from "./sidebar/navigatorSections.ts";
import { NavigatorTopSections } from "./sidebar/NavigatorTopSections.tsx";
import { useResolvedCapabilities, type CapabilityDescriptor } from "../capabilities.ts";
import { railIconFor } from "../railIcons.ts";
import { commandHint, listCommands } from "../commands.ts";
import {
  GROUPING_DEFAULT, PINNED_PLACEMENT_DEFAULT, PROJECT_SORT_DEFAULT, SESSION_SORT_DEFAULT, SESSION_SORT_MODES,
  permuteManualProjects, sessionSortLabel, setGroupingMode, setSessionSortMode,
  arrangeProjectOrder, setProjectSortMode,
  setPinnedPlacement, setSidebarViewMode, useGroupings, usePinnedPlacement, useProjectSortMode,
  useSessionGrouping, useSessionSortMode, useSidebarViewMode, type SidebarViewMode,
  type ProjectSortMode, type SessionSortMode,
} from "../sidebarPrefs.ts";
import { latestProjectSession, useOrderedProjects, useSpaceActivity, withSpaceActivity } from "../projectRecency.ts";
import { useSpaces } from "../spaces.ts";
import { useExpandedProjects } from "../expandedProjects.ts";
import EmptyState from "./EmptyState.tsx";
import {
  BranchIcon, ChatIcon, ChevronRightIcon, CloseIcon, ComposeIcon, CopyIcon, EditIcon, FilterIcon, Icon as UiIcon, IconButton,
  LockIcon, Menu, MoreIcon, PlusIcon, RefreshIcon, RepositoriesIcon, ResponsiveOverlay, SearchIcon, SelectIcon, SessionIcon,
  SettingsIcon, SharedIcon, SidebarCollapseIcon, SidebarExpandIcon, SortIcon, Tooltip,
  type MenuEntry,
} from "./ui/index.ts";
import RailEditor from "./RailEditor.tsx";
import type { RailEditorEntry } from "../railEditorModel.ts";
import {
  SIDEBAR_COLLAPSED_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_RAIL_WIDTH,
  clampSidebarWidth, isAutomaticSidebarRailApplied, releaseAutomaticSidebarRail, setSidebarLayout,
  useAutomaticSidebarRail, useSidebarLayout,
} from "../sidebarLayout.ts";
import { useEscape } from "../useEscape.ts";
import { announce } from "./a11y/live.tsx";
import { copyText } from "../utils.ts";
import ProjectAppearanceDialog from "./ProjectAppearanceDialog.tsx";
import ConversationCreateDialog from "./ConversationCreateDialog.tsx";
import SharedChatDialog from "./SharedChatDialog.tsx";
import { ActiveSpaceHeading, ActiveSpaceRailMark, SpaceZonesRail, SpaceZonesTree } from "./sidebar/SpaceZones.tsx";
import { useOpenSpaceProjects, useRememberedSpaceOrder } from "../spaceZones.ts";
import DesktopServerSwitcher from "./DesktopServerSwitcher.tsx";
import { tr } from "../i18n/index.ts";
import { confirmAlert } from "../alerts.ts";
import { errorFeedback, tapFeedback } from "../haptics.ts";
import { useInlineRename } from "./input/inlineRename.ts";
import {
  PULL_REFRESH_DISTANCE, pullRefreshDistance, type GesturePoint,
} from "../mobileGestures.ts";
import {
  EMPTY_SESSION_DATE_FILTER,
  sessionDateFilterActive,
  sessionMatchesDateFilter,
  type SessionDateFilter,
} from "../sessionDates.ts";
import { projectIsolationLevel, type Project, type SessionProjection } from "@polyth/contracts";
import ProjectGlyph from "./ProjectGlyph.tsx";
import { soloPersonalProject } from "../personalProject.ts";
import { offersPrivateRoom, privateRoomOf, rootProjectId, rootProjects, startPrivateChat } from "../privateRoom.ts";
import PrivateRoomGroup, { useRoomChatsListed } from "./PrivateRoomGroup.tsx";
import { useShellDirection } from "../shellDirection.ts";
import { listProjectSettings, subscribeProjectSettingsNavigation } from "../projectSettings.ts";
import { searchTerms } from "@polyth/session/search-text";
import { metadataHitProjectIds, projectMatchesSearch, sessionMatchesSearch, useChatSearchHits } from "../chatSearchHits.ts";
import { ChatSearchMessagesRow } from "./ChatSearchMessagesRow.tsx";
import { ARRANGE_LIST_LIFT_MS, useArrange, type ArrangeItem } from "../workspaceArrange.ts";
import { projectPlaceOutside } from "../placeDrop.ts";

/** Grace period an untouched peek keeps after the pointer leaves the sidebar. */
export const PEEK_LEAVE_MS = 5000;

export { latestProjectSession };

/**
 * Narrowest sessions column that still fits the full "Search sessions…"
 * placeholder in the toolbar row: [collapse 28] [search] [filter 32].
 *
 * Measured, not guessed: the placeholder renders 116.84px wide in Inter at the
 * 13.02px UI size, and the row spends 16px on padding, 28px on the collapse
 * toggle, 32px on the list options, 12px on the two 6px gaps and 30px on the
 * field's own inline padding. That is 118px of chrome, so the full label needs
 * a 235px column. Below the threshold the row keeps one line and shortens the
 * label instead of clipping it.
 */
export const SEARCH_FULL_LABEL_MIN_WIDTH = 235;

/** Close the drawer only when it is actually open (avoids no-op re-renders
 *  in wide mode, where the sidebar is a plain inline column). */
function closeDrawer(): void {
  if (getState().sidebarOpen) setSidebarOpen(false);
}

function sessionsNeedAttention(candidates: readonly SessionProjection[]): boolean {
  return candidates.some((session) => session.status !== "archived"
    && (session.status === "working"
      || session.status === "waiting"
      || session.status === "reconciling"
      || session.status === "unknown"
      || (session.attention?.questions ?? 0) > 0
      || (session.attention?.permissions ?? 0) > 0));
}

/** The wide navigator's package action rows: which capabilities are chosen
 *  (device-local, navigatorState.ts) resolved against the capability
 *  registry, which owns each one's label, mark, availability and open(). */
interface NavigatorActionsModel {
  /** Drawn as rows, in the chosen order. */
  shown: readonly CapabilityDescriptor[];
  /** Chosen past the visible cap; listed by the More… row. */
  rest: readonly CapabilityDescriptor[];
  /** Checkbox list for the list options menu. */
  editEntries: MenuEntry[];
  /** The block's zone editor (RailEditor): chosen rows in their order, then
   *  every other launchable capability as a tile to add. */
  editorEntries: RailEditorEntry[];
  /** Persist a new order of the chosen rows (editor keys). */
  reorder: (keys: readonly string[]) => void;
  reset: () => void;
}

/** Editor keys are namespaced so a row can never be taken for a launcher. */
const NAV_ACTION_KEY_PREFIX = "nav-action:";
const navActionKey = (id: string) => `${NAV_ACTION_KEY_PREFIX}${id}`;

function useNavigatorActions(): NavigatorActionsModel {
  const resolved = useResolvedCapabilities();
  const chosen = useSyncExternalStore(subscribeNavigatorActions, readNavigatorActions, readNavigatorActions);
  // Chat is what the New chat row above starts; every other launchable
  // capability can be a row.
  const launchable = resolved.map((c) => c.descriptor)
    .filter((descriptor) => descriptor.rail !== false && descriptor.id !== "session");
  const byId = new Map(launchable.map((descriptor) => [descriptor.id, descriptor]));
  const rows = chosen.flatMap((id) => {
    const descriptor = byId.get(id);
    return descriptor && descriptor.available() ? [descriptor] : [];
  });
  const overflow = rows.length > NAVIGATOR_ACTIONS_VISIBLE_MAX;
  const toggle = (id: string) => writeNavigatorActions(chosen.includes(id)
    ? chosen.filter((candidate) => candidate !== id)
    : [...chosen, id]);
  const choices = [...launchable].sort((a, b) => a.label.localeCompare(b.label));
  const entryOf = (descriptor: CapabilityDescriptor, shown: boolean): RailEditorEntry => ({
    key: navActionKey(descriptor.id),
    kind: "tool",
    label: descriptor.label,
    ...(descriptor.plainDescription ? { description: descriptor.plainDescription } : {}),
    keywords: descriptor.keywords,
    icon: createElement(railIconFor(descriptor.id)),
    shown,
    add: () => writeNavigatorActions([...chosen.filter((id) => id !== descriptor.id), descriptor.id]),
    remove: () => writeNavigatorActions(chosen.filter((id) => id !== descriptor.id)),
  });
  // A chosen row that is unavailable right now stays listed so it can be
  // removed; one that is not chosen is offered only while it can open.
  const chosenDescriptors = chosen.flatMap((id) => {
    const descriptor = byId.get(id);
    return descriptor ? [descriptor] : [];
  });
  const editorEntries = [
    ...chosenDescriptors.map((descriptor) => entryOf(descriptor, true)),
    ...choices.filter((descriptor) => !chosen.includes(descriptor.id) && descriptor.available())
      .map((descriptor) => entryOf(descriptor, false)),
  ];
  const reorder = (keys: readonly string[]) => {
    const ordered = keys.filter((key) => key.startsWith(NAV_ACTION_KEY_PREFIX))
      .map((key) => key.slice(NAV_ACTION_KEY_PREFIX.length));
    // Ids the registry does not know right now keep their place at the end.
    writeNavigatorActions([...ordered, ...chosen.filter((id) => !ordered.includes(id))]);
  };
  return {
    shown: overflow ? rows.slice(0, NAVIGATOR_ACTIONS_VISIBLE_MAX) : rows,
    rest: overflow ? rows.slice(NAVIGATOR_ACTIONS_VISIBLE_MAX) : [],
    editEntries: [
      { heading: tr("sidebar.navigatorActions") },
      ...choices.map((descriptor): MenuEntry => {
        const checked = chosen.includes(descriptor.id);
        return {
          id: `navigator-action:${descriptor.id}`,
          label: descriptor.label,
          kind: "checkbox",
          checked,
          // A chosen row that is unavailable right now can still be removed.
          disabled: !checked && !descriptor.available(),
          onSelect: () => toggle(descriptor.id),
        };
      }),
      "separator",
      {
        id: "navigator-actions-reset",
        label: tr("sidebar.navigatorActionsReset"),
        onSelect: () => writeNavigatorActions(DEFAULT_NAVIGATOR_ACTIONS),
      },
    ],
    editorEntries,
    reorder,
    reset: () => writeNavigatorActions(DEFAULT_NAVIGATOR_ACTIONS),
  };
}

/** Full-width New chat row (tree and rail headers). Its trailing hint is the
 *  shell's own New chat command hint (`cmd.new`, shell.ts), which resolves
 *  the user's keymap at render time, so a rebinding shows through. */
function NavigatorNewChat({ label, onStart }: { label: string; onStart: () => void }) {
  const command = listCommands().find((candidate) => candidate.id === "cmd.new");
  const combo = (command && commandHint(command)) ?? "";
  return (
    <button
      type="button"
      className="sidebar-nav-row sidebar-nav-new"
      aria-label={label}
      title={combo ? `${label} (${combo})` : label}
      onClick={onStart}
    >
      <span className="sidebar-nav-glyph" aria-hidden="true"><ComposeIcon strokeWidth={1.75} /></span>
      <span className="sidebar-nav-label">{tr("sidebar.newChat")}</span>
      {combo && <kbd className="sidebar-nav-hint" aria-hidden="true">{combo}</kbd>}
    </button>
  );
}

/** A package section (`meta.navigatorSection`) that unfolds from its
 *  capability's action row instead of sitting in the project's list. */
interface AttachedNavigatorSection {
  section: NavigatorSection;
  folded: boolean;
  /** The project list's own context (projectId, attentionOnly, onNavigate…). */
  context: SlotContext;
}

/** An action row that owns a section. Like Team's row, the whole row folds
 *  the section's rows under it and the chevron only shows which way; folded,
 *  the row carries the section's short summary. A section that reports
 *  nothing to show drops the chevron, and its row opens the capability. */
function NavigatorSectionItem({ descriptor, attached, onOpen }: {
  descriptor: CapabilityDescriptor;
  attached: AttachedNavigatorSection;
  onOpen: () => void;
}) {
  const { section, folded, context } = attached;
  const [hasContent, setHasContent] = useState(true);
  const reportContent = useCallback((value: boolean) => setHasContent(value), []);
  const regionId = useId();
  const Mark = railIconFor(descriptor.id);
  const content = createElement(SlotBoundary, {
    slot: NAVIGATOR_SECTION_SLOT,
    item: section.item,
    context: { ...context, placement: "action", folded, reportContent },
  });
  const toggle = () => setNavigatorSectionFolded(section.id, !folded);
  const foldable = hasContent ? {
    "aria-expanded": !folded,
    ...(folded ? {} : { "aria-controls": regionId }),
    title: tr(folded ? "contextrail.expandValue" : "contextrail.collapseValue", { value: section.label }),
    onKeyDown: (event: ReactKeyboardEvent) => {
      if ((event.key === "ArrowLeft" && !folded) || (event.key === "ArrowRight" && folded)) {
        event.preventDefault();
        toggle();
      }
    },
  } : {};
  return (
    <div className="sidebar-nav-item" data-folded={folded || undefined} data-empty={hasContent ? undefined : ""}>
      <button
        type="button"
        className="sidebar-nav-row sidebar-nav-action"
        data-capability={descriptor.id}
        data-guide={`capability:${descriptor.id}`}
        onClick={hasContent ? toggle : onOpen}
        {...foldable}
      >
        <span className="sidebar-nav-glyph" aria-hidden="true"><Mark /></span>
        <span className="sidebar-nav-label">{descriptor.label}</span>
        {folded && <span className="sidebar-nav-summary">{content}</span>}
      </button>
      {hasContent && (
        <span className="sidebar-nav-disclosure" aria-hidden="true"><ChevronRightIcon /></span>
      )}
      {!folded && <div id={regionId} className="sidebar-nav-section">{content}</div>}
    </div>
  );
}

/** One row per chosen capability (capped, with More…). Draws nothing when
 *  nothing is chosen; the block's zone pencil and the list options can always
 *  bring rows back. */
function NavigatorActions({ model, onOpened, attached }: {
  model: NavigatorActionsModel;
  onOpened: () => void;
  /** The section a capability's row owns, if any. */
  attached?: (capabilityId: string) => AttachedNavigatorSection | null;
}) {
  if (model.shown.length === 0) return null;
  const open = (descriptor: CapabilityDescriptor) => {
    descriptor.open();
    onOpened();
  };
  return (
    <div className="sidebar-nav-actions" role="group" aria-label={tr("sidebar.navigatorActions")}>
      {model.shown.map((descriptor) => {
        const section = attached?.(descriptor.id);
        if (section) {
          return (
            <NavigatorSectionItem
              key={descriptor.id}
              descriptor={descriptor}
              attached={section}
              onOpen={() => open(descriptor)}
            />
          );
        }
        const Mark = railIconFor(descriptor.id);
        return (
          <button
            key={descriptor.id}
            type="button"
            className="sidebar-nav-row sidebar-nav-action"
            data-capability={descriptor.id}
            data-guide={`capability:${descriptor.id}`}
            onClick={() => open(descriptor)}
          >
            <span className="sidebar-nav-glyph" aria-hidden="true"><Mark /></span>
            <span className="sidebar-nav-label">{descriptor.label}</span>
          </button>
        );
      })}
      {model.rest.length > 0 && (
        <Menu
          label={tr("sidebar.navigatorActionsMore")}
          align="start"
          entries={model.rest.map((descriptor) => ({
            id: descriptor.id,
            label: descriptor.label,
            onSelect: () => open(descriptor),
          }))}
        >
          {(trigger) => (
            <button {...trigger} type="button" className="sidebar-nav-row sidebar-nav-action sidebar-nav-more">
              <span className="sidebar-nav-glyph" aria-hidden="true"><MoreIcon strokeWidth={1.75} /></span>
              <span className="sidebar-nav-label">{tr("sidebar.navigatorActionsMore")}</span>
            </button>
          )}
        </Menu>
      )}
    </div>
  );
}

/** The navigator block's zone pencil: hidden at rest like every zone's,
 *  revealed by Shift over the block or the workspace Edit mode. It opens the
 *  shared zone editor — drag to reorder, minus to remove, a tile to add. */
function NavigatorActionsEditButton({ model }: { model: NavigatorActionsModel }) {
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  // The editor opens beside the block; keep the block live as its preview.
  const zoneRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    zoneRef.current = open ? anchorRef.current?.closest<HTMLElement>(".sidebar-nav-block") ?? null : null;
  }, [open]);
  const label = tr("sidebar.editNavigatorActions");
  const title = tr("sidebar.navigatorActions");
  const sheet = useShellMode() === "phone";
  return (
    <>
      <IconButton
        ref={anchorRef}
        icon={EditIcon}
        size="sm"
        variant="ghost"
        label={label}
        className="zone-customize-trigger sidebar-nav-actions-edit"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      />
      <ResponsiveOverlay
        open={open}
        onClose={() => setOpen(false)}
        title={label}
        anchorRef={anchorRef}
        align="start"
        side="right"
        phone="sheet"
        sheetSize="tall"
        className="rail-editor-overlay"
        keepInteractiveRef={zoneRef}
      >
        <RailEditor
          dragId="rail-editor:navigator-actions"
          title={title}
          entries={model.editorEntries}
          reorder={model.reorder}
          note={tr("sidebar.navigatorActionsNote", { count: NAVIGATOR_ACTIONS_VISIBLE_MAX })}
          actions={[{
            id: "navigator-actions-reset",
            label: tr("sidebar.navigatorActionsReset"),
            icon: <UiIcon icon={RefreshIcon} size="sm" />,
            onSelect: () => { model.reset(); setOpen(false); },
          }]}
          sheet={sheet}
        />
      </ResponsiveOverlay>
    </>
  );
}

export default function Sidebar() {
  const accountLimits = useAccountLimits();
  const canAddProject = guardedProjectAddAllowed(useGuardrails()) && limitedProjectAddAllowed(accountLimits);
  // Canonical registry truth: `projects` has one owner; loading and failure
  // never claim there are no projects.
  const registry = useStore((s) => s.projectRegistry);
  const projects = rootProjects(registry.projects) as typeof registry.projects;
  const sessionMoveDrops = useSessionMoveDropZones();
  const pendingCheckoutMove = usePendingCheckoutMove();
  // Only the personal project: chats list flat, with no project row or rail
  // icon, until the person adds a real project.
  const soloPersonal = registry.status === "ready" ? soloPersonalProject(projects) : null;
  // On screen, a private room is its project; only its chats differ.
  const workspaceId = useStore(workspaceProjectId);
  const activeRoom = registry.projects.find((candidate) => candidate.id === workspaceId && candidate.parentProjectId !== undefined);
  // A chat with people belongs to no project: the navigator stays where the
  // person was, so New chat and the project marks keep their meaning.
  const activeProjectId = activeRoom?.parentProjectId ?? homeProjectFor(registry.projects, workspaceId);
  useEffect(watchTeam, []);
  useRoomChatsListed();
  const activeSessionId = useStore((s) => s.activeSessionId);
  const sessionsRaw = useStore((s) => s.sessions);
  const pendingSends = useStore((s) => s.pendingSends);
  const laneSessions = useLaneSessions(sessionsRaw);
  const sessions = useMemo(
    () => laneSessions.map((session) => overlaySessionProjection(session, pendingSends) ?? session),
    // The overlay derives attention from cached events only for the open session.
    [laneSessions, pendingSends, activeSessionId],
  );
  // Work a package presents in its own UI (an agent's runs) and keeps out of
  // these lists: it reports its own counts (projectStatusSources.ts).
  const contributedStatuses = useProjectStatusContributions();
  // One status reading per root project (a private room's chats count for
  // its parent), shared by the rail tile and the tree row so they agree.
  const projectStatuses = useMemo(() => {
    const byProject = new Map<string, SessionProjection[]>();
    for (const session of sessions) {
      const root = rootProjectId(registry.projects, session.projectId);
      if (!root) continue;
      const list = byProject.get(root);
      if (list) list.push(session);
      else byProject.set(root, [session]);
    }
    const statuses = new Map<string, ProjectRailStatus>();
    for (const [projectId, list] of byProject) statuses.set(projectId, projectRailStatus(list));
    for (const [projectId, part] of contributedStatuses) {
      const root = rootProjectId(registry.projects, projectId);
      if (!root) continue;
      statuses.set(root, addProjectStatus(statuses.get(root) ?? EMPTY_PROJECT_RAIL_STATUS, part));
    }
    return statuses;
  }, [sessions, registry.projects, contributedStatuses]);
  const drawerOpen = useStore((s) => s.sidebarOpen);
  // Honest presentation state for app.nav contributions: on desktop the
  // sidebar is always expanded regardless of the mobile drawer flag.
  const expanded = useSidebarExpanded(drawerOpen);
  const [renamingProject, setRenamingProject] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedSessionIds, setSelectedSessionIds] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  // Compact drawer and desktop project rail: the search field is behind a
  // button and only mounts once the user asks for it. The tree keeps the
  // always-on field.
  const [searchOpen, setSearchOpen] = useState(false);
  const sort = useProjectSortMode();
  const setSort = (mode: ProjectSortMode) => setProjectSortMode(mode);
  const arrangementEntries = useSessionArrangementEntries();
  const groupings = useGroupings();
  const grouping = useSessionGrouping();
  const sessionSort = useSessionSortMode();
  // Owned here, not by the panel: a choice can move its button (Tree ↔ Rail,
  // a filter that hides the focused project) and the panel follows it open.
  const [listOptionsOpen, setListOptionsOpen] = useState(false);
  const [projectMenuOpenId, setProjectMenuOpenId] = useState<string | null>(null);
  const [projectMenuSource, setProjectMenuSource] = useState<"card" | "rail" | null>(null);
  const [appearanceProjectId, setAppearanceProjectId] = useState<string | null>(null);
  const [conversationProjectId, setConversationProjectId] = useState<string | null>(null);
  const [sharedChatProjectId, setSharedChatProjectId] = useState<string | null>(null);
  const [projectSettingsPage, setProjectSettingsPage] = useState<"menu" | `contribution:${string}`>("menu");
  useEffect(() => subscribeProjectSettingsNavigation((request) => {
    const { contributionId } = request;
    const known = getState().projectRegistry.projects;
    // From a private room, settings are its project's: the room follows it.
    const projectId = rootProjectId(known, request.projectId) ?? request.projectId;
    if (!known.some((candidate) => candidate.id === projectId)) return;
    const page = contributionId && listProjectSettings(projectId).some((item) => item.id === contributionId)
      ? `contribution:${contributionId}` as const : "menu";
    setProjectSettingsPage(page);
    setAppearanceProjectId(projectId);
  }), []);
  const [attentionOnly, setAttentionOnly] = useState(false);
  // Every pinned chat in one group above the projects, instead of leading
  // its own project's list.
  const pinnedAbove = usePinnedPlacement() === "top";
  const navActions = useNavigatorActions();
  const navSections = useNavigatorSections();
  useProjectNavigatorVersion();
  const disabledPeopleEntry = useShowDisabledPeopleEntry();
  const [dateFilter, setDateFilter] = useState<SessionDateFilter>(EMPTY_SESSION_DATE_FILTER);
  // Newest session activity per project, for the shared "recent" ordering.
  // The Space's recent chats stand in for the ones not loaded, so a project
  // does not jump when its chats load (projectRecency.ts).
  const recentActivity = useSpaceActivity(useSpaces().activeSpaceId ?? "", sort === "recent");
  const activitySessions = useMemo(() => withSpaceActivity(sessions, recentActivity), [recentActivity, sessions]);
  const latestProjectActivity = useCallback((projectId: string) => activitySessions.reduce(
    (value, session) => session.projectId === projectId
      && sessionMatchesDateFilter(session, dateFilter)
      ? Math.max(value, session.lastTurnAt ?? session.createdAt)
      : value,
    0,
  ), [activitySessions, dateFilter]);
  const queryFrom = dateFilter.mode === "date" ? dateFilter.date : dateFilter.from;
  const queryTo = dateFilter.mode === "date" ? dateFilter.date : dateFilter.to;
  const searchPages = useSessionSummaryPages({ query, attentionOnly,
    ...(queryFrom ? { fromTime: new Date(`${queryFrom}T00:00:00`).getTime() } : {}),
    ...(queryTo ? { toTime: new Date(`${queryTo}T23:59:59.999`).getTime() } : {}),
  }, Boolean(query || attentionOnly || sessionDateFilterActive(dateFilter)));
  const [pullDistance, setPullDistance] = useState(0);
  const [pullRefreshing, setPullRefreshing] = useState(false);

  // Persisted desktop presentation: nested tree or a compact project rail
  // beside the browsed project's sessions. Expansion is per-project UI state.
  const viewMode = useSidebarViewMode();
  const [railProjectId, setRailProjectId] = useState(activeProjectId);
  useEffect(() => { setRailProjectId(activeProjectId); }, [activeProjectId]);
  // Shared with the phone list and other Spaces' groups (expandedProjects.ts).
  const [expandedTrees, setExpandedTrees] = useExpandedProjects(activeProjectId);
  useEffect(() => {
    // The active project always reveals its worktree/session branch.
    if (!activeProjectId) return;
    setExpandedTrees((prev) => (prev.has(activeProjectId) ? prev : new Set(prev).add(activeProjectId)));
  }, [activeProjectId, viewMode]);
  // `sidebar.project.create`'s openList: a row a package adds at the top of
  // the project's list (a new folder's name) must be in view.
  const openProjectList = (id: string) => {
    setRailProjectId(id);
    setExpandedTrees((prev) => {
      if (prev.has(id)) return prev;
      void refreshSessions(id);
      return new Set(prev).add(id);
    });
  };
  const toggleTree = (id: string) => {
    setExpandedTrees((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else {
        next.add(id);
        void refreshSessions(id); // nested lists need this project's sessions
      }
      return next;
    });
  };
  // The open Space's group follows the same "In the navigator" choice and
  // keeps the same order as it does while another Space is open.
  const orderedProjects = useOpenSpaceProjects(useOrderedProjects(useRememberedSpaceOrder(projects), latestProjectActivity), activeProjectId ?? null);
  const searchTermList = useMemo(() => searchTerms(query), [query]);
  // The same query asks the one chat search what this list cannot show:
  // chats not paged in yet, and chats that match only in their messages.
  const chatHits = useChatSearchHits(query);
  const serverHitProjects = useMemo(() => {
    const ids = metadataHitProjectIds(chatHits.results);
    return new Set([...ids].map((id) => rootProjectId(registry.projects, id)));
  }, [chatHits.results, registry.projects]);
  const visibleProjects = useMemo(() => {
    return orderedProjects.filter((candidate) => {
      const candidates = sessions.filter((session) =>
        rootProjectId(registry.projects, session.projectId) === candidate.id && sessionMatchesDateFilter(session, dateFilter));
      if (sessionDateFilterActive(dateFilter) && candidates.length === 0) return false;
      if (attentionOnly && !sessionsNeedAttention(candidates)) return false;
      if (!searchTermList.length) return true;
      if (projectMatchesSearch(candidate, searchTermList)) return true;
      if (serverHitProjects.has(candidate.id)) return true;
      return candidates.some((session) => sessionMatchesSearch(session, searchTermList));
    });
  }, [attentionOnly, dateFilter, orderedProjects, searchTermList, serverHitProjects, registry.projects, sessions]);
  // Below the compact seam (COMPACT_MAX_WIDTH) the sidebar is a modal
  // drawer — every portrait tablet and small window included. It never opens by
  // itself when the viewport shrinks — wide visibility is not a persisted
  // drawer-open preference.
  const mode = useShellMode();
  const compact = mode !== "wide";
  // Flyouts open toward the content: the shell's inline end, which a
  // mirrored profile or an RTL locale puts on the left.
  const shellDirection = useShellDirection();
  const projectRailTooltipSide = shellDirection.towardEnd;
  // Focused profiles force the compact project switcher and initially reveal
  // the selected project's worktrees/sessions without needing a hover peek.
  const shellPresentation = useWorkbenchShellPresentation();
  const projectsOnly = shellPresentation.projectsOnly;
  // The desktop collapse of Tree temporarily uses the narrow Project rail;
  // keep the saved view mode as Tree so expanding returns to the project tree.
  const layout = useSidebarLayout();
  // A focused profile's `sidebarRailBelow` collapses to the project rail
  // without touching `layout` (sidebarLayout.ts); expanding releases it.
  const automatic = useAutomaticSidebarRail();
  const automaticRail = isAutomaticSidebarRailApplied(automatic);
  // The automatic rail arrives with a profile switch or a window resize, not a
  // gesture: that change lands without the width transition (no per-frame
  // reflow under the focused split's cross-fade). Manual toggles still animate.
  const automaticActiveRef = useRef(automatic.active);
  const automaticChanged = automaticActiveRef.current !== automatic.active;
  useEffect(() => { automaticActiveRef.current = automatic.active; });
  const collapsed = !compact && !projectsOnly && (layout.collapsed || automaticRail);
  const expandCollapsed = () => {
    if (layout.collapsed) setSidebarLayout({ collapsed: false });
    else releaseAutomaticSidebarRail();
  };
  // The persisted project tree/rail presentation applies to every shell. The
  // compact drawer renders the same project rail beside the browsed project's
  // sessions; only the desktop-only collapse geometry below stays wide-only.
  // A rail needs project icons: a lone Personal project (personalProject.ts)
  // and an empty registry draw none, so the rail would rest as an empty strip
  // beside the chats. Those shells present the tree instead.
  const railHasIcons = soloPersonal === null && orderedProjects.length > 0;
  const presentedViewMode: SidebarViewMode = projectsOnly || railHasIcons ? viewMode : "tree";
  const effectiveViewMode = projectsOnly
    ? "rail" as const
    : collapsed && presentedViewMode === "tree"
      ? "rail" as const
      : presentedViewMode;
  // Rail view collapses only the sessions column — the project icon rail keeps its
  // width. Every other presentation still collapses to the thin rail.
  const railView = effectiveViewMode === "rail";
  const railCollapsed = collapsed && railView;
  const fullyCollapsed = collapsed && !railView;
  const railSessionsLabel = `${tr("sidebar.projectsAndSessions")} (${tr("sidebar.projectRail")})`;
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const width = dragWidth ?? layout.width;
  // The project icon column is the left rail. Its track renders from
  // `--rail-scale-left`; JS mirrors that math so the sessions column and the
  // fully-collapsed rail stay flush with it.
  const leftRailScale = useUiSettings().leftRailSize / 100;
  const railTrackWidth = SIDEBAR_RAIL_WIDTH * leftRailScale;
  const collapsedTrackWidth = SIDEBAR_COLLAPSED_WIDTH * leftRailScale;
  const navRef = useRef<HTMLElement>(null);
  const sidebarMainRef = useRef<HTMLDivElement>(null);
  // An unmeasured first frame keeps the full label, so the toolbar never
  // flashes the short one while the column width is still unknown.
  const sidebarMainWidth = useElementWidth(sidebarMainRef);
  const searchFitsFullLabel =
    sidebarMainWidth === null || sidebarMainWidth >= SEARCH_FULL_LABEL_MIN_WIDTH;
  const projectMenuReturnRef = useRef<HTMLElement | null>(null);
  const sideScrollRef = useRef<HTMLDivElement>(null);
  const pullStartRef = useRef<GesturePoint | null>(null);
  const pullDistanceRef = useRef(0);
  const pullArmedRef = useRef(false);
  const prevCompact = useRef(compact);
  useEffect(() => {
    if (!prevCompact.current && compact) closeDrawer();
    prevCompact.current = compact;
  }, [compact]);

  // Sessions peek while the rail switch is off: hovering a project slides the
  // sessions out over the workspace. A click inside pins it until a click
  // outside; an untouched peek closes PEEK_LEAVE_MS after the pointer leaves
  // both the rail and the peek.
  const [peek, setPeek] = useState<{ projectId: string; pinned: boolean } | null>(null);
  const leaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopLeave = () => {
    if (leaveTimer.current !== null) clearTimeout(leaveTimer.current);
    leaveTimer.current = null;
  };
  const closePeek = () => { stopLeave(); setPeek(null); };
  useEffect(() => () => { stopLeave(); }, []);
  useEffect(() => { if (!railCollapsed) closePeek(); }, [railCollapsed]);
  // The sessions column leaves (or returns) with the navigator's width
  // transition: for its length the column keeps its own width in flow and the
  // navigator clips it at the moving edge, so the list neither reflows nor
  // jumps out beside the still-wide navigator as the peek (styles.css,
  // `.sidebar--rail-motion`). The transition's end hands it to the peek.
  const animateWidth = railView && !compact && dragWidth === null && !automaticChanged;
  const [railMotion, setRailMotion] = useState<"closing" | "opening" | null>(null);
  const [railMotionFrom, setRailMotionFrom] = useState(railCollapsed);
  if (railMotionFrom !== railCollapsed) {
    setRailMotionFrom(railCollapsed);
    setRailMotion(animateWidth ? (railCollapsed ? "closing" : "opening") : null);
  }
  // A transition that never runs (reduced motion, a hidden tab) still ends.
  useEffect(() => {
    if (railMotion === null) return;
    const timer = setTimeout(() => setRailMotion(null), 600);
    return () => clearTimeout(timer);
  }, [railMotion]);
  // A peek opened mid-collapse takes the column over at once.
  const sessionsLeaving = railMotion === "closing" && peek === null;
  const openPeek = (projectId: string) => {
    if (!railCollapsed) return;
    stopLeave();
    // Moving across the rail re-targets an open peek without losing its pin.
    setPeek((current) => current?.projectId === projectId
      ? current
      : { projectId, pinned: current?.pinned === true });
  };
  const schedulePeekClose = () => {
    if (!peek || peek.pinned) return;
    stopLeave();
    leaveTimer.current = setTimeout(() => setPeek(null), PEEK_LEAVE_MS);
  };
  useEffect(() => {
    if (!peek || !railCollapsed) return;
    const onOutside = (event: Event) => {
      const target = event.target as Element | null;
      if (target && navRef.current?.contains(target)) return;
      // Menus, popovers and dialogs portal to document.body but belong to the
      // peek that opened them.
      if (target?.closest?.(".ui-popover, .ui-popover-backdrop, [role='dialog']")) return;
      closePeek();
    };
    document.addEventListener("pointerdown", onOutside, true);
    return () => document.removeEventListener("pointerdown", onOutside, true);
  }, [peek, railCollapsed]);
  useEscape(peek !== null && railCollapsed, closePeek);
  // The peek previews the hovered project without stealing the active one.
  const focusProjectId = soloPersonal?.id ?? (railCollapsed ? peek?.projectId : null) ?? railProjectId;
  /** Entering a project from the wide rail or tree: the New chat page moves to
   *  that project, and a chat open in another project gives way to this
   *  project's latest chat (its New chat when it has none), so a project with
   *  no chats yet still opens with its files and panes. Inside the project
   *  already, it does nothing; it never collapses the navigator. */
  const enterProject = (projectId: string) => {
    const target = projects.find((candidate) => candidate.id === projectId);
    if (!target) return;
    // A project that is an entry into its own page opens on that page, also
    // when it is already the active project (its New chat screen or a chat).
    if (openProjectHome(target)) return;
    if (projectId === activeProjectId) return;
    const latest = activeSessionId === null ? null : latestProjectSession(sessions, registry.projects, projectId);
    if (latest) {
      void openSession(latest.id);
      return;
    }
    startFreshSession(target.id, newChatOptions(target));
  };
  const toggleRailProject = (projectId: string, clickCount: number) => {
    // A double-click's second click does not act again.
    if (clickCount > 1) return;
    if (railCollapsed) {
      stopLeave();
      setRailProjectId(projectId);
      setPeek((current) => current?.projectId === projectId && current.pinned
        ? null
        : { projectId, pinned: true });
    } else if (!compact && !projectsOnly) {
      // The wide expanded rail enters the project on the first click, so the
      // main area and the active mark never lag the column behind them.
      setRailProjectId(projectId);
      enterProject(projectId);
    } else if (railProjectId === projectId) {
      setRailProjectId(null);
    } else {
      setRailProjectId(projectId);
    }
  };
  /** A tree project's name only opens or closes its own list of worktrees and
   *  sessions; it never switches the active project. Entering a project is
   *  done by opening one of its sessions. */
  const clickTreeProject = (projectId: string, clickCount: number) => {
    // A double-click's second click (the rename gesture) does not act again.
    if (clickCount > 1) return;
    toggleTree(projectId);
  };
  const focusedProject = effectiveViewMode === "rail" && query.trim() === ""
    ? visibleProjects.find((candidate) => candidate.id === focusProjectId) ?? null
    : null;
  const project = focusedProject ?? projects.find((p) => p.id === activeProjectId) ?? null;
  // Desktop project rail: the focused project's row is the column's only
  // header row. Search, new chat and the list options sit beside its ⋮, and
  // the search field takes that row only while it is open or holds a query.
  // When no project row is shown (a filter hides it) the toolbar row stays.
  const railHeader = railView && !compact;
  const railSearchOpen = railHeader && (searchOpen || query !== "");
  const showFocusedProject = focusedProject !== null && !railSearchOpen && !soloPersonal;
  const showServiceBar = !railHeader || !showFocusedProject;
  // Closing the field from the keyboard or its × hands focus back to the
  // header's search button, which mounts again in the same render.
  const restoreRailSearchFocus = useRef(false);
  const closeRailSearch = () => {
    setQuery("");
    setSearchOpen(false);
    restoreRailSearchFocus.current = true;
  };
  useLayoutEffect(() => {
    if (!restoreRailSearchFocus.current) return;
    restoreRailSearchFocus.current = false;
    (navRef.current?.querySelector<HTMLElement>(".sidebar-header-search")
      ?? navRef.current?.querySelector<HTMLElement>(".sidebar-service-bar .sidebar-search input"))?.focus();
  });
  // The layout and sort choices share this menu but narrow nothing, so only a
  // filter lights the button (the rail is the default layout, not a filter).
  const listFiltered = attentionOnly || sessionDateFilterActive(dateFilter);
  useModalSurface({
    enabled: compact,
    open: compact && drawerOpen,
    onClose: () => setSidebarOpen(false),
    containerRef: navRef,
  });

  // Tablet drawer (the compact shell; phones have the Navigator): it follows
  // the finger the way the Navigator does. A swipe toward the inline end pulls
  // it in from the inline-start edge, one toward the inline start puts it
  // away, and a release hands its position to the drawer's own transition for
  // the rest of the travel, or springs it back. Same setting, same engine
  // (swipeSurface.ts), measured against the drawer's width.
  const swipeZone = swipeZoneInHost(useUiSettings().swipeNavigation);
  const swipeZoneRef = useRef(swipeZone);
  swipeZoneRef.current = swipeZone;
  const tabletSwipes = mode === "compact" && swipeZone !== null;
  useEffect(() => {
    if (!tabletSwipes) return;
    const width = () => navRef.current?.getBoundingClientRect().width || 320;
    const zone = () => swipeZoneRef.current ?? "edge";
    /** Anything else open (a menu, popover, dialog or sheet) keeps its own gestures. */
    const othersOpen = (): boolean => {
      for (const el of document.querySelectorAll<HTMLElement>('[aria-modal="true"], [role="menu"], .ui-popover')) {
        if (el === navRef.current || el.closest("[inert], [hidden]")) continue;
        if (el.getClientRects().length > 0) return true;
      }
      return false;
    };
    const follow = (nav: HTMLElement, x: number): void => {
      nav.style.transition = "none";
      nav.style.visibility = "visible";
      nav.style.transform = `translate3d(${x}px, 0, 0)`;
    };
    const restore = (nav: HTMLElement): void => {
      nav.style.removeProperty("transition");
      nav.style.removeProperty("transform");
      nav.style.removeProperty("visibility");
    };
    // The class change that follows animates from the finger's position.
    const handOff = (nav: HTMLElement, settleMs: number): void => {
      nav.style.transition = settleMs > 0
        ? `transform ${settleMs}ms var(--motion-stack-ease), visibility ${settleMs}ms`
        : "none";
      nav.style.removeProperty("transform");
      nav.style.removeProperty("visibility");
      window.setTimeout(() => nav.style.removeProperty("transition"), settleMs + 80);
    };
    const detachOpen = attachSwipeSurface({
      surface: () => document.querySelector<HTMLElement>(".app"),
      direction: "toward-end",
      zone,
      extent: width,
      enabled: () => swipeZoneRef.current !== null && !getState().sidebarOpen && getState().overlay === null && !othersOpen(),
      motion: "--motion-stack",
      begin: ({ rtl, width: w }) => {
        const nav = navRef.current;
        if (!nav) return null;
        const sign = rtl ? -1 : 1;
        return {
          paint(travel) { follow(nav, sign * (travel - w)); },
          cancel() { restore(nav); },
          commit({ settleMs }) {
            handOff(nav, settleMs);
            setSidebarOpen(true);
          },
        };
      },
    });
    const detachClose = attachSwipeSurface({
      surface: () => navRef.current,
      direction: "toward-start",
      zone,
      extent: width,
      enabled: () => swipeZoneRef.current !== null && getState().sidebarOpen && !othersOpen()
        && navRef.current?.dataset.arrangeDragging !== "true",
      motion: "--motion-stack",
      begin: ({ rtl }) => {
        const nav = navRef.current;
        if (!nav) return null;
        const sign = rtl ? -1 : 1;
        return {
          paint(travel) { follow(nav, -sign * travel); },
          cancel() { restore(nav); },
          commit({ settleMs }) {
            handOff(nav, settleMs);
            setSidebarOpen(false);
          },
        };
      },
    });
    return () => {
      detachOpen();
      detachClose();
    };
  }, [tabletSwipes]);
  const setPull = (distance: number) => {
    pullDistanceRef.current = distance;
    setPullDistance(distance);
    const armed = distance >= PULL_REFRESH_DISTANCE;
    if (armed && !pullArmedRef.current) tapFeedback();
    pullArmedRef.current = armed;
  };
  const startPull = (event: ReactTouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (!compact || pullRefreshing || !touch || (sideScrollRef.current?.scrollTop ?? 0) > 0) return;
    pullStartRef.current = { x: touch.clientX, y: touch.clientY };
  };
  const movePull = (event: ReactTouchEvent<HTMLDivElement>) => {
    const start = pullStartRef.current;
    const touch = event.touches[0];
    if (!start || !touch) return;
    // A still press that lifted a project is moving it, not pulling the list.
    if (navRef.current?.dataset.arrangeDragging === "true") {
      pullStartRef.current = null;
      if (pullDistanceRef.current > 0) setPull(0);
      return;
    }
    setPull(pullRefreshDistance(
      start,
      { x: touch.clientX, y: touch.clientY },
      sideScrollRef.current?.scrollTop ?? 0,
    ));
  };
  const refreshFromPull = async () => {
    setPullRefreshing(true);
    setPull(PULL_REFRESH_DISTANCE);
    try {
      await Promise.all(projects.map((candidate) => refreshSessions(candidate.id)));
    } catch (error) {
      errorFeedback();
      setUiError(friendlyError(tr("common.error"), error));
    } finally {
      setPullRefreshing(false);
      setPull(0);
    }
  };
  const finishPull = () => {
    pullStartRef.current = null;
    if (pullDistanceRef.current >= PULL_REFRESH_DISTANCE) {
      void refreshFromPull();
      return;
    }
    setPull(0);
  };
  const toggleSelectMode = () => {
    setSelectMode((current) => {
      if (current) setSelectedSessionIds(new Set());
      return !current;
    });
  };
  const toggleSelectedSession = (id: string) => {
    setSelectedSessionIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const endSelection = () => {
    setSelectedSessionIds(new Set());
    setSelectMode(false);
  };
  useEscape(selectMode, endSelection);
  const saveProjectName = async (id: string) => {
    const name = projectName.trim();
    setRenamingProject(null);
    const current = projects.find((p) => p.id === id);
    if (!name || !current || name === current.name) return;
    try {
      // Registry action: the server-returned project is upserted in place —
      // no component-owned `setProjects(await listProjects())` write.
      await renameProject(id, name);
    } catch (e) {
      setUiError(friendlyError(tr("common.error"), e));
    }
  };

  // One rename field is open at a time, so one handler pair serves every row.
  const projectRenameKeys = useInlineRename({
    editing: renamingProject,
    commit: () => { if (renamingProject) void saveProjectName(renamingProject); },
    cancel: () => setRenamingProject(null),
  });

  // Projects move by direct manipulation (workspaceArrange.ts, shared with the
  // phone Navigator): a press lifts a project (a mouse once it moves, a touch
  // after a still moment), the copy follows the pointer while the others glide
  // aside, the list scrolls near its edges, and the order is saved once, on
  // landing. The tree moves the projects it shows, the rail all of them; the
  // saved order keeps every known project, so filtered-out ones hold their
  // slot. Any sort allows it: a move made under "Recent activity" or "Project
  // name" keeps that order and switches to the custom one.
  const reorderable = query.trim() === "";
  const railArrange = effectiveViewMode === "rail";
  const arrangeProjects = railArrange ? orderedProjects : visibleProjects;
  const saveProjectMove = (shown: readonly string[]) => {
    const custom = sort === "manual";
    arrangeProjectOrder(permuteManualProjects(orderedProjects.map((p) => p.id), shown));
    if (!custom) setProjectSortMode("manual");
    announce(tr(custom ? "sidebar.projectsReordered" : "sidebar.projectsReorderedCustom"));
  };
  const arrangeItems = useMemo<ArrangeItem[]>(
    () => arrangeProjects.map((p) => ({ id: p.id, shape: "row" })),
    [arrangeProjects],
  );
  const railListRef = useRef<HTMLDivElement>(null);
  const arrangeList = () => (railArrange ? railListRef.current : sideScrollRef.current);
  const arrange = useArrange({
    items: arrangeItems,
    enabled: reorderable && (!compact || drawerOpen),
    touchLiftMs: ARRANGE_LIST_LIFT_MS,
    scroller: arrangeList,
    ghostHost: () => navRef.current,
    // A tree project lifts its row; its sessions fold while it is up.
    ghostSource: (item) => item.querySelector<HTMLElement>(":scope > .project-card-shell"),
    onCommit: (next) => saveProjectMove(next),
    // Carried on past the list onto the composer, a project is mentioned there.
    outside: projectPlaceOutside,
  });
  useLayoutEffect(() => { arrange.engine.listRef(arrangeList()); });
  /** `list` as drawn: the held project at its hole while a drag is on. */
  const arrangedOrder = <T extends Project>(list: readonly T[]): readonly T[] => {
    if (!arrange.draggingId) return list;
    const byId = new Map(list.map((p) => [p.id, p]));
    return arrange.order.flatMap((id) => byId.get(id) ?? []);
  };
  const moveProjectBy = (id: string, delta: -1 | 1) => {
    const shown = arrangeProjects.map((p) => p.id);
    const index = shown.indexOf(id);
    const target = index + delta;
    if (index < 0 || target < 0 || target >= shown.length) return;
    [shown[index], shown[target]] = [shown[target]!, shown[index]!];
    arrange.engine.animateNextLayout();
    saveProjectMove(shown);
  };
  /** True while a project is up: other gestures on the sidebar stand down. */
  const arranging = () => navRef.current?.dataset.arrangeDragging === "true";
  const chooseSidebarViewMode = (nextMode: SidebarViewMode) => {
    setSidebarViewMode(nextMode);
    if (nextMode === "tree" && collapsed) {
      expandCollapsed();
    } else if (layout.collapsed && nextMode === "rail") {
      setSidebarLayout({ restoreViewMode: "rail" });
    }
  };
  const sortEntries: MenuEntry[] = [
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
  ];
  const layoutEntries: MenuEntry[] = [
    { heading: tr("shell.sidebar") },
    {
      id: "layout-tree",
      label: tr("sidebar.layoutTree"),
      kind: "radio",
      checked: presentedViewMode === "tree",
      onSelect: () => chooseSidebarViewMode("tree"),
    },
    // Without project icons the rail is an empty strip, so the choice is not
    // offered until a project exists (the tree is shown meanwhile).
    ...(railHasIcons || projectsOnly
      ? [{
          id: "layout-rail",
          label: tr("sidebar.projectRail"),
          kind: "radio" as const,
          checked: presentedViewMode === "rail",
          onSelect: () => chooseSidebarViewMode("rail"),
        }]
      : []),
  ];
  // Package sections (agents): hidden from the list options, or moved under
  // their capability's action row while that row is shown above the list.
  const showInListEntries: MenuEntry[] = [
    ...navigatorSectionEntries(navSections.sections, navSections.state),
    ...(disabledPeopleEntry ? [{
      id: "team-disabled",
      label: tr("team.showDisabled"),
      kind: "checkbox" as const,
      checked: disabledPeopleEntry.checked,
      onSelect: disabledPeopleEntry.toggle,
    }] : []),
  ];
  const sectionFilterEntries: MenuEntry[] = showInListEntries.length === 0 ? [] : [
    "separator",
    { heading: tr("sidebar.showInList") },
    ...showInListEntries,
  ];
  // The rows under New chat belong to `project` and only the wide navigator
  // draws them.
  const actionRowsProjectId = !compact && project ? project.id : null;
  const attachedCapabilities = actionRowsProjectId ? navActions.shown.map((descriptor) => descriptor.id) : [];
  const leadingExclude = (projectId: string): string[] => excludedSections(
    navSections.sections,
    navSections.state,
    projectId === actionRowsProjectId ? attachedCapabilities : [],
  );
  // Sections at the top of the navigator list every project's items. One
  // whose action row is shown unfolds from that row instead; the rest sit
  // above the projects in the list.
  const liftedSections = topSections(navSections.sections, navSections.state);
  const listTopSections = liftedSections.filter((section) => section.capability === undefined
    || !attachedCapabilities.includes(section.capability));
  const attachedSection = (capabilityId: string): AttachedNavigatorSection | null => {
    const section = navSections.sections.find((candidate) => candidate.capability === capabilityId
      && !navSections.state.hidden.includes(candidate.id));
    if (!section || !actionRowsProjectId) return null;
    const everyProject = liftedSections.includes(section);
    return {
      section,
      folded: navSections.state.folded.includes(section.id),
      context: {
        ...(everyProject ? { scope: "all" } : { projectId: actionRowsProjectId }),
        activeSessionId,
        query: "",
        attentionOnly,
        onNavigate: closeDrawer,
      },
    };
  };
  const filterEntries: MenuEntry[] = [
    { heading: tr("sidebarprefs.sessions") },
    {
      id: "attention",
      label: tr("sidebar.needsAttention"),
      kind: "checkbox",
      checked: attentionOnly,
      onSelect: () => setAttentionOnly((value) => !value),
    },
    {
      id: "pinned-above",
      label: tr("sidebar.sessionlist.pinnedAboveProjects"),
      kind: "checkbox",
      checked: pinnedAbove,
      onSelect: () => setPinnedPlacement(pinnedAbove ? "project" : "top"),
    },
    ...arrangementEntries,
    ...sectionFilterEntries,
  ];
  // Desktop list options panel (NavigatorListOptions.tsx): the same settings
  // as the compact drawer's menus, one segmented row or switch each.
  const shownInList: ListOptionToggle[] = [
    ...navigatorSectionEntries(navSections.sections, navSections.state).map((entry): ListOptionToggle => ({
      id: entry.id, label: entry.label, checked: entry.checked === true, onToggle: () => entry.onSelect(),
    })),
    ...(disabledPeopleEntry ? [{
      id: "team-disabled",
      label: tr("team.showDisabled"),
      checked: disabledPeopleEntry.checked,
      onToggle: disabledPeopleEntry.toggle,
    }] : []),
  ];
  const hiddenSections = navSections.sections.filter((section) => navSections.state.hidden.includes(section.id));
  const listOptionsChanged = sort !== PROJECT_SORT_DEFAULT || grouping.id !== GROUPING_DEFAULT
    || sessionSort !== SESSION_SORT_DEFAULT || pinnedAbove !== (PINNED_PLACEMENT_DEFAULT === "top")
    || hiddenSections.length > 0 || navSections.state.top.length > 0
    || Boolean(disabledPeopleEntry?.checked) || listFiltered;
  /** Back to a fresh install's list; Tree/Rail is the shell's, not the list's. */
  const resetListOptions = () => {
    setSort(PROJECT_SORT_DEFAULT);
    setGroupingMode(GROUPING_DEFAULT);
    setSessionSortMode(SESSION_SORT_DEFAULT);
    setPinnedPlacement(PINNED_PLACEMENT_DEFAULT);
    for (const section of hiddenSections) setNavigatorSectionHidden(section.id, false);
    for (const id of navSections.state.top) setNavigatorSectionTop(id, false);
    if (disabledPeopleEntry?.checked) disabledPeopleEntry.toggle();
    setAttentionOnly(false);
    setDateFilter(EMPTY_SESSION_DATE_FILTER);
  };
  /** Desktop list options (layout, sort, filters), in the toolbar row or the
   *  rail header row. */
  const renderListOptions = (buttonClass: string) => (
    <NavigatorListOptions
      buttonClass={buttonClass}
      open={listOptionsOpen}
      onOpenChange={setListOptionsOpen}
      filtered={listFiltered}
      layout={railHasIcons || projectsOnly ? {
        label: tr("shell.sidebar"),
        value: presentedViewMode,
        choices: [
          { value: "tree", label: tr("sidebar.layoutTree"), short: tr("sidebar.layoutTreeShort") },
          { value: "rail", label: tr("sidebar.projectRail"), short: tr("sidebar.projectRailShort") },
        ],
        onChange: (mode) => chooseSidebarViewMode(mode as SidebarViewMode),
      } : undefined}
      projectSort={{
        // The row sits under the panel's Projects heading.
        label: tr("sidebarprefs.sortBy"),
        value: sort,
        choices: [
          { value: "recent", label: tr("sidebar.recentActivity"), short: tr("sidebar.sortRecentShort") },
          { value: "frequent", label: tr("sidebar.frequentlyUsed"), short: tr("sidebar.sortFrequentShort") },
          { value: "name", label: tr("sidebar.projectName"), short: tr("sidebar.sortNameShort") },
          { value: "manual", label: tr("sidebar.manualOrder"), short: tr("sidebar.sortCustomShort") },
        ],
        onChange: (mode) => setSort(mode as ProjectSortMode),
      }}
      grouping={{
        label: tr("sidebarprefs.groupBy"),
        value: grouping.id,
        choices: groupings.map((candidate) => ({ value: candidate.id, label: candidate.label })),
        onChange: setGroupingMode,
      }}
      sessionSort={{
        label: tr("sidebarprefs.sortBy"),
        value: sessionSort,
        choices: SESSION_SORT_MODES.map((mode) => ({
          value: mode,
          label: sessionSortLabel(mode),
          ...(mode === "recent" ? { short: tr("sidebar.sortRecentShort") } : {}),
          ...(mode === "created" ? { short: tr("sidebar.sortCreatedShort") } : {}),
        })),
        onChange: (mode) => setSessionSortMode(mode as SessionSortMode),
      }}
      toggles={[
        {
          id: "attention",
          label: tr("sidebar.needsAttention"),
          checked: attentionOnly,
          onToggle: () => setAttentionOnly((value) => !value),
        },
        {
          id: "pinned-above",
          label: tr("sidebar.sessionlist.pinnedAboveProjects"),
          checked: pinnedAbove,
          onToggle: () => setPinnedPlacement(pinnedAbove ? "project" : "top"),
        },
      ]}
      shown={shownInList}
      dateFilter={dateFilter}
      onDateFilterChange={setDateFilter}
      select={{
        label: selectMode ? tr("sidebar.cancelSessionSelection") : tr("sidebar.selectSessions"),
        onSelect: toggleSelectMode,
      }}
      quickActions={navActions.editEntries}
      {...(listOptionsChanged ? { onReset: resetListOptions } : {})}
    />
  );
  /** The rail header row's list tools, beside the focused project's ⋮: search
   *  and the list options. New chat is the full-width row under it. Toolbar
   *  widgets (`sidebar.toolbar`) come along: this row is that toolbar now. */
  const renderRailHeaderTools = (p: Project) => (
    <span className="sidebar-header-tools customize-zone">
      <SlotHost
        slot="sidebar.toolbar"
        context={{ projectId: p.id, query, attentionOnly, compact }}
        customizable
      />
      <IconButton
        icon={SearchIcon}
        label={tr("sidebar.searchProjectsWorktreesAndSessions")}
        className="sidebar-header-tool sidebar-header-search"
        onClick={() => setSearchOpen(true)}
      />
      {renderListOptions("sidebar-header-tool")}
      <CustomizeZoneButton slot="sidebar.toolbar" className="sidebar-header-tool" />
    </span>
  );

  // Mouse-drag resize: transient width during the drag, one persisted write
  // on release (drag state stays local; the pref module owns durability).
  // The handle sits on the sidebar's trailing physical edge unless a profile
  // moved the sidebar to the end of the shell (or RTL); dragging toward the
  // content always widens it.
  const resizeSign = (handle: HTMLElement): 1 | -1 => {
    const rect = handle.closest(".sidebar")?.getBoundingClientRect();
    const handleRect = handle.getBoundingClientRect();
    return !rect || handleRect.left + handleRect.width / 2 >= rect.left + rect.width / 2 ? 1 : -1;
  };

  const startResize = (event: ReactMouseEvent<HTMLElement>) => {
    event.preventDefault();
    const sign = resizeSign(event.currentTarget);
    const startX = event.clientX;
    const startWidth = width;
    let next = startWidth;
    const onMove = (ev: MouseEvent) => {
      next = clampSidebarWidth(startWidth + sign * (ev.clientX - startX));
      setDragWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setSidebarLayout({ width: next });
      setDragWidth(null);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const onResizeKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const sign = resizeSign(event.currentTarget);
    setSidebarLayout({ width: width + sign * (event.key === "ArrowRight" ? 16 : -16) });
  };

  const openProjectMenu = (id: string, target: HTMLElement, source: "card" | "rail") => {
    projectMenuReturnRef.current = target;
    setProjectMenuOpenId(id);
    setProjectMenuSource(source);
  };
  // Package rows live in the menu footer, so selecting one does not go through
  // Menu's own select() and must dismiss the menu explicitly.
  const closeProjectMenu = () => {
    setProjectMenuOpenId(null);
    setProjectMenuSource(null);
    requestAnimationFrame(() => projectMenuReturnRef.current?.focus());
  };
  const onProjectContextMenu = (event: ReactMouseEvent<HTMLElement>, id: string, source: "card" | "rail") => {
    event.preventDefault();
    event.stopPropagation();
    // Android's long-press fires this while the press is already a move.
    if (arranging()) return;
    openProjectMenu(id, event.currentTarget, source);
  };
  const onProjectMenuKeyDown = (event: ReactKeyboardEvent<HTMLElement>, id: string, source: "card" | "rail") => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    event.preventDefault();
    openProjectMenu(id, event.currentTarget, source);
  };

  const copyProjectPath = async (p: Project) => {
    if (await copyText(p.path)) announce(tr("sidebar.projectPathCopied"));
    else setUiError(tr("questioncards.copyFailedClipboardUnavailable"));
  };
  const projectMenuEntries = (p: Project): MenuEntry[] => [
    {
      id: "conversation",
      label: tr("conversation.new"),
      icon: ChatIcon,
      onSelect: () => setConversationProjectId(p.id),
    },
    {
      // Starts shared: the agent never reaches the creator's personal notes,
      // which sharing an existing chat can only ask about afterwards (§14.6).
      id: "shared-chat",
      label: tr("sharing.newSharedChat"),
      icon: SharedIcon,
      onSelect: () => {
        if (p.id !== activeProjectId) activateProject(p.id);
        setSharedChatProjectId(p.id);
      },
    },
    ...(offersPrivateRoom(p) ? [{
      id: "private-chat",
      label: tr("privateRoom.newChat"),
      icon: SessionIcon,
      onSelect: () => { void startPrivateChat(p); closeDrawer(); },
    }] : []),
    {
      id: "select",
      label: selectMode ? tr("sidebar.cancelSessionSelection") : tr("sidebar.selectSessions"),
      icon: SelectIcon,
      onSelect: toggleSelectMode,
    },
    ...(projectIsolationLevel(p.defaults) !== "off" ? [{
      id: "worktree",
      label: tr("sidebar.newSessionInWorktree"),
      icon: LockIcon,
      onSelect: () => openWorktreeSessionDialog(p.id),
    }] : []),
    {
      id: "rename",
      label: tr("sidebar.renameProject"),
      icon: EditIcon,
      onSelect: () => { setRenamingProject(p.id); setProjectName(p.name); },
    },
    // A people room keeps a file, not a workspace, as its path (§14.9).
    ...(p.people ? [] : [{
      id: "copy-path",
      label: tr("sidebar.copyProjectPath"),
      icon: CopyIcon,
      onSelect: () => void copyProjectPath(p),
    }]),
    {
      id: "appearance",
      label: tr("sidebar.projectSettings"),
      icon: SettingsIcon,
      onSelect: () => { setProjectSettingsPage("menu"); setAppearanceProjectId(p.id); },
    },
    {
      id: "repositories",
      label: tr("sidebar.repositories"),
      icon: RepositoriesIcon,
      onSelect: () => { setProjectSettingsPage("contribution:files.repositories"); setAppearanceProjectId(p.id); },
    },
    {
      id: "git",
      label: tr("capabilities.sourceControl"),
      icon: BranchIcon,
      onSelect: () => {
        if (p.id !== activeProjectId) activateProject(p.id);
        openWorkspacePane("git");
      },
    },
    "separator",
    {
      id: "close",
      label: tr("sidebar.closeProject"),
      icon: CloseIcon,
      danger: true,
      onSelect: () => {
        void confirmAlert(
          tr("sidebar.closeValueThisRemovesItFrom", { name: p.name || p.path }),
          { title: tr("sidebar.closeProject"), confirmLabel: tr("sidebar.closeProject") },
        ).then((ok) => { if (ok) void removeProject(p.id).catch((e) => setUiError(friendlyError(tr("common.error"), e))); });
      },
    },
  ];

  const roomGroup = (p: Project) => (
    <PrivateRoomGroup project={p} expanded={(roomId) => expandedTrees.has(roomId)} onToggle={toggleTree}>
      {(roomId) => (
        <SessionList
          projectId={roomId}
          leadingExclude={leadingExclude(roomId)}
          attentionOnly={attentionOnly}
          pinnedAbove={pinnedAbove}
          dateFilter={dateFilter}
          selectMode={selectMode}
          selectedSessionIds={selectedSessionIds}
          onToggleSelected={toggleSelectedSession}
        />
      )}
    </PrivateRoomGroup>
  );
  /** Collapsed navigator rails: a soft square New chat under the expand
   *  toggle, then a short divider before the project glyphs. */
  const renderRailNewChat = () => project && (
    <>
      <IconButton
        icon={PlusIcon}
        className="sidebar-rail-new-chat"
        label={tr("sidebar.newChat")}
        onClick={() => {
          startProjectChat(project);
          closeDrawer();
        }}
      />
      <span className="sidebar-rail-divider" aria-hidden="true" />
    </>
  );
  const renderProjectCard = (p: Project, tools?: ReactNode) => {
    if (renamingProject === p.id) {
      return (
        <div className="project-card project-rename">
          <input
            autoFocus
            value={projectName}
            onChange={(e) => setProjectName(e.target.value)}
            {...projectRenameKeys}
          />
        </div>
      );
    }
    // A project with its own menu (projectNavigator.ts): the row opens its
    // page and the menu under it, and folds the menu on the next press.
    const home = projectHomeNavigator(p);
    const homeNav = effectiveViewMode === "tree" ? home : undefined;
    const listOpen = effectiveViewMode === "tree" ? projectShowsOpen(p, expandedTrees) : !railCollapsed || peek !== null;
    // The rail view's header sits beside the rail tile, which already shows it.
    const treeStatus = effectiveViewMode === "tree" ? projectStatuses.get(p.id) ?? EMPTY_PROJECT_RAIL_STATUS : null;
    return (
      <div
        className="project-card-shell"
        data-session-drop-over={sessionMoveDrops.overProjectId === p.id ? "true" : undefined}
      >
        <button
          className={`project-card ${p.id === activeProjectId ? "active" : ""}`}
          aria-current={p.id === activeProjectId ? "true" : undefined}
          aria-expanded={listOpen}
          aria-keyshortcuts={reorderable ? "Alt+Shift+ArrowUp Alt+Shift+ArrowDown" : undefined}
          onContextMenu={(event) => onProjectContextMenu(event, p.id, "card")}
          onClick={(event) => {
            if (homeNav || (effectiveViewMode === "tree" && projectHomePending(p))) {
              // A double-click's second click (the rename gesture) does not act again.
              if (event.detail <= 1 && pressProjectHome(p)) closeDrawer();
            } else if (effectiveViewMode === "tree") clickTreeProject(p.id, event.detail);
            else if (railCollapsed) closePeek();
            else toggleRailProject(p.id, event.detail);
          }}
          onKeyDown={(event) => {
            onProjectMenuKeyDown(event, p.id, "card");
            if (event.defaultPrevented || !reorderable || !event.altKey || !event.shiftKey) return;
            if (event.key === "ArrowUp") {
              event.preventDefault();
              moveProjectBy(p.id, -1);
            } else if (event.key === "ArrowDown") {
              event.preventDefault();
              moveProjectBy(p.id, 1);
            }
          }}
          onDoubleClick={() => { setRenamingProject(p.id); setProjectName(p.name); }}
        >
          <ProjectGlyph project={p} />
          <span className="project-meta">
            <span className="project-name-line">
              <span className="project-name" data-private="" title={p.personal || home ? p.name : p.path}>{p.name || p.path}</span>
              {/* An open project's chip row already lists its repositories
                  (and their paths in its tooltips), so the count shows only
                  while the list is closed or replaced by a search. */}
              {(p.repositories?.length ?? 0) > 1 && !(listOpen && query.trim() === "" && filterRepositoriesOf(p).length > 0) && <span className="project-repository-count ui-meta" title={p.repositories!.map((row) => `${row.alias} · ${row.path}`).join("\n")}>{tr("sidebar.repositoryCount", { count: p.repositories!.length })}</span>}
            </span>
            {/* A personal project's folder (and one with its own page) is server
                storage, not a place the person picked; its path would only be
                noise. */}
            {!p.personal && !home && <span className="project-path">{p.path}</span>}
          </span>
          {treeStatus && <ProjectTreeStatusLabel status={treeStatus} />}
        </button>
        {treeStatus && (
          <ProjectTreeStatus
            status={treeStatus}
            {...(homeNav && !listOpen ? {
              rest: <SlotHost slot="sidebar.project.leading" placed={false} exclude={foreignLeadingSections(homeNav)} context={{ projectId: p.id, placement: "project", folded: true }} />,
            } : {})}
          />
        )}
        <span className="project-actions" data-arrange-control="">
          <button
            className="project-new-session"
            title={tr("sidebar.newChatInValue", { value: p.name || p.path })}
            aria-label={tr("sidebar.newChatInValue", { value: p.name || p.path })}
            onClick={(event) => {
              event.stopPropagation();
              startProjectChat(p);
              closeDrawer();
            }}
          ><Icon.plus /></button>
          <SlotHost slot="sidebar.project.create" context={{ projectId: p.id, surface: "desktop", openList: () => openProjectList(p.id) }} />
          {tools}
          <Menu
            label={tr("sidebar.actionsForValue", { value: p.name || p.path })}
            title={p.name || p.path}
            align="end"
            open={projectMenuOpenId === p.id && projectMenuSource === "card"}
            onOpenChange={(open) => {
              setProjectMenuOpenId(open ? p.id : null);
              setProjectMenuSource(open ? "card" : null);
            }}
            returnFocusRef={projectMenuReturnRef}
            compact
            entries={projectMenuEntries(p)}
            footer={<SlotHost slot="sidebar.project.actions" context={{ projectId: p.id, closeMenu: closeProjectMenu }} />}
          >
            {(trigger) => (
              <button
                {...trigger}
                className="project-menu-btn"
                title={tr("sidebar.actionsForValue", { value: p.name || p.path })}
                aria-label={tr("sidebar.actionsForValue", { value: p.name || p.path })}
                onClick={(event) => {
                  projectMenuReturnRef.current = event.currentTarget;
                  trigger.onClick();
                }}
              ><Icon.more /></button>
            )}
          </Menu>
        </span>
      </div>
    );
  };

  // Team: a row of the header block beside Agents in the wide navigator, the
  // first section of the list in the compact drawer (which has no block).
  const teamSection = (forProject: Project, layout: "desktop" | "action") => (
    <TeamSection
      layout={layout}
      onOpenChat={(id) => { void openSession(id); closeDrawer(); }}
      onStartChat={() => {
        if (getState().activeSessionId === null && !projectHomeNavigator(forProject)) return;
        startNewChat(forProject.id, newChatOptions(forProject));
        closeDrawer();
      }}
      renderChats={(roomId, hidden) => (
        <SessionList
          projectId={roomId}
          hidden={hidden}
          quietWhenEmpty
          attentionOnly={attentionOnly}
          pinnedAbove={pinnedAbove}
          dateFilter={dateFilter}
          selectMode={selectMode}
          selectedSessionIds={selectedSessionIds}
          onToggleSelected={toggleSelectedSession}
        />
      )}
    />
  );

  return (
    <>
      {compact && drawerOpen && (
        <div
          className="menu-backdrop sidebar-backdrop"
          aria-hidden="true"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <nav
        ref={navRef}
        id="polyth-session-drawer"
        className={`sidebar ${drawerOpen ? "open" : ""}${fullyCollapsed ? " collapsed" : ""}${railCollapsed ? " sidebar--rail-collapsed" : ""}${railView && compact ? " sidebar--compact-rail" : ""}${animateWidth ? " sidebar--animate-width" : ""}${railMotion === "opening" || sessionsLeaving ? " sidebar--rail-motion" : ""}`}
        style={!compact
          ? (() => {
              const navWidth = fullyCollapsed ? collapsedTrackWidth : railCollapsed ? railTrackWidth : width;
              return { width: navWidth, minWidth: navWidth };
            })()
          : undefined}
        {...(compact ? { role: "dialog", "aria-modal": true, "aria-label": tr("sidebar.projectsAndSessions") } : {})}
        onTransitionEnd={(event) => {
          if (event.target === event.currentTarget && event.propertyName === "width") setRailMotion(null);
        }}
        {...(railCollapsed ? { onPointerEnter: stopLeave, onPointerLeave: schedulePeekClose } : {})}
        {...sessionMoveDrops.handlers}
      >
        <h2 className="sr-only">{tr("sidebar.projectsAndSessions")}</h2>
        {/* A chat dropped on another checkout of its project: the Git package
            confirms (branch, leaving an emptied worktree) and moves it. */}
        {pendingCheckoutMove && (
          <SlotHost
            key={`${pendingCheckoutMove.sessionId}\n${checkoutTargetKey(pendingCheckoutMove.target)}`}
            slot="session.checkout.move"
            context={{ ...pendingCheckoutMove, onClose: closePendingCheckoutMove }}
          />
        )}
        {fullyCollapsed && (
          <div className="sidebar-collapsed-rail">
            <IconButton
              icon={SidebarExpandIcon}
              className="sidebar-expand"
              label={tr("sidebar.expandProjectsAndSessions")}
              aria-expanded="false"
              onClick={expandCollapsed}
            />
            {renderRailNewChat()}
            <ShellDock column="start" group="tools" />
            <ShellDock column="start" group="actions" />
            <ShellColumnAccount />
          </div>
        )}
        {!fullyCollapsed && (
        <div className={`sidebar-expanded-shell${effectiveViewMode === "rail" ? " sidebar-expanded-shell--project-rail" : ""}`}>
        {effectiveViewMode === "rail" && (
          <div className="sidebar-project-rail" data-rail-region aria-label={tr("commandpalette.projects")}>
            {/* The sessions-only collapse and its hover peek need the desktop
                geometry; compact drawers show the rail and sessions together. */}
            {!compact && !projectsOnly && (
            <span className="sidebar-rail-switch">
              <IconButton
                icon={collapsed ? SidebarExpandIcon : SidebarCollapseIcon}
                className="sidebar-rail-toggle"
                label={collapsed
                  ? tr("sidebar.expandProjectsAndSessions")
                  : tr("contextrail.collapseValue", { value: railSessionsLabel })}
                aria-expanded={!collapsed}
                onClick={() => {
                  closePeek();
                  if (collapsed && !layout.collapsed) {
                    releaseAutomaticSidebarRail();
                  } else if (collapsed) {
                    // Old builds switched Tree to rail before saving collapse,
                    // so an unmarked persisted rail returns to Tree once.
                    const restoreViewMode = layout.restoreViewMode
                      ?? (viewMode === "rail" ? "tree" : viewMode);
                    if (restoreViewMode !== viewMode) setSidebarViewMode(restoreViewMode);
                    setSidebarLayout({ collapsed: false });
                  } else {
                    setSidebarLayout({ collapsed: true, restoreViewMode: "rail" });
                  }
                }}
              />
            </span>
            )}
            {railCollapsed && renderRailNewChat()}
            {!compact && <ShellDock column="start" group="tools" />}
            <div
              ref={railListRef}
              className="sidebar-project-rail-list"
              data-arranging={railArrange && arrange.draggingId ? "" : undefined}
            >
              {/* Every Space at once (spaceZones.ts): the Spaces before the
                  open one, its own mark when it is not home, then its
                  projects; the Spaces after it follow them. */}
              <SpaceZonesRail where="before" side={projectRailTooltipSide} />
              <ActiveSpaceRailMark side={projectRailTooltipSide} />
              {(soloPersonal ? [] : arrangedOrder(orderedProjects)).map((candidate) => {
                const railStatus = projectStatuses.get(candidate.id) ?? EMPTY_PROJECT_RAIL_STATUS;
                return (
                  <Menu
                    key={candidate.id}
                    label={tr("sidebar.actionsForValue", { value: candidate.name || candidate.path })}
                    title={candidate.name || candidate.path}
                    align="start"
                    open={projectMenuOpenId === candidate.id && projectMenuSource === "rail"}
                    onOpenChange={(open) => {
                      setProjectMenuOpenId(open ? candidate.id : null);
                      setProjectMenuSource(open ? "rail" : null);
                    }}
                    returnFocusRef={projectMenuReturnRef}
                    compact
                    entries={projectMenuEntries(candidate)}
                    footer={<SlotHost slot="sidebar.project.actions" context={{ projectId: candidate.id, closeMenu: closeProjectMenu }} />}
                  >
                    {(trigger) => (
                      <Tooltip
                        side={projectRailTooltipSide}
                        delayMs={120}
                        // The open peek's header already names the project
                        // and the bubble would sit right on top of it.
                        disabled={railCollapsed && peek !== null}
                        className="sidebar-project-rail-tooltip"
                        content={(
                          <span className="sidebar-project-rail-tooltip-content">
                            <span className="sidebar-project-rail-tooltip-icon"><ProjectGlyph project={candidate} /></span>
                            <span className="sidebar-project-rail-tooltip-copy">
                              <strong>{candidate.name || candidate.path}</strong>
                              {candidate.name && candidate.path !== candidate.name && !candidate.personal && <span>{candidate.path}</span>}
                              <ProjectRailStatusLines status={railStatus} />
                            </span>
                          </span>
                        )}
                      >
                        <button
                          {...trigger}
                          type="button"
                          className={`sidebar-project-rail-item${candidate.id === activeProjectId ? " active" : ""}${reorderable ? " is-reorderable" : ""}${arrange.draggingId === candidate.id ? " is-arrange-held" : ""}`}
                          aria-current={candidate.id === activeProjectId ? "true" : undefined}
                          aria-expanded={candidate.id === focusProjectId && (!railCollapsed || peek !== null)}
                          aria-keyshortcuts={reorderable ? "Alt+Shift+ArrowUp Alt+Shift+ArrowDown" : undefined}
                          aria-label={projectRailStatusLabel(candidate.name || candidate.path, railStatus)}
                          title=""
                          data-arrange-id={reorderable ? candidate.id : undefined}
                          data-session-drop-project={candidate.id}
                          data-session-drop-over={sessionMoveDrops.overProjectId === candidate.id ? "true" : undefined}
                          onPointerDown={reorderable ? arrange.engine.itemProps(candidate.id).onPointerDown : undefined}
                          onClick={(event) => toggleRailProject(candidate.id, event.detail)}
                          onPointerEnter={(event) => {
                            if (event.pointerType === "mouse") openPeek(candidate.id);
                          }}
                          onContextMenu={(event) => onProjectContextMenu(event, candidate.id, "rail")}
                          onKeyDown={(event) => {
                            onProjectMenuKeyDown(event, candidate.id, "rail");
                            if (event.defaultPrevented || !reorderable || !event.altKey || !event.shiftKey) return;
                            if (event.key === "ArrowUp") {
                              event.preventDefault();
                              moveProjectBy(candidate.id, -1);
                            } else if (event.key === "ArrowDown") {
                              event.preventDefault();
                              moveProjectBy(candidate.id, 1);
                            }
                          }}
                        >
                          <ProjectGlyph project={candidate} />
                          <ProjectRailMarks status={railStatus} />
                        </button>
                      </Tooltip>
                    )}
                  </Menu>
                );
              })}
              {/* The other servers' projects scroll with this one's; they
                  carry no arrange id, so reordering never picks them up. */}
              <SpaceZonesRail where="after" side={projectRailTooltipSide} />
              <ServerZonesRail side={projectRailTooltipSide} />
            </div>
            <ProjectRailTools projectId={activeProjectId ?? null} sessionId={activeSessionId} />
            {!compact && <ShellDock column="start" group="actions" />}
            <div className="sidebar-project-rail-actions customize-zone">
              {/* The rail's pencil edits the rail itself (`sidebar.rail`); the
                  sessions column's toolbar row has its own. Add project and
                  Settings are rail items (`shell.add-project`,
                  `shell.settings`), never fixed buttons here: a fixed copy
                  could not be moved or hidden and doubled the placed one. */}
              <CustomizeZoneButton
                slot={SIDEBAR_RAIL_SLOT}
                side={projectRailTooltipSide}
                align="end"
                className="sidebar-service-btn sidebar-project-rail-tool"
                liveRegion=".sidebar-project-rail"
              />
            </div>
            {!compact && <ShellColumnAccount />}
          </div>
        )}
        <div
          className={`sidebar-main${sessionsLeaving ? " sidebar-main--leaving" : railCollapsed ? ` sidebar-sessions-peek${peek ? " open" : ""}` : ""}`}
          ref={sidebarMainRef}
          // The peek keeps the sessions column exactly as wide as it is when
          // the switch is on, so toggling never resizes the list; so does the
          // column while it leaves or returns with the navigator's width.
          style={railCollapsed || railMotion !== null ? { width: width - railTrackWidth, minWidth: width - railTrackWidth } : undefined}
          onPointerDownCapture={railCollapsed
            ? () => { stopLeave(); setPeek((current) => current && !current.pinned ? { ...current, pinned: true } : current); }
            : undefined}
        >
        {/* The sessions column is a frame (the rail-collapsed peek opens from
            it); only its content takes the document direction back when the
            shell is mirrored. `display: contents`, so layout is unchanged. */}
        <div className="sidebar-main-content" dir={shellDirection.contentDir}>
        {!compact && !railView && <ShellColumnHead />}
        {compact && (
          <div className="sidebar-drawer-header">
            {searchOpen ? (
              <div className="sidebar-search sidebar-search-inline">
                <Icon.search />
                <input
                  type="search"
                  autoFocus
                  value={query}
                  placeholder={tr("sidebar.searchSessions")}
                  aria-label={tr("sidebar.searchProjectsWorktreesAndSessions")}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return;
                    if (event.key === "Escape") { setQuery(""); setSearchOpen(false); }
                  }}
                />
                <button
                  className="sidebar-search-clear"
                  aria-label={tr("sidebar.clearSessionSearch")}
                  title={tr("sidebar.clearSearch")}
                  onClick={() => { setQuery(""); setSearchOpen(false); }}
                >{tr("sidebar.message")}</button>
              </div>
            ) : (
              <div className="sidebar-drawer-tools" role="toolbar" aria-label={tr("sidebar.listOptions")}>
                <DesktopServerSwitcher />
                <IconButton
                  icon={SearchIcon}
                  label={tr("sidebar.searchProjectsWorktreesAndSessions")}
                  className={`sidebar-drawer-tool${query ? " active" : ""}`}
                  onClick={() => setSearchOpen(true)}
                />
                {project && (
                  <IconButton
                    icon={ComposeIcon}
                    label={soloPersonal ? tr("sidebar.newChat") : tr("sidebar.newChatInValue", { value: project.name || project.path })}
                    className="sidebar-drawer-tool sidebar-drawer-tool-compose"
                    onClick={() => { startProjectChat(project); closeDrawer(); }}
                  />
                )}
                <Menu
                  label={tr("sidebar.moreSidebarActions")}
                  title={tr("sidebar.moreSidebarActions")}
                  align="start"
                  entries={[...layoutEntries, "separator", ...sortEntries]}
                >
                  {(trigger) => (
                    <IconButton
                      icon={SortIcon}
                      label={tr("sidebar.moreSidebarActions")}
                      className={`sidebar-drawer-tool${sort !== "recent" ? " active" : ""}`}
                      {...trigger}
                    />
                  )}
                </Menu>
                <Menu
                  label={tr("sidebar.listOptions")}
                  title={tr("sidebar.listOptions")}
                  align="start"
                  entries={filterEntries}
                  className="session-filter-menu"
                  footer={<SessionDateFilterControls value={dateFilter} onChange={setDateFilter} />}
                >
                  {(trigger) => (
                    <IconButton
                      icon={FilterIcon}
                      label={tr("sidebar.listOptions")}
                      className={`sidebar-drawer-tool${listFiltered ? " active" : ""}`}
                      {...trigger}
                    />
                  )}
                </Menu>
                <IconButton
                  icon={SelectIcon}
                  label={selectMode ? tr("sidebar.cancelSessionSelection") : tr("sidebar.selectSessions")}
                  className={`sidebar-drawer-tool sidebar-select-toggle${selectMode ? " active" : ""}`}
                  aria-pressed={selectMode}
                  onClick={toggleSelectMode}
                />
                <span className="header-spacer" />
              </div>
            )}
            <IconButton
              icon={CloseIcon}
              label={tr("sidebar.closeProjectsAndSessions")}
              size="lg"
              className="drawer-close"
              onClick={() => setSidebarOpen(false)}
            />
          </div>
        )}
        {showFocusedProject && focusedProject && (
          <div
            className="sidebar-focused-project"
            data-project-id={focusedProject.id}
            data-tools={railHeader ? "" : undefined}
          >
            {renderProjectCard(focusedProject, railHeader ? renderRailHeaderTools(focusedProject) : undefined)}
          </div>
        )}
        {showServiceBar && (
        <div className="sidebar-service-bar customize-zone" data-rail={railHeader ? "" : undefined}>
          {searchPages.hasMore && <button className="show-more-sessions ui-meta ui-ellipsis" disabled={searchPages.busy} onClick={() => void searchPages.more()}>{tr("sidebar.sessionlist.showMoreSessions")}</button>}
          {!compact && !railHeader && (
            <IconButton
              icon={SidebarCollapseIcon}
              className="sidebar-collapse"
              label={tr("contextrail.collapseValue", { value: tr("sidebar.projectsAndSessions") })}
              aria-expanded="true"
              onClick={() => setSidebarLayout({ collapsed: true, restoreViewMode: "tree" })}
            />
          )}
          {/* Wide navigators select from the list options (and the rail from
              the project's ⋮); the compact drawer's own toolbar keeps its
              toggle. */}
          {compact && (
            <IconButton
              icon={SelectIcon}
              label={selectMode ? tr("sidebar.cancelSessionSelection") : tr("sidebar.selectSessions")}
              className={`sidebar-list-options sidebar-select-toggle${selectMode ? " active" : ""}`}
              aria-pressed={selectMode}
              onClick={toggleSelectMode}
            />
          )}
          <div className="sidebar-search">
            <Icon.search />
            <input
              type="search"
              value={query}
              autoFocus={railHeader && searchOpen}
              placeholder={tr(searchFitsFullLabel ? "sidebar.searchSessions" : "sidebar.searchSessionsShort")}
              aria-label={tr("sidebar.searchProjectsWorktreesAndSessions")}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={railHeader ? (event) => {
                if (isImeComposing(event)) return;
                if (event.key === "Escape" && railSearchOpen) closeRailSearch();
              } : undefined}
              // An empty field gives the row back once focus moves on to
              // something outside the toolbar (a chat, the composer).
              onBlur={railHeader ? (event) => {
                const next = event.relatedTarget as Node | null;
                if (query === "" && next && !event.currentTarget.closest(".sidebar-service-bar")?.contains(next)) {
                  setSearchOpen(false);
                }
              } : undefined}
            />
            {(query || railSearchOpen) && (
              <button
                className="sidebar-search-clear"
                aria-label={tr("sidebar.clearSessionSearch")}
                title={tr("sidebar.clearSearch")}
                onClick={railHeader ? closeRailSearch : () => setQuery("")}
              >{tr("sidebar.message")}</button>
            )}
          </div>
          {/* Wide navigators start a chat from the full-width row below. */}
          {compact && project && (
            <IconButton
              icon={ComposeIcon}
              label={soloPersonal ? tr("sidebar.newChat") : tr("sidebar.newChatInValue", { value: project.name || project.path })}
              className="sidebar-new-session"
              onClick={() => {
                startProjectChat(project);
                closeDrawer();
              }}
            />
          )}
          {renderListOptions("sidebar-list-options")}
          {/* Widget-areas (WA4): optional search/filter controls belong beside
              the built-in sidebar controls rather than in a second toolbar. */}
          <SlotHost
            slot="sidebar.toolbar"
            context={{ projectId: project?.id, query, attentionOnly, compact }}
            customizable
          />
          {effectiveViewMode !== "rail" && (
            <CustomizeZoneButton slot="sidebar.toolbar" className="sidebar-service-btn" />
          )}
        </div>
        )}
        {/* Rows under the header row, the same in the tree and the rail: New
            chat, then the chosen package actions. The compact drawer starts
            chats from its own toolbar. The block is one customization zone:
            Shift or the Edit mode washes it and shows its pencil, which sits
            on the New chat row's trailing edge in place of the key hint. */}
        {!compact && project && (
          <div className="sidebar-nav-block customize-zone">
            <NavigatorNewChat
              label={soloPersonal ? tr("sidebar.newChat") : tr("sidebar.newChatInValue", { value: project.name || project.path })}
              onStart={() => {
                startProjectChat(project);
                closeDrawer();
              }}
            />
            <NavigatorActions model={navActions} onOpened={closeDrawer} attached={attachedSection} />
            {registry.status === "ready" && teamSection(project, "action")}
            <NavigatorActionsEditButton model={navActions} />
          </div>
        )}
        <div
          ref={sideScrollRef}
          className={`side-scroll${pullDistance > 0 || pullRefreshing ? " pulling" : ""}`}
          data-arranging={!railArrange && arrange.draggingId ? "" : undefined}
          aria-busy={pullRefreshing || undefined}
          onTouchStart={startPull}
          onTouchMove={movePull}
          onTouchEnd={finishPull}
          onTouchCancel={() => { pullStartRef.current = null; setPull(0); }}
          onScroll={(event) => {
            const list = event.currentTarget;
            const scrolled = list.scrollTop > 0;
            // Rows hidden above the list's upper edge: styles.css draws the
            // edge shadow from this flag. Set on the node, so a scroll never
            // re-renders the navigator. Sticky offsets are measured from the
            // padding, which differs by density and layout, so the shadow is
            // told how far up the list's real edge is.
            if (scrolled !== list.hasAttribute("data-scrolled")) {
              if (scrolled) list.style.setProperty("--side-scroll-pad", getComputedStyle(list).paddingTop);
              list.toggleAttribute("data-scrolled", scrolled);
            }
            if (scrolled && pullDistanceRef.current > 0) setPull(0);
          }}
        >
          {(pullDistance > 0 || pullRefreshing) && (
            <div
              className={`pull-refresh${pullDistance >= PULL_REFRESH_DISTANCE ? " armed" : ""}`}
              style={{ height: pullRefreshing ? PULL_REFRESH_DISTANCE : pullDistance }}
              role="status"
              aria-live="polite"
            >
              <span className="ui-spinner ui-spinner--sm" aria-hidden="true" />
              <span>{pullRefreshing ? tr("common.loading") : tr("common.refresh")}</span>
            </div>
          )}
          {selectMode && (
            <SessionSelectionBar selectedIds={selectedSessionIds} onDone={endSelection} />
          )}
          {registry.status === "loading" && (
            <div className="empty side-projects-status" role="status">{tr("sidebar.loadingProjects")}</div>
          )}
          {registry.status === "failed" && (
            <div className="empty side-projects-status" role="status">{tr("sidebar.couldnTLoadProjects")}</div>
          )}
          {registry.status === "ready" && projects.length === 0 && (
            <EmptyState
              variant="panel"
              title={tr("sidebar.noProjectsYet")}
              description={tr("sidebar.chooseAProjectPathToStart")}
              actionLabel={tr("projectfolderdialog.openProject")}
              onAction={() => setOverlay("project-picker")}
            />
          )}
          {registry.status === "ready" && projects.length > 0 && visibleProjects.length === 0 && (
            <div className="empty side-projects-status" role="status">{tr("sidebar.noMatchingSessions")}</div>
          )}
          {query.trim() !== "" && <ChatSearchMessagesRow hits={chatHits} className="sidebar-messages-row" />}
          {query.trim() !== "" && (
            <div className="sidebar-search-results" aria-label={tr("sidebar.sessionSearchResults")}>
              {visibleProjects.map((p) => {
                const projectMatches = projectMatchesSearch(p, searchTermList);
                const room = privateRoomOf(registry.projects, p.id);
                const roomMatches = room && sessions.some((session) => session.projectId === room.id
                  && (projectMatches || sessionMatchesSearch(session, searchTermList)));
                const results = (projectId: string, name: string) => (
                  <SessionList
                    key={projectId}
                    projectId={projectId}
                    query={projectMatches ? "" : query}
                    attentionOnly={attentionOnly}
                    dateFilter={dateFilter}
                    selectMode={selectMode}
                    selectedSessionIds={selectedSessionIds}
                    onToggleSelected={toggleSelectedSession}
                    searchMode
                    searchProjectName={name}
                  />
                );
                return [
                  results(p.id, p.name || p.path),
                  ...(roomMatches ? [results(room.id, `${p.name || p.path} · ${tr("privateRoom.onlyMe")}`)] : []),
                ];
              })}
            </div>
          )}
          {query.trim() === "" && registry.status === "ready" && (
            <NavigatorTopSections
              sections={listTopSections}
              className="sidebar-top-sections"
              context={{
                activeSessionId,
                query: "",
                attentionOnly,
                onNavigate: closeDrawer,
              }}
            />
          )}
          {query.trim() === "" && registry.status === "ready" && compact && project && teamSection(project, "desktop")}
          {query.trim() === "" && pinnedAbove && registry.status === "ready" && (
            <PinnedSessions
              attentionOnly={attentionOnly}
              dateFilter={dateFilter}
              selectMode={selectMode}
              selectedSessionIds={selectedSessionIds}
              onToggleSelected={toggleSelectedSession}
            />
          )}
          {/* Beside other servers' zones, this server's projects get its name. */}
          {query.trim() === "" && effectiveViewMode !== "rail" && registry.status === "ready" && <OwnServerZoneHeading />}
          {/* Every Space at once (spaceZones.ts): the Spaces before the open
              one, its heading when it is not home, its projects, then the
              Spaces after it. */}
          {query.trim() === "" && effectiveViewMode !== "rail" && registry.status === "ready" && <SpaceZonesTree where="before" />}
          {query.trim() === "" && effectiveViewMode !== "rail" && registry.status === "ready" && <ActiveSpaceHeading />}
          {query.trim() === "" && (effectiveViewMode === "rail"
            ? visibleProjects.filter((candidate) => candidate.id === focusProjectId)
            : arrangedOrder(visibleProjects)).map((p) => {
            if (effectiveViewMode === "rail") {
              return (
                <div key={p.id} data-project-id={p.id} className="sidebar-focused-sessions">
                  <SessionList
                    projectId={p.id}
                    leadingExclude={leadingExclude(p.id)}
                    attentionOnly={attentionOnly}
                    pinnedAbove={pinnedAbove}
                    dateFilter={dateFilter}
                    selectMode={selectMode}
                    selectedSessionIds={selectedSessionIds}
                    onToggleSelected={toggleSelectedSession}
                  />
                  {roomGroup(p)}
                </div>
              );
            }
            if (soloPersonal) {
              return (
                <div key={p.id} data-project-id={p.id} className="sidebar-focused-sessions">
                  <SessionList
                    projectId={p.id}
                    leadingExclude={leadingExclude(p.id)}
                    attentionOnly={attentionOnly}
                    pinnedAbove={pinnedAbove}
                    dateFilter={dateFilter}
                    selectMode={selectMode}
                    selectedSessionIds={selectedSessionIds}
                    onToggleSelected={toggleSelectedSession}
                  />
                </div>
              );
            }
            const projectQuery = searchTermList.length && projectMatchesSearch(p, searchTermList)
              ? ""
              : query;
            const card = renderProjectCard(p);
            return (
              <div
                key={p.id}
                data-project-id={p.id}
                className={`project-tree-node${reorderable ? " is-reorderable" : ""}${arrange.draggingId === p.id ? " is-arrange-held" : ""}`}
                data-session-drop-project={p.id}
                // The project's row lifts it; its sessions keep their own gestures.
                {...(reorderable ? arrange.engine.itemProps(p.id) : {})}
              >
                {card}
                {projectShowsOpen(p, expandedTrees) && (
                  <div className="project-tree-sessions" data-arrange-control="">
                    <SessionList
                      projectId={p.id}
                      leadingExclude={leadingExclude(p.id)}
                      query={projectQuery}
                      attentionOnly={attentionOnly}
                      pinnedAbove={pinnedAbove}
                      dateFilter={dateFilter}
                      selectMode={selectMode}
                      selectedSessionIds={selectedSessionIds}
                      onToggleSelected={toggleSelectedSession}
                    />
                    {roomGroup(p)}
                  </div>
                )}
              </div>
            );
          })}
          {/* The Spaces after the open one close the Space groups, so what
              follows (contributed navigation, Add project) stands in one place
              whichever Space is open. */}
          {query.trim() === "" && effectiveViewMode !== "rail" && registry.status === "ready" && <SpaceZonesTree where="after" />}
          {/* Contributed navigation belongs with the workspaces it sits beside,
              not underneath the "add project" affordance. A package workspace
              (Personal Coach) is a peer of a project here, never a project. */}
          <SlotHost
            slot="app.nav"
            context={{ projectId: activeProjectId, sessionId: activeSessionId, expanded }}
          />
          {canAddProject && registry.status === "ready" && projects.length > 0 && query.trim() === "" && effectiveViewMode !== "rail" && (
            <button className="sidebar-add-project" onClick={() => setOverlay("project-picker")}>
              <Icon.plus />
              <span>{tr("sidebar.addProject")}</span>
            </button>
          )}
          {/* Every other server this app can open, as a zone with its
              projects (serverZones.ts). The rail draws them as icons. */}
          {query.trim() === "" && effectiveViewMode !== "rail" && registry.status === "ready" && <ServerZonesTree />}
        </div>
        {/* Footer widgets render only when placed; no reserved empty bar. */}
        <SlotHost
          slot="sidebar.footer"
          context={{ projectId: activeProjectId, sessionId: activeSessionId, expanded }}
          customizable
        />
        {!compact && !railView && <ShellColumnFoot />}
        </div>
        {!compact && (!collapsed || peek) && (
          <div
            className={`sidebar-resize${railCollapsed ? " sidebar-resize--peek" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label={tr("sidebar.resizeSidebar")}
            aria-valuenow={width}
            aria-valuemin={SIDEBAR_MIN_WIDTH}
            aria-valuemax={SIDEBAR_MAX_WIDTH}
            tabIndex={0}
            onMouseDown={startResize}
            onKeyDown={onResizeKey}
          />
        )}
        </div>
        </div>)}
      </nav>
      {appearanceProjectId && (() => {
        const target = projects.find((candidate) => candidate.id === appearanceProjectId);
        return target ? <ProjectAppearanceDialog key={`${target.id}:${projectSettingsPage}`} project={target} initialPage={projectSettingsPage} onClose={() => setAppearanceProjectId(null)} /> : null;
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
}
