// Frequently used projects: those with more recent chats rise to the top. The
// new-session location row always lists projects this way, and the navigators
// offer it as a sort, so a project ranks the same in both places.
// Kept pure so the ranking is testable without React or the server.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { Project, SessionProjection } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { rootProjectId } from "./privateRoom.ts";
import { orderProjects, useProjectOrder, useProjectSortMode } from "./sidebarPrefs.ts";
import { useSpaces } from "./spaces.ts";
import { useStore } from "./store.ts";

/** A project's latest top-level chat, the one a project click opens from a
 *  chat in another project (the navigator's rail and tree, and a click on a
 *  project of another Space). */
export function latestProjectSession(
  sessions: readonly SessionProjection[],
  projects: readonly Project[],
  projectId: string,
): SessionProjection | null {
  let latest: SessionProjection | null = null;
  let latestAt = -Infinity;
  for (const session of sessions) {
    if (session.status === "archived" || (session.parentId && !session.forkOf)) continue;
    if (rootProjectId(projects, session.projectId) !== projectId) continue;
    const at = session.lastTurnAt ?? session.createdAt;
    if (at > latestAt) { latest = session; latestAt = at; }
  }
  return latest;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A chat this old counts half as much as one from right now. */
const PROJECT_RECENCY_HALF_LIFE_MS = 7 * DAY_MS;
/** Chats older than this no longer affect the order. */
const PROJECT_RECENCY_WINDOW_MS = 30 * DAY_MS;

type RecencySession = Pick<SessionProjection, "id" | "projectId" | "parentId" | "forkOf" | "lastTurnAt" | "createdAt">;

/** Each top-level chat adds a weight that halves every half-life, so many
 *  chats this week outrank a few today and a busy month long ago fades out.
 *  Delegated children are the parent's work, not chats a person started. */
export function projectRecencyScores(
  sessions: readonly RecencySession[],
  now = Date.now(),
): Map<string, { score: number; latest: number }> {
  const scores = new Map<string, { score: number; latest: number }>();
  const seen = new Set<string>();
  for (const session of sessions) {
    if ((session.parentId && !session.forkOf) || !session.projectId || seen.has(session.id)) continue;
    seen.add(session.id);
    const at = session.lastTurnAt ?? session.createdAt;
    const age = Math.max(0, now - at);
    if (age > PROJECT_RECENCY_WINDOW_MS) continue;
    const entry = scores.get(session.projectId) ?? { score: 0, latest: 0 };
    entry.score += 0.5 ** (age / PROJECT_RECENCY_HALF_LIFE_MS);
    entry.latest = Math.max(entry.latest, at);
    scores.set(session.projectId, entry);
  }
  return scores;
}

/** Highest score first, then the most recent chat; projects without recent
 *  chats keep their registry order after the active ones. */
export function rankProjectsByRecentSessions<T extends { id: string }>(
  projects: readonly T[],
  sessions: readonly RecencySession[],
  now = Date.now(),
): T[] {
  const scores = projectRecencyScores(sessions, now);
  return projects
    .map((project, index) => ({ project, index, rank: scores.get(project.id) }))
    .sort((a, b) =>
      (b.rank?.score ?? 0) - (a.rank?.score ?? 0)
      || (b.rank?.latest ?? 0) - (a.rank?.latest ?? 0)
      || a.index - b.index)
    .map(({ project }) => project);
}

// ---- each Space's recent chats ----------------------------------------------
// The store holds only the chats of projects the client has opened, so one
// bounded cross-project read per Space (the last 30 days, at most 100 chats)
// says how recently each of its projects was used. The navigators order a
// Space's projects from it the same way while the Space is open and while
// another one is (spaceZones.ts), so neither opening a project nor opening its
// Space reorders the list because some chats just loaded. Kept in this tab's
// memory only and never put into the store, so it adds no rows. A failed read
// leaves the loaded chats (and the Space's remembered order) to decide.

const ACTIVITY_SPACES_MAX = 50;
const ACTIVITY_PAGE_LIMIT = 100;
/** A page read this recently serves a navigator that mounts or a Space that
 *  opens; anything newer arrives through the loaded chats. */
const ACTIVITY_FRESH_MS = 30_000;

interface ActivityPage { sessions: readonly SessionProjection[]; readAt: number }
const activityPages = new Map<string, ActivityPage>();
const activityReads = new Map<string, Promise<void>>();
const activityListeners = new Set<() => void>();
let activityRevision = 0;

function subscribeActivity(listener: () => void): () => void {
  activityListeners.add(listener);
  return () => { activityListeners.delete(listener); };
}

/** A Space's recent chats as last read or handed over; undefined before any. */
export function spaceActivity(spaceId: string): readonly SessionProjection[] | undefined {
  return activityPages.get(spaceId)?.sessions;
}

/** Also how the chats of a Space the person leaves are handed to its group
 *  (init.ts): the chats it was ordered by while open. */
export function setSpaceActivity(spaceId: string, sessions: readonly SessionProjection[], readAt = Date.now()): void {
  activityPages.delete(spaceId);
  activityPages.set(spaceId, { sessions, readAt });
  while (activityPages.size > ACTIVITY_SPACES_MAX) activityPages.delete(activityPages.keys().next().value!);
  activityRevision += 1;
  for (const listener of [...activityListeners]) listener();
}

/** Reads a Space's recent chats unless a fresh page is at hand, joining a
 *  read already on its way. "" is the Space the server resolves on its own. */
export function refreshSpaceActivity(spaceId: string, force = false): Promise<void> {
  const pending = activityReads.get(spaceId);
  if (pending) return pending;
  const page = activityPages.get(spaceId);
  if (!force && page && Date.now() - page.readAt < ACTIVITY_FRESH_MS) return Promise.resolve();
  const read = api.listSessionSummaries(
    { fromTime: Date.now() - PROJECT_RECENCY_WINDOW_MS, limit: ACTIVITY_PAGE_LIMIT },
    undefined,
    spaceId || undefined,
  )
    .then((result) => setSpaceActivity(spaceId, result.sessions))
    .catch(() => undefined)
    .finally(() => { if (activityReads.get(spaceId) === read) activityReads.delete(spaceId); });
  activityReads.set(spaceId, read);
  return read;
}

/** A Space's recent chats; `read` asks for them when there is no fresh page. */
export function useSpaceActivity(spaceId: string, read: boolean): readonly SessionProjection[] | undefined {
  useSyncExternalStore(subscribeActivity, () => activityRevision, () => activityRevision);
  useEffect(() => { if (read) void refreshSpaceActivity(spaceId); }, [read, spaceId]);
  return activityPages.get(spaceId)?.sessions;
}

/** The loaded chats, then the page's other ones: a loaded chat is the live
 *  copy of the same chat. */
export function withSpaceActivity(
  loaded: readonly SessionProjection[],
  page: readonly SessionProjection[] | undefined,
): readonly SessionProjection[] {
  if (!page || page.length === 0) return loaded;
  const ids = new Set(loaded.map((session) => session.id));
  const extra = page.filter((session) => !ids.has(session.id));
  return extra.length === 0 ? loaded : [...loaded, ...extra];
}

/** The page's chats by project, without archived ones and without the ones
 *  `loaded` already holds. */
export function activityByProject(
  page: readonly SessionProjection[] | undefined,
  loaded: { has(id: string): boolean } = new Set<string>(),
): Map<string, SessionProjection[]> {
  const result = new Map<string, SessionProjection[]>();
  for (const session of page ?? []) {
    if (session.status === "archived" || loaded.has(session.id)) continue;
    const list = result.get(session.projectId);
    if (list) list.push(session);
    else result.set(session.projectId, [session]);
  }
  return result;
}

/** The newest chat time per project among `sessions`. */
export function latestActivityByProject(sessions: readonly SessionProjection[] | undefined): Map<string, number> {
  const result = new Map<string, number>();
  for (const session of sessions ?? []) {
    const at = session.lastTurnAt ?? session.createdAt;
    if (at > (result.get(session.projectId) ?? 0)) result.set(session.projectId, at);
  }
  return result;
}

/** Projects ranked by their recent chats, loaded or not (the read above). */
export function useRecentlyActiveProjects<T extends { id: string }>(
  projects: readonly T[],
  enabled: boolean,
  spaceId: string,
): T[] {
  const loaded = useStore((state) => state.sessions);
  const page = useSpaceActivity(spaceId, enabled);
  return useMemo(
    () => (enabled ? rankProjectsByRecentSessions(projects, withSpaceActivity(loaded, page)) : [...projects]),
    [enabled, projects, loaded, page],
  );
}

/** `orderProjects` bound to the stored preference, with "frequent" filled in
 *  from the read above. Memoize `latestActivity` (useCallback) to keep this
 *  memo stable. */
export function useOrderedProjects<T extends { id: string; name?: string | undefined; path: string; createdAt?: number }>(
  projects: readonly T[],
  latestActivity?: (projectId: string) => number,
): T[] {
  const sort = useProjectSortMode();
  const order = useProjectOrder();
  const spaceId = useSpaces().activeSpaceId ?? "";
  const frequent = useRecentlyActiveProjects(projects, sort === "frequent", spaceId);
  return useMemo(
    () => (sort === "frequent" ? frequent : orderProjects(projects, sort, order, latestActivity)),
    [frequent, latestActivity, order, projects, sort],
  );
}
