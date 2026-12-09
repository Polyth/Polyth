// Space zones: every Space the person belongs to, in the navigator at once.
//
// There is no Space switcher. A Space is a set of projects: the open Space's
// projects are the navigator's own (the project registry); every other Space
// shows its projects in the same place, in the same order and with the same
// rows. Those lists are read here, one request per Space naming it in the
// `X-Polyth-Space` header: the server checks membership for each request (a
// joined Space on another server is forwarded there), so the client still
// decides nothing about tenancy. A click on another Space's project opens it
// through `switchSpace`, which moves the client into that Space in place
// (init.ts `enterSpaceInPlace`): the navigator stays as it was, only the
// open project changes.
//
// Nothing about a Space's group may depend on whether it is the open one:
// which projects it lists (`shownSpaceProjects`), their order (the order the
// person last saw it in, `orderSpaceProjects`) and its heading are the same
// either way, so moving between Spaces never rearranges the rail or the tree.
//
// What the navigator shows of each Space, and whether its group is folded,
// is this device's preference (Settings → Spaces), kept per Space id.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { rootProjects, type Project, type SessionProjection } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { getSpacesState, subscribeSpaces, useSpaces, type SpacesState } from "./spaces.ts";
// Type only: init.ts reads this module, and Node runs it without a JSX loader.
import type { AnySpace } from "./components/spaceMenu.tsx";
import { getExpandedProjects } from "./expandedProjects.ts";
import { orderProjectsByAttention } from "./projectAttentionOrder.ts";
import { activityByProject, latestActivityByProject, rankProjectsByRecentSessions, refreshSpaceActivity } from "./projectRecency.ts";
import { getProjectSortMode, orderProjects, type ProjectSortMode } from "./sidebarPrefs.ts";

export type SpaceShowMode = "all" | "chosen" | "hidden";

export interface SpaceNavigatorPref {
  mode?: SpaceShowMode;
  /** The projects shown when `mode` is "chosen". */
  chosen?: string[];
  folded?: boolean;
}

export interface SpaceProjectsEntry {
  status: "loading" | "ready" | "error";
  projects: Project[];
}

interface SpaceZonesState {
  prefs: Record<string, SpaceNavigatorPref>;
  /** Other Spaces' projects, by Space id. The open Space's own list is the
   *  project registry; an entry left here for it from before it opened is
   *  never drawn. */
  lists: Record<string, SpaceProjectsEntry>;
  /** Each Space's project ids in the order the navigator last listed them
   *  while it was open, so its group keeps that order while it is not. */
  order: Record<string, string[]>;
}

export const SPACE_NAVIGATOR_PREFS_KEY = "polyth.spaces.navigator.v1";
export const SPACE_PROJECT_ORDER_KEY = "polyth.spaces.projectOrder.v1";
/** A refresh closer than this to the last one is skipped unless forced. */
const REFRESH_MIN_MS = 30_000;
const ORDER_SPACES_MAX = 50;
const ORDER_IDS_MAX = 500;

function readPrefs(): Record<string, SpaceNavigatorPref> {
  try {
    const raw = globalThis.localStorage?.getItem(SPACE_NAVIGATOR_PREFS_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SpaceNavigatorPref> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const v = value as Record<string, unknown>;
      const pref: SpaceNavigatorPref = {};
      if (v.mode === "all" || v.mode === "chosen" || v.mode === "hidden") pref.mode = v.mode;
      if (Array.isArray(v.chosen)) pref.chosen = v.chosen.filter((x): x is string => typeof x === "string").slice(0, 500);
      if (v.folded === true) pref.folded = true;
      out[id] = pref;
    }
    return out;
  } catch {
    return {};
  }
}

function readOrder(): Record<string, string[]> {
  try {
    const raw = globalThis.localStorage?.getItem(SPACE_PROJECT_ORDER_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string[]> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>).slice(0, ORDER_SPACES_MAX)) {
      if (!Array.isArray(value)) continue;
      out[id] = value.filter((x): x is string => typeof x === "string").slice(0, ORDER_IDS_MAX);
    }
    return out;
  } catch {
    return {};
  }
}

let state: SpaceZonesState = { prefs: readPrefs(), lists: {}, order: readOrder() };
const listeners = new Set<() => void>();
const set = (next: SpaceZonesState): void => {
  state = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const getState = (): SpaceZonesState => state;

export function useSpaceZonesState(): SpaceZonesState {
  return useSyncExternalStore(subscribe, getState, getState);
}

/** Own Spaces, then joined ones (spaceMenu.tsx `allSpaces`). */
const everySpace = (state: Pick<SpacesState, "spaces" | "joined">): AnySpace[] => [...state.spaces, ...state.joined];

export const spacePref = (prefs: Record<string, SpaceNavigatorPref>, spaceId: string): SpaceNavigatorPref =>
  prefs[spaceId] ?? {};

export function setSpacePref(spaceId: string, patch: Partial<SpaceNavigatorPref>): void {
  const next = { ...spacePref(state.prefs, spaceId), ...patch };
  if (next.mode === "all" || next.mode === undefined) delete next.mode;
  if (!next.folded) delete next.folded;
  if (!next.chosen) delete next.chosen;
  const prefs = { ...state.prefs, [spaceId]: next };
  if (Object.keys(next).length === 0) delete prefs[spaceId];
  try { globalThis.localStorage?.setItem(SPACE_NAVIGATOR_PREFS_KEY, JSON.stringify(prefs)); } catch { /* keep in memory */ }
  set({ ...state, prefs });
}

/** Pure: the projects of a Space its navigator group shows, the same whether
 *  the Space is open or not. `keep` (the open project) always stays, so the
 *  project someone works in never drops out of the list under them. */
export function shownSpaceProjects<T extends Project>(
  projects: readonly T[],
  pref: SpaceNavigatorPref,
  keep: string | null = null,
): T[] {
  if (pref.mode === "hidden") return [];
  const roots = rootProjects(projects);
  if (pref.mode === "chosen") {
    const chosen = new Set(pref.chosen ?? []);
    return roots.filter((project) => chosen.has(project.id) || project.id === keep);
  }
  return [...roots];
}

/** Pure: a Space's projects in the order it was last listed while open.
 *  Projects that order does not know keep the server's order after it. */
export function orderSpaceProjects<T extends { id: string }>(projects: readonly T[], order: readonly string[] | undefined): T[] {
  if (!order || order.length === 0) return [...projects];
  const rank = new Map(order.map((id, index) => [id, index] as const));
  return projects
    .map((project, index) => ({ project, index, rank: rank.get(project.id) }))
    .sort((a, b) => (a.rank ?? order.length + a.index) - (b.rank ?? order.length + b.index))
    .map(({ project }) => project);
}

/** How a navigator lists a Space's projects: the tree's sort or the phone's
 *  (whose "recent" puts projects needing the person first). */
export type SpaceGroupVariant = "tree" | "phone";

/** Pure: a closed Space's group in the order its navigator would list it if
 *  it were open. `projects` come in the order it was last listed while open
 *  (orderSpaceProjects), which also settles ties; `activity` is the Space's
 *  recent chats (projectRecency.ts), the same chats the open list ranks by.
 *  Without them an activity sort keeps that last order, and a Space never
 *  opened here falls back to what the sort does with no chats read. */
export function orderSpaceGroup<T extends { id: string; name?: string | undefined; path: string; createdAt?: number }>(
  projects: readonly T[],
  sort: ProjectSortMode,
  manualOrder: readonly string[],
  variant: SpaceGroupVariant,
  activity: readonly SessionProjection[] | undefined,
  remembered: boolean,
): T[] {
  if (sort === "manual" || sort === "name") return orderProjects(projects, sort, manualOrder);
  if (!activity) {
    return remembered || sort === "frequent" || variant === "phone" ? [...projects] : orderProjects(projects, "recent", manualOrder);
  }
  if (sort === "frequent") return rankProjectsByRecentSessions(projects, activity);
  if (variant === "phone") {
    const byProject = activityByProject(activity);
    return orderProjectsByAttention(projects, (projectId) => byProject.get(projectId) ?? []);
  }
  const latest = latestActivityByProject(activity);
  return orderProjects(projects, "recent", manualOrder, (projectId) => latest.get(projectId) ?? 0);
}

/** Record the order the open Space's projects are listed in right now. */
export function rememberSpaceProjectOrder(spaceId: string, ids: readonly string[]): void {
  if (!spaceId) return;
  const next = ids.slice(0, ORDER_IDS_MAX);
  const current = state.order[spaceId];
  if (current && current.length === next.length && current.every((id, index) => id === next[index])) return;
  const order: Record<string, string[]> = { [spaceId]: next };
  for (const [id, ids] of Object.entries(state.order)) {
    if (id !== spaceId && Object.keys(order).length < ORDER_SPACES_MAX) order[id] = ids;
  }
  try { globalThis.localStorage?.setItem(SPACE_PROJECT_ORDER_KEY, JSON.stringify(order)); } catch { /* keep in memory */ }
  set({ ...state, order });
}

/** The open Space's projects, before a navigator sorts them, in the order it
 *  was last listed: every sort is stable, so projects it ranks alike keep the
 *  order the person last saw instead of the server's. */
export function useRememberedSpaceOrder<T extends { id: string }>(projects: readonly T[]): readonly T[] {
  const spaceId = useSpaces().activeSpaceId;
  const order = useSpaceZonesState().order[spaceId ?? ""];
  return useMemo(() => orderSpaceProjects(projects, order), [projects, order]);
}

/**
 * The open Space's projects as its group lists them, for the navigators'
 * own rows: in the person's order (recorded, so the group keeps it while
 * another Space is open) and narrowed by the same "In the navigator" choice
 * a closed group follows. "Hidden" never hides the Space one is in.
 */
export function useOpenSpaceProjects<T extends Project>(ordered: readonly T[], activeProjectId: string | null): readonly T[] {
  const spaces = useSpaces();
  const zones = useSpaceZonesState();
  const spaceId = spaces.activeSpaceId;
  const enabled = navigatorSpaces(spaces, zones.prefs).enabled;
  useEffect(() => {
    // An empty list is a Space still loading, not an order to keep.
    if (spaceId && ordered.length > 0) rememberSpaceProjectOrder(spaceId, ordered.map((project) => project.id));
  }, [spaceId, ordered]);
  const pref = spaceId ? spacePref(zones.prefs, spaceId) : {};
  return useMemo(
    () => (enabled && pref.mode === "chosen" ? shownSpaceProjects(ordered, pref, activeProjectId) : ordered),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [enabled, ordered, pref.mode, pref.chosen, activeProjectId],
  );
}

/** A Space being left: its projects, as the registry held them a moment ago,
 *  become its group's list at once, so the group never blinks to "loading"
 *  between the switch and the next read. */
export function handOverSpaceZone(spaceId: string, projects: readonly Project[]): void {
  if (!spaceId) return;
  set({ ...state, lists: { ...state.lists, [spaceId]: { status: "ready", projects: [...projects] } } });
}

/** The projects last read for a Space, or null when none were read yet. */
export function spaceZoneProjects(spaceId: string): Project[] | null {
  const entry = state.lists[spaceId];
  return entry && (entry.status === "ready" || entry.projects.length > 0) ? entry.projects : null;
}

export interface NavigatorSpaces {
  /** Off with fewer than two Spaces: the navigator stays as it was. */
  enabled: boolean;
  /** The open Space, or undefined while the list is loading. */
  active: AnySpace | undefined;
  /** Whether the open Space is the first one, whose projects need no heading. */
  activeIsHome: boolean;
  /** The first Space, this server's default. Its projects lead the list with
   *  no heading and no rail mark, open or not. */
  homeId: string | undefined;
  /** Shown Spaces before and after the open one, in Settings order. */
  before: AnySpace[];
  after: AnySpace[];
}

/** Pure: where every Space goes around the open one. The first Space (this
 *  server's default) is home: its projects lead without a heading. */
export function navigatorSpaces(
  spaces: Pick<SpacesState, "spaces" | "joined" | "activeSpaceId">,
  prefs: Record<string, SpaceNavigatorPref>,
): NavigatorSpaces {
  const all = everySpace(spaces);
  const index = all.findIndex((space) => space.id === spaces.activeSpaceId);
  if (all.length < 2 || index < 0) {
    return { enabled: false, active: all[index], activeIsHome: true, homeId: all[0]?.id, before: [], after: [] };
  }
  const shown = (space: AnySpace) => spacePref(prefs, space.id).mode !== "hidden";
  return {
    enabled: true,
    active: all[index],
    activeIsHome: index === 0,
    homeId: all[0]?.id,
    before: all.slice(0, index).filter(shown),
    after: all.slice(index + 1).filter(shown),
  };
}

let lastRefresh = 0;
let inflight: Promise<void> | null = null;

/** Read every other Space's projects. Safe to call often. A forced read asked
 *  while another is out runs after it: the Space it skipped (the one just
 *  left) must still be read. */
export function refreshSpaceZones(force = false): Promise<void> {
  const spaces = getSpacesState();
  if (spaces.status !== "ready") return Promise.resolve();
  if (inflight) return force ? inflight.then(() => refreshSpaceZones(true)) : inflight;
  if (!force && Date.now() - lastRefresh < REFRESH_MIN_MS) return Promise.resolve();
  lastRefresh = Date.now();
  const others = everySpace(spaces).filter((space) => space.id !== spaces.activeSpaceId);
  if (others.length === 0) return Promise.resolve();
  const lists: Record<string, SpaceProjectsEntry> = {};
  for (const space of others) {
    const known = state.lists[space.id];
    // A list on screen stays as it is while it is read again.
    lists[space.id] = known?.status === "ready" ? known : { status: "loading", projects: known?.projects ?? [] };
  }
  set({ ...state, lists });
  // The order of an activity sort needs the Space's recent chats; they come
  // with the list, so a group does not reorder a moment after it appears.
  const sort = getProjectSortMode();
  const activity = sort === "recent" || sort === "frequent";
  inflight = Promise.all(others.map(async (space) => {
    let entry: SpaceProjectsEntry;
    try {
      const [projects] = await Promise.all([
        api.listProjectsInSpace(space.id),
        activity ? refreshSpaceActivity(space.id) : undefined,
      ]);
      entry = { status: "ready", projects: Array.isArray(projects) ? projects : [] };
      readOpenProjectRows(space.id, entry.projects);
    } catch {
      entry = { status: "error", projects: state.lists[space.id]?.projects ?? [] };
    }
    set({ ...state, lists: { ...state.lists, [space.id]: entry } });
  })).then(() => undefined).finally(() => { inflight = null; });
  return inflight;
}

// ---- chats of other Spaces' projects -----------------------------------------
// A closed Space's open projects keep their chats in the navigator, as every
// open project does: first the rows the Space showed when the person left it
// (init.ts), then a read of each open project's first page that names the
// Space (X-Polyth-Space), with whether it has archived chats. In this tab's
// memory only and never put into the store, which holds the open Space alone.

const SPACE_ROWS_PAGE = 50;
const SPACE_ROWS_FRESH_MS = 30_000;

export interface SpaceRows {
  rows: readonly SessionProjection[];
  /** Projects of the Space known to have archived chats. */
  archived: ReadonlySet<string>;
}

const NO_ROWS: SpaceRows = { rows: [], archived: new Set() };
let spaceRowsState: Record<string, SpaceRows> = {};
const rowReads = new Map<string, Promise<void>>();
const rowReadAt = new Map<string, number>();
const rowListeners = new Set<() => void>();

function setSpaceRows(spaceId: string, next: SpaceRows): void {
  spaceRowsState = { ...spaceRowsState, [spaceId]: next };
  for (const listener of [...rowListeners]) listener();
}

/** The chats a closed Space's group shows. */
export function spaceRows(spaceId: string): SpaceRows {
  return spaceRowsState[spaceId] ?? NO_ROWS;
}

function subscribeRows(listener: () => void): () => void {
  rowListeners.add(listener);
  return () => { rowListeners.delete(listener); };
}

export function useSpaceRows(spaceId: string): SpaceRows {
  return useSyncExternalStore(subscribeRows, () => spaceRows(spaceId), () => spaceRows(spaceId));
}

/** The Space being left hands its group the rows its list showed and the
 *  projects whose archive entry showed (init.ts). They count as fresh. */
export function handOverSpaceRows(spaceId: string, rows: readonly SessionProjection[], archived: ReadonlySet<string>): void {
  const now = Date.now();
  for (const projectId of new Set(rows.map((row) => row.projectId))) rowReadAt.set(`${spaceId}\n${projectId}`, now);
  setSpaceRows(spaceId, { rows: [...rows], archived: new Set([...spaceRows(spaceId).archived, ...archived]) });
}

/** The Space opening takes its rows back (painted at once by init.ts). */
export function takeSpaceRows(spaceId: string): SpaceRows {
  const taken = spaceRows(spaceId);
  if (spaceRowsState[spaceId]) {
    const { [spaceId]: _dropped, ...rest } = spaceRowsState;
    spaceRowsState = rest;
    for (const listener of [...rowListeners]) listener();
  }
  return taken;
}

/** Read one project's first page in a closed Space, joining a read on its
 *  way; a page read in the last moments serves unless `force`. */
export function readSpaceProjectRows(spaceId: string, projectId: string, force = false): Promise<void> {
  const key = `${spaceId}\n${projectId}`;
  const pending = rowReads.get(key);
  if (pending) return pending;
  if (!force && Date.now() - (rowReadAt.get(key) ?? 0) < SPACE_ROWS_FRESH_MS) return Promise.resolve();
  const read = Promise.all([
    api.listSessionSummaries({ projectId, limit: SPACE_ROWS_PAGE, archived: false }, undefined, spaceId),
    api.listSessionSummaries({ projectId, limit: 1, archived: true }, undefined, spaceId).catch(() => null),
  ])
    .then(([page, archivedPage]) => {
      rowReadAt.set(key, Date.now());
      // The Space may have opened meanwhile: its rows are the store's now.
      if (getSpacesState().activeSpaceId === spaceId) return;
      const known = spaceRows(spaceId);
      const archived = new Set(known.archived);
      if (archivedPage && archivedPage.sessions.length > 0) archived.add(projectId);
      else if (archivedPage) archived.delete(projectId);
      setSpaceRows(spaceId, {
        rows: [...known.rows.filter((row) => row.projectId !== projectId), ...page.sessions],
        archived,
      });
    })
    .catch(() => undefined)
    .finally(() => { if (rowReads.get(key) === read) rowReads.delete(key); });
  rowReads.set(key, read);
  return read;
}

/** Each open project of a closed Space reads its chats (not awaited: the
 *  group shows at once and its chats follow). */
function readOpenProjectRows(spaceId: string, projects: readonly Project[]): void {
  const open = getExpandedProjects();
  for (const project of projects) if (open.has(project.id)) void readSpaceProjectRows(spaceId, project.id);
}

let started = false;
/** Keep the lists fresh: when the Spaces list lands or changes, and when the
 *  window comes back. Idempotent. */
export function startSpaceZones(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  let seen = getSpacesState();
  subscribeSpaces(() => {
    const next = getSpacesState();
    const changed = next.status === "ready"
      && (seen.status !== "ready" || seen.spaces !== next.spaces || seen.joined !== next.joined);
    seen = next;
    if (changed) void refreshSpaceZones(true);
  });
  window.addEventListener("focus", () => { void refreshSpaceZones(); });
  if (seen.status === "ready") void refreshSpaceZones(true);
}

/** Test seams. */
export const __getSpaceZonesStateForTest = (): SpaceZonesState => state;
export function __setSpaceZonesStateForTest(next: Partial<SpaceZonesState>): void {
  set({ ...state, ...next });
}
