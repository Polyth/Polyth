// Every Space at once in the navigator (spaceZones.ts): the open Space's
// projects are the navigator's own; each other Space is a quiet section of
// the tree and a mark-led group of the rail. They share the server zones'
// look (ServerZones.css): one step quieter than the projects, no boxes.
import { useEffect, useId, useState } from "react";
import type { Project } from "@polyth/contracts";
import { tr } from "../../i18n/index.ts";
import { formatAppUrl } from "../../router.ts";
import { switchSpace, useSpaces } from "../../spaces.ts";
import {
  navigatorSpaces,
  setSpacePref,
  shownSpaceProjects,
  spacePref,
  startSpaceZones,
  useSpaceZonesState,
} from "../../spaceZones.ts";
import { zoneRows, ZONE_ROWS_SHOWN } from "../../serverZones.ts";
import ProjectGlyph from "../ProjectGlyph.tsx";
import { SpaceGlyph, spaceName, spaceServerNote, type AnySpace } from "../spaceMenu.tsx";
import { ChevronDownIcon, Icon, Tooltip } from "../ui/index.ts";
import type { AnchoredSide } from "../ui/useAnchoredPosition.ts";
import "./ServerZones.css";
import "./SpaceZones.css";

type Where = "before" | "after";

function useNavigatorSpaces() {
  const spaces = useSpaces();
  const zones = useSpaceZonesState();
  useEffect(() => { startSpaceZones(); }, []);
  return { spaces, zones, layout: navigatorSpaces(spaces, zones.prefs) };
}

const openProject = (space: AnySpace, project: Project): void => {
  void switchSpace(space.id, formatAppUrl(project.id, null));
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

/** The open Space's heading above its projects, when it is not home: home's
 *  projects lead the list and need no name. */
export function ActiveSpaceHeading() {
  const { layout } = useNavigatorSpaces();
  if (!layout.enabled || layout.activeIsHome || !layout.active) return null;
  return (
    <div className="server-zone-head server-zone-head--own space-zone-head" role="heading" aria-level={3}>
      <span className="server-zone-title ui-meta"><SpaceTitle space={layout.active} /></span>
    </div>
  );
}

function SpaceZone({ space }: { space: AnySpace }) {
  const listId = useId();
  const [expanded, setExpanded] = useState(false);
  const { spaces, zones } = useNavigatorSpaces();
  const pref = spacePref(zones.prefs, space.id);
  const entry = zones.lists[space.id];
  const projects = shownSpaceProjects(entry?.projects ?? [], pref);
  const { shown, more } = zoneRows(projects, expanded);
  const name = spaceName(space);
  const folded = pref.folded === true;
  const offline = "online" in space && space.online === false;
  const hint = entry?.status === "error"
    ? tr(offline ? "spaces.offline" : "spaces.zone.loadFailed")
    : entry?.status === "ready" && projects.length === 0
      ? tr("spaces.zone.noProjects")
      : null;
  return (
    <div className="server-zone space-zone" data-folded={folded || undefined} data-unavailable={entry?.status === "error" ? "" : undefined}>
      <div className="server-zone-head" role="heading" aria-level={3}>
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
      {!folded && (
        <ul id={listId} className="server-zone-projects" aria-label={name}>
          {shown.map((project) => (
            <li key={project.id}>
              <button
                type="button"
                className="server-zone-row"
                title={tr("spaces.zone.openProject", { project: project.name || project.path, space: name })}
                disabled={spaces.switching}
                onClick={() => openProject(space, project)}
              >
                <ProjectGlyph project={project} />
                <span className="server-zone-row-name ui-ellipsis" dir="auto" data-private="">{project.name || project.path}</span>
              </button>
            </li>
          ))}
          {more > 0 && (
            <li>
              <button type="button" className="server-zone-row server-zone-row--quiet" onClick={() => setExpanded(true)}>
                <span className="server-zone-row-name ui-ellipsis">{tr("desktop.zones.showMore", { count: more })}</span>
              </button>
            </li>
          )}
          {hint && (
            <li><span className="server-zone-row server-zone-row--quiet space-zone-hint">{hint}</span></li>
          )}
        </ul>
      )}
    </div>
  );
}

/** The other Spaces' sections of the tree, before or after the open one's. */
export function SpaceZonesTree({ where }: { where: Where }) {
  const { layout } = useNavigatorSpaces();
  const list = where === "before" ? layout.before : layout.after;
  if (!layout.enabled || list.length === 0) return null;
  return (
    <section className={`server-zones space-zones space-zones--${where}`} aria-label={tr("spaces.title")}>
      {list.map((space) => <SpaceZone key={space.id} space={space} />)}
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

function RailGroup({ space, side }: { space: AnySpace; side: AnchoredSide }) {
  const { spaces, zones } = useNavigatorSpaces();
  const pref = spacePref(zones.prefs, space.id);
  const folded = pref.folded === true;
  const name = spaceName(space);
  const projects = shownSpaceProjects(zones.lists[space.id]?.projects ?? [], pref).slice(0, ZONE_ROWS_SHOWN);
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
          <RailMark space={space} folded={false} side={side} />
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
                disabled={spaces.switching}
                onClick={() => openProject(space, project)}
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
 *  projects' icons; the mark folds the group into one tile. */
export function SpaceZonesRail({ where, side }: { where: Where; side: AnchoredSide }) {
  const { layout } = useNavigatorSpaces();
  const list = where === "before" ? layout.before : layout.after;
  if (!layout.enabled || list.length === 0) return null;
  return <>{list.map((space) => <RailGroup key={space.id} space={space} side={side} />)}</>;
}

/** On the rail, the open Space's mark above its projects when it is not home. */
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
