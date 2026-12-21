import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AgentDescriptor, HarnessRosterItem, HarnessSnapshot, ModelDescriptor, ModelDiscoveryEmptyCode, ModelDiscoveryState, SessionProjection } from "@polyth/contracts";
import { createApiTransport } from "@polyth/web-sdk";
import { isNetworkFailure } from "@polyth/contracts/transport-retry";
import { accountStorageKey, activeBrowserAccountId } from "@polyth/web/account-storage";
import { createCatalogCache, type CatalogCacheStorage } from "./catalogCache.ts";
import { harnessColor } from "./harnessColor.ts";
import { pickerCatalogModels } from "./modelPickerState.ts";
const api = createApiTransport();
/** Structured cause for an unavailable catalog. The English reason is copy, not
 *  an API: `no-engine` means the project route resolved no ready engine at all,
 *  so there is nothing to reconnect to and the composer sends the user to the
 *  Harnesses settings instead. Every other unavailable cause (transport or
 *  runtime failure) stays a Reconnect retry. */
export type RuntimeCatalogDiscoveryCode = "no-engine" | ModelDiscoveryEmptyCode;
export type RuntimeCatalogDiscovery = ModelDiscoveryState & { code?: RuntimeCatalogDiscoveryCode };
type Catalog = {
  models: ModelDescriptor[];
  agents: AgentDescriptor[];
  nativeDefault: boolean;
  ready: boolean;
  harnessId?: string;
  harnessName?: string;
  /** Why the model list looks the way it does, for honest composer copy. */
  discovery: RuntimeCatalogDiscovery;
  /** When the server itself last gave this answer, on this browser's clock.
   *  Absent on a copy whose age is unknown: the server's own last-known
   *  catalog, or rows restored from storage. Such a copy is asked again at
   *  the next sign of interest instead of being trusted for its cache life. */
  checkedAt?: number;
};
/** The reason the composer shows when a route has no ready engine. Paired with
 *  `code: "no-engine"`; callers branch on the code, never on this string. */
export const NO_ENGINE_REASON = "No engine is ready for this project";
const unavailable: Catalog = { models: [], agents: [], nativeDefault: false, ready: false, discovery: { state: "empty" } };
const emptyModels: ModelDescriptor[] = [];
const DAILY_CACHE_MS = 24 * 60 * 60_000;
const persistentStorage = (name: string): CatalogCacheStorage => {
  // Account changes reload the shell. Pinning the backing key prevents a late
  // request from ever writing one account's metadata into another account.
  const key = accountStorageKey(name, activeBrowserAccountId());
  return {
    read: () => { try { return localStorage.getItem(key); } catch { return null; } },
    write: (value) => { try { localStorage.setItem(key, value); } catch { /* private mode */ } },
    clear: () => { try { localStorage.removeItem(key); } catch { /* private mode */ } },
  };
};
// Live reads stay page-local; successful discovery is also persisted for one
// day so a page reload is not itself a reason to start native harness probes.
const catalogCache = createCatalogCache<Catalog>(Infinity);
const harnessCache = createCatalogCache<HarnessSnapshot[]>(Infinity);
/** When the server last answered a request key directly (forced or fresh). */
const answeredAt = new Map<string, number>();
const rosterCache = createCatalogCache<HarnessRosterItem[]>(Infinity);
const persistedCatalogs = createCatalogCache<Catalog>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeCatalogs.v1"));
const persistedHarnesses = createCatalogCache<HarnessSnapshot[]>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeHarnesses.v1"));
const persistedRosters = createCatalogCache<HarnessRosterItem[]>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeRosters.v1"));
const persistedGlobalModels = createCatalogCache<ModelDescriptor[]>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeGlobalModels.v1"));
const persistedGlobalAgents = createCatalogCache<AgentDescriptor[]>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeGlobalAgents.v1"));
const persistedWarmScopes = createCatalogCache<true>(DAILY_CACHE_MS, 64, Date.now, persistentStorage("polyth.runtimeWarmScopes.v1"));
const persistedHarnessTopology = persistentStorage("polyth.runtimeHarnessTopology.v1");
/** The availability rows each account/Space/project last received, kept for
 *  the harness picker across invalidations and page reloads. Every cache
 *  above is emptied by an invalidation (daily refresh, a Settings change, a
 *  stale-catalog signal, a harness package change), and the picker hides a
 *  harness until its readiness is known, so without this copy it showed no
 *  harness choices at all until the next probe answered (1–3 s cold). It is
 *  presentation only: the picker revalidates at once, keeps only harnesses
 *  in the current roster, and the switch boundary re-verifies readiness. */
const LAST_KNOWN_HARNESSES_MS = 7 * DAILY_CACHE_MS;
const lastKnownHarnesses = createCatalogCache<HarnessSnapshot[]>(LAST_KNOWN_HARNESSES_MS, 64, Date.now, persistentStorage("polyth.lastKnownHarnesses.v1"));
// Stored metadata that predates the topology recorded beside it has unproven
// provenance: a harness package may have been added while this client was away.
// Drop it here, at load, because the shell paints from these caches before the
// package registry has finished syncing the real harness topology.
if (persistedHarnessTopology.read() === null) clearPersistedCatalogs();
let revision = 0;
const listeners = new Set<() => void>();
const invalidationListeners = new Set<() => void>();
export function subscribeRuntimeCatalogs(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
// A route whose catalog request failed shows "unavailable" until it is asked
// again. Reconnects and the composer's Reconnect action ask through here.
const retryListeners = new Set<() => void>();
/** Re-request every mounted route catalog whose last request failed. */
export function retryUnavailableRuntimeCatalogs(): void {
  for (const listener of [...retryListeners]) listener();
}
// After a lost connection the page retries on its own instead of keeping a
// raw "Load failed" until a reload.
const NETWORK_RETRY_MS = 10_000;
const NETWORK_FAILURE_REASON = "Can't reach Polyth. Retrying…";
/** A live route whose runtime reported no models can recover moments later
 *  (a re-materialized leg, a provider still loading). Ask again a few times
 *  without waiting for the user to reconnect; after that the last known
 *  catalog stays on screen and the regular retry signals remain armed. */
const EMPTY_RETRY_DELAYS_MS = [1_200, 3_000, 7_000, 15_000] as const;
// A stored catalog paints at once, and is asked again when someone shows
// interest in it. The caches above decide what may be painted without a
// request; these ages decide when a painted answer is checked against the
// server. Without them a catalog changed outside this page (a provider added
// or removed in the harness's own configuration, a CLI update) stayed on
// screen for the cache's whole life while Harness settings showed the new one.
/** Opening the model picker asks again about its own route after this long.
 *  It matches the server's trust window for one native discovery, so the
 *  question costs the harness at most one probe per window. */
const CATALOG_FRESH_MS = 5 * 60_000;
/** The other harnesses the picker lists are asked less often, one at a time. */
const OTHER_CATALOG_FRESH_MS = 30 * 60_000;
/** A mounted route asks again by itself (on mount and on return to the
 *  foreground) only after this long, so navigation alone starts no probes. */
const PASSIVE_CATALOG_FRESH_MS = 60 * 60_000;
/** One question per catalog in this window, whatever the answer was. */
const CATALOG_ASK_COOLDOWN_MS = 60_000;
const catalogAskedAt = new Map<string, number>();
const previewFlights = new Map<string, Promise<void>>();
const liveFlights = new Map<string, Promise<Catalog>>();
/** Which harness each cached live-session answer describes. */
const liveCatalogHarness = new Map<string, string>();
const catalogAge = (catalog: Catalog | undefined): number =>
  catalog?.checkedAt === undefined ? Infinity : Math.max(0, Date.now() - catalog.checkedAt);
const catalogContent = (catalog: Catalog): string =>
  JSON.stringify([catalog.models, catalog.agents, catalog.nativeDefault, catalog.discovery.state]);
/** Whether two answers would paint the same picker. */
const sameCatalog = (left: Catalog, right: Catalog): boolean => left === right
  || (left.harnessId === right.harnessId
    && left.harnessName === right.harnessName
    && left.ready === right.ready
    && JSON.stringify(left.discovery) === JSON.stringify(right.discovery)
    && catalogContent(left) === catalogContent(right));
// A replaced catalog changes what mounted pickers show without emptying every
// other cache, so it has its own counter beside the invalidation `revision`.
let contentVersion = 0;
const contentListeners = new Set<() => void>();
const notifyCatalogContent = (): void => {
  contentVersion++;
  for (const listener of [...contentListeners]) listener();
};
const subscribeCatalogContent = (listener: () => void): (() => void) => {
  contentListeners.add(listener);
  return () => { contentListeners.delete(listener); };
};
const useCatalogContent = (): number => useSyncExternalStore(subscribeCatalogContent, () => contentVersion);
const interestListeners = new Set<(maxAgeMs: number, reconnect?: boolean) => void>();
/** Someone is looking at the model list (the picker opened): ask the server
 *  again about every mounted catalog older than its freshness window. The
 *  stored list stays on screen meanwhile and is replaced only if it differs. */
export function refreshRuntimeCatalogs(): void {
  for (const listener of [...interestListeners]) listener(CATALOG_FRESH_MS);
}
/** The composer's Reconnect: the person disputes what the route shows. Every
 *  mounted route asks again now, past its age and cooldown, and a draft route
 *  waits for a native check instead of the server's last discovery, which is
 *  the answer in dispute. A failed request is retried separately
 *  (`retryUnavailableRuntimeCatalogs`); a successful "set up a provider"
 *  answer is not a failure, so without this Reconnect could not clear it. */
export function recheckRuntimeCatalogs(): void {
  for (const listener of [...interestListeners]) listener(0, true);
}
export function subscribeRuntimeCatalogInvalidations(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}
export function resetRuntimeCatalogMemory(notify = true): void {
  catalogCache.clear();
  harnessCache.clear();
  rosterCache.clear();
  answeredAt.clear();
  catalogAskedAt.clear();
  liveCatalogHarness.clear();
  revision++;
  if (notify) for (const listener of listeners) listener();
}
function clearPersistedCatalogs(): void {
  persistedCatalogs.clear();
  persistedHarnesses.clear();
  persistedRosters.clear();
  persistedGlobalModels.clear();
  persistedGlobalAgents.clear();
  persistedWarmScopes.clear();
}
export function invalidateRuntimeCatalogs(notify = true): void {
  clearPersistedCatalogs();
  for (const listener of invalidationListeners) listener();
  resetRuntimeCatalogMemory(notify);
}
/** Record the set of harness-owning packages the day-long metadata was stored
 * under, and drop that metadata when the set has changed. The package registry's
 * in-memory baseline only sees transitions within one page, so a harness
 * installed while this client was away stayed invisible until the stored copies
 * aged out. An absent record is handled at load, not here. */
export function reconcileHarnessTopology(fingerprint: string): void {
  const previous = persistedHarnessTopology.read();
  if (previous === fingerprint) return;
  persistedHarnessTopology.write(fingerprint);
  if (previous !== null) invalidateRuntimeCatalogs();
}
/** `fresh` asks the server even when this page or a stored copy holds rows
 * (Settings revalidates instead of painting day-old readiness as current).
 * `verify` is a detail read that waits for the harness's native readiness
 * check instead of a last-known catalog. */
type SnapshotRequest = { projectId?: string | null; spaceId?: string; cwd?: string; harnessId?: string; force?: boolean; detail?: boolean; verify?: boolean; fresh?: boolean };
const snapshotRequestKey = (options: SnapshotRequest) => JSON.stringify([
  activeBrowserAccountId(), options.spaceId ?? "page", options.projectId ?? "", options.cwd ?? "project-root",
  options.harnessId ?? "all", options.detail === true || options.verify === true, revision,
]);
const previewCatalogKey = (projectId: string | undefined, harnessId: string | undefined, spaceId?: string, cwd?: string) => JSON.stringify([
  activeBrowserAccountId(), spaceId ?? "page", projectId ?? "default", cwd ?? "project-root",
  `preview:${projectId ?? "default"}:${harnessId ?? "auto"}`, revision,
]);
const rosterKey = (options: Pick<SnapshotRequest, "projectId" | "spaceId">) => JSON.stringify([
  activeBrowserAccountId(), options.spaceId ?? "page", options.projectId ?? "", revision,
]);
const rosterPresentationKey = (options: Pick<SnapshotRequest, "projectId" | "spaceId">) => JSON.stringify([
  activeBrowserAccountId(), options.spaceId ?? "page", options.projectId ?? "",
]);
const globalCatalogPresentationKey = (projectId: string) => JSON.stringify([
  activeBrowserAccountId(), projectId,
]);

/** The legacy aggregate /api/models + /api/agents store is still consumed by
 * non-picker surfaces. Keep it on the same daily invalidation boundary instead
 * of making every page reload fan out through all runtimes again. Project id is
 * a tenant-safe Space discriminator because projects never cross Spaces. */
export function peekPersistedRuntimeModels(projectId: string): ModelDescriptor[] | undefined {
  return persistedGlobalModels.peek(globalCatalogPresentationKey(projectId));
}
export function rememberPersistedRuntimeModels(projectId: string, models: ModelDescriptor[]): void {
  // Never freeze a startup/unavailable empty answer for a day.
  if (models.length > 0) persistedGlobalModels.write(globalCatalogPresentationKey(projectId), models);
}
export function peekPersistedRuntimeAgents(projectId: string): AgentDescriptor[] | undefined {
  return persistedGlobalAgents.peek(globalCatalogPresentationKey(projectId));
}
export function rememberPersistedRuntimeAgents(projectId: string, agents: AgentDescriptor[]): void {
  persistedGlobalAgents.write(globalCatalogPresentationKey(projectId), agents);
}
export function runtimeCatalogRefreshDelay(projectId: string): number | undefined {
  return persistedWarmScopes.expiresIn(globalCatalogPresentationKey(projectId));
}
const snapshotPresentationKey = (options: SnapshotRequest) => JSON.stringify([
  activeBrowserAccountId(), options.spaceId ?? "page", options.projectId ?? "", options.cwd ?? "project-root",
  options.harnessId ?? "all", options.detail === true || options.verify === true,
]);
const previewPresentationKey = (projectId: string | undefined, harnessId: string | undefined, spaceId?: string, cwd?: string) => JSON.stringify([
  activeBrowserAccountId(), spaceId ?? "page", projectId ?? "default", cwd ?? "project-root",
  `preview:${projectId ?? "default"}:${harnessId ?? "auto"}`,
]);
export function peekHarnessRoster(options: Pick<SnapshotRequest, "projectId" | "spaceId">): HarnessRosterItem[] | undefined {
  return rosterCache.peek(rosterKey(options)) ?? persistedRosters.peekStale(rosterPresentationKey(options));
}
export function readHarnessRoster(options: Pick<SnapshotRequest, "projectId" | "spaceId">): Promise<HarnessRosterItem[]> {
  const key = rosterKey(options);
  const persistentKey = rosterPresentationKey(options);
  const requestRevision = revision;
  const query = options.projectId ? `?projectId=${encodeURIComponent(options.projectId)}` : "";
  return rosterCache.read(key, async () => {
    const persisted = persistedRosters.peek(persistentKey);
    if (persisted) return persisted;
    const rows = await api.get<HarnessRosterItem[]>(`/api/harnesses/roster${query}`);
    if (revision === requestRevision) persistedRosters.write(persistentKey, rows);
    return rows;
  });
}
/** This project's harness roster, or undefined until it is known. */
function useHarnessRoster(projectId: string | undefined, spaceId?: string): HarnessRosterItem[] | undefined {
  useCatalogRevision();
  const key = projectId ? rosterKey({ projectId, spaceId }) : "";
  const [result, setResult] = useState<{ key: string; rows: HarnessRosterItem[] }>();
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    void readHarnessRoster({ projectId, spaceId })
      .then((rows) => { if (live) setResult({ key, rows }); })
      .catch(() => { /* unknown: callers keep every remembered pick */ });
    return () => { live = false; };
  }, [key]);
  return !projectId
    ? undefined
    : result?.key === key ? result.rows : peekHarnessRoster({ projectId, spaceId });
}
/** The harness ids the caller may use in this project's Space, or undefined
 *  until the roster is known. The server already leaves out what account
 *  limits, shared-account allowlists and other people's private logins hide,
 *  so a remembered pick or a project default outside this set cannot run. */
export function useVisibleHarnessIds(projectId: string | undefined, spaceId?: string): ReadonlySet<string> | undefined {
  const rows = useHarnessRoster(projectId, spaceId);
  return useMemo(() => rows ? new Set(rows.map((row) => row.identity.id)) : undefined, [rows]);
}
const NO_HARNESS_COLORS: ReadonlyMap<string, string> = new Map();
/** A harness's display name from this project's roster (the names its tabs
 *  show); undefined until the roster is known or when it lists no such harness. */
export function useHarnessName(projectId: string | undefined, spaceId: string | undefined, harnessId: string | undefined): string | undefined {
  const rows = useHarnessRoster(projectId, spaceId);
  return harnessId ? rows?.find((row) => row.identity.id === harnessId)?.identity.name : undefined;
}

/** Each harness profile's color by harness id (`harnessColor`), so a logo
 *  outside the picker tabs shows the same tint. Empty until the roster is
 *  known; a harness without a color is absent. */
export function useHarnessColors(projectId: string | undefined, spaceId?: string): ReadonlyMap<string, string> {
  const rows = useHarnessRoster(projectId, spaceId);
  return useMemo(() => {
    if (!rows) return NO_HARNESS_COLORS;
    const colors = new Map<string, string>();
    for (const row of rows) {
      const color = harnessColor(row.identity);
      if (color) colors.set(row.identity.id, color);
    }
    return colors;
  }, [rows]);
}
// One stale-cache recovery per harness and page, so a server that keeps
// listing a harness it then refuses cannot loop invalidations.
const refusedPreviewHarnesses = new Set<string>();
export function peekHarnessSnapshots(options: SnapshotRequest): HarnessSnapshot[] | undefined {
  return harnessCache.peek(snapshotRequestKey(options)) ?? persistedHarnesses.peekStale(snapshotPresentationKey(options));
}
const rememberHarnessSnapshots = (options: SnapshotRequest, rows: HarnessSnapshot[]) => {
  const cached = rows.map((row): HarnessSnapshot => ({
    identity: row.identity,
    availability: row.availability,
    policy: row.policy,
    context: row.context,
    stale: true,
    ...(row.message ? { message: row.message } : {}),
    ...((options.detail || options.verify) && row.catalog ? { catalog: row.catalog } : {}),
  }));
  const keys = new Set<string>();
  if (options.projectId && options.spaceId) keys.add(snapshotPresentationKey(options));
  const context = rows[0]?.context;
  if (context) {
    // projectId itself is Space-owned, so this project-only alias is safe for
    // settings surfaces that do not carry the active Space id explicitly.
    keys.add(snapshotPresentationKey({ ...options, projectId: context.projectId, spaceId: undefined }));
    keys.add(snapshotPresentationKey({ ...options, projectId: context.projectId, spaceId: context.spaceId }));
    keys.add(snapshotPresentationKey({ ...options, projectId: context.projectId, spaceId: context.spaceId, cwd: context.cwd }));
  }
  for (const key of keys) persistedHarnesses.write(key, cached);
  if (options.harnessId) return;
  for (const key of keys) lastKnownHarnesses.write(key, cached);
  // Harness policy is per Space and availability is per host, so the rows a
  // local project received also describe a local project this browser has
  // never read in the same Space. A remote project runs its harnesses on
  // another machine and never stands in for anything else.
  const spaceId = options.spaceId ?? context?.spaceId;
  if (spaceId && context?.remote !== true) lastKnownHarnesses.write(spaceLastKnownKey(spaceId), cached);
};
const spaceLastKnownKey = (spaceId: string) => JSON.stringify([activeBrowserAccountId(), spaceId, "local-projects"]);
/** The last availability rows this browser received for the account/Space/
 *  project, even after an invalidation emptied every cache, or undefined. A
 *  project it has never read falls back to the latest rows of a local project
 *  in the same account and Space; without a Space id there is no fallback. */
export function peekLastKnownHarnessSnapshots(options: Pick<SnapshotRequest, "projectId" | "spaceId">): HarnessSnapshot[] | undefined {
  return lastKnownHarnesses.peek(snapshotPresentationKey({ projectId: options.projectId, spaceId: options.spaceId }))
    ?? (options.spaceId ? lastKnownHarnesses.peek(spaceLastKnownKey(options.spaceId)) : undefined);
}
/** A harness in one of these states cannot send until a native check says
 *  otherwise, and the person usually acts outside this page to change it. */
const SEND_BLOCKING_STATES: ReadonlySet<string> = new Set(["setup-required", "auth-required"]);
const reusablePersistedSnapshots = (rows: HarnessSnapshot[], options: SnapshotRequest): boolean =>
  // Metadata is presentation, not execution authority. An `unknown` native
  // auth state (Antigravity is one example) is still useful to paint instantly;
  // the switch boundary re-verifies readiness before creating a runtime.
  rows.every((row) => !["starting", "degraded", "offline"].includes(row.availability.state))
  // A route's own harness that could not send is asked again on every load.
  // Repainting the stored "set up a provider" kept the composer blocked for
  // the copy's whole life after one discovery during a cold start, while the
  // server already answered ready. Rosters keep painting such rows instantly.
  && !(options.harnessId && rows.some((row) => SEND_BLOCKING_STATES.has(row.availability.state)));

export function readHarnessSnapshots(options: SnapshotRequest): Promise<HarnessSnapshot[]> {
  const requestRevision = revision;
  const query = new URLSearchParams();
  if (options.projectId) query.set("projectId", options.projectId);
  // cwd fences browser reuse only. The server derives and validates the path
  // from project/session identity; never accept an authority path from UI.
  if (options.harnessId) query.set("harnessId", options.harnessId);
  if (options.force) query.set("force", "1");
  if (options.detail || options.verify) query.set("detail", "1");
  if (options.verify) query.set("verify", "1");
  if (!options.force && (options.fresh || options.verify)) {
    const key = snapshotRequestKey(options);
    // A revalidation right behind a forced read (which re-keys every
    // consumer) reuses that answer instead of asking twice.
    const recent = harnessCache.peek(key);
    if (options.fresh && !options.verify && recent && Date.now() - (answeredAt.get(key) ?? 0) < 3_000) return Promise.resolve(recent);
    // Revalidate without invalidating every other catalog consumer: the
    // answer replaces only this request's cached rows.
    return api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?${query}`).then((rows) => {
      if (revision === requestRevision) {
        harnessCache.write(key, rows);
        answeredAt.set(key, Date.now());
        rememberHarnessSnapshots(options, rows);
        // One harness's detail answer is also what the pickers list for it.
        if (options.harnessId && (options.detail || options.verify) && rows[0]) adoptHarnessCatalog(rows[0]);
        confirmLastKnownCatalog(options, rows);
      }
      return rows;
    });
  }
  if (!options.force) {
    const key = snapshotRequestKey(options);
    return harnessCache.read(key, async () => {
      const persisted = persistedHarnesses.peek(snapshotPresentationKey(options));
      if (persisted && reusablePersistedSnapshots(persisted, options)) return persisted;
      const rows = await api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?${query}`);
      if (revision === requestRevision) {
        rememberHarnessSnapshots(options, rows);
        answeredAt.set(key, Date.now());
        confirmLastKnownCatalog(options, rows);
      }
      return rows;
    });
  }
  // Fetch first: invalidating before the forced response arrives lets
  // subscribers immediately refill the old server-side snapshot. Seed the
  // new revision before notifying them so they reuse this authoritative read.
  return api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?${query}`).then(async (rows) => {
    invalidateRuntimeCatalogs(false);
    const seeded = await harnessCache.read(snapshotRequestKey(options), async () => rows);
    answeredAt.set(snapshotRequestKey(options), Date.now());
    rememberHarnessSnapshots(options, rows);
    for (const listener of listeners) listener();
    return seeded;
  });
}

const peekLastKnownCatalog = (
  projectId: string | undefined,
  harnessId: string | undefined,
  spaceId?: string,
  cwd?: string,
): Catalog | undefined => {
  if (!projectId) return undefined;
  for (const key of cwd
    ? [previewCatalogKey(projectId, harnessId, spaceId, cwd)]
    : [
      previewCatalogKey(projectId, harnessId, spaceId, cwd),
      previewCatalogKey(projectId, harnessId, spaceId),
    ]) {
    const hit = catalogCache.peek(key) ?? persistedCatalogs.peekStale(previewPresentationKey(projectId, harnessId, spaceId, cwd));
    if (hit?.models.length) return hit;
  }
  if (!harnessId) return undefined;
  const matchesScope = (snapshot: HarnessSnapshot) => snapshot.catalog?.models?.length
    && (!spaceId || snapshot.context?.spaceId === spaceId)
    && (!cwd || snapshot.context?.cwd === cwd);
  for (const detail of [true, false] as const) {
    const snapshot = peekHarnessSnapshots({ projectId, harnessId, spaceId, cwd, detail })?.[0];
    if (snapshot && matchesScope(snapshot)) return catalogFromSnapshot(snapshot, harnessId);
  }
  const listed = peekHarnessSnapshots({ projectId, spaceId })?.find((row) =>
    row.identity.id === harnessId && matchesScope(row));
  if (listed) return catalogFromSnapshot(listed, harnessId);
  return undefined;
};

const catalogFromSnapshot = (snapshot: HarnessSnapshot | undefined, harnessId?: string): Catalog => {
  if (!snapshot || !harnessId) return { ...unavailable, ready: true, discovery: { state: "unavailable", reason: NO_ENGINE_REASON, code: "no-engine" } };
  const catalog = snapshot.catalog;
  const reason = snapshotUnavailableReason(snapshot);
  const catalogModels = pickerCatalogModels(catalog?.models ?? [], harnessId);
  return {
    models: catalogModels,
    agents: catalog?.agents ?? catalog?.roles ?? [],
    nativeDefault: !reason && (catalog?.models === undefined || catalog.models.length === 0),
    ready: true,
    harnessId,
    harnessName: snapshot.identity.name,
    discovery: catalogModels.length > 0 ? { state: "available" }
      : reason ? { state: "unavailable", reason, ...(snapshot.availability.link ? { link: snapshot.availability.link } : {}) }
      : { state: "empty" },
  };
};

const contentByCatalog = new WeakMap<Catalog, string>();
const catalogContentOf = (catalog: Catalog): string => {
  let content = contentByCatalog.get(catalog);
  if (content === undefined) contentByCatalog.set(catalog, content = catalogContent(catalog));
  return content;
};
/** Keep one preview catalog under every scope a picker may ask for it by: the
 *  returned project with and without its Space and cwd, in memory and in the
 *  day-long store. A context-free bootstrap request is scoped by the server,
 *  so its result is aliased under the returned identity and later project/
 *  Space consumers hit the same value without treating default-context data
 *  as global truth. `auto` also files it as the project's Auto route.
 *
 *  A first read only seeds the memory aliases (`replace: false`). It never
 *  awaits or overwrites one: an alias can be another scope's read still in
 *  flight (the composer carries Space + cwd, the project preload neither),
 *  and that read aliases this key back. Awaiting it deadlocked both reads and
 *  left the picker on "Loading…" for good. It reports `added` when it seeded
 *  an alias nobody held. A newer direct answer replaces every alias and
 *  reports whether the pickers were holding something else. */
const storePreviewCatalog = (
  snapshot: HarnessSnapshot,
  harnessId: string,
  catalog: Catalog,
  options: { auto: boolean; replace: boolean; requestKey?: string },
): "unchanged" | "added" | "replaced" => {
  const { projectId, spaceId, cwd } = snapshot.context;
  let outcome: "unchanged" | "added" | "replaced" = "unchanged";
  const compare = (held: Catalog | undefined) => {
    if (held === undefined) {
      if (outcome === "unchanged") outcome = "added";
    } else if (held !== catalog && catalogContentOf(held) !== catalogContentOf(catalog)) outcome = "replaced";
  };
  for (const route of options.auto ? [undefined, harnessId] : [harnessId]) {
    for (const alias of new Set([
      previewCatalogKey(projectId, route),
      previewCatalogKey(projectId, route, spaceId),
      previewCatalogKey(projectId, route, undefined, cwd),
      previewCatalogKey(projectId, route, spaceId, cwd),
    ])) {
      if (alias === options.requestKey) continue;
      const held = catalogCache.peek(alias);
      if (options.replace) {
        compare(held);
        catalogCache.write(alias, catalog);
      } else if (held === undefined) {
        catalogCache.write(alias, catalog);
        if (outcome === "unchanged") outcome = "added";
      }
    }
    for (const alias of [
      previewPresentationKey(projectId, route, spaceId, cwd),
      previewPresentationKey(projectId, route, spaceId),
    ]) {
      if (options.replace) compare(persistedCatalogs.peekStale(alias));
      persistedCatalogs.write(alias, catalog);
    }
  }
  return outcome;
};

/** A direct detail answer for one harness is also what the pickers list for
 *  it. Store it under every preview scope and tell mounted pickers when it
 *  differs from what they hold, so Harness settings and the model picker
 *  show the same list without either emptying the other's caches. */
const adoptHarnessCatalog = (snapshot: HarnessSnapshot, auto = false): void => {
  // The server's last-known copy is not an answer; `confirmLastKnownCatalog`
  // waits for the real one.
  if (snapshot.stale) return;
  const harnessId = snapshot.identity.id;
  const catalog: Catalog = { ...catalogFromSnapshot(snapshot, harnessId), checkedAt: Date.now() };
  // An unreachable harness is not a catalog; the route's own read reports it.
  if (catalog.discovery.state === "unavailable") return;
  const outcome = storePreviewCatalog(snapshot, harnessId, catalog, { auto, replace: true });
  if (outcome === "unchanged") return;
  // The harness lists something else now, so what its open chats were told
  // earlier is asked again as well (only by the chats still on screen).
  if (outcome === "replaced") {
    for (const [key, id] of liveCatalogHarness) {
      if (id !== harnessId) continue;
      liveCatalogHarness.delete(key);
      catalogCache.delete(key);
    }
  }
  notifyCatalogContent();
};

/** The server answers a detail read at once with the catalog it discovered
 *  last (`stale`) and re-discovers behind that answer. Join that discovery
 *  with a verifying read, which waits for the native answer and starts no
 *  second probe, so the last-known copy is replaced instead of being kept for
 *  the cache's whole life. A harness that stays degraded is asked once per
 *  cooldown. */
const confirmLastKnownCatalog = (options: SnapshotRequest, rows: HarnessSnapshot[]): void => {
  if (!options.harnessId || !options.detail || options.verify || rows[0]?.stale !== true) return;
  const key = `confirm:${snapshotPresentationKey(options)}`;
  if (Date.now() - (catalogAskedAt.get(key) ?? 0) < CATALOG_ASK_COOLDOWN_MS) return;
  catalogAskedAt.set(key, Date.now());
  void readHarnessSnapshots({ ...options, force: false, fresh: false, verify: true }).catch(() => undefined);
};

const readAutoSnapshots = (projectId: string | undefined): Promise<HarnessSnapshot[]> =>
  api.get<HarnessSnapshot[]>(`/api/harnesses/snapshots?${new URLSearchParams({
    ...(projectId ? { projectId } : {}), auto: "1", detail: "1",
  })}`);

/** Who asks about a preview catalog: interest in another harness's list, the
 *  route showing the list, or the person pressing Reconnect on that route. */
type PreviewAsker = "interest" | "route" | "reconnect";
/** Ask the server again about a preview catalog the pickers already hold once
 *  it is older than `maxAgeMs`. The held list stays on screen; the answer
 *  replaces it only when it differs. Nothing held means the route's own first
 *  read is already asking. */
const revalidatePreviewCatalog = (
  projectId: string | undefined,
  harnessId: string | undefined,
  spaceId: string | undefined,
  cwd: string | undefined,
  maxAgeMs: number,
  // A route judges only its own preview copies: at mount its first read is
  // still in flight, and a snapshot row standing in for it has no known age.
  held: Catalog | undefined = catalogCache.peek(previewCatalogKey(projectId, harnessId, spaceId, cwd))
    ?? persistedCatalogs.peekStale(previewPresentationKey(projectId, harnessId, spaceId, cwd)),
  asker: PreviewAsker = "interest",
): Promise<void> => {
  const reconnect = asker === "reconnect";
  // Reconnect asks even with nothing held: an answer that could not send (a
  // setup or sign-in cause) is shown from the snapshot and never stored here.
  if (!held && !reconnect) return Promise.resolve();
  // A route with no usable model cannot send, so its stored answer is never
  // trusted for its age: one discovery during a cold start or engine update
  // otherwise stayed on screen past every fix. It waits for a native check
  // instead of the server's last discovery. Other harnesses keep their windows.
  const blocked = asker !== "interest" && (!held || held.models.length === 0);
  if (!blocked && !reconnect && held && catalogAge(held) <= maxAgeMs) return Promise.resolve();
  const flightKey = previewPresentationKey(projectId, harnessId, spaceId, cwd);
  const running = previewFlights.get(flightKey);
  if (running) return running;
  if (!reconnect && Date.now() - (catalogAskedAt.get(flightKey) ?? 0) < CATALOG_ASK_COOLDOWN_MS) return Promise.resolve();
  catalogAskedAt.set(flightKey, Date.now());
  const verify = blocked || reconnect;
  const requestRevision = revision;
  const flight = (harnessId
    // A fresh read adopts its own answer, or confirms a last-known one; a
    // verifying read adopts the native answer it waited for.
    ? readHarnessSnapshots({ projectId, harnessId, spaceId, cwd, detail: true, ...(verify ? { verify: true } : { fresh: true }) }).then(() => undefined)
    : readAutoSnapshots(projectId).then(async (rows) => {
        const snapshot = rows[0];
        if (!snapshot || revision !== requestRevision || (cwd && snapshot.context.cwd !== cwd)) return;
        if (verify) {
          const [checked] = await readHarnessSnapshots({ projectId, harnessId: snapshot.identity.id, spaceId, cwd, detail: true, verify: true });
          if (checked && revision === requestRevision) adoptHarnessCatalog(checked, true);
        } else if (snapshot.stale) confirmLastKnownCatalog({ projectId, harnessId: snapshot.identity.id, spaceId, cwd, detail: true }, rows);
        else adoptHarnessCatalog(snapshot, true);
      })
  ).catch(() => undefined).finally(() => { previewFlights.delete(flightKey); });
  previewFlights.set(flightKey, flight);
  return flight;
};

/** One request per live session route, however many surfaces show it. */
const readLiveCatalog = (key: string, sessionId: string): Promise<Catalog> => {
  const running = liveFlights.get(key);
  if (running) return running;
  const flight = api.get<Catalog>(`/api/runtime-catalog?sessionId=${encodeURIComponent(sessionId)}`)
    .then((catalog): Catalog => ({ ...catalog, checkedAt: Date.now() }))
    .finally(() => { if (liveFlights.get(key) === flight) liveFlights.delete(key); });
  liveFlights.set(key, flight);
  return flight;
};

/** Selected-route metadata may use a bounded native catalog probe, but it does
 * not bind the canonical session, create an execution leg, or send a turn. */
const readPreviewCatalog = (projectId?: string, harnessId?: string, spaceId?: string, cwd?: string): Promise<Catalog> => {
  const requestRevision = revision;
  const requestKey = previewCatalogKey(projectId, harnessId, spaceId, cwd);
  const persisted = persistedCatalogs.peek(previewPresentationKey(projectId, harnessId, spaceId, cwd));
  if (persisted) return catalogCache.read(requestKey, async () => persisted);
  return catalogCache.read(requestKey, async () => {
    const autoSnapshots = () => readAutoSnapshots(projectId);
    const snapshots = harnessId
      ? await readHarnessSnapshots({ projectId, harnessId, spaceId, cwd, detail: true }).catch((error: unknown) => {
          // The snapshot route's only other 404 is a missing project.
          const refused = error as { status?: unknown; message?: unknown };
          if (refused?.status !== 404 || refused.message !== "harness not found") throw error;
          // An account limit or allowlist hides this harness from the caller.
          // Quietly show the first available one instead, and drop the stored
          // roster once so the pickers stop offering it.
          if (!refusedPreviewHarnesses.has(harnessId)) {
            refusedPreviewHarnesses.add(harnessId);
            queueMicrotask(() => invalidateRuntimeCatalogs());
          }
          return autoSnapshots();
        })
      : await autoSnapshots();
    const snapshot = snapshots[0];
    if (cwd && snapshot && snapshot.context.cwd !== cwd) {
      throw new Error("Project context changed while discovering models");
    }
    const resolvedHarnessId = snapshot?.identity.id ?? harnessId;
    // Only an answer the server gave directly carries its time. Its last-known
    // catalog (`stale`) and rows restored from storage have no known age, so
    // the next sign of interest asks again.
    const checkedAt = !snapshot || snapshot.stale
      ? undefined
      : harnessId
        ? answeredAt.get(snapshotRequestKey({ projectId, harnessId, spaceId, cwd, detail: true }))
        : Date.now();
    const catalog: Catalog = {
      ...catalogFromSnapshot(snapshot, resolvedHarnessId),
      ...(checkedAt !== undefined ? { checkedAt } : {}),
    };
    // The Auto route has no harness of its own to confirm a last-known answer by.
    if (!harnessId && snapshot?.stale && resolvedHarnessId) {
      confirmLastKnownCatalog({ projectId, harnessId: resolvedHarnessId, spaceId, cwd, detail: true }, snapshots);
    }
    // A transient discovery failure is not page-lifetime truth. Reject it so
    // createCatalogCache evicts the flight and a later restored-project mount
    // or harness switch can retry instead of preserving "No models found"
    // until the whole shell reloads. Successful empty catalogs remain cached.
    if (catalog.discovery.state === "unavailable") {
      // The preview read rejects so a transient failure is not cached as
      // page-lifetime truth. Carry the structured cause across the rejection so
      // the composer can still tell "no engine" apart from "cannot reach it".
      throw Object.assign(new Error(catalog.discovery.reason), {
        code: "unavailable",
        discoveryCode: catalog.discovery.code,
      });
    }
    if (snapshot && resolvedHarnessId && revision === requestRevision) {
      const outcome = storePreviewCatalog(snapshot, resolvedHarnessId, catalog, { auto: !harnessId, replace: false, requestKey });
      // A list already on screen reads these copies only when it renders: the
      // composer's search across agents is built before the boot preload has
      // warmed the other harnesses, and missed them until a tab was clicked.
      if (outcome === "added" && catalog.models.length > 0) notifyCatalogContent();
    }
    return catalog;
  });
};

const hasFreshPersistedCatalogs = (projectId?: string): boolean =>
  projectId
    ? persistedWarmScopes.peek(globalCatalogPresentationKey(projectId)) === true
    : persistedWarmScopes.someFresh();

/** Warm every enabled harness catalog once, then reuse that successful metadata
 * across page reloads for a day. A project-less bootstrap may skip when a fresh
 * persisted catalog exists; scoped consumers still enforce Space/cwd identity. */
export const preloadRuntimeCatalogs = async (
  options: { projectId?: string; spaceId?: string } = {},
): Promise<void> => {
  if (!options.spaceId && hasFreshPersistedCatalogs(options.projectId)) return;
  const preloadRevision = revision;
  const [roster, snapshots] = await Promise.all([
    readHarnessRoster(options),
    readHarnessSnapshots(options),
  ]);
  if (revision !== preloadRevision) return;
  // The process-free roster has no context of its own. Alias it under the
  // authoritative context returned by the matching snapshot so HarnessTabs can
  // survive a reload without a separate roster request.
  const context = snapshots[0]?.context;
  if (context) {
    persistedRosters.write(rosterPresentationKey({ projectId: context.projectId }), roster);
    persistedRosters.write(rosterPresentationKey({
      projectId: context.projectId,
      spaceId: context.spaceId,
    }), roster);
  }
  const results = await Promise.allSettled([
    // Warm Auto as its own route too; the server chooses among the detailed
    // snapshots without committing that choice to any canonical session.
    readPreviewCatalog(options.projectId, undefined, options.spaceId),
    ...roster
      .filter((row) => row.policy.enabled)
      .map((row) => readPreviewCatalog(options.projectId, row.identity.id, options.spaceId)),
  ]);
  if (revision !== preloadRevision || results.some((result) => result.status === "rejected")) return;
  const warmProjectId = context?.projectId ?? options.projectId;
  if (warmProjectId) persistedWarmScopes.write(globalCatalogPresentationKey(warmProjectId), true);
};

export function useCatalogRevision(): number {
  return useSyncExternalStore(subscribeRuntimeCatalogs, () => revision);
}

/** Read the structured cause `readPreviewCatalog` attached to a rejected
 *  preview read, without trusting an arbitrary error payload. */
const runtimeCatalogDiscoveryCode = (error: unknown): RuntimeCatalogDiscoveryCode | undefined =>
  (error as { discoveryCode?: unknown })?.discoveryCode === "no-engine" ? "no-engine" : undefined;

/** The recovery control the composer shows for a route that offers no model.
 *  `no-engine` has nothing to reconnect to; `models-hidden` is an
 *  authoritative account filter that Reconnect cannot change. Both open the
 *  Harnesses settings. Every other named failure (transport, runtime
 *  unavailable, a still-starting runtime) keeps Reconnect. */
export type ComposerRecoveryKind = "manage-harnesses" | "reconnect";
export function composerRecoveryKind(discovery: RuntimeCatalogDiscovery | undefined): ComposerRecoveryKind {
  return discovery?.code === "no-engine" || discovery?.code === "models-hidden"
    ? "manage-harnesses"
    : "reconnect";
}

/** Availability states that mean "cannot answer", each with a real cause. */
const snapshotUnavailableReason = (snapshot: HarnessSnapshot | undefined): string | undefined => {
  if (!snapshot) return undefined;
  const state = snapshot.availability.state;
  if (state === "ready" || state === "unknown") return undefined;
  return snapshot.message
    ?? (state === "auth-required"
      ? `${snapshot.identity.name} is not signed in`
      : state === "not-installed"
        ? `${snapshot.identity.name} is not installed`
        : `${snapshot.identity.name} is ${state}`);
};
/** Ask once more on an explicit retry, a return to the foreground or coming
 *  back online; a network failure also retries on a slow timer while visible.
 *  `delayMs` adds one bounded retry for a transient empty answer. */
function scheduleCatalogRetry(network: boolean, retry: () => void, delayMs?: number): () => void {
  let done = false;
  const doc = (globalThis as { document?: Document }).document;
  const win = (globalThis as { window?: Window }).window;
  const fire = () => {
    if (done) return;
    stop();
    retry();
  };
  const onVisible = () => {
    if (doc?.visibilityState !== "hidden") fire();
  };
  const timer = network && delayMs === undefined
    ? setInterval(() => {
        if (doc?.visibilityState !== "hidden") fire();
      }, NETWORK_RETRY_MS)
    : undefined;
  const timeout = delayMs === undefined
    ? undefined
    : setTimeout(() => {
        if (doc?.visibilityState !== "hidden") fire();
      }, delayMs);
  const stop = () => {
    done = true;
    retryListeners.delete(fire);
    doc?.removeEventListener("visibilitychange", onVisible);
    win?.removeEventListener("online", fire);
    if (timer !== undefined) clearInterval(timer);
    if (timeout !== undefined) clearTimeout(timeout);
  };
  retryListeners.add(fire);
  doc?.addEventListener("visibilitychange", onVisible);
  win?.addEventListener("online", fire);
  return stop;
}

export function useRuntimeCatalog(
  session: SessionProjection | null,
  models: ModelDescriptor[],
  agents: AgentDescriptor[],
  prospective?: { projectId?: string; harnessId?: string; spaceId?: string; cwd?: string },
): Catalog {
  const catalogRevision = useCatalogRevision();
  const catalogContentVersion = useCatalogContent();
  const requestedRouteHarnessId = prospective?.harnessId ?? session?.harnessTransition?.targetHarnessId;
  const previewRoute = Boolean(prospective?.projectId
    && (!session?.id || (requestedRouteHarnessId && requestedRouteHarnessId !== session.resolvedHarnessId)));
  const routeKey = session?.id && !previewRoute
    ? `session:${session.id}:${session.resolvedHarnessId ?? ""}:${session.runtimeLeg?.id ?? ""}:${session.harnessTransition?.id ?? ""}`
    : prospective?.projectId
      ? `draft:${prospective.projectId}:${requestedRouteHarnessId ?? "auto"}`
      : "";
  // Space/account switching reloads the shell, so this memory cache also has
  // a page-lifetime fence. Explicit identity protects mounted route changes.
  const key = routeKey ? JSON.stringify([activeBrowserAccountId(), prospective?.spaceId ?? "page", prospective?.projectId, prospective?.cwd,
    routeKey, catalogRevision]) : "";
  const requestedHarness = previewRoute ? requestedRouteHarnessId : session?.resolvedHarnessId ?? requestedRouteHarnessId;
  const projectId = prospective?.projectId ?? session?.projectId;
  const preloaded = useMemo(
    () => projectId
      ? peekLastKnownCatalog(projectId, requestedHarness, prospective?.spaceId, prospective?.cwd)
      : undefined,
    [catalogRevision, catalogContentVersion, projectId, prospective?.cwd, prospective?.spaceId, requestedHarness],
  );
  const fallbackModels = useMemo(
    () => pickerCatalogModels(models, requestedHarness),
    [models, requestedHarness],
  );
  const fallbackAgents = useMemo(() => requestedHarness
    ? agents.filter((agent) => agent.harnessId === requestedHarness
        || (!agent.harnessId && requestedHarness === "opencode"))
    : agents, [agents, requestedHarness]);
  // Keep the visual route synchronous, but do not claim that an unanswered
  // metadata request is an authoritative empty catalog. A catalog saved for
  // this route's own Space/project/harness describes the picker; the legacy
  // `/api/models` aggregate is only a last-resort fallback and must never
  // replace the scoped list (it can lag or be filtered for another surface).
  // Stable empty/fallback identities keep the picker from rebuilding its
  // whole list on unrelated parent renders.
  const warmedModels = preloaded?.models ?? (fallbackModels.length > 0 ? fallbackModels : emptyModels);
  const warmedAgents = preloaded?.agents ?? fallbackAgents;
  const fallback = useMemo<Catalog>(() => ({
    models: warmedModels,
    agents: warmedAgents,
    nativeDefault: preloaded?.nativeDefault ?? false,
    ready: warmedModels.length > 0,
    ...(requestedHarness ? { harnessId: requestedHarness } : preloaded?.harnessId ? { harnessId: preloaded.harnessId } : {}),
    ...(preloaded?.harnessName ? { harnessName: preloaded.harnessName } : {}),
    discovery: warmedModels.length > 0
      ? { state: "available" as const }
      : { state: "pending" as const },
  }), [preloaded, requestedHarness, warmedAgents, warmedModels]);
  const [result, setResult] = useState<{ key: string; catalog: Catalog }>();
  const [retryNonce, setRetryNonce] = useState(0);
  // Attempts and the cache bypass belong to one route key. A retry answers
  // from the network instead of the cached empty answer that triggered it.
  const emptyRetry = useRef<{ key: string; attempts: number; bypass: boolean }>({
    key: "",
    attempts: 0,
    bypass: false,
  });
  // A conversation is between people: it has no agent runtime, and the server
  // refuses to resolve one for it, so it is never asked about.
  const conversation = session?.purpose === "conversation";
  useEffect(() => {
    if (conversation) return;
    // During a switch, the live session route is still the source harness.
    // A preview for the explicit transition target is safe to load and keeps
    // the model picker aligned with the target shown by the harness tabs.
    if (session?.harnessTransition && !previewRoute) return;
    if (!session?.id && !prospective?.projectId) return;
    const controller = new AbortController();
    let stopRetry = (): void => undefined;
    const liveRoute = Boolean(session?.id && !previewRoute);
    const retryState = emptyRetry.current;
    const bypassCache = liveRoute && retryState.key === key && retryState.bypass;
    if (retryState.key === key) retryState.bypass = false;
    // A consumer leaving does not abort a shared metadata read; late results
    // can warm their own key but can never publish into the newly chosen one.
    const load = (): Promise<Catalog> => liveRoute
      ? readLiveCatalog(key, session!.id)
      : readPreviewCatalog(prospective!.projectId!, requestedRouteHarnessId, prospective?.spaceId, prospective?.cwd);
    // An empty live answer is a moment in time, not page-lifetime truth: never
    // let it hide a warm catalog from the next mount, and let the retry path
    // ask the server again instead of replaying it.
    const remember = (catalog: Catalog): Catalog => {
      if (!liveRoute) return catalog;
      if (catalog.models.length === 0) {
        catalogCache.delete(key);
        return catalog;
      }
      const held = catalogCache.peek(key);
      catalogCache.write(key, catalog);
      const harnessId = catalog.harnessId ?? session?.resolvedHarnessId;
      if (harnessId) {
        liveCatalogHarness.delete(key);
        liveCatalogHarness.set(key, harnessId);
        if (liveCatalogHarness.size > 256) liveCatalogHarness.delete(liveCatalogHarness.keys().next().value!);
      }
      // A re-asked route answered differently: every other surface showing
      // this chat still holds the earlier list.
      if (held && held !== catalog && catalogContentOf(held) !== catalogContentOf(catalog)) notifyCatalogContent();
      return catalog;
    };
    const request = liveRoute
      ? (bypassCache
          ? readLiveCatalog(key, session!.id).then(remember)
          : catalogCache.read(key, load).then(remember))
      : load();
    const normalized = request.then((catalog) => ({
          ...catalog,
          models: pickerCatalogModels(catalog.models, catalog.harnessId ?? requestedHarness),
          discovery: catalog.discovery ?? (catalog.models.length ? { state: "available" as const } : { state: "empty" as const }),
          ready: true,
        }));
    void normalized.then((catalog) => {
      if (controller.signal.aborted) return;
      const liveEmpty = liveRoute && catalog.models.length === 0;
      // A runtime that reported nothing (nativeDefault) or listed rows the
      // picker filtered out may recover without a route change. An empty
      // catalog whose rows were authoritatively hidden for this account must
      // not be papered over with stale models or retried as a transport fault.
      const transientEmpty = liveEmpty
        && catalog.discovery.code !== "models-hidden"
        && (catalog.discovery.code === "runtime-empty"
          || catalog.nativeDefault
          || catalog.discovery.state !== "empty");
      const keepWarm = catalog.models.length === 0
        && fallback.models.length > 0
        && (catalog.discovery.state !== "empty" || transientEmpty);
      if (liveEmpty) {
        const attempts = retryState.key === key ? retryState.attempts : 0;
        retryState.key = key;
        retryState.attempts = attempts + 1;
        retryState.bypass = true;
        // The last empty answer keeps only the ordinary Reconnect/foreground
        // listeners armed, so a user action can still recover the route.
        const delay = transientEmpty ? EMPTY_RETRY_DELAYS_MS[attempts] : undefined;
        stopRetry = scheduleCatalogRetry(false, () => {
          if (!controller.signal.aborted) setRetryNonce((value) => value + 1);
        }, delay);
      } else if (retryState.key === key) {
        emptyRetry.current = { key, attempts: 0, bypass: false };
      }
      const next: Catalog = keepWarm
        ? { ...catalog, models: fallback.models, discovery: { state: "available" }, ready: true }
        : catalog;
      // An answer that says what is already shown keeps the shown object, so
      // asking again re-renders no picker and rebuilds no list.
      setResult((previous) => previous?.key === key && sameCatalog(previous.catalog, next)
        ? previous
        : { key, catalog: next });
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      const network = isNetworkFailure(error);
      const discoveryCode = runtimeCatalogDiscoveryCode(error);
      setResult({
        key,
        catalog: {
          ...fallback,
          ready: true,
          discovery: fallback.models.length > 0
            ? { state: "available" }
            : {
                state: "unavailable",
                reason: network
                  ? NETWORK_FAILURE_REASON
                  : (error as { message?: string })?.message?.trim() || "The engine could not be reached",
                ...(discoveryCode ? { code: discoveryCode } : {}),
              },
        },
      });
      stopRetry = scheduleCatalogRetry(network, () => {
        if (!controller.signal.aborted) setRetryNonce((value) => value + 1);
      });
    });
    return () => {
      controller.abort();
      stopRetry();
    };
  }, [key, previewRoute, session?.id, session?.harnessTransition, prospective?.projectId, requestedRouteHarnessId, retryNonce, catalogContentVersion]);
  // The answer above is kept for the page's life. Ask again when the picker
  // opens, and by itself only after a much longer while, so a catalog changed
  // outside this page reaches the list without navigation starting probes.
  useEffect(() => {
    if (!key || conversation) return;
    if (session?.harnessTransition && !previewRoute) return;
    const liveRoute = Boolean(session?.id && !previewRoute);
    const doc = (globalThis as { document?: Document }).document;
    const check = (maxAgeMs: number, reconnect = false) => {
      if (doc?.visibilityState === "hidden") return;
      if (!liveRoute) {
        void revalidatePreviewCatalog(prospective?.projectId, requestedRouteHarnessId, prospective?.spaceId, prospective?.cwd, maxAgeMs, undefined, reconnect ? "reconnect" : "route");
        return;
      }
      const held = catalogCache.peek(key);
      // Nothing held: the route's own read, or its empty-answer retry, is asking.
      if (!held || (!reconnect && catalogAge(held) <= maxAgeMs)) return;
      if (!reconnect && Date.now() - (catalogAskedAt.get(key) ?? 0) < CATALOG_ASK_COOLDOWN_MS) return;
      catalogAskedAt.set(key, Date.now());
      emptyRetry.current = { key, attempts: 0, bypass: true };
      setRetryNonce((value) => value + 1);
    };
    const passive = () => check(PASSIVE_CATALOG_FRESH_MS);
    interestListeners.add(check);
    doc?.addEventListener("visibilitychange", passive);
    passive();
    return () => {
      interestListeners.delete(check);
      doc?.removeEventListener("visibilitychange", passive);
    };
  }, [key, previewRoute, session?.id, session?.harnessTransition, prospective?.projectId, prospective?.spaceId, prospective?.cwd, requestedRouteHarnessId]);
  return !key
    ? { models, agents, nativeDefault: false, ready: true, discovery: models.length > 0 ? { state: "available" } : { state: "empty" } }
    : result?.key === key ? result.catalog : catalogCache.peek(key) ?? preloaded ?? fallback;
}

export type HarnessModelGroup = { harnessId: string; name: string; models: ModelDescriptor[] };
const emptyGroups: HarnessModelGroup[] = [];
/** Every other enabled, runnable harness's last known catalog, for the model
 * picker's cross-harness search. Cache-only presentation: it never probes a
 * harness, so a catalog that was never warmed simply contributes nothing. */
export function useOtherHarnessModels(options: {
  projectId?: string;
  spaceId?: string;
  cwd?: string;
  excludeHarnessId?: string;
  enabled?: boolean;
}): HarnessModelGroup[] {
  const catalogRevision = useCatalogRevision();
  const catalogContentVersion = useCatalogContent();
  const { projectId, spaceId, cwd, excludeHarnessId, enabled = true } = options;
  // Painting stays cache-only. When the picker opens, the listed harnesses
  // whose catalog has grown old are asked again one at a time, so a provider
  // or model that no longer exists does not stay offered under another
  // harness until the stored copy ages out.
  useEffect(() => {
    if (!enabled || !projectId) return;
    let live = true;
    let running = false;
    const check = async () => {
      if (running) return;
      running = true;
      try {
        for (const row of peekHarnessRoster({ projectId, spaceId }) ?? []) {
          if (!live) return;
          const harnessId = row.identity.id;
          if (!row.policy.enabled || harnessId === excludeHarnessId) continue;
          const held = peekLastKnownCatalog(projectId, harnessId, spaceId, cwd);
          if (held) await revalidatePreviewCatalog(projectId, harnessId, spaceId, cwd, OTHER_CATALOG_FRESH_MS, held);
        }
      } finally {
        running = false;
      }
    };
    const listener = () => { void check(); };
    interestListeners.add(listener);
    return () => {
      live = false;
      interestListeners.delete(listener);
    };
  }, [catalogRevision, cwd, enabled, excludeHarnessId, projectId, spaceId]);
  return useMemo(() => {
    if (!enabled || !projectId) return emptyGroups;
    const snapshots = peekHarnessSnapshots({ projectId, spaceId }) ?? [];
    const groups: HarnessModelGroup[] = [];
    for (const row of peekHarnessRoster({ projectId, spaceId }) ?? []) {
      const harnessId = row.identity.id;
      if (!row.policy.enabled || harnessId === excludeHarnessId) continue;
      // Same rule as the harness tabs: once probed, an unusable harness is not offered.
      if (snapshotUnavailableReason(snapshots.find((snapshot) => snapshot.identity.id === harnessId))) continue;
      const catalog = peekLastKnownCatalog(projectId, harnessId, spaceId, cwd);
      if (catalog?.discovery.state !== "available") continue;
      groups.push({
        harnessId,
        name: row.identity.name,
        models: catalog.models.map((model) => model.harnessId ? model : { ...model, harnessId }),
      });
    }
    return groups.length ? groups : emptyGroups;
  }, [catalogRevision, catalogContentVersion, cwd, enabled, excludeHarnessId, projectId, spaceId]);
}
