// Device-local navigator state: which projects the user left open, how many
// sessions each one shows, and how the projects are sorted (with the manual
// order the user dragged them into). It is presentation, not history, so it
// never reaches the server and stays out of the synced account preferences.
//
// A browser keeps it in localStorage, which is durable there. The paired mobile
// app is the exception: its Link loopback shell is served from a new port on
// every launch, so the shell's localStorage starts empty. There the same keys
// are also mirrored into the app-owned client-context store (clientPersistence)
// and put back before the first render. localStorage stays the synchronous
// cache every reader uses.
import {
  clientPersistenceBackendGeneration,
  hasClientPersistenceBackend,
  hydrateClientRecord,
  readClientRecord,
  writeClientPreference,
  type PersistenceScope,
} from "./clientPersistence.ts";

/** Project ids the user left open (JSON array). */
export const EXPANDED_PROJECTS_KEY = "polyth.sidebar.expandedProjects";
/** Phone: projects that list every loaded chat after "Show more" (JSON array). */
export const SHOW_ALL_PROJECTS_KEY = "polyth.sidebar.showAllProjects";
/** Wide navigator: rows shown per project, view and worktree (JSON object). */
export const SESSION_VISIBLE_COUNTS_KEY = "polyth.sidebar.visibleSessionCounts";
/** Project sort chosen in the navigator toolbar: recent, name or manual. */
export const PROJECT_SORT_KEY = "polyth.sidebar.projectSort";
/** Manual project order the user dragged into place (JSON array of ids). */
export const PROJECT_ORDER_KEY = "polyth.sidebar.projectOrder";
/** Phone composer button arrangements, one entry per Space + project (JSON object). */
export const MOBILE_RAIL_MAP_KEY = "polyth.composer.mobile-rail.v2";
/** Wide navigator: capability ids shown as action rows under New chat (JSON array). */
export const NAVIGATOR_ACTIONS_KEY = "polyth.sidebar.navigatorActions";
/** Package sections at the top of a project's list (`sidebar.project.leading`
 *  with `meta.navigatorSection`): which are hidden, and which are folded under
 *  their action row (JSON object). */
export const NAVIGATOR_SECTIONS_KEY = "polyth.sidebar.navigatorSections";
/** Repository chip chosen per multi-repository project (JSON object of
 *  project id → repository id; absent = All). */
export const REPOSITORY_FILTER_KEY = "polyth.sidebar.repositoryFilter";

/** How many projects the phone Navigator keeps pinned on each edge while
 *  its list scrolls ("0" = off). */
export const PINNED_PROJECTS_KEY = "polyth.sidebar.pinnedProjects";

/** The navigator's Team section is folded ("1"); absent = open. */
export const TEAM_FOLDED_KEY = "polyth.sidebar.teamFolded";
/** Team also lists people whose account is disabled ("1"); absent = hidden. */
export const TEAM_SHOW_DISABLED_KEY = "polyth.sidebar.teamShowDisabled";

type NavigatorStateKey =
  | typeof PINNED_PROJECTS_KEY
  | typeof EXPANDED_PROJECTS_KEY
  | typeof SHOW_ALL_PROJECTS_KEY
  | typeof SESSION_VISIBLE_COUNTS_KEY
  | typeof PROJECT_SORT_KEY
  | typeof PROJECT_ORDER_KEY
  | typeof MOBILE_RAIL_MAP_KEY
  | typeof NAVIGATOR_ACTIONS_KEY
  | typeof NAVIGATOR_SECTIONS_KEY
  | typeof REPOSITORY_FILTER_KEY
  | typeof TEAM_FOLDED_KEY
  | typeof TEAM_SHOW_DISABLED_KEY;

const RECORD_KIND: Record<NavigatorStateKey, string> = {
  [PINNED_PROJECTS_KEY]: "navigator-pinned-projects",
  [EXPANDED_PROJECTS_KEY]: "navigator-open-projects",
  [SHOW_ALL_PROJECTS_KEY]: "navigator-show-all",
  [SESSION_VISIBLE_COUNTS_KEY]: "navigator-session-counts",
  [PROJECT_SORT_KEY]: "navigator-project-sort",
  [PROJECT_ORDER_KEY]: "navigator-project-order",
  [MOBILE_RAIL_MAP_KEY]: "mobile-composer-rail",
  [NAVIGATOR_ACTIONS_KEY]: "navigator-actions",
  [NAVIGATOR_SECTIONS_KEY]: "navigator-sections",
  [REPOSITORY_FILTER_KEY]: "navigator-repository-filter",
  [TEAM_FOLDED_KEY]: "navigator-team-folded",
  [TEAM_SHOW_DISABLED_KEY]: "navigator-team-show-disabled",
};
const KEYS = Object.keys(RECORD_KIND) as NavigatorStateKey[];

/** A stalled loopback must not hold the first render. Past this the page keeps
 * what it has and never writes the durable copy. */
const HYDRATE_TIMEOUT_MS = 1_500;

/** Set once the durable copy was read for this page. Until then a write would
 * replace a record this page has not seen with its own defaults. */
let durable: { scope: PersistenceScope; generation: number } | null = null;
const hydratedListeners = new Set<() => void>();

export function readNavigatorState(key: NavigatorStateKey): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function writeNavigatorState(key: NavigatorStateKey, value: string): void {
  try { localStorage.setItem(key, value); } catch { /* private mode or quota: best effort */ }
  if (!durable || durable.generation !== clientPersistenceBackendGeneration()) return;
  const kind = RECORD_KIND[key];
  if (readClientRecord(kind, durable.scope) === value) return;
  writeClientPreference(kind, durable.scope, value);
}

/** Put the durable copy back into localStorage before the navigators first read
 * it. A no-op in browsers, where there is no app-owned store. Resolves false
 * when nothing was restored; the page then runs on localStorage alone. */
export async function hydrateNavigatorState(
  scope: PersistenceScope,
  timeoutMs = HYDRATE_TIMEOUT_MS,
): Promise<boolean> {
  durable = null;
  if (!hasClientPersistenceBackend()) return false;
  const generation = clientPersistenceBackendGeneration();
  let abandoned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restore = Promise.all(KEYS.map(async (key) => [key, await hydrateClientRecord(RECORD_KIND[key], scope)] as const))
    .then((entries) => {
      // A read that outlives the wait must not rewrite what the page already
      // runs on.
      if (abandoned || generation !== clientPersistenceBackendGeneration()) return false;
      for (const [key, value] of entries) {
        if (value === null) continue;
        try { localStorage.setItem(key, value); } catch { /* private mode or quota */ }
      }
      return true;
    }, () => false);
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
  const restored = await Promise.race([restore, timeout]);
  clearTimeout(timer);
  if (!restored) {
    abandoned = true;
    return false;
  }
  durable = { scope, generation };
  for (const listener of [...hydratedListeners]) listener();
  return true;
}

/** Modules that cache a key in memory re-read it here. */
export function subscribeNavigatorStateHydrated(listener: () => void): () => void {
  hydratedListeners.add(listener);
  return () => { hydratedListeners.delete(listener); };
}

// ---- navigator action rows ----------------------------------------------------
// The wide navigator lists a few package actions (capabilities) as full-width
// rows under New chat. Only the chosen ids are stored; whether a capability
// exists, its label and its mark stay with the capability registry.

/** Agents (capability `schedule`) then Planner, until the person edits the block. */
export const DEFAULT_NAVIGATOR_ACTIONS: readonly string[] = ["schedule", "planner"];
/** Rows drawn before the rest fold into a More… row. */
export const NAVIGATOR_ACTIONS_VISIBLE_MAX = 4;

const actionListeners = new Set<() => void>();
let actionsCache: { raw: string | null; ids: readonly string[] } | null = null;

/** Pure: the stored ids, deduplicated; anything unreadable is the default. */
export function parseNavigatorActions(raw: string | null): readonly string[] {
  if (raw === null) return DEFAULT_NAVIGATOR_ACTIONS;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!Array.isArray(value)) return DEFAULT_NAVIGATOR_ACTIONS;
    return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200))];
  } catch {
    return DEFAULT_NAVIGATOR_ACTIONS;
  }
}

export function readNavigatorActions(): readonly string[] {
  const raw = readNavigatorState(NAVIGATOR_ACTIONS_KEY);
  if (actionsCache?.raw !== raw) actionsCache = { raw, ids: parseNavigatorActions(raw) };
  return actionsCache.ids;
}

export function writeNavigatorActions(ids: readonly string[]): void {
  writeNavigatorState(NAVIGATOR_ACTIONS_KEY, JSON.stringify([...new Set(ids)]));
  for (const listener of [...actionListeners]) listener();
}

/** Re-render source for the action rows: local edits and the mobile restore. */
export function subscribeNavigatorActions(listener: () => void): () => void {
  actionListeners.add(listener);
  const offHydrated = subscribeNavigatorStateHydrated(listener);
  return () => {
    actionListeners.delete(listener);
    offHydrated();
  };
}

// ---- package sections ----------------------------------------------------------
// A package can put a section at the top of each project's list (agents). The
// person hides it from the list options, and, while the section's own action
// row is shown above, unfolds it under that row instead. A section that says it
// can (`navigatorTop`) may instead list every project's items once, at the top
// of the navigator. Only contribution ids are stored; the label and the owning
// capability stay with the package.

export interface NavigatorSectionsState {
  /** Sections the list options turned off. */
  hidden: readonly string[];
  /** Sections folded under their action row. Unfolded is the default. */
  folded: readonly string[];
  /** Sections drawn once at the top of the navigator, for every project,
   *  instead of in each project's list. */
  top: readonly string[];
}

const EMPTY_SECTIONS: NavigatorSectionsState = { hidden: [], folded: [], top: [] };
const sectionListeners = new Set<() => void>();
let sectionsCache: { raw: string | null; state: NavigatorSectionsState } | null = null;

function idList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && id.length > 0 && id.length <= 200))];
}

/** Pure: anything unreadable is "nothing hidden, folded or lifted". */
export function parseNavigatorSections(raw: string | null): NavigatorSectionsState {
  if (raw === null) return EMPTY_SECTIONS;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object") return EMPTY_SECTIONS;
    const record = value as { hidden?: unknown; folded?: unknown; top?: unknown };
    return { hidden: idList(record.hidden), folded: idList(record.folded), top: idList(record.top) };
  } catch {
    return EMPTY_SECTIONS;
  }
}

export function readNavigatorSections(): NavigatorSectionsState {
  const raw = readNavigatorState(NAVIGATOR_SECTIONS_KEY);
  if (sectionsCache?.raw !== raw) sectionsCache = { raw, state: parseNavigatorSections(raw) };
  return sectionsCache.state;
}

function toggled(ids: readonly string[], id: string, on: boolean): readonly string[] {
  return on ? [...new Set([...ids, id])] : ids.filter((candidate) => candidate !== id);
}

function writeNavigatorSections(next: NavigatorSectionsState): void {
  writeNavigatorState(NAVIGATOR_SECTIONS_KEY, JSON.stringify(next));
  for (const listener of [...sectionListeners]) listener();
}

export function setNavigatorSectionHidden(id: string, hidden: boolean): void {
  const current = readNavigatorSections();
  writeNavigatorSections({ ...current, hidden: toggled(current.hidden, id, hidden) });
}

export function setNavigatorSectionTop(id: string, top: boolean): void {
  const current = readNavigatorSections();
  writeNavigatorSections({ ...current, top: toggled(current.top, id, top) });
}

export function setNavigatorSectionFolded(id: string, folded: boolean): void {
  const current = readNavigatorSections();
  writeNavigatorSections({ ...current, folded: toggled(current.folded, id, folded) });
}

export function subscribeNavigatorSections(listener: () => void): () => void {
  sectionListeners.add(listener);
  const offHydrated = subscribeNavigatorStateHydrated(listener);
  return () => {
    sectionListeners.delete(listener);
    offHydrated();
  };
}

/** Test seam: forget the hydrated scope so the next test starts unhydrated. */
export function resetNavigatorStateForTest(): void {
  durable = null;
}
