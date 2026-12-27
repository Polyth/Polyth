// Every Space at once in the navigator (spaceZones.ts). A Space is a set of
// projects: the open Space's projects are the navigator's own; each other
// Space's projects stand in the same place with the same rows (the tree's
// project card, the phone's project header, the rail's project tile), in the
// order its list would have if it were open, so opening one of them moves
// only the active mark. Home (the first Space) leads with no heading and no
// rail mark; every other Space has its heading and mark whether it is open
// or not.
import { useEffect, useId, useMemo } from "react";
import type { Project, SessionProjection } from "@polyth/contracts";
import { getLocale, tr } from "../../i18n/index.ts";
import { formatAppUrl } from "../../router.ts";
import { useExpandedProjects } from "../../expandedProjects.ts";
import { projectFoldId, projectHomeNavigator, unfoldProjectHome, useProjectNavigatorVersion } from "../../projectNavigator.ts";
import { useSpaceActivity } from "../../projectRecency.ts";
import { resolveSessionStatus } from "../../sessionStatus.ts";
import { sessionLeadMark } from "../../sessionLead.ts";
import {
  arrangeSessions, getVisibleSessionCount, SESSION_MAIN_WORKTREE_KEY, sessionGroupsOf,
  useProjectOrder, useProjectSortMode, useSessionGrouping, useSessionSortMode, useSidebarViewMode,
} from "../../sidebarPrefs.ts";
import { getSpacesState, switchSpace, useSpaces, type SpaceLanding } from "../../spaces.ts";
import { openArchivedSessions, setSidebarOpen, useStore } from "../../store.ts";
import { ElapsedBadge, LeadMark } from "./SessionList.tsx";
import {
  navigatorSpaces,
  orderSpaceGroup,
  orderSpaceProjects,
  readSpaceProjectRows,
  setSpacePref,
  shownSpaceProjects,
  spacePref,
  startSpaceZones,
  useSpaceRows,
  useSpaceZonesState,
  type SpaceGroupVariant,
} from "../../spaceZones.ts";
import { Icon as Glyphs } from "../../icons.tsx";
import ProjectGlyph from "../ProjectGlyph.tsx";
import { SpaceGlyph, spaceName, spaceServerNote, type AnySpace } from "../spaceMenu.tsx";
import { ChevronDownIcon, Icon, Tooltip } from "../ui/index.ts";
import { ArchiveIcon, ChevronRightIcon, NewChatIcon } from "../ui/icons.ts";
import type { AnchoredSide } from "../ui/useAnchoredPosition.ts";
import "./ServerZones.css";
import "./SpaceZones.css";

type Where = "before" | "after";
/** Which navigator draws the rows: the desktop tree or the phone list. */
export type SpaceZonesVariant = SpaceGroupVariant;

function useNavigatorSpaces() {
  const spaces = useSpaces();
  const zones = useSpaceZonesState();
  useEffect(() => { startSpaceZones(); }, []);
  return { spaces, zones, layout: navigatorSpaces(spaces, zones.prefs) };
}

/** A Space's projects as its group lists them, open or not: by the sort the
 *  navigator's own list follows, over the same recent chats (spaceZones.ts
 *  orderSpaceGroup), so opening one of them reorders nothing. */
function useGroupProjects(space: AnySpace, variant: SpaceZonesVariant): { projects: Project[]; status: "loading" | "ready" | "error" | undefined } {
  const { zones } = useNavigatorSpaces();
  const sort = useProjectSortMode();
  const manualOrder = useProjectOrder();
  const activity = useSpaceActivity(space.id, sort === "recent" || sort === "frequent");
  const entry = zones.lists[space.id];
  const remembered = zones.order[space.id];
  const projects = useMemo(
    () => orderSpaceGroup(
      orderSpaceProjects(shownSpaceProjects(entry?.projects ?? [], spacePref(zones.prefs, space.id)), remembered),
      sort,
      manualOrder,
      variant,
      activity,
      !!remembered && remembered.length > 0,
    ),
    [activity, entry?.projects, manualOrder, remembered, sort, space.id, variant, zones.prefs],
  );
  return { projects, status: entry?.status };
}

const openProject = (space: AnySpace, project: Project, landing: SpaceLanding = "open"): void => {
  void switchSpace(space.id, formatAppUrl(project.id, null), landing);
};

function SpaceTitle({ space }: { space: AnySpace }) {
  const server = spaceServerNote(space);
  return (
    <>
      {/* Bare: at a heading's size the globe would sit on the mark, and the
          server note already says where the Space lives. */}
      <SpaceGlyph space={space} className="space-zone-glyph" bare />
      <span className="server-zone-name ui-ellipsis" dir="auto">{spaceName(space)}</span>
      {server && <span className="space-zone-server ui-ellipsis" dir="auto">{server}</span>}
    </>
  );
}

/** The open Space's heading above its projects, when it is not home: the
 *  same heading its group has while another Space is open. */
export function ActiveSpaceHeading() {
  const { layout } = useNavigatorSpaces();
  if (!layout.enabled || layout.activeIsHome || !layout.active) return null;
  return (
    <div className="server-zone-head server-zone-head--own space-zone-head" role="heading" aria-level={3}>
      <span className="server-zone-title ui-meta"><SpaceTitle space={layout.active} /></span>
    </div>
  );
}

/** A closed Space's chats under one of its open projects, as its own list
 *  would show them: the same order, date groups and row count. */
function useZoneChats(space: AnySpace, projectId: string, defaultCount: number) {
  const { rows, archived } = useSpaceRows(space.id);
  const grouping = useSessionGrouping();
  const sort = useSessionSortMode();
  const relativeTime = useStore((state) => state.settings.relativeTime);
  const groups = useMemo(() => {
    const top = rows.filter((row) => row.projectId === projectId && row.status !== "archived" && (!row.parentId || row.forkOf));
    const shown = arrangeSessions(top, grouping, sort).slice(0, Math.max(1, defaultCount));
    return sessionGroupsOf(shown, grouping, { relativeTime, locale: getLocale(), now: Date.now() });
  }, [defaultCount, grouping, projectId, relativeTime, rows, sort]);
  return { groups, archived: archived.has(projectId), listed: rows.some((row) => row.projectId === projectId) };
}

const openChat = (space: AnySpace, chat: SessionProjection): void => {
  void switchSpace(space.id, formatAppUrl(chat.projectId, chat.id));
};

const openArchive = (space: AnySpace, projectId: string): void => {
  void switchSpace(space.id, formatAppUrl(projectId, null)).then(() => {
    if (getSpacesState().activeSpaceId === space.id) openArchivedSessions(projectId);
  });
};

/** The tree's chat row, read-only: a chat of a closed Space opens in it. */
function TreeZoneChat({ space, chat }: { space: AnySpace; chat: SessionProjection }) {
  const status = resolveSessionStatus(chat, Date.now());
  const title = chat.title || tr("sidebar.sessionlist.newSession");
  const lead = sessionLeadMark({ status, opening: false, conversation: false, pinned: chat.pinned !== undefined, kind: false });
  return (
    <div className={`session-row ${status.kind}${chat.pinned ? " pinned" : ""} space-zone-chat`} data-session-id={chat.id}>
      <button
        type="button"
        className="session-btn"
        aria-label={tr("sidebar.sessionlist.openValue", { displayTitle: title })}
        aria-description={spaceName(space)}
        onClick={() => openChat(space, chat)}
      />
      <span className="session-row-body">
        <span className="session-lead"><LeadMark mark={lead} /></span>
        <span className="session-title"><span className="session-title-text" data-private="">{title}</span></span>
        <span className="session-status-zone"><ElapsedBadge status={status} /></span>
      </span>
    </div>
  );
}

function TreeZoneChats({ space, project }: { space: AnySpace; project: Project }) {
  const viewMode = useSidebarViewMode();
  const defaultCount = useStore((state) => state.settings.defaultVisibleSessionCount);
  const { groups, archived } = useZoneChats(space, project.id, getVisibleSessionCount(project.id, viewMode, defaultCount, SESSION_MAIN_WORKTREE_KEY));
  return (
    <div className="project-tree-sessions">
      <div className="session-org">
        <div className="session-project-sessions session-worktree-sessions">
          {groups.map((group) => (
            <div className="session-date-group" key={group.key}>
              {group.label && <div className="session-date-divider" role="separator" aria-label={group.label}><span>{group.label}</span></div>}
              {group.sessions.map((chat) => <TreeZoneChat key={chat.id} space={space} chat={chat} />)}
            </div>
          ))}
        </div>
        {archived && (
          <button
            type="button"
            className="session-archive-entry"
            aria-haspopup="dialog"
            aria-label={tr("archivedsessions.openForValue", { value: project.name || project.path })}
            onClick={() => openArchive(space, project.id)}
          >
            <Icon icon={ArchiveIcon} size="sm" />
            <span>{tr("archivedsessions.entry")}</span>
            <Icon icon={ChevronRightIcon} size="sm" className="session-archive-entry-chevron" />
          </button>
        )}
      </div>
    </div>
  );
}

/** The phone list's chat row, read-only: a chat of a closed Space opens in it. */
function PhoneZoneChat({ space, chat }: { space: AnySpace; chat: SessionProjection }) {
  const title = chat.title || tr("sidebar.sessionlist.newSession");
  return (
    <div className="mobile-nav-session-swipe space-zone-chat" data-session-id={chat.id}>
      <div className={`mobile-nav-session-row${chat.pinned ? " is-pinned" : ""}`}>
        <button
          type="button"
          className="mobile-nav-session-main"
          aria-description={spaceName(space)}
          onClick={() => openChat(space, chat)}
        >
          <span className="mobile-nav-session-body">
            <span className="mobile-nav-session-lead" aria-hidden="true" />
            <span className="mobile-nav-session-heading">
              <span className="mobile-nav-session-title" dir="auto" data-private="">{title}</span>
            </span>
            <span className="mobile-nav-session-trailing" />
          </span>
        </button>
      </div>
    </div>
  );
}

function PhoneZoneChats({ space, project }: { space: AnySpace; project: Project }) {
  const defaultCount = useStore((state) => state.settings.defaultVisibleSessionCount);
  const { groups, archived } = useZoneChats(space, project.id, defaultCount);
  return (
    <div className="mobile-nav-project-body">
      {groups.map((group) => (
        <div className="mobile-nav-date-group" key={group.key}>
          {group.label && <div className="mobile-nav-date-divider" role="separator" aria-label={group.label}><span>{group.label}</span></div>}
          {group.sessions.map((chat) => <PhoneZoneChat key={chat.id} space={space} chat={chat} />)}
        </div>
      ))}
      {archived && (
        <div className="mobile-nav-pagination">
          <button
            type="button"
            className="mobile-nav-more-sessions mobile-nav-archive-link"
            aria-haspopup="dialog"
            onClick={() => openArchive(space, project.id)}
          >
            <Icon icon={ArchiveIcon} size="sm" />
            {tr("archivedsessions.entry")}
          </button>
        </div>
      )}
    </div>
  );
}

/** Opening a project of a closed Space reads its chats. One with its own menu
 *  (projectNavigator.ts) lists none, so it never opens here: `enter`. */
function useZoneProjectOpen(space: AnySpace, project: Project): { open: boolean; toggle: () => void; enter: boolean } {
  useProjectNavigatorVersion();
  const projectId = project.id;
  const enter = projectFoldId(project) !== projectId;
  const [expanded, setExpanded] = useExpandedProjects();
  const open = !enter && expanded.has(projectId);
  useEffect(() => { if (open) void readSpaceProjectRows(space.id, projectId); }, [open, projectId, space.id]);
  const toggle = () => setExpanded((current) => {
    const next = new Set(current);
    if (next.has(projectId)) next.delete(projectId);
    else next.add(projectId);
    return next;
  });
  return { open, toggle, enter };
}

/** A press on the row that enters its project: a menu of its own comes open. */
const enterProject = (space: AnySpace, project: Project): Promise<void> => {
  unfoldProjectHome(project);
  return switchSpace(space.id, formatAppUrl(project.id, null));
};

/** Another Space's project in the tree: the navigator's own project card. */
function TreeProjectCard({ space, project }: { space: AnySpace; project: Project }) {
  const name = project.name || project.path;
  // The wide tree enters a project it is not in; its open list stays open.
  const { open } = useZoneProjectOpen(space, project);
  // Server storage the person never picked, as in the open Space's tree.
  const stored = project.personal || projectHomeNavigator(project) !== undefined;
  return (
    <div className="project-tree-node space-zone-project" data-project-id={project.id}>
      <div className="project-card-shell">
        <button
          type="button"
          className="project-card"
          aria-expanded={open}
          aria-description={tr("spaces.zone.openProject", { project: name, space: spaceName(space) })}
          onClick={(event) => { if (event.detail <= 1) void enterProject(space, project); }}
        >
          <ProjectGlyph project={project} />
          <span className="project-meta">
            <span className="project-name-line">
              <span className="project-name" data-private="" title={stored ? project.name : project.path}>{name}</span>
            </span>
            {!stored && <span className="project-path">{project.path}</span>}
          </span>
        </button>
        <span className="project-actions">
          <button
            type="button"
            className="project-new-session"
            title={tr("sidebar.newChatInValue", { value: name })}
            aria-label={tr("sidebar.newChatInValue", { value: name })}
            onClick={(event) => { event.stopPropagation(); openProject(space, project, "new-chat"); }}
          ><Glyphs.plus /></button>
        </span>
      </div>
      {open && <TreeZoneChats space={space} project={project} />}
    </div>
  );
}

/** Another Space's project in the phone list: the list's own project header. */
function PhoneProjectRow({ space, project }: { space: AnySpace; project: Project }) {
  const name = project.name || project.path;
  // As the phone list's own header: a tap opens or closes the project's chats,
  // or enters a project that has a page and a menu instead.
  const { open, toggle, enter } = useZoneProjectOpen(space, project);
  // The list gives way to the page once its Space is open.
  const enterHome = () => void enterProject(space, project).then(() => {
    if (getSpacesState().activeSpaceId === space.id) setSidebarOpen(false);
  });
  return (
    <section className="mobile-nav-project is-after-first space-zone-project" data-project-id={project.id}>
      <div className="mobile-nav-project-head">
        <ProjectGlyph project={project} />
        <button
          type="button"
          className="mobile-nav-project-main"
          aria-expanded={open}
          aria-description={spaceName(space)}
          onClick={enter ? enterHome : toggle}
        >
          <span className="mobile-nav-project-name" dir="auto" data-private="">{name}</span>
        </button>
        <div className="mobile-nav-project-actions">
          <button
            type="button"
            className="mobile-nav-project-action"
            aria-label={tr("sidebar.newChatInValue", { value: name })}
            onClick={() => openProject(space, project, "new-chat")}
          >
            <Icon icon={NewChatIcon} size="lg" />
          </button>
        </div>
      </div>
      {open && <PhoneZoneChats space={space} project={project} />}
    </section>
  );
}

function SpaceZone({ space, home, variant }: { space: AnySpace; home: boolean; variant: SpaceZonesVariant }) {
  const listId = useId();
  const { zones } = useNavigatorSpaces();
  const { projects, status } = useGroupProjects(space, variant);
  const name = spaceName(space);
  // Home has no heading to fold it by.
  const folded = !home && spacePref(zones.prefs, space.id).folded === true;
  const offline = "online" in space && space.online === false;
  const hint = status === "error"
    ? tr(offline ? "spaces.offline" : "spaces.zone.loadFailed")
    : status === "ready" && projects.length === 0
      ? tr("spaces.zone.noProjects")
      : null;
  const Row = variant === "phone" ? PhoneProjectRow : TreeProjectCard;
  return (
    <div
      className={`server-zone space-zone${home ? " space-zone--home" : ""}`}
      data-folded={folded || undefined}
      data-unavailable={status === "error" ? "" : undefined}
    >
      {!home && (
        <div className="server-zone-head space-zone-head" role="heading" aria-level={3}>
          <button
            type="button"
            className="server-zone-title ui-meta server-zone-toggle"
            aria-expanded={!folded}
            aria-controls={listId}
            onClick={() => setSpacePref(space.id, { folded: !folded })}
          >
            <SpaceTitle space={space} />
            <Icon icon={ChevronDownIcon} size="sm" className="server-zone-chevron" />
          </button>
        </div>
      )}
      {!folded && (
        <div id={listId} className="space-zone-projects" role="group" aria-label={name}>
          {projects.map((project) => <Row key={project.id} space={space} project={project} />)}
          {hint && <span className="server-zone-row server-zone-row--quiet space-zone-hint">{hint}</span>}
        </div>
      )}
    </div>
  );
}

/** The other Spaces' groups of the tree, before or after the open one's. */
export function SpaceZonesTree({ where, variant = "tree" }: { where: Where; variant?: SpaceZonesVariant }) {
  const { layout } = useNavigatorSpaces();
  const list = where === "before" ? layout.before : layout.after;
  if (!layout.enabled || list.length === 0) return null;
  return (
    <section className={`space-zones space-zones--${where}`} aria-label={tr("spaces.title")}>
      {list.map((space) => <SpaceZone key={space.id} space={space} home={space.id === layout.homeId} variant={variant} />)}
    </section>
  );
}

function RailMark({ space, folded, side }: { space: AnySpace; folded: boolean; side: AnchoredSide }) {
  const name = spaceName(space);
  return (
    <Tooltip side={side} delayMs={120} content={name}>
      <button
        type="button"
        className="server-zone-rail-mark space-zone-rail-mark"
        aria-label={tr(folded ? "spaces.zone.unfold" : "spaces.zone.fold", { name })}
        aria-expanded={!folded}
        title=""
        onClick={() => setSpacePref(space.id, { folded: !folded })}
      >
        <SpaceGlyph space={space} bare />
      </button>
    </Tooltip>
  );
}

function RailGroup({ space, home, side }: { space: AnySpace; home: boolean; side: AnchoredSide }) {
  const { zones } = useNavigatorSpaces();
  const { projects } = useGroupProjects(space, "tree");
  const folded = !home && spacePref(zones.prefs, space.id).folded === true;
  const name = spaceName(space);
  return (
    <div className="server-zone-rail space-zone-rail" role="group" aria-label={name} data-folded={folded || undefined}>
      {folded ? (
        // Folded, the group is one tile: the Space's own mark. It unfolds.
        <Tooltip side={side} delayMs={120} content={name}>
          <button
            type="button"
            className="sidebar-project-rail-item space-zone-rail-tile"
            aria-label={tr("spaces.zone.unfold", { name })}
            aria-expanded={false}
            title=""
            onClick={() => setSpacePref(space.id, { folded: false })}
          >
            <SpaceGlyph space={space} bare />
          </button>
        </Tooltip>
      ) : (
        <>
          {!home && <RailMark space={space} folded={false} side={side} />}
          {projects.map((project) => (
            <Tooltip
              key={project.id}
              side={side}
              delayMs={120}
              className="sidebar-project-rail-tooltip"
              content={(
                <span className="sidebar-project-rail-tooltip-content">
                  <span className="sidebar-project-rail-tooltip-icon"><ProjectGlyph project={project} /></span>
                  <span className="sidebar-project-rail-tooltip-copy">
                    <strong>{project.name || project.path}</strong>
                    <span className="server-zone-rail-tooltip-server" dir="auto">{name}</span>
                  </span>
                </span>
              )}
            >
              <button
                type="button"
                className="sidebar-project-rail-item server-zone-rail-item"
                aria-label={tr("spaces.zone.openProject", { project: project.name || project.path, space: name })}
                title=""
                data-project-id={project.id}
                onClick={(event) => { if (event.detail <= 1) openProject(space, project); }}
              >
                <ProjectGlyph project={project} />
              </button>
            </Tooltip>
          ))}
        </>
      )}
    </div>
  );
}

/** On the project rail: each other Space is a mark on a hairline, then its
 *  projects' icons (home: its icons alone); the mark folds the group into one
 *  tile. */
export function SpaceZonesRail({ where, side }: { where: Where; side: AnchoredSide }) {
  const { layout } = useNavigatorSpaces();
  const list = where === "before" ? layout.before : layout.after;
  if (!layout.enabled || list.length === 0) return null;
  return <>{list.map((space) => <RailGroup key={space.id} space={space} home={space.id === layout.homeId} side={side} />)}</>;
}

/** On the rail, the open Space's mark above its projects when it is not home:
 *  where its group's mark stands while another Space is open. */
export function ActiveSpaceRailMark({ side }: { side: AnchoredSide }) {
  const { layout } = useNavigatorSpaces();
  if (!layout.enabled || layout.activeIsHome || !layout.active) return null;
  return (
    <div className="server-zone-rail space-zone-rail" role="presentation">
      <Tooltip side={side} delayMs={120} content={spaceName(layout.active)}>
        <span className="server-zone-rail-mark space-zone-rail-mark space-zone-rail-mark--own" aria-hidden="true">
          <SpaceGlyph space={layout.active} bare />
        </span>
      </Tooltip>
    </div>
  );
}

/** Inside the chat title's capsule: the open Space's mark when it is not
 *  home. Only a sign of where the chat lives; the navigator does the rest. */
export function ActiveSpaceTitleMark() {
  const { layout } = useNavigatorSpaces();
  if (!layout.enabled || layout.activeIsHome || !layout.active) return null;
  const server = spaceServerNote(layout.active);
  const label = server ? `${spaceName(layout.active)} · ${server}` : spaceName(layout.active);
  return (
    <span className="space-crumb space-crumb--mark space-crumb--static" title={label} aria-label={tr("spaces.switcherLabel", { name: label })} role="img">
      <SpaceGlyph space={layout.active} bare />
    </span>
  );
}
