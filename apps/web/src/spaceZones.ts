// Space zones: every Space the person belongs to, in the navigator at once.
//
// There is no Space switcher. The open Space's projects are the navigator's
// own (the project registry); every other Space shows as a quiet section of
// the tree and a mark-led group of the rail, with that Space's projects.
// Those lists are read here, one request per Space naming it in the
// `X-Polyth-Space` header: the server checks membership for each request (a
// joined Space on another server is forwarded there), so the client still
// decides nothing about tenancy. A click on another Space's project opens it
// through `switchSpace`, which reloads into that project (stage 1: the rest
// of the client is still one Space at a time).
//
// What the navigator shows of each Space, and whether its group is folded,
// is this device's preference (Settings → Spaces), kept per Space id.
import { useSyncExternalStore } from "react";
import { rootProjects, type Project } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { getSpacesState, subscribeSpaces, type SpacesState } from "./spaces.ts";
import { allSpaces, type AnySpace } from "./components/spaceMenu.tsx";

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
  /** Other Spaces' projects, by Space id. The open Space is never here. */
  lists: Record<string, SpaceProjectsEntry>;
}

export const SPACE_NAVIGATOR_PREFS_KEY = "polyth.spaces.navigator.v1";
/** A refresh closer than this to the last one is skipped unless forced. */
const REFRESH_MIN_MS = 30_000;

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

let state: SpaceZonesState = { prefs: readPrefs(), lists: {} };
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

/** Pure: the projects of a Space its navigator group shows. */
export function shownSpaceProjects(projects: readonly Project[], pref: SpaceNavigatorPref): Project[] {
  if (pref.mode === "hidden") return [];
  const roots = rootProjects(projects);
  if (pref.mode === "chosen") {
    const chosen = new Set(pref.chosen ?? []);
    return roots.filter((project) => chosen.has(project.id));
  }
  return [...roots];
}

export interface NavigatorSpaces {
  /** Off with fewer than two Spaces: the navigator stays as it was. */
  enabled: boolean;
  /** The open Space, or undefined while the list is loading. */
  active: AnySpace | undefined;
  /** Whether the open Space is the first one, whose projects need no heading. */
  activeIsHome: boolean;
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
  const all = allSpaces(spaces);
  const index = all.findIndex((space) => space.id === spaces.activeSpaceId);
  if (all.length < 2 || index < 0) {
    return { enabled: false, active: all[index], activeIsHome: true, before: [], after: [] };
  }
  const shown = (space: AnySpace) => spacePref(prefs, space.id).mode !== "hidden";
  return {
    enabled: true,
    active: all[index],
    activeIsHome: index === 0,
    before: all.slice(0, index).filter(shown),
    after: all.slice(index + 1).filter(shown),
  };
}

let lastRefresh = 0;
let inflight: Promise<void> | null = null;

/** Read every other Space's projects. Safe to call often. */
export function refreshSpaceZones(force = false): Promise<void> {
  const spaces = getSpacesState();
  if (spaces.status !== "ready") return Promise.resolve();
  if (inflight) return inflight;
  if (!force && Date.now() - lastRefresh < REFRESH_MIN_MS) return Promise.resolve();
  lastRefresh = Date.now();
  const others = allSpaces(spaces).filter((space) => space.id !== spaces.activeSpaceId);
  if (others.length === 0) return Promise.resolve();
  const lists: Record<string, SpaceProjectsEntry> = {};
  for (const space of others) {
    lists[space.id] = { status: "loading", projects: state.lists[space.id]?.projects ?? [] };
  }
  set({ ...state, lists });
  inflight = Promise.all(others.map(async (space) => {
    let entry: SpaceProjectsEntry;
    try {
      const projects = await api.listProjectsInSpace(space.id);
      entry = { status: "ready", projects: Array.isArray(projects) ? projects : [] };
    } catch {
      entry = { status: "error", projects: state.lists[space.id]?.projects ?? [] };
    }
    set({ ...state, lists: { ...state.lists, [space.id]: entry } });
  })).then(() => undefined).finally(() => { inflight = null; });
  return inflight;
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
