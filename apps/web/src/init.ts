// Bootstrapping + user actions: REST load, WS wiring, session lifecycle.
import { api, errorCodeOf, sessionFetch } from "@polyth/session/web-api";
import { deliverPackageIntent } from "@polyth/web-sdk/package-intents";
import { dialRetryDelays, SyncClient, type SyncClientOptions, type SyncFreshness, type SyncStatus } from "./sync.ts";
import { setSyncDiagnosticsSource } from "./clientDiagnostics/snapshot.ts";
import { installDevicePresence } from "./devicePresence.ts";
import { adoptPreconnectedSync, adoptedSocketOpenBefore, syncSocketUrl } from "./syncPreconnect.ts";
import { sessionIdsToRefresh } from "./sessionStatus.ts";
import { applyRemoteClientSettings, initSettingsSync, retryClientSettingsNow } from "./settingsSync.ts";
import { initSettingsAutosave, retryWaitingSettingsDocuments } from "./settings/autosave.ts";
import { installInPlaceSpaceSwitch, loadSpaces, subscribeSpaces, type SpaceSwitch } from "./spaces.ts";
import { handOverSpaceRows, handOverSpaceZone, refreshSpaceZones, spaceZoneProjects, takeSpaceRows } from "./spaceZones.ts";
import { latestProjectSession, setSpaceActivity, spaceActivity, withSpaceActivity } from "./projectRecency.ts";
import { knownArchivedProjects } from "./useHasArchivedSessions.ts";
import { displaySessionTitle, isPlaceholderTitle, modelToMarkdown } from "./format.ts";
import { friendlyError } from "./settings.ts";
import { formatAppUrl, PACKAGES_LINK_PARAMS, packagesLinkFromSearch, parseAppUrl, settingsPageFromSearch } from "./router.ts";
import { isSecondaryWindow, withWindowRole } from "./secondWindow.ts";
import { requestPackageInstall } from "./packages/installRequest.ts";
import * as store from "./store.ts";
import { successFeedback, warningFeedback } from "./haptics.ts";
import { resolveActiveProjectId, shouldRefreshProjectsOnSyncOpen } from "./projectRegistry.ts";
import { claimPersonalProjectAttempt } from "./personalProject.ts";
import { projectIsolationLevel } from "@polyth/contracts";
import { creationModelAndAgent } from "./creationDefaults.ts";
import { dropEarlyReads } from "@polyth/contracts/early-reads";
import { CONNECTION_RESTORED_EVENT, setConnectionGate } from "@polyth/contracts/transport-retry";
import type { AttachmentRef, HarnessSelection, JsonObject, ManagedProjectInput, NotificationRecord, ModelRef, Project, ProjectCloneInput, ProjectDefaults, ProjectPatch, ResumeTurnOptions, SessionDeleteOptions, SessionCreationSharing, SessionEvent, SessionProjection, SessionStartRequest, StartSessionResult, StartWorktreeSessionInput } from "@polyth/contracts";
import { suggestWorktreeBranch, temporaryWorktreeBranch } from "./worktreeSessions.ts";
import { installPushDeepLinks, installPushPresence, reconcilePushSubscription, registerServiceWorker } from "./push.ts";
import { openNoticeSession, openNotifiedSession } from "./notificationTarget.ts";
import { clearTheWay } from "./noticeLanding.ts";
import { takeNativePushBootTarget } from "./nativePushOpen.ts";
import { alertPersonMessage, installNotify, signalledKinds } from "./notify.ts";
import { notificationCentre } from "./notificationCentre.ts";
import { installNoticeActions, noticeBootParams, performNoticeAction } from "./noticeActions.ts";
import { notify as showToast } from "./notify/store.ts";
import { applyComposerSeed, hydrateComposerDraft } from "./drafts.ts";
import { lastUserText, loadDraft, saveDraft, syncDraftToServer } from "./utils.ts";
import { requestComposerCompareReplace } from "./composerInsert.ts";
import { seedAttachments } from "./attachments.ts";
import { deadlineSignal } from "./deadline.ts";
import { forkSeedKey, rewindSeedKey } from "./messageActions.ts";
import {
  getSessionDefaults,
  projectRemembersModelSelection,
  resolveProjectModelDefault,
} from "./sessionDefaults.ts";
import { initPluginBridge } from "./pluginBridge.ts";
import { installExternalCapabilityDrag } from "./dnd.ts";
import { reconcilePackage } from "./packages/reconcile.ts";
import { getPage } from "./pages.ts";
import { openProjectHome, PROJECT_HOME_COMPOSE, projectHomeNavigator } from "./projectNavigator.ts";
import type { SessionOrigin } from "./sessionOrigins.ts";
import { tr } from "./i18n/index.ts";
import { desktopBridge, onServerHostSurface } from "./desktopBridge.ts";
import { clearSendFailure, reportSendFailure } from "./sendFailure.ts";
import { markSessionPerformance } from "./sessionPerformance.ts";
import { shouldRefreshRuntimeFeatures } from "./runtimeFeaturesSync.ts";
import { flushClientPersistence, type PersistenceScope } from "./clientPersistence.ts";
import { reportLaunchTimelineOnce } from "./launchTimeline.ts";
import { pageLifeInfo } from "./pageLife.ts";
import { createResumeTimeline, type ResumeTimeline } from "./resumeTimeline.ts";
import { hydrateLocalMutationIntent, loadLocalMutationIntent, reconcileLocalMutationIntent, submitDirectPrompt } from "./mutationIntent.ts";
import { createSessionWithRecovery } from "./sessionCreateRecovery.ts";
import { reconcileInterruptedFirstSend } from "./interruptedFirstSend.ts";
import { isNativeMobile, isPolythLinkLoopbackOrigin } from "@polyth/mobile/runtime";
import { isLinkClientPage, returnToConnectionHub } from "./nativeConnections.ts";
import { createLinkProxyWatch, type LinkProxyWatch, type ProxyProbeResult } from "./linkProxyWatch.ts";
import { hydrateScopedDraftRecord, loadScopedDraftRecord, scopedDraftCacheKey, updateScopedDraftRecord, type ScopedDraftRecord } from "./draftRecord.ts";
import { warmNavigatorSnapshot } from "./navigatorSnapshot.ts";
import { clientAccountPersistenceScope, clientPersistenceScope, persistenceScopeIsCurrent } from "./reliabilityContext.ts";
import {
  forgetRememberedBranch,
  markProjectListAnswered,
  paintNavigatorSnapshot,
  paintRememberedRows,
  rememberedBranchLabel,
  retireProvisionalRows,
  watchNavigatorSnapshot,
} from "./navigatorSnapshotBoot.ts";
import { applyRemoteProjectPresentation, initProjectPresentationSync } from "./projectPresentationSync.ts";
import {
  peekPersistedRuntimeAgents,
  peekPersistedRuntimeModels,
  rememberPersistedRuntimeAgents,
  invalidateRuntimeCatalogs,
  rememberPersistedRuntimeModels,
  retryUnavailableRuntimeCatalogs,
  subscribeRuntimeCatalogInvalidations,
} from "@polyth/models/runtime-catalog";
import { createStaleCatalogTrigger, isStaleModelRefusal, signalsStaleModelCatalog } from "./modelCatalogStale.ts";
import { refreshProfiles } from "./profiles.ts";
import { isConfirmedStartupFailureEvent, isAgentMessageEvent, isEmptyFailedStartupSession, shouldDeleteFailedStartupSession } from "./failedStartupCleanup.ts";
import { createEventIngestionBatcher } from "./streamIngestion.ts";
import { holdLaunchReveal } from "./launchReveal.ts";
import { createSessionRuntimeWarm } from "./sessionRuntimeWarm.ts";

let sync: SyncClient | null = null;
const refreshStaleModelCatalog = createStaleCatalogTrigger(() => invalidateRuntimeCatalogs());
let syncStatus: SyncStatus = "disconnected";
const syncStatusListeners = new Set<() => void>();
let lastProject: string | null | undefined;
let branchFetchedFor: string | null = null;
let runtimeCatalogHydratedProjectId: string | null = null;
let runtimeCatalogInvalidationSubscribed = false;
/** One document-level listener for a capability dragged in from a window. */
let externalCapabilityDragInstalled = false;
let runtimeCatalogGeneration = 0;
let runtimeCatalogPolicy: "browser" | "pending" | "project" | "interaction" = "browser";
let linkProxyWatch: LinkProxyWatch | null | undefined;
let resumeTimeline: ResumeTimeline | null = null;
let openSessionGeneration = 0;
const hydratedSessions = new Set<string>();
// Hints may be forgotten: the canonical cache/persisted log remains authoritative.
// Keep long-running clients from retaining every session ever visited.
function rememberSessionHint(hints: Set<string>, sessionId: string): void {
  hints.delete(sessionId);
  hints.add(sessionId);
  if (hints.size > 64) hints.delete(hints.values().next().value!);
}
const runtimeFeaturesInFlight = new Map<string, Promise<void>>();
const runtimeFeaturesDirty = new Set<string>();
const failedStartupCandidates = new Map<string, ReturnType<typeof setTimeout>>();
let failedStartupCleanupMonitorStarted = false;

function clearFailedStartupCandidate(sessionId: string): void {
  const timer = failedStartupCandidates.get(sessionId);
  if (timer !== undefined) clearTimeout(timer);
  failedStartupCandidates.delete(sessionId);
}

type DraftRecoverySnapshot = Pick<ScopedDraftRecord, "revision" | "text" | "attachments" | "nativeStaged">;

interface StartupCleanupFence {
  sessionId: string;
  projectId: string;
  sourceScope: PersistenceScope;
  sourceScopeKey: string;
  destinationScopeKey: string;
  destinationBaseline: DraftRecoverySnapshot;
}

function draftRecoverySnapshot(record: ScopedDraftRecord): DraftRecoverySnapshot {
  return {
    revision: record.revision,
    text: record.text,
    attachments: record.attachments,
    ...(record.nativeStaged ? { nativeStaged: record.nativeStaged } : {}),
  };
}

function sameDraftRecoverySnapshot(left: DraftRecoverySnapshot, right: DraftRecoverySnapshot): boolean {
  return left.revision === right.revision
    && left.text === right.text
    && JSON.stringify(left.attachments) === JSON.stringify(right.attachments)
    && JSON.stringify(left.nativeStaged ?? []) === JSON.stringify(right.nativeStaged ?? []);
}

function hasDraftRecoveryContent(record: DraftRecoverySnapshot): boolean {
  return record.text !== "" || record.attachments.length > 0 || (record.nativeStaged?.length ?? 0) > 0;
}

function startupCleanupNamespaceIsCurrent(fence: StartupCleanupFence | null, projectId: string): boolean {
  if (!fence || fence.projectId !== projectId) return false;
  return scopedDraftCacheKey(fence.sessionId) === fence.sourceScopeKey
    && scopedDraftCacheKey(null) === fence.destinationScopeKey;
}

function startupCleanupOwnerIsCurrent(fence: StartupCleanupFence | null, projectId: string): boolean {
  if (!startupCleanupNamespaceIsCurrent(fence, projectId)) return false;
  const current = store.getState();
  return current.activeSessionId === fence?.sessionId && current.activeProjectId === projectId;
}

/** Capture identity before any verification read yields. The cleanup may
 * finish after the user changes account/Space/connection or navigates, so the
 * later recovery must never derive a new namespace from that later context. */
function captureStartupCleanupFence(sessionId: string): StartupCleanupFence | null {
  const current = store.getState();
  const projectId = current.sessions.find((session) => session.id === sessionId)?.projectId
    ?? (current.activeSessionId === sessionId ? current.activeProjectId : null);
  if (!projectId) return null;
  const sourceScope = clientPersistenceScope({ projectId, sessionId });
  return {
    sessionId,
    projectId,
    sourceScope,
    sourceScopeKey: scopedDraftCacheKey(sessionId, sourceScope),
    destinationScopeKey: scopedDraftCacheKey(null),
    destinationBaseline: draftRecoverySnapshot(loadScopedDraftRecord(null)),
  };
}

interface StartupDraftRecovery extends StartupCleanupFence {
  pendingId?: string;
  fallbackText?: string;
  fallbackAttachments?: AttachmentRef[];
}

/** Capture the staged first prompt or sent user message before a verified failed
 * startup session is deleted, so the composer can recover the user's input. */
function captureStartupDraftRecovery(
  fence: StartupCleanupFence | null,
  projectId: string,
  events: readonly SessionEvent[],
): StartupDraftRecovery | null {
  if (!fence || fence.projectId !== projectId) return null;
  // The verified session may belong to a project that is no longer the active
  // reliability namespace by the time the API reads return.
  if (!startupCleanupOwnerIsCurrent(fence, projectId)) return null;
  const current = store.getState();
  // A pre-existing fresh-chat draft owns the destination; never replace it
  // with the failed startup prompt.
  if (hasDraftRecoveryContent(fence.destinationBaseline)) return null;
  const pending = current.pendingSends.findLast((item) => item.sessionId === fence.sessionId);
  const staged = loadScopedDraftRecord(fence.sessionId, fence.sourceScope);
  const stagedHasContent = hasDraftRecoveryContent(draftRecoverySnapshot(staged));

  let fallbackText: string | undefined;
  let fallbackAttachments: AttachmentRef[] | undefined;
  if (!stagedHasContent) {
    const userEvent = events.find((e) => e.type === "user/message");
    if (userEvent && userEvent.data && typeof userEvent.data === "object") {
      const d = userEvent.data as { raw?: unknown; text?: unknown; attachments?: unknown };
      const rawText = typeof d.raw === "string" ? d.raw : typeof d.text === "string" ? d.text : "";
      if (rawText) fallbackText = rawText;
      if (Array.isArray(d.attachments)) {
        const atts = d.attachments.filter((a): a is AttachmentRef =>
          typeof a === "object" && a !== null
          && typeof (a as { name?: unknown }).name === "string"
          && typeof (a as { mime?: unknown }).mime === "string");
        if (atts.length > 0) fallbackAttachments = atts;
      }
    } else if (pending) {
      if (pending.text) fallbackText = pending.text;
      if (pending.attachments && pending.attachments.length > 0) fallbackAttachments = pending.attachments;
    }
  }

  if (!stagedHasContent && !fallbackText && (!fallbackAttachments || fallbackAttachments.length === 0)) return null;
  return {
    ...fence,
    ...(pending ? { pendingId: pending.id } : {}),
    ...(fallbackText !== undefined ? { fallbackText } : {}),
    ...(fallbackAttachments !== undefined ? { fallbackAttachments } : {}),
  };
}

/** Move a captured first prompt to the unsaved-chat surface after deletion.
 * Do not steal focus from a different session or a fresh chat the user opened
 * while the guarded delete was in flight. */
async function restoreDeletedStartupDraft(recovery: StartupDraftRecovery): Promise<void> {
  const current = store.getState();
  if (current.activeSessionId !== null
    || current.activeProjectId !== recovery.projectId
    || current.newSessionIntent !== null) return;
  if (scopedDraftCacheKey(null) !== recovery.destinationScopeKey
    || scopedDraftCacheKey(recovery.sessionId) !== recovery.sourceScopeKey) return;
  const destination = draftRecoverySnapshot(loadScopedDraftRecord(null));
  if (!sameDraftRecoverySnapshot(destination, recovery.destinationBaseline)) return;
  // Delete is async and the composer may have committed another local edit
  // while it was pending. Read that session's authoritative scoped record only
  // after the guarded delete, never the bytes captured before the await.
  const source = loadScopedDraftRecord(recovery.sessionId, recovery.sourceScope);
  const sourceSnapshot = draftRecoverySnapshot(source);
  const sourceHasContent = hasDraftRecoveryContent(sourceSnapshot);
  if (!sourceHasContent && !recovery.fallbackText && (!recovery.fallbackAttachments || recovery.fallbackAttachments.length === 0)) return;

  const restoredText = sourceHasContent ? source.text : (recovery.fallbackText ?? "");
  const restoredAttachments = sourceHasContent ? source.attachments : (recovery.fallbackAttachments ?? []);
  const restoredNativeStaged = sourceHasContent ? (source.nativeStaged ?? []) : [];

  if (recovery.pendingId) store.endPendingSend(recovery.pendingId);
  store.startNewSession(recovery.projectId, { draft: restoredText });
  updateScopedDraftRecord(null, {
    attachments: restoredAttachments,
    nativeStaged: restoredNativeStaged,
    dirty: true,
    seed: undefined,
    conflict: undefined,
  });
  seedAttachments(null, restoredAttachments);
  // Native persistence can settle each scoped key independently. Keep the
  // deleted-session copy until the destination record is known durable; a
  // failed destination write must leave the source available for retry.
  await flushClientPersistence();
  updateScopedDraftRecord(recovery.sessionId, {
    text: "",
    attachments: [],
    nativeStaged: [],
    dirty: false,
    seed: undefined,
    conflict: undefined,
  }, recovery.sourceScope);
}

declare const __POLYTH_WEB_BUILD_ID__: string;

export function cleanupFailedStartupSession(sessionId: string, expectedFailureSeq?: number): Promise<void> {
  const fence = captureStartupCleanupFence(sessionId);
  clearFailedStartupCandidate(sessionId);
  return (async () => {
    // Let the existing send/Timeline error surface commit before the session
    // disappears from the active chat.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!store.getState().settings.autoDeleteFailedStartupSessions) return;
    let projection: SessionProjection;
    let events: SessionEvent[];
    try {
      [projection, events] = await Promise.all([
        api.getSession(sessionId),
        // Verification must not wake or rebind a runtime that is about to be
        // removed; the prefetch read is canonical history only.
        api.getEvents(sessionId, 0, { prefetch: true }),
      ]);
    } catch (error) {
      // A failed read is not deletion proof. Keep the session and its error.
      console.error("failed startup cleanup could not verify session history", error);
      return;
    }
    if (projection.status !== "failed") return;
    const latest = events.at(-1);
    if (expectedFailureSeq !== undefined && latest?.seq !== expectedFailureSeq) return;
    const emptyStartupSession = isEmptyFailedStartupSession(events);
    if (!shouldDeleteFailedStartupSession(events) && !emptyStartupSession) return;
    if (!store.getState().settings.autoDeleteFailedStartupSessions) return;
    if (fence && !startupCleanupNamespaceIsCurrent(fence, projection.projectId)) return;
    const recovery = captureStartupDraftRecovery(fence, projection.projectId, events);
    try {
      await deleteSession(sessionId, { expectedLastEventSeq: latest?.seq ?? 0 });
      if (recovery) await restoreDeletedStartupDraft(recovery);
    } catch (error) {
      // The original startup error remains the useful user-facing failure;
      // deletion errors are non-fatal and leave the session available.
      console.error("failed startup session cleanup failed", error);
    }
  })();
}

/** Creation endpoints return the canonical id on a failed startup so the
 * client can show the existing error first, then verify and remove that exact
 * row. Unknown outcomes deliberately stay recoverable. */
export function cleanupFailedStartupSessionFromError(error: unknown): Promise<void> {
  if (!store.getState().settings.autoDeleteFailedStartupSessions || errorCodeOf(error) === "outcome-unknown") return Promise.resolve();
  const sessionId = typeof (error as { sessionId?: unknown })?.sessionId === "string"
    ? (error as { sessionId: string }).sessionId
    : undefined;
  return sessionId ? cleanupFailedStartupSession(sessionId) : Promise.resolve();
}

function cleanupFailedStartupCandidate(sessionId: string, expectedFailureSeq?: number): void {
  cleanupFailedStartupSession(sessionId, expectedFailureSeq);
}

function inspectFailedStartupCandidates(): void {
  const state = store.getState();
  if (!state.settings.autoDeleteFailedStartupSessions) {
    for (const sessionId of failedStartupCandidates.keys()) clearFailedStartupCandidate(sessionId);
    return;
  }
  for (const sessionId of failedStartupCandidates.keys()) {
    const events = state.events[sessionId];
    if (!events || events.length === 0) continue;
    if (events.some(isAgentMessageEvent)) {
      clearFailedStartupCandidate(sessionId);
      continue;
    }
    const latest = events.at(-1);
    if (latest && isConfirmedStartupFailureEvent(latest)) {
      cleanupFailedStartupCandidate(sessionId, latest.seq);
    } else if (latest?.type === "turn/stopped") {
      // A successful or user-aborted first turn is no longer a startup
      // candidate, even when it produced no assistant text.
      clearFailedStartupCandidate(sessionId);
    }
  }
}

function watchFailedStartupCandidates(): void {
  if (failedStartupCleanupMonitorStarted) return;
  failedStartupCleanupMonitorStarted = true;
  store.subscribeStore(inspectFailedStartupCandidates);
}

function trackFailedStartupCandidate(sessionId: string): void {
  watchFailedStartupCandidates();
  if (failedStartupCandidates.has(sessionId)) return;
  const timer = setTimeout(() => clearFailedStartupCandidate(sessionId), 30_000);
  // Do not keep Node-based tests alive for a browser-only expiry timer.
  (timer as unknown as { unref?: () => void }).unref?.();
  failedStartupCandidates.set(sessionId, timer);
}

async function loadRuntimeFeaturesForSession(sessionId: string): Promise<void> {
  const scope = scopedDraftCacheKey(sessionId);
  const existing = runtimeFeaturesInFlight.get(sessionId);
  if (existing) {
    runtimeFeaturesDirty.add(sessionId);
    return existing;
  }
  const run = (async () => {
    for (let attempt = 0; attempt < 2; attempt++) {
      runtimeFeaturesDirty.delete(sessionId);
      try {
        const features = await api.runtimeFeatures(sessionId);
        if (scope !== scopedDraftCacheKey(sessionId)) return;
        store.setRuntimeFeatures(sessionId, features);
      } catch {
        if (scope !== scopedDraftCacheKey(sessionId)) return;
        store.setRuntimeFeatures(sessionId, undefined);
      }
      if (!runtimeFeaturesDirty.has(sessionId)) break;
    }
  })();
  runtimeFeaturesInFlight.set(sessionId, run);
  try {
    await run;
  } finally {
    runtimeFeaturesInFlight.delete(sessionId);
    runtimeFeaturesDirty.delete(sessionId);
  }
}

const featureRefreshQueue = new Set<string>();
let featureRefreshActive = 0;
function queueFeatureRefresh(sessionId: string): void {
  if (featureRefreshQueue.size < 32) featureRefreshQueue.add(sessionId);
  const pump = () => {
    while (featureRefreshActive < 2 && featureRefreshQueue.size) {
      const id = featureRefreshQueue.values().next().value!;
      featureRefreshQueue.delete(id);
      const state = store.getState();
      if (id !== state.activeSessionId && !Object.prototype.hasOwnProperty.call(state.events, id)) continue;
      featureRefreshActive++;
      void loadRuntimeFeaturesForSession(id).finally(() => { featureRefreshActive--; pump(); });
    }
  };
  pump();
}

/** Above this many tracked chats a lookup set is cheaper than scanning. */
const RUNTIME_FEATURE_SCAN_LIMIT = 16;

function pruneRuntimeFeatures(sessions: readonly { id: string }[]): void {
  // Runs on every live projection frame, so it must not build a set of every
  // known chat only to find that the few it tracks are all still listed.
  const tracked = Object.keys(store.getState().runtimeFeatures);
  if (tracked.length === 0) return;
  if (tracked.length <= RUNTIME_FEATURE_SCAN_LIMIT
    && tracked.every((id) => sessions.some((session) => session.id === id))) return;
  const live = new Set(sessions.map((session) => session.id));
  store.pruneRuntimeFeatures(live);
}

/** Batches at or under this size look their rows up by scanning. */
const PROJECTION_SCAN_LIMIT = 8;

export function handleProjectionBatch(incoming: readonly SessionProjection[]): void {
  const state = store.getState();
  // A streaming chat sends one row per frame: looking that row up must not
  // cost a map of every known chat. Only a real batch builds the map.
  let byId: Map<string, SessionProjection> | undefined;
  const previousOf = (id: string): SessionProjection | undefined => {
    if (incoming.length <= PROJECTION_SCAN_LIMIT) return state.sessions.find((session) => session.id === id);
    byId ??= new Map(state.sessions.map((session) => [session.id, session]));
    return byId.get(id);
  };
  const refresh: string[] = [];
  for (const session of incoming) {
    const hasLoaded = session.id === state.activeSessionId || Object.prototype.hasOwnProperty.call(state.events, session.id);
    if (hasLoaded && shouldRefreshRuntimeFeatures(previousOf(session.id), session, true)) refresh.push(session.id);
  }
  store.upsertSessions(incoming);
  pruneRuntimeFeatures(store.getState().sessions);
  for (const id of refresh) queueFeatureRefresh(id);
}

function hydrateRuntimeCatalog(): void {
  const projectId = store.getState().activeProjectId;
  if (!projectId || runtimeCatalogHydratedProjectId === projectId) return;
  if (runtimeCatalogHydratedProjectId !== null && runtimeCatalogHydratedProjectId !== projectId) {
    modelsFetchInFlight?.controller.abort();
    modelsFetchInFlight = undefined;
    agentsFetchInFlight = undefined;
    if (modelRetryTimer !== undefined) clearTimeout(modelRetryTimer);
    modelRetryTimer = undefined;
    modelRetryDelay = MODEL_RETRY_BASE_MS;
  }
  runtimeCatalogHydratedProjectId = projectId;

  // A project switch must never paint the previous project's aggregate store.
  // Per-project persisted metadata is synchronous; only a genuinely cold
  // project starts the legacy aggregate request.
  const cachedModels = peekPersistedRuntimeModels(projectId);
  const cachedAgents = peekPersistedRuntimeAgents(projectId);
  if (cachedModels !== undefined) store.setModels(cachedModels);
  else {
    store.setModels([]);
    void refreshModels(projectId);
  }
  if (cachedAgents !== undefined) store.setAgents(cachedAgents);
  else {
    store.setAgents([]);
    void refreshAgents(projectId);
  }
}

function deferRuntimeCatalogUntilInteraction(): void {
  const hydrate = () => {
    if (!store.getState().activeProjectId) return;
    window.removeEventListener("pointerdown", hydrate, true);
    window.removeEventListener("keydown", hydrate, true);
    window.removeEventListener("polyth:hydrate-runtime-catalog", hydrate);
    hydrateRuntimeCatalog();
  };
  window.addEventListener("pointerdown", hydrate, true);
  window.addEventListener("keydown", hydrate, true);
  window.addEventListener("polyth:hydrate-runtime-catalog", hydrate);
}

// Branch is resolved per (project, worktree): a session attached to a git
// worktree reports that worktree's branch, never the primary checkout's
// (header/status must derive from the resolved root).
// Sessions WITHOUT a worktree share the project's primary checkout, so
// switching among them — or to the new-chat surface — reuses the fetched
// branch instead of refetching git status on every session change (P0 perf:
// spawning a session issues zero extra git requests).
const branchScope = (sessionId: string | null): string => {
  if (!sessionId) return "";
  const session = store.getState().sessions.find((candidate) => candidate.id === sessionId);
  return session?.worktreePath ?? "";
};
const branchKey = (projectId: string, scope: string): string =>
  `${projectId}\0${scope}`;

let syncFreshness: SyncFreshness = { session: false, sessions: false };
const syncFreshnessListeners = new Set<() => void>();

/** What the server has confirmed current since the link last broke; see
 *  SyncFreshness. Stale data stays on screen — consumers only label it. */
export function getSyncFreshness(): SyncFreshness {
  return syncFreshness;
}

export function subscribeSyncFreshness(listener: () => void): () => void {
  syncFreshnessListeners.add(listener);
  return () => syncFreshnessListeners.delete(listener);
}

function publishSyncFreshness(next: SyncFreshness): void {
  syncFreshness = next;
  for (const listener of [...syncFreshnessListeners]) listener();
}

/** Longest a background refresh waits for the open session to catch up; the
 *  wait only orders work, it must never become the reason work is late. */
const PRIORITY_WAIT_MS = 3_000;

/** Run `work` once the open session is confirmed current (or after
 *  PRIORITY_WAIT_MS). On a phone the Link is one narrow pipe: background
 *  reads fired at reconnect would queue the screen's own catch-up behind them. */
function afterSessionCatchUp(work: () => void): void {
  if (syncFreshness.session) {
    work();
    return;
  }
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    syncFreshnessListeners.delete(check);
    work();
  };
  const check = () => { if (syncFreshness.session) run(); };
  const timer = setTimeout(run, PRIORITY_WAIT_MS);
  syncFreshnessListeners.add(check);
}

export function getSyncStatus(): SyncStatus {
  return syncStatus;
}

export function subscribeSyncStatus(listener: () => void): () => void {
  syncStatusListeners.add(listener);
  return () => syncStatusListeners.delete(listener);
}

export function reconnectSync(): void {
  sync?.reconnect();
}

/** Native/browser lifecycle hint. It suppresses retry work but never claims
 * authentication or reachability; the next socket handshake remains truth. */
export function setSyncForeground(isForeground: boolean): void {
  sync?.setRetryHints({ foreground: isForeground });
  if (!isForeground) void flushClientPersistence().catch(() => undefined);
}

/** How long a read retry waits for the socket to come back before it asks
 *  anyway; the socket shares the reads' transport (the Polyth Link on a phone). */
const LIVE_CONNECTION_WAIT_MS = 8_000;

function waitForLiveConnection(signal?: AbortSignal | null): Promise<void> {
  const reconnecting = () => syncStatus === "connecting" || syncStatus === "reconnecting";
  if (!sync || !reconnecting()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = () => {
      clearTimeout(timer);
      syncStatusListeners.delete(check);
      signal?.removeEventListener("abort", onAbort);
    };
    const check = () => {
      if (reconnecting()) return;
      finish();
      resolve();
    };
    const onAbort = () => {
      finish();
      reject(signal?.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
    };
    const timer = setTimeout(() => {
      finish();
      resolve();
    }, LIVE_CONNECTION_WAIT_MS);
    syncStatusListeners.add(check);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
setConnectionGate(waitForLiveConnection);

function publishSyncStatus(status: SyncStatus): void {
  resumeTimeline?.status(status);
  if (status !== syncStatus) {
    syncStatus = status;
    for (const listener of [...syncStatusListeners]) listener();
  }
  localLinkProxyWatch()?.status(status);
}

/** A return to a page that stayed alive gets a record of its own: how long the
 *  person was away and when the connection was usable again. Phones and Link
 *  clients only; a desktop tab's return is not what this measures. */
function installResumeTimeline(build: string): void {
  if (resumeTimeline || typeof document === "undefined" || typeof window === "undefined") return;
  const linkPage = isLinkClientPage();
  if (!linkPage && window.matchMedia?.("(pointer: coarse)").matches !== true) return;
  const loopback = linkPage && isPolythLinkLoopbackOrigin(location.origin);
  resumeTimeline = createResumeTimeline({
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (handle) => { if (typeof handle === "number") window.clearTimeout(handle); },
    linkPhases: async () => {
      if (!loopback) return {};
      const response = await fetch("/__polyth/client-context", { credentials: "include", cache: "no-store" });
      if (!response.ok) return {};
      const launch = (await response.json() as { launch?: unknown }).launch;
      return typeof launch === "object" && launch !== null && !Array.isArray(launch)
        ? launch as Record<string, unknown>
        : {};
    },
    info: () => ({
      kind: isNativeMobile() ? "native" : "browser",
      build: build.slice(0, 64),
      width: innerWidth,
      height: innerHeight,
    }),
    send: (record) => { void api.reportLaunchTimeline(record).catch(() => undefined); },
  });
  resumeTimeline.status(syncStatus);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") resumeTimeline?.hidden();
    else resumeTimeline?.visible();
  });
}

/**
 * The watch over the local Link proxy that serves this page (linkProxyWatch.ts);
 * none for a page that reaches its server directly. Only a proxy that is gone
 * sends the page back to the connection hub: a tunnel that is reconnecting
 * behind a live proxy keeps the page.
 */
function localLinkProxyWatch(): LinkProxyWatch | null {
  if (linkProxyWatch !== undefined) return linkProxyWatch;
  if (typeof document === "undefined" || typeof window === "undefined"
    || !isLinkClientPage() || !isPolythLinkLoopbackOrigin(location.origin)) {
    linkProxyWatch = null;
    return linkProxyWatch;
  }
  const watch = createLinkProxyWatch({
    visible: document.visibilityState !== "hidden",
    now: () => Date.now(),
    setTimer: (run, ms) => window.setTimeout(run, ms),
    clearTimer: (handle) => { if (typeof handle === "number") window.clearTimeout(handle); },
    probe: probeLocalLinkProxy,
    lost: (cause) => {
      void (async () => {
        await flushClientPersistence().catch(() => undefined);
        await returnToConnectionHub(`${location.pathname}${location.search}${location.hash}`, cause);
      })();
    },
  });
  document.addEventListener("visibilitychange", () => watch.visibility(document.visibilityState !== "hidden"));
  linkProxyWatch = watch;
  return linkProxyWatch;
}

/** One read of the proxy's own answer, which needs no tunnel. */
async function probeLocalLinkProxy(): Promise<ProxyProbeResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1_500);
  try {
    const response = await fetch("/__polyth/client-context", {
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return "down";
    const value = await response.json() as { protocolVersion?: unknown; connectionScope?: unknown };
    return value.protocolVersion === 1 && typeof value.connectionScope === "string" && value.connectionScope
      ? "ok"
      : "down";
  } catch {
    // Our own abort is silence, which a queue can explain; anything else is
    // the proxy refusing or answering with something that is not its context.
    return controller.signal.aborted ? "timeout" : "down";
  } finally {
    clearTimeout(timeout);
  }
}

async function reconcileClientMutation(sessionId: string, hydrate = false): Promise<void> {
  const scopeKey = scopedDraftCacheKey(sessionId);
  const intent = hydrate ? await hydrateLocalMutationIntent(sessionId) : loadLocalMutationIntent(sessionId);
  const outcome = await reconcileLocalMutationIntent(sessionId);
  if (outcome === "unknown") {
    reportSendFailure(sessionId, Object.assign(new Error("mutation outcome remains unknown"), { code: "outcome-unknown" }), scopeKey);
  } else if (outcome === "applied" || outcome === "not-applied") {
    clearSendFailure(sessionId, scopeKey);
    // A reload or killed tab can leave the submitted prompt staged as a
    // recovery draft after admission. The turn owns those bytes now, so the
    // chat must not look like a Draft and the prompt must not return to the
    // composer. Only an exact match with the newest admitted prompt is retired.
    if (outcome === "applied" && intent?.kind === "turn-submit") retireConsumedDraft(sessionId);
  }
}

function retireConsumedDraft(sessionId: string): void {
  const draft = loadDraft(sessionId);
  if (!draft.trim()) return;
  const admitted = lastUserText(store.getState().events[sessionId]);
  if (!admitted || admitted.trim() !== draft.trim()) return;
  saveDraft(sessionId, "");
  syncDraftToServer(sessionId, "");
  requestComposerCompareReplace({ scopeKey: scopedDraftCacheKey(sessionId), expectedText: draft, text: "" });
}

/** The checkout whose git read set the store's branch label. */
let branchLabelOwner: { projectId: string; scope: string } | null = null;

function fetchBranch(projectId: string, sessionId: string | null): void {
  const key = branchKey(projectId, branchScope(sessionId));
  branchFetchedFor = key;
  // A late response only publishes when the same (project, worktree) scope is
  // still active — a newer scope's fetch owns the branch label by then.
  const stillCurrent = (): boolean => {
    const current = store.getState();
    return branchFetchedFor === key
      && current.activeProjectId === projectId
      && branchKey(projectId, branchScope(store.workspaceSessionId(current))) === key;
  };
  // The branch label is part of the first screen: a launch keeps its veil
  // until it is known (bounded by launchReveal's grace) — unless the last
  // launch's label for this checkout is shown meanwhile; the read corrects it.
  const owner = { projectId, scope: branchScope(sessionId) };
  const remembered = rememberedBranchLabel(owner.projectId, owner.scope);
  if (remembered) {
    store.setGitBranch(remembered);
    branchLabelOwner = owner;
  }
  const releaseLaunch = remembered ? () => undefined : holdLaunchReveal("branch");
  void api.gitStatus(projectId, sessionId ?? undefined)
    .then((st) => {
      forgetRememberedBranch(owner.projectId, owner.scope);
      if (!stillCurrent()) return;
      store.setGitBranch(st.branch ?? "");
      branchLabelOwner = owner;
    })
    .catch(() => {
      if (stillCurrent()) store.setGitBranch("");
    })
    .finally(releaseLaunch);
}

// ---- session URLs -----------------------------------------------------------
// The address bar always reflects the active project/session so links can be
// shared and agents can deep-link (/p/:projectId/s/:sessionId or ?session=).
let urlSyncStarted = false;
interface PolythHistoryState {
  polyth: true;
  depth: number;
}

const historyDepth = (): number => {
  const value = history.state as Partial<PolythHistoryState> | null;
  return value?.polyth === true && typeof value.depth === "number" ? Math.max(0, value.depth) : 0;
};

/** Where the person is, as a place a chat opened from here can lead Back to:
 *  the page on screen (a project's home page counts), else the open chat. */
function placeNow(): SessionOrigin | null {
  const { activePage, activeProjectId: projectId, activeSessionId, projectRegistry } = store.getState();
  const page = activePage
    ?? (activeSessionId === null ? projectHomeNavigator(projectRegistry.projects.find((project) => project.id === projectId)) : undefined);
  if (page && getPage(page.pageId)) {
    return { kind: "page", pageId: page.pageId, resource: activePage?.resource ?? null, projectId, depth: historyDepth() };
  }
  return activeSessionId ? { kind: "session", sessionId: activeSessionId } : null;
}

const openOriginPage = (origin: Extract<SessionOrigin, { kind: "page" }>): boolean =>
  store.openPage(origin.pageId, origin.resource, origin.projectId ? { projectId: origin.projectId } : {});

/** A browser that does not go back answers nothing; then nothing is waited for. */
const HISTORY_BACK_MS = 400;

/** Back in a chat's header: to the page or chat a link opened it from. */
export function returnFromSession(sessionId: string): void {
  const origin = store.getState().sessionOrigins[sessionId];
  if (origin?.kind === "session") {
    // Spent, so going back between two chats that name each other ends.
    store.setSessionOrigin(sessionId, null);
    void openSession(origin.sessionId, { back: "keep" })
      .catch((error: unknown) => store.setUiError(friendlyError(tr("common.error"), error)));
    return;
  }
  if (!origin) return;
  if (origin.depth !== historyDepth() - 1) { openOriginPage(origin); return; }
  // The page's own entry is the one before this: going there (popstate below)
  // also brings back what the page noted on it, such as an open matter.
  history.back();
  setTimeout(() => {
    const now = store.getState();
    if (now.activePage === null && now.activeSessionId === sessionId) openOriginPage(origin);
  }, HISTORY_BACK_MS);
}

/** Align the address bar with the store. Boot uses replaceState (no junk
 *  history entry); user-driven switches push so Back works. Skips when the
 *  URL already matches — popstate navigation never double-pushes. */
function syncUrl(replace: boolean): void {
  const s = store.getState();
  // A second window keeps its role in the address, so a reload stays a chat
  // or pane window (secondWindow.ts); its moves never stack history.
  const secondary = isSecondaryWindow();
  const target = withWindowRole(formatAppUrl(s.activeProjectId, s.activeSessionId));
  if (secondary ? `${location.pathname}${location.search}` === target
    : location.pathname === target && !location.search.includes("session=")) return;
  if (secondary) replace = true;
  if (replace) history.replaceState({ polyth: true, depth: historyDepth() } satisfies PolythHistoryState, "", target);
  else history.pushState({ polyth: true, depth: historyDepth() + 1 } satisfies PolythHistoryState, "", target);
  if (s.activeSessionId) markSessionPerformance("route_committed", s.activeSessionId);
}

/** Navigate only within Polyth. At a deep-linked session with no in-app
 * history, fall back to its project hero instead of leaving the WebView. */
export function navigateBackInApp(): boolean {
  if (historyDepth() > 0) {
    history.back();
    return true;
  }
  const current = store.getState();
  if (current.activeView !== "session") {
    store.setActiveView("session");
    return true;
  }
  if (current.activeSessionId && current.activeProjectId) {
    const target = formatAppUrl(current.activeProjectId, null);
    history.replaceState({ polyth: true, depth: 0 } satisfies PolythHistoryState, "", target);
    store.activateSession(null);
    return true;
  }
  return false;
}

/** Apply a validated native deep link through the same popstate route used by
 * browser history. The native shell parses schemes; this layer owns app state. */
export function openNativeAppPath(path: string): void {
  if (!path.startsWith("/")) return;
  history.pushState({ polyth: true, depth: historyDepth() + 1 } satisfies PolythHistoryState, "", path);
  window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
}

function startUrlSync(): void {
  if (urlSyncStarted) return;
  urlSyncStarted = true;
  syncUrl(true); // canonicalize whatever the boot URL was
  let lastUrlProject = store.getState().activeProjectId;
  let lastUrlSession = store.getState().activeSessionId;
  store.subscribeStore(() => {
    const s = store.getState();
    if (s.activeProjectId === lastUrlProject && s.activeSessionId === lastUrlSession) return;
    lastUrlProject = s.activeProjectId;
    lastUrlSession = s.activeSessionId;
    syncUrl(false);
  });
  window.addEventListener("popstate", () => {
    const loc = parseAppUrl(location.pathname, location.search);
    const s = store.getState();
    // A page has no address of its own: its entry holds the chat under it. Back
    // from a chat a link on the page opened leads to the page again.
    const from = s.activePage === null && s.activeSessionId ? s.sessionOrigins[s.activeSessionId] : undefined;
    if (from?.kind === "page" && from.depth === historyDepth() && openOriginPage(from)) {
      if (!loc.sessionId) store.activateSession(null);
      else if (loc.sessionId !== s.activeSessionId) void openSession(loc.sessionId, { showChat: false }).catch(() => {});
      return;
    }
    if (loc.sessionId && loc.sessionId !== s.activeSessionId) {
      void openSession(loc.sessionId, { back: "keep" }).catch(() => {});
    } else if (!loc.sessionId) {
      if (loc.projectId && loc.projectId !== s.activeProjectId) store.activateProject(loc.projectId);
      else if (!loc.projectId && s.activeSessionId) store.activateSession(null);
    }
  });
}

/** The slice of `SyncClient` the store subscription needs. */
interface SyncScopeClient {
  setSubscription(sessionId: string | undefined, afterSeq: number, projectId?: string): void;
}

/** The reader lost access to a chat (sharing changed under them): its row
 *  leaves, and an open chat closes with a calm word instead of failing on
 *  its next read. */
export function handleSessionRemoved(sessionId: string): void {
  const wasActive = store.getState().activeSessionId === sessionId;
  store.removeSession(sessionId);
  if (!wasActive) return;
  store.activateSession(null);
  store.setUiError(tr("sharing.lostAccess"), null, undefined, "info");
}

/** Resubscribe the socket only when the connection scope actually changes.
 *  `activeSessionId`/`activeProjectId` are `null` when absent; both are
 *  normalized to `undefined` before comparison, so an ordinary store update on
 *  New Chat never re-sends the subscription (the pre-fix bug compared raw
 *  `null` against a stored `undefined` and resubscribed on every update until
 *  the server closed the socket with 1008). Returns the unsubscribe function. */
export function subscribeSyncScope(client: SyncScopeClient): () => void {
  let lastSessionId: string | undefined;
  let lastProjectId: string | undefined;
  return store.subscribeStore(() => {
    const s = store.getState();
    const sessionId = s.activeSessionId ?? undefined;
    const projectId = s.activeProjectId ?? undefined;
    if (sessionId !== lastSessionId || projectId !== lastProjectId) {
      lastSessionId = sessionId;
      lastProjectId = projectId;
      client.setSubscription(
        sessionId,
        s.activeSessionId ? store.lastSeq(s.activeSessionId) : 0,
        projectId,
      );
    }
  });
}

/** When init() started its boot reads (performance.now() clock). */
let bootReadsAt: number | null = null;
let bootSettingsSearch: string | null = null;
let firstScreen: Promise<void> | null = null;
/** The project and chat the last launch left open. Read before this one
 *  activates a project: activating one writes the record anew, without a chat. */
let launchNavigation: Promise<store.RestoredClientNavigation | null> | null = null;

/** Read what the first screen is restored from (the navigator, what was open
 *  last and the draft in it), together and ahead of the boot's own reads. On
 *  the phone each is a request to the app's loopback, and behind those reads it
 *  waited for one of the page's six connections like any other. Resolves to the
 *  navigator's record as text, or null. */
export async function readLaunchRecords(): Promise<string | null> {
  const snapshot = warmNavigatorSnapshot(clientAccountPersistenceScope());
  launchNavigation ??= store.hydrateClientNavigation();
  const left = await launchNavigation;
  if (left) {
    const { projectId, sessionId, spaceId } = left;
    // The record's own Space: the page learns it when it activates the project.
    const scope = { ...clientPersistenceScope({ projectId, ...(sessionId ? { sessionId } : {}) }), spaceId };
    await (sessionId ? hydrateScopedDraftRecord(sessionId, scope) : store.hydrateNewSessionDraft(projectId, scope))
      .catch(() => undefined);
  }
  return snapshot;
}

/** Settles once the first screen is restored — from the remembered navigator
 *  when there is one, else from the server's answer. init()'s own promise still
 *  waits for that answer (Live Activity and push must not start from a
 *  remembered copy). */
export function firstScreenRestored(): Promise<void> {
  return firstScreen ?? Promise.resolve();
}

// A reload during a first send leaves a marked new-chat record; the page that
// finds it asks the server what became of that create (interruptedFirstSend.ts).
store.setInterruptedNewSessionSendReconciler((send) => {
  void reconcileInterruptedFirstSend(send, {
    status: (operationId) => api.sessionCreateOperation(operationId),
    firstEvents: (sessionId, beforeSeq) => api.getEvents(sessionId, 0, { beforeSeq, prefetch: true }),
    settle: store.settleInterruptedNewSessionSend,
    open: (sessionId, projectId) => {
      void refreshSessions(projectId);
      void openSession(sessionId).catch((error) => console.error("open of a chat created before the reload failed", error));
    },
    list: (projectId) => { void refreshSessions(projectId); },
  }).catch((error) => {
    console.error("interrupted first send could not be reconciled", error);
    store.settleInterruptedNewSessionSend(send, "restore", false);
  });
});

export function init(): Promise<void> {
  bootReadsAt ??= typeof performance !== "undefined" ? performance.now() : Date.now();
  // Boot canonicalizes the address bar (syncUrl) before the plugin bridge is
  // ready, which drops the query; keep a `?settings=` link for startSync.
  bootSettingsSearch ??= typeof location !== "undefined" ? location.search : "";
  // A capability dragged out of a window (a Custom actions tile) turns the
  // icon rails into drop targets; the host owns that bridge, not the package.
  if (!externalCapabilityDragInstalled) {
    externalCapabilityDragInstalled = true;
    installExternalCapabilityDrag();
  }
  // PWA installability is independent from the opt-in push subscription.
  // Auth has already succeeded before init(), so register without prompting.
  void registerServiceWorker()
    .then(() => reconcilePushSubscription())
    // Tell the server when this window is on screen so it does not push to it.
    .then(() => { installPushPresence(); })
    .catch((err) => console.warn("push registration reconcile failed", err));
  // One record of this launch's timings, sent a moment after its veil lifts.
  const build = typeof __POLYTH_WEB_BUILD_ID__ === "string" ? __POLYTH_WEB_BUILD_ID__ : "";
  reportLaunchTimelineOnce((record) => api.reportLaunchTimeline(record), {
    native: isNativeMobile(),
    build,
    extra: pageLifeInfo(),
  });
  installResumeTimeline(build);
  // Project presentation records are server-backed, while the existing local
  // records remain the synchronous/offline rendering path.
  initProjectPresentationSync(store.subscribeStore, () => store.workspaceProjectId(store.getState()));
  if (!runtimeCatalogInvalidationSubscribed) {
    runtimeCatalogInvalidationSubscribed = true;
    subscribeRuntimeCatalogInvalidations(() => {
      runtimeCatalogGeneration++;
      runtimeCatalogHydratedProjectId = null;
      modelsFetchInFlight?.controller.abort();
      modelsFetchInFlight = undefined;
      agentsFetchInFlight = undefined;
      if (!store.getState().activeProjectId) return;
      hydrateRuntimeCatalog();
    });
  }
  // Boot: project, model, and agent hydration launch
  // independently and publish as soon as each settles. Awaiting a combined
  // Promise.all/allSettled before publishing any result is forbidden — a slow
  // or failed catalog request can never delay, erase, or roll back projects.
  const initialHydration = refreshProjects("initial");
  // The active Space keys per-Space client records (the phone composer's
  // buttons, harness visibility, checkout choices). Only Space chrome asked
  // for it before, so a phone launched straight into a chat never learned it.
  void loadSpaces();
  // The navigator the last launch showed paints while that list is out; the
  // first screen is restored from it, and the answer then validates it.
  // A remembered list that could not restore the selection (it lacked the
  // saved project) leaves the first screen to the server's answer.
  firstScreen = paintNavigatorSnapshot()
    .then(async (painted) => {
      if (painted) await restoreSelectionAfterReady();
      if (!bootRestored) await initialHydration;
    })
    .catch(() => initialHydration);
  holdWarmsForLaunch(firstScreen);
  watchNavigatorSnapshot(() => branchLabelOwner);
  const desktop = desktopBridge();
  if (desktop) {
    runtimeCatalogPolicy = "pending";
    void desktop.getSettings()
      .then((settings) => {
        runtimeCatalogPolicy = settings.lowResourceMode ? "interaction" : "project";
        if (settings.lowResourceMode) {
          deferRuntimeCatalogUntilInteraction();
        } else if (store.getState().activeProjectId) {
          hydrateRuntimeCatalog();
        }
      })
      .catch(() => {
        runtimeCatalogPolicy = "project";
        if (store.getState().activeProjectId) hydrateRuntimeCatalog();
      });
  } else {
    // Browser boot waits for the restored project identity so the persisted
    // aggregate catalog is Space-safe and can be reused without an HTTP probe.
    runtimeCatalogPolicy = "project";
    if (store.getState().activeProjectId) hydrateRuntimeCatalog();
  }
  startSync();
  // Opening another Space's project moves this running app into that Space
  // instead of reloading it (spaces.ts `switchSpace`).
  installInPlaceSpaceSwitch(enterSpaceInPlace);
  // Shared client preferences: pull the server copy, then mirror local edits
  // and apply changes made on other devices.
  initSettingsSync();
  initSettingsAutosave(subscribeSpaces);
  // Browser/native local notifications are the fallback path when remote Web
  // Push is unavailable. Hidden pages defer to a confirmed Web Push delivery
  // to avoid duplicate OS notifications.
  installNotify();
  // Notification clicks from the service worker land here when a tab
  // already exists (postMessage instead of a second window).
  installPushDeepLinks((sessionId) => openNotifiedSession(sessionId, openSession), {
    action: (notificationId, actionId) => { void performNoticeAction(notificationId, actionId).catch(() => undefined); },
    openTarget: (projectId) => { clearTheWay(); store.activateProject(projectId); },
  });
  installNoticeActions({
    post: (notificationId, actionId) => sessionFetch(
      `/api/notifications/${encodeURIComponent(notificationId)}/actions/${encodeURIComponent(actionId)}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    ),
    toast: (message) => { showToast({ kind: "info", title: message }); },
    openSession: (sessionId) => openNoticeSession(sessionId, openSession),
    openProject: (projectId) => { clearTheWay(); store.activateProject(projectId); },
    record: async (notificationId) => notificationCentre.getState().items.find((item) => item.id === notificationId)
      ?? await sessionFetch<NotificationRecord>(`/api/notifications/${encodeURIComponent(notificationId)}`).catch(() => undefined),
    deliverIntent: deliverPackageIntent,
  });
  // A notification button or project tap that started Polyth: `?notice=&noticeAction=` / `?project=`.
  const noticeBoot = noticeBootParams(location.search);
  if (noticeBoot.notice || noticeBoot.projectId) {
    history.replaceState(history.state, "", `${location.pathname}${noticeBoot.cleaned}${location.hash}`);
    if (noticeBoot.notice) void performNoticeAction(noticeBoot.notice.notificationId, noticeBoot.notice.actionId).catch(() => undefined);
    else if (noticeBoot.projectId) store.activateProject(noticeBoot.projectId);
  }
  if (sync) subscribeSyncScope(sync);
  store.subscribeStore(() => {
    const s = store.getState();
    if (s.activeProjectId !== lastProject) {
      lastProject = s.activeProjectId;
      if (s.activeProjectId) {
        if (runtimeCatalogPolicy === "project") hydrateRuntimeCatalog();
        void refreshSessions(s.activeProjectId);
        fetchBranch(s.activeProjectId, store.workspaceSessionId(s));
      } else {
        branchFetchedFor = null;
        store.setGitBranch("");
      }
    } else if (
      s.activeProjectId
      && branchFetchedFor !== branchKey(s.activeProjectId, branchScope(store.workspaceSessionId(s)))
    ) {
      // Worktree scope changed (or an earlier fetch failed) — refetch once per
      // (project, worktree) pair. Switches between
      // sessions of the same checkout reuse the label without a request.
      fetchBranch(s.activeProjectId, store.workspaceSessionId(s));
    }
  });
  return initialHydration;
}

// ---- project registry hydration -------------------------------------------

type ProjectRefreshReason = "initial" | "manual" | "reconcile" | "reconnect";

let bootRestored = false;
let reconcileRetryTimer: ReturnType<typeof setTimeout> | undefined;
let projectRecoveryTimer: ReturnType<typeof setTimeout> | undefined;
let projectRecoveryAttempt = 0;
const PROJECT_RECOVERY_DELAYS_MS = [250, 750, 2_000, 5_000] as const;

function projectRecoveryHint(): string | null {
  const snapshot = store.getState();
  const contextual = store.workspaceProjectId(snapshot);
  if (contextual) return contextual;
  const routed = parseAppUrl(location.pathname, location.search).projectId;
  if (routed) return routed;
  try { return localStorage.getItem("polyth.activeProjectId") || null; }
  catch { return null; }
}

function scheduleProjectRecovery(): boolean {
  if (projectRecoveryTimer !== undefined) return true;
  const delay = PROJECT_RECOVERY_DELAYS_MS[projectRecoveryAttempt];
  if (delay === undefined) return false;
  projectRecoveryAttempt += 1;
  projectRecoveryTimer = setTimeout(() => {
    projectRecoveryTimer = undefined;
    void refreshProjects("reconnect");
  }, delay);
  return true;
}

function clearProjectRecovery(): void {
  projectRecoveryAttempt = 0;
  if (projectRecoveryTimer !== undefined) {
    clearTimeout(projectRecoveryTimer);
    projectRecoveryTimer = undefined;
  }
}

/** Generation-safe project refresh: increment the request id and capture the
 *  mutationVersion (store ticket), publish only when the response is still
 *  current, and reconcile once when a mutation superseded the captured data.
 *  Initial failure publishes `failed`; a refresh failure keeps the ready
 *  snapshot and exposes a retryable, non-blocking refresh error. */
export async function refreshProjects(reason: ProjectRefreshReason = "manual"): Promise<void> {
  const ticket = store.beginProjectListRequest();
  try {
    let projects = await api.listProjects();
    // A selected/deep-linked project and an empty project list contradict each
    // other during server/Space startup reconciliation. Do not publish the
    // transient empty snapshot as canonical truth: it would turn every
    // project-scoped pane into "No project selected" and boot URL sync would
    // erase the only route evidence. Retry with a short bounded backoff.
    if (projects.length === 0 && projectRecoveryHint() !== null && scheduleProjectRecovery()) return;
    // A truly empty registry starts in the person's own project instead of a
    // folder picker. The registry stays "loading" meanwhile, so the picker
    // never flashes; a refusal publishes the empty list and the picker opens.
    if (projects.length === 0) projects = await startPersonalProject();
    if (projects.length > 0) clearProjectRecovery();
    const outcome = store.publishProjectList(ticket, projects);
    if (outcome === "superseded-by-mutation") {
      void refreshProjects("reconcile");
      return;
    }
    if (outcome !== "published") return;
    markProjectListAnswered();
    await restoreSelectionAfterReady();
  } catch (err) {
    console.error("project list failed", err);
    const hadSnapshot = store.getState().projectRegistry.status === "ready";
    store.failProjectList(ticket, friendlyError(tr("common.error"), err));
    if (hadSnapshot) {
      // Non-blocking refresh warning; known data stays usable.
      store.setUiError(friendlyError(tr("common.error"), err));
      if (reason === "reconcile" && reconcileRetryTimer === undefined) {
        reconcileRetryTimer = setTimeout(() => {
          reconcileRetryTimer = undefined;
          void refreshProjects("reconcile");
        }, 4_000);
      }
    }
  }
}

/** Bumped by every in-place Space switch: a read the previous Space started
 *  (a chat list, the pinned chats) must not land its rows in the next one. */
let spaceEpoch = 0;

/** Told to listeners with module state of their own when the app moved into
 *  another Space in place; `detail.spaceId` is the Space now open. */
export const SPACE_CHANGED_EVENT = "polyth:space-changed";

/**
 * Move the running app into another Space (spaces.ts `switchSpace`, after the
 * server made it the active one). Like opening a project of the same Space:
 * the shell and the navigator stay mounted, the next Space's projects (the
 * navigator read them already) take the registry's place in the same publish
 * that tells the navigator which Space is open, the left Space's projects stay
 * on screen as its group, and the destination opens. Everything the previous
 * Space held in memory goes (store.enterSpace), the live socket is dialed again
 * (the server binds a socket to the Space active when it opened), and the
 * server's own project list then confirms what was shown.
 */
export async function enterSpaceInPlace(change: SpaceSwitch): Promise<void> {
  const link = change.destination ? new URL(change.destination, location.origin) : null;
  const target = link ? parseAppUrl(link.pathname, link.search) : null;
  const projectId = target?.projectId ?? null;
  const sessionId = target?.sessionId ?? null;
  const known = spaceZoneProjects(change.to);
  // A project click opens its latest chat when a chat was open, as within a
  // Space (Sidebar `enterProject`); that list is read now, beside the projects.
  const wasInChat = store.getState().activeSessionId !== null;
  const latestWanted = change.landing === "open" && sessionId === null && projectId !== null && wasInChat
    && !projectHomeNavigator(known?.find((project) => project.id === projectId));
  // The server is in the new Space already: plain reads answer from it, and
  // what the launch read ahead belongs to the one being left.
  dropEarlyReads();
  const [projects, latestPage] = await Promise.all([
    known && known.length > 0 ? Promise.resolve(known) : api.listProjects().catch(() => known ?? []),
    latestWanted ? api.listSessionSummaries({ projectId: projectId!, limit: 50 }).catch(() => null) : Promise.resolve(null),
  ]);

  // One synchronous step, so no frame shows a mixed navigator.
  spaceEpoch += 1;
  openSessionGeneration += 1;
  sessionListReads.clear();
  pinnedSessionsRead = null;
  hydratedSessions.clear();
  sync?.restart();
  const leaving = store.getState();
  if (change.from && leaving.projectRegistry.status === "ready") {
    handOverSpaceZone(change.from, leaving.projectRegistry.projects);
    const leftRows = leaving.sessions.filter((row) => row.status !== "archived");
    // Its group goes on showing these chats under its open projects, and
    // coming back paints them at once.
    handOverSpaceRows(change.from, leftRows, knownArchivedProjects(leaving.projectRegistry.projects.map((project) => project.id)));
    // Its group goes on ranking its projects by the chats the open list did.
    setSpaceActivity(change.from, withSpaceActivity(leftRows, spaceActivity(change.from)));
  }
  change.commit();
  store.enterSpace(change.to, projects, projectId);
  paintRememberedRows(takeSpaceRows(change.to).rows);
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(SPACE_CHANGED_EVENT, { detail: { spaceId: change.to } }));
  void refreshSpaceZones(true);
  // The inbox is the Space's too (the socket's catch-up would only add to it).
  void notificationCentre.reload();

  // A destination the remembered list did not hold waits for the server's.
  const confirmed = refreshProjects("manual");
  if (projectId && store.getState().activeProjectId !== projectId) {
    await confirmed;
    if (store.getState().projectRegistry.projects.some((project) => project.id === projectId)) store.activateProject(projectId);
  }
  const landed = store.getState().activeProjectId;
  if (sessionId) {
    await openSession(sessionId).catch(() => store.setUiError(tr("init.sessionLinkCouldNotOpen")));
    return;
  }
  if (!landed) return;
  // A project that is an entry into its own page opens on that page, and New
  // chat in it is that page's composer, as within a Space.
  if (landed === projectId && openProjectHome(
    store.getState().projectRegistry.projects.find((project) => project.id === landed),
    change.landing === "new-chat" ? PROJECT_HOME_COMPOSE : null,
  )) return;
  if (latestPage && landed === projectId) {
    store.upsertSessions(latestPage.sessions);
    const latest = latestProjectSession(latestPage.sessions, store.getState().projectRegistry.projects, landed);
    if (latest) {
      await openSession(latest.id).catch(() => store.startFreshSession(landed));
      return;
    }
  }
  store.startFreshSession(landed);
}

/** The first-run personal project, at most one attempt per document. */
async function startPersonalProject(): Promise<Project[]> {
  if (!claimPersonalProjectAttempt()) return [];
  try {
    return [await api.ensurePersonalProject(tr("personalproject.name"))];
  } catch (err) {
    console.warn("personal project unavailable; offering the folder picker", err);
    return [];
  }
}

let bootRestoreInFlight: Promise<void> | null = null;

/** URL/session restoration begins once projects are ready — never delayed by
 *  model/agent catalogs. Selection order: valid session deep link, valid
 *  project deep link, valid saved id, then the first server project. An
 *  invalid link reports a recoverable error and falls through; it never
 *  manufactures an empty first run. */
async function restoreSelectionAfterReady(): Promise<void> {
  // A remembered snapshot can start the boot restore before the server's list
  // lands; that list then waits for it and only validates what it chose.
  if (bootRestoreInFlight) await bootRestoreInFlight;
  if (bootRestored) {
    revalidateSelection();
    return;
  }
  if (store.getState().projectRegistry.status !== "ready") return;
  const run = restoreBootSelection();
  bootRestoreInFlight = run;
  try { await run; } finally { if (bootRestoreInFlight === run) bootRestoreInFlight = null; }
}

async function restoreBootSelection(): Promise<void> {
  const registry = store.getState().projectRegistry;
  if (registry.status !== "ready") return;
  const projects = registry.projects;

  const fromUrl = parseAppUrl(location.pathname, location.search);
  const localSavedProjectId = (() => {
    try { return localStorage.getItem("polyth.activeProjectId") || null; }
    catch { return null; }
  })();

  // Read ahead of the boot (readLaunchRecords), so a ready project registry
  // does not stand project-less here for it.
  launchNavigation ??= store.hydrateClientNavigation();
  const restoredNavigation = await launchNavigation;
  const expectedProjectId = fromUrl.projectId
    ?? restoredNavigation?.projectId
    ?? localSavedProjectId;
  if (projects.length === 0 && expectedProjectId && scheduleProjectRecovery()) return;
  // A remembered list without the remembered selection cannot restore it; the
  // server's list, a round trip away, runs the boot restore instead.
  if (registry.provisional && expectedProjectId && !projects.some((p) => p.id === expectedProjectId)) return;
  bootRestored = true;

  const initial = resolveActiveProjectId(projects, {
    urlProjectId: fromUrl.projectId ?? null,
    savedProjectId: restoredNavigation?.projectId ?? null,
    localSavedProjectId,
  });
  if (initial && initial !== store.getState().activeProjectId) store.activateProject(initial);
  // The chat of a tapped phone notification, when its inbox row answered in
  // time, is the one to land on: restoring the remembered chat first showed
  // that one and then opened the tapped one over it. A chat that cannot be
  // opened falls back to the remembered one below.
  const tappedSessionId = fromUrl.sessionId ? undefined : await takeNativePushBootTarget();
  const tappedOpened = tappedSessionId !== undefined
    && await openSession(tappedSessionId, { showChat: false }).then(() => true, () => false);
  if (tappedOpened) {
    // Landed on the tapped chat; its owning project came with it.
  } else if (fromUrl.sessionId) {
    // A valid session deep link resolves its owning project and wins.
    // Boot restoration must not close the restored workspace pane.
    try {
      await openSession(fromUrl.sessionId, { showChat: false });
    } catch (err) {
      console.warn("session from URL not found, falling back", err);
      store.setUiError(tr("init.sessionLinkCouldNotOpen"));
    }
  } else if (initial) {
    const project = projects.find((candidate) => candidate.id === initial);
    const savedSession = restoredNavigation?.projectId === initial
      && restoredNavigation.spaceId === (project?.spaceId ?? "default")
      ? restoredNavigation.sessionId
      : undefined;
    if (savedSession) {
      // Activating the project may have the workbench lane open the chat it
      // remembers, most often this one: one open is enough.
      await (openUnderWay(savedSession) ?? openSession(savedSession, { showChat: false })).catch(() => {});
    } else {
      const restored = await store.hydrateNewSessionDraft(initial);
      if (restored) store.startNewSession(initial, restored);
    }
  }
  store.reconcileWorkspaceProjectFromSession();
  startUrlSync();
}

/** Later refresh: keep the current active project when it still exists,
 *  otherwise resolve a replacement (or none when the registry emptied). */
function revalidateSelection(): void {
  const registry = store.getState().projectRegistry;
  if (registry.status !== "ready") return;
  const projects = registry.projects;
  const snapshot = store.getState();
  const active = store.workspaceProjectId(snapshot);
  if (active && !projects.some((p) => p.id === active)) {
    store.activateProject(projects[0]?.id ?? null);
  } else if (!snapshot.activeProjectId) {
    store.reconcileWorkspaceProjectFromSession();
    if (!store.getState().activeProjectId && projects.length > 0) {
      store.activateProject(projects[0]!.id);
    }
  }
}

// An empty model catalog blocks the composer ("No models available" +
// disabled send), and a backend that is still starting — or restarting under
// the page — legitimately answers empty/with an error for a while. Latching
// that first answer bricked session creation until a manual reload (QA P0).
// Retry with capped backoff until a non-empty catalog lands; a WS (re)connect
// also re-checks immediately, so recovery follows the backend, not a timer.
const MODEL_RETRY_BASE_MS = 250;
const MODEL_RETRY_MAX_MS = 5_000;
// Inspect + serve listen + health + /provider can exceed 8s on a cold
// 100MB+ OpenCode binary. Aborting earlier turns a still-spawning runtime
// into "No models available" even though the backend is coming up.
const MODEL_REQUEST_TIMEOUT_MS = 45_000;
let modelRetryTimer: ReturnType<typeof setTimeout> | undefined;
let modelRetryDelay = MODEL_RETRY_BASE_MS;
let modelRetryRequested = false;

function scheduleModelRetry(): void {
  if (modelRetryTimer !== undefined) return;
  modelRetryTimer = setTimeout(() => {
    modelRetryTimer = undefined;
    void refreshModels();
    void refreshAgents();
  }, modelRetryDelay);
  modelRetryDelay = Math.min(modelRetryDelay * 2, MODEL_RETRY_MAX_MS);
}

/** Backend churn healed: an empty published catalog re-checks right away. */
export function recheckRuntimeCatalog(): void {
  const projectId = store.getState().activeProjectId;
  if (!projectId || runtimeCatalogHydratedProjectId !== projectId) return;
  if (store.getState().models.length > 0) return;
  if (modelRetryTimer !== undefined) {
    clearTimeout(modelRetryTimer);
    modelRetryTimer = undefined;
  }
  modelRetryDelay = MODEL_RETRY_BASE_MS;
  // A runtime that died during startup can leave its HTTP request pending. Do
  // not make recovery wait for the browser's much longer fetch timeout.
  if (modelsFetchInFlight?.projectId === projectId) {
    modelRetryRequested = true;
    modelsFetchInFlight.controller.abort();
    return;
  }
  void refreshModels(projectId);
  void refreshAgents(projectId);
}

let modelsFetchInFlight: { projectId: string; controller: AbortController } | undefined;

async function refreshModels(projectId = store.getState().activeProjectId ?? undefined): Promise<void> {
  if (!projectId) return;
  if (modelsFetchInFlight?.projectId === projectId) return;
  // A project switch fences the old aggregate request instead of letting it
  // block the new project's first paint or publish into the wrong store.
  modelsFetchInFlight?.controller.abort();
  const request = { projectId, controller: new AbortController() };
  modelsFetchInFlight = request;
  const requestGeneration = runtimeCatalogGeneration;
  const timeout = setTimeout(() => request.controller.abort(), MODEL_REQUEST_TIMEOUT_MS);
  try {
    const models = await api.listModels(request.controller.signal);
    if (requestGeneration !== runtimeCatalogGeneration
      || store.getState().activeProjectId !== projectId) return;
    store.setModels(models);
    if (models.length > 0) {
      rememberPersistedRuntimeModels(projectId, models);
      if (modelRetryTimer !== undefined) clearTimeout(modelRetryTimer);
      modelRetryTimer = undefined;
      modelRetryDelay = MODEL_RETRY_BASE_MS;
      return;
    }
    void refreshRuntimeDiagnostics();
    scheduleModelRetry();
  } catch (err) {
    // Project onboarding continues; the composer catalog owns its own state.
    if (!request.controller.signal.aborted) console.error("list models failed", err);
    if (modelsFetchInFlight === request && store.getState().activeProjectId === projectId) {
      void refreshRuntimeDiagnostics();
      if (!modelRetryRequested) scheduleModelRetry();
    }
  } finally {
    clearTimeout(timeout);
    if (modelsFetchInFlight === request) {
      modelsFetchInFlight = undefined;
      if (modelRetryRequested) {
        modelRetryRequested = false;
        void refreshModels();
        void refreshAgents();
      }
    }
  }
}

/** An empty catalog has many causes; the server knows which one. Asked only on
 *  an empty answer so a healthy boot never pays for it, and never allowed to
 *  fail the retry loop — a missing reason just leaves the generic guidance. */
async function refreshRuntimeDiagnostics(): Promise<void> {
  try {
    const { runtimes } = await api.runtimeDiagnostics();
    // A late answer must not contradict a catalog that already arrived.
    if (store.getState().models.length > 0) return;
    store.setRuntimeUnavailable(runtimes[0] ?? null);
  } catch {
    // Older/remote servers may not expose the route; stay on the generic note.
  }
}

let agentsFetchInFlight: { projectId: string } | undefined;

async function refreshAgents(projectId = store.getState().activeProjectId ?? undefined): Promise<void> {
  if (!projectId || agentsFetchInFlight?.projectId === projectId) return;
  const request = { projectId };
  agentsFetchInFlight = request;
  const requestGeneration = runtimeCatalogGeneration;
  try {
    const agents = await api.listAgents();
    if (requestGeneration !== runtimeCatalogGeneration
      || store.getState().activeProjectId !== projectId) return;
    store.setAgents(agents);
    rememberPersistedRuntimeAgents(projectId, agents);
  } catch (err) {
    if (store.getState().activeProjectId === projectId) console.error("list agents failed", err);
  } finally {
    if (agentsFetchInFlight === request) agentsFetchInFlight = undefined;
  }
}

/** How long the socket outlives a hidden page. A phone's WebView is frozen
 *  soon after it leaves the screen, so only a quick app switch is bridged
 *  there; a desktop tab keeps receiving the whole time. */
function backgroundGraceMs(): number {
  const phoneLike = isNativeMobile()
    || (typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches);
  return phoneLike ? 30_000 : 15 * 60_000;
}

/** What the page's one socket runs with. */
export function syncClientOptions(): SyncClientOptions {
  return {
    manualAcknowledgement: true,
    syncReceipts: true,
    refreshSessionIds: () => sessionIdsToRefresh(store.getState().sessions),
    // main.tsx may already have dialed /ws while the app graph evaluated.
    webSocket: (url) => adoptPreconnectedSync(url) ?? new WebSocket(url),
    backgroundGraceMs: backgroundGraceMs(),
    resumeProbeMs: 2_000,
    connectTimeoutMs: 8_000,
    settledRetryDelayMs: 0,
    ...dialRetryDelays(onServerHostSurface() || isPolythLinkLoopbackOrigin(location.origin)),
  };
}

function startSync(): void {
  sync = new SyncClient(syncClientOptions());
  sync.setRetryHints({
    online: typeof navigator === "undefined" || navigator.onLine !== false,
    foreground: typeof document === "undefined" || document.visibilityState !== "hidden",
  });
  sync.onStatus(publishSyncStatus);
  sync.onFreshness(publishSyncFreshness);
  setSyncDiagnosticsSource(() => sync?.diagnostics() ?? null);
  // Which of the person's devices is in use: only that one is alerted.
  const presenceSync = sync;
  installDevicePresence({
    sendPresence: (report) => presenceSync.sendPresence(report),
    onOpen: (cb) => presenceSync.onOpen(cb),
    onEvent: (cb) => presenceSync.onEvent(cb),
  }, signalledKinds);
  window.addEventListener("online", () => sync?.setRetryHints({ online: true }));
  window.addEventListener("offline", () => sync?.setRetryHints({ online: false }));
  document.addEventListener("visibilitychange", () => {
    setSyncForeground(document.visibilityState !== "hidden");
    // What arrived in the open chat while the page was hidden is read now.
    if (document.visibilityState !== "hidden") markActiveSessionRead();
  });
  window.addEventListener("polyth:refresh-projects", () => {
    void refreshProjects("manual");
  });
  // Canonical ingestion is deliberately slower than paint. The first streamed
  // chunk after a quiet spell lands immediately; sustained text/reasoning is
  // folded into one store publication per 100ms. Control/tool/terminal events
  // are barriers and flush immediately, so responsiveness is unchanged.
  const ingestion = createEventIngestionBatcher((events, liveKeys) => {
    store.applyEvents(events, { notifyEventKeys: liveKeys });
    sync?.acknowledge(events);
  });
  sync.onEvent((msg) => {
    if (msg.type === "event") {
      ingestion.pushLive(msg.event);
      if (signalsStaleModelCatalog(msg.event)) refreshStaleModelCatalog();
    } else if (msg.type === "events") {
      if (msg.live === true) {
        for (const event of msg.events) ingestion.pushLive(event);
        if (msg.events.some(signalsStaleModelCatalog)) refreshStaleModelCatalog();
      } else {
        // Gap-fill is already batched by the server. Apply it as replay history
        // after any pending live stream so canonical order stays visible while
        // package presentation observers remain quiet.
        ingestion.pushReplay(msg.events);
      }
    } else if (msg.type === "projection") {
      handleProjectionBatch([msg.session]);
      // The user just watched a turn end in the active session — the tail is
      // read. (Streaming "working" broadcasts are skipped; leaving mid-stream
      // leaves the cursor behind, which is exactly the unread-bold state.)
      if (
        msg.session.status !== "working"
        && msg.session.id === store.getState().activeSessionId
      ) markActiveSessionRead();
    } else if (msg.type === "projections") {
      handleProjectionBatch(msg.sessions);
    } else if (msg.type === "notification/added") {
      // NTF-01: global inbox rows bypass the session event batch entirely —
      // they are derived state, never part of any session's log or reducer.
      notificationCentre.append(msg.notification);
      // A person's message or mention: a banner, an OS alert or — when the
      // person is reading that chat — nothing at all.
      alertPersonMessage(msg.notification);
    } else if (msg.type === "worktrees/changed") {
      // One repository's worktree topology moved. Bump only that project so
      // the surfaces listing its worktrees re-read; every other project's
      // list is untouched.
      store.bumpWorktreeTopology(msg.projectId);
    } else if (msg.type === "session/removed") {
      handleSessionRemoved(msg.sessionId);
    } else if (msg.type === "package/changed") {
      reconcilePackage(msg.package);
    } else if (msg.type === "client-settings/changed") {
      // A settings change from another device — apply it live (theme, density,
      // interface scale, …). Echoes of this device's own change are dropped by
      // revision inside settingsSync.
      applyRemoteClientSettings(msg.settings);
    } else if (msg.type === "project-presentation/changed") {
      applyRemoteProjectPresentation(msg.projectId, msg.settings);
    } else if (msg.type === "error") {
      // Protocol/record failures are authoritative server messages. Surface
      // them instead of translating the following close into a generic retry.
      store.setUiError(msg.message);
    }
  });
  // Gap-fill on every successful (re)connect; merge-by-id makes the race with
  // the initial bootstrap fetch safe. No polling.
  let openedBefore = false;
  sync.onOpen(() => {
    // The first socket of a document that main.tsx dialed early was already
    // receiving broadcasts when boot read settings, presentation and the inbox:
    // nothing those reads returned can have been missed, so asking again would
    // only queue duplicates ahead of the screen's own reads.
    const coveredByBoot = !openedBefore && bootReadsAt !== null && adoptedSocketOpenBefore(bootReadsAt);
    openedBefore = true;
    // Priority: the screen first. The socket is already replaying the open
    // session; background reads join once it is current (bounded wait).
    afterSessionCatchUp(() => {
      if (!coveredByBoot) void notificationCentre.catchUp();
      // A request that overlapped server drain is not an authoritative empty
      // profile list. Rehydrate the account cache when transport is healthy.
      void refreshProfiles().catch(() => undefined);
      // A reconnect after backend churn is the moment an empty model catalog
      // becomes fetchable again — heal it now instead of waiting out a backoff.
      recheckRuntimeCatalog();
      retryUnavailableRuntimeCatalogs();
    });
    // Re-pull shared settings: a broadcast may have been missed while the
    // socket was down. Immediate — it can change how the screen looks.
    // Settings changes that waited out the outage go now, not at the next
    // backoff tick.
    retryClientSettingsNow();
    retryWaitingSettingsDocuments();
    if (!coveredByBoot) {
      initSettingsSync();
      initProjectPresentationSync(store.subscribeStore, () => store.workspaceProjectId(store.getState()));
    }
    store.reconcileWorkspaceProjectFromSession();
    const snapshot = store.getState();
    if (shouldRefreshProjectsOnSyncOpen(
      snapshot.projectRegistry,
      store.workspaceProjectId(snapshot),
      projectRecoveryHint(),
    )) {
      void refreshProjects("reconnect");
    }
    const activeSessionId = snapshot.activeSessionId;
    if (activeSessionId) void reconcileClientMutation(activeSessionId);
    // Views whose read failed while the link was down (a phone back from the
    // background) load again now rather than keeping "Load failed".
    window.dispatchEvent(new Event(CONNECTION_RESTORED_EVENT));
  });
  void initPluginBridge(sync).then(() => {
    // One-shot: the link captured at boot, read once even if sync restarts.
    const bootSearch = bootSettingsSearch ?? location.search;
    bootSettingsSearch = "";
    const page = settingsPageFromSearch(bootSearch);
    if (!page) return;
    // Install links from the package catalog: land on one package's row, or
    // open Add package with the source prefilled. Neither installs anything.
    const packagesLink = packagesLinkFromSearch(bootSearch);
    if (packagesLink?.installSource) requestPackageInstall(packagesLink.installSource);
    if (packagesLink?.packageId) store.openSettingsPage("packages", { itemId: packagesLink.packageId });
    else store.openSettingsPage(page);
    const url = new URL(location.href);
    url.searchParams.delete("settings");
    for (const param of PACKAGES_LINK_PARAMS) url.searchParams.delete(param);
    const search = url.searchParams.toString();
    history.replaceState(history.state, "", `${url.pathname}${search ? `?${search}` : ""}${url.hash}`);
  }).catch((error) => {
    console.error("plugin bridge initialization failed", error);
  });
  // Until the store restores its selection (a projects round trip away), ask
  // for the navigator of the project this page will most likely open: its rows
  // then arrive with the socket rather than after the list reads. The server
  // scopes the rows to this person; a stale hint just returns none.
  const boot = store.getState();
  const projectHint = boot.activeProjectId ?? projectRecoveryHint();
  if (!boot.activeSessionId && projectHint) sync.setSubscription(undefined, 0, projectHint);
  sync.connect(syncSocketUrl());
  void notificationCentre.bootstrap();
}

// ---- session / project actions --------------------------------------------

// ---- paginated hydration (P0 perf) ------------------------------------------
// A first open fetches only the NEWEST window and renders immediately; older
// history backfills in the background (and further on scroll-up), so a
// 300k-event session paints as fast as a fresh one. `deriveMessages`/rewind
// stay correct: active rewind markers are recent by construction (they sit at
// the log tail), and the auto-backfill below extends the window past the
// rewind TARGET so undone-range marking is complete.
// Streamed answers and thoughts arrive as many chunk events: the newest 40 of
// a real chat were mostly one answer's chunks, so the first paint showed one
// or two rows at the top of the screen and the whole view then jumped when
// the backfill landed. 400 events (~30-50 KB compressed) fill a phone screen
// several times over; the backfill then lands above without moving anything.
const INITIAL_EVENT_WINDOW = 400;
const BACKFILL_CHUNK = 2000;
/** Background backfill stops here; scroll-up keeps loading beyond on demand. */
const AUTO_BACKFILL_TARGET = 4000;
/** Open-critical reads fail instead of waiting forever on a stalled connection
 *  (a mobile network handoff); the open then reports an error to retry. */
const SESSION_READ_TIMEOUT_MS = 15_000;
const boundedRead = (): RequestInit => ({ signal: deadlineSignal(SESSION_READ_TIMEOUT_MS) });
const backfillInFlight = new Map<string, Promise<boolean>>();
const tailRequests = new Map<string, { passive: boolean; promise: Promise<SessionEvent[]> }>();
const prefetchedSessions = new Set<string>();

/** The two reads an open starts with, asked for before the launch can open
 *  the chat: a tapped notification names its chat while the navigator, the
 *  projects and the device's records are still loading. The open takes them
 *  instead of asking again. Nothing here touches the store, so a chat that is
 *  never opened leaves no trace. */
type PreloadedOpen = { session?: Promise<SessionProjection>; tail?: Promise<SessionEvent[]> };
const preloadedOpens = new Map<string, PreloadedOpen>();
/** An unclaimed preload is dropped after this; a later open reads afresh
 *  rather than start from a window that old. */
const PRELOADED_OPEN_TTL_MS = 20_000;

export function preloadSessionOpen(sessionId: string): void {
  if (preloadedOpens.has(sessionId) || tailRequests.has(sessionId)
    || (hydratedSessions.has(sessionId) && store.getState().events[sessionId] !== undefined)) return;
  const entry: PreloadedOpen = {
    session: api.getSession(sessionId, boundedRead()),
    tail: api.getEvents(sessionId, 0, { limit: INITIAL_EVENT_WINDOW, prefetch: true }, boundedRead()),
  };
  // A failed preload is the open's to report, when its own read fails too.
  entry.session?.catch(() => undefined);
  entry.tail?.catch(() => undefined);
  preloadedOpens.set(sessionId, entry);
  setTimeout(() => {
    if (preloadedOpens.get(sessionId) === entry) preloadedOpens.delete(sessionId);
  }, PRELOADED_OPEN_TTL_MS);
}

function takePreloadedOpen<K extends keyof PreloadedOpen>(sessionId: string, part: K): PreloadedOpen[K] {
  const entry = preloadedOpens.get(sessionId);
  if (!entry) return undefined;
  const taken = entry[part];
  delete entry[part];
  if (!entry.session && !entry.tail) preloadedOpens.delete(sessionId);
  return taken;
}

/** While the launch restores its first chat, warming other rows waits. The
 *  phone's page has six connections to its server and the launch's own reads
 *  queue for them; four warmed tails ahead of the chat's reads cost it a round
 *  trip each. Held warms run a moment after the first screen is restored:
 *  right at it, four windows were applied to the store while the launch veil
 *  was lifting, and the lift stuttered. */
let launchOpenSettled = true;
const warmsHeldForLaunch = new Set<string>();
const LAUNCH_WARM_AFTER_FIRST_SCREEN_MS = 2_000;
const LAUNCH_WARM_HOLD_CAP_MS = 8_000;

function holdWarmsForLaunch(firstScreenRestored: Promise<unknown>): void {
  launchOpenSettled = false;
  const settle = (): void => {
    if (launchOpenSettled) return;
    launchOpenSettled = true;
    const held = [...warmsHeldForLaunch];
    warmsHeldForLaunch.clear();
    for (const sessionId of held) prefetchSessionTail(sessionId);
  };
  const soon = (): void => { setTimeout(settle, LAUNCH_WARM_AFTER_FIRST_SCREEN_MS); };
  void firstScreenRestored.then(soon, soon);
  setTimeout(settle, LAUNCH_WARM_HOLD_CAP_MS);
}

/** `bounded` gives every page the same deadline as the cold tail read, so a
 *  stalled connection fails the poll instead of pinning its `tailRequests` slot. */
async function applyForwardReplay(sessionId: string, afterSeq: number, isCurrent: () => boolean, bounded = false): Promise<void> {
  let cursor = afterSeq;
  let highWater: number | undefined;
  while (isCurrent()) {
    const page = await api.getReplayPage(sessionId, cursor, highWater, bounded ? deadlineSignal(SESSION_READ_TIMEOUT_MS) : undefined);
    if (!isCurrent()) return;
    if (highWater !== undefined && page.highWater !== highWater) throw new Error("Replay boundary changed");
    highWater = page.highWater;
    for (const event of page.events) {
      if (event.sessionId !== sessionId || event.seq !== cursor + 1) throw new Error("Replay sequence gap");
      cursor = event.seq;
    }
    if (page.cursor !== cursor || (!page.complete && page.events.length === 0)) throw new Error("Replay made no progress");
    store.applyEvents(page.events, { notifySessionEvents: false });
    if (page.complete) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

const sessionRuntimeWarm = createSessionRuntimeWarm({
  activate: (sessionId, intent) => api.activateSession(sessionId, intent),
  activeSessionId: () => store.getState().activeSessionId,
  visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
  onOpenError: (_sessionId, error) => store.setUiError(friendlyError("Open session", error)),
});

/** The person opened this session. Its native runtime starts only for pending
 *  work; a quiet chat is warmed after a short dwell or on typing. */
export function activateRuntime(sessionId: string): void {
  sessionRuntimeWarm.opened(sessionId);
}

/** The person is writing in this session's composer: warm its runtime now. */
export function warmSessionRuntime(sessionId: string): void {
  sessionRuntimeWarm.typing(sessionId);
}

function requestSessionTail(
  sessionId: string,
  passive: boolean,
  afterSeq = 0,
): Promise<SessionEvent[]> {
  const existing = tailRequests.get(sessionId);
  if (existing) return existing.promise;
  markSessionPerformance("request_started", sessionId);
  // A cold request asks for the newest bounded window. Once a tail is cached,
  // a poll reads the complete suffix so it cannot create a sequence gap when
  // a busy background session emits more than one window between polls.
  const scope = scopedDraftCacheKey(sessionId);
  const readNewestWindow = (): Promise<SessionEvent[]> => {
    const fresh = () => api.getEvents(sessionId, 0, { limit: INITIAL_EVENT_WINDOW, prefetch: passive }, boundedRead());
    // A window asked for before the launch could open this chat. It was a
    // passive read, so only a passive one may stand in for it.
    return (passive ? takePreloadedOpen(sessionId, "tail") : undefined)?.catch(fresh) ?? fresh();
  };
  const request = (afterSeq === 0
    ? readNewestWindow()
    : applyForwardReplay(sessionId, afterSeq, () => scopedDraftCacheKey(sessionId) === scope, true).then(() => [] as SessionEvent[]))
    .then((events) => {
      if (scopedDraftCacheKey(sessionId) !== scope) return [];
      markSessionPerformance("response_received", sessionId);
      const active = store.getState().activeSessionId;
      if (active) store.touchSessionCache(active);
      store.touchSessionCache(sessionId);
      store.applyEvents(events, { notifySessionEvents: false });
      store.ensureEventCache(sessionId);
      rememberSessionHint(hydratedSessions, sessionId);
      markSessionPerformance("messages_ingested", sessionId);
      return events;
    })
    .finally(() => {
      if (tailRequests.get(sessionId)?.promise === request) tailRequests.delete(sessionId);
    });
  tailRequests.set(sessionId, { passive, promise: request });
  return request;
}

/** Sessions already warmed this page lifetime. The event LRU holds only 12
 *  sessions, so a list warming more rows evicts its own earlier warms; warming
 *  those again on the next render re-requested them forever (the phone island
 *  saturated its link and pegged the server). An open fetches what it needs. */
const warmedTails = new Set<string>();

/** Pointer intent warms only the canonical SQLite tail, at most once per
 *  session. It never activates, routes, reports an error, or touches the
 *  runtime/import path. */
export function prefetchSessionTail(sessionId: string): void {
  const s = store.getState();
  if (warmedTails.has(sessionId) || (hydratedSessions.has(sessionId) && s.events[sessionId] !== undefined)) return;
  if (!launchOpenSettled) {
    // As at the in-flight cap below: past the first four the row stays unwarmed.
    if (warmsHeldForLaunch.size < 4) warmsHeldForLaunch.add(sessionId);
    return;
  }
  // At the in-flight cap the row stays unwarmed, so a later intent can warm it.
  if (tailRequests.size >= 4 && !tailRequests.has(sessionId)) return;
  rememberSessionHint(warmedTails, sessionId);
  rememberSessionHint(prefetchedSessions, sessionId);
  void requestSessionTail(sessionId, true).catch(() => {
    // A failed warm is not retried (see warmedTails); only the hint is dropped.
    prefetchedSessions.delete(sessionId);
  });
}

/** Revalidate an already-prefetched background tail without activating it.
 *  The mobile session overview uses this only for active placeholder-titled
 *  rows, whose first durable user message can arrive after the initial empty
 *  prefetch. Applying that suffix lets the normal store title projection
 *  update the row without making a navigation read interactive. */
export async function pollSessionTail(sessionId: string): Promise<void> {
  rememberSessionHint(prefetchedSessions, sessionId);
  try {
    await requestSessionTail(sessionId, true, store.lastSeq(sessionId));
  } catch (error) {
    prefetchedSessions.delete(sessionId);
    throw error;
  }
}

/** Keep a background chat on screen current without activating it: the split
 *  view's companion pane. A first read takes the newest window; later reads
 *  take the complete suffix after the cached tail. The socket follows only
 *  the active chat, so the pane calls this as its projection moves. Rejects
 *  with the request's error (a 404 means the chat is gone). */
export async function refreshBackgroundSession(sessionId: string): Promise<void> {
  const cached = store.getState().events[sessionId] !== undefined && hydratedSessions.has(sessionId);
  rememberSessionHint(prefetchedSessions, sessionId);
  await requestSessionTail(sessionId, true, cached ? store.lastSeq(sessionId) : 0);
}

async function reconcileSession(sessionId: string, afterSeq: number, generation: number): Promise<void> {
  const cachedBase = store.getState().events[sessionId] ?? [];
  const projectionAtRequest = store.getState().sessions.find((session) => session.id === sessionId);
  markSessionPerformance("request_started", sessionId);
  const session = await api.getSession(sessionId);
  markSessionPerformance("response_received", sessionId);
  if (generation !== openSessionGeneration) return;
  const active = store.getState().activeSessionId;
  if (active) store.touchSessionCache(active);
  store.touchSessionCache(sessionId);
  const currentProjection = store.getState().sessions.find((candidate) => candidate.id === sessionId);
  if (currentProjection === undefined || currentProjection === projectionAtRequest) {
    store.upsertSession(session);
  }
  // The LRU may have evicted this session while REST was in flight. Restore
  // the immutable cached base before its paged suffix so no gap appears.
  store.applyEvents(cachedBase, { notifySessionEvents: false });
  // The selected socket owns replay. HTTP fills only while no socket owns it.
  if (sync?.getStatus() !== "connected") {
    await applyForwardReplay(sessionId, afterSeq, () => generation === openSessionGeneration && sync?.getStatus() !== "connected");
  }
  if (generation !== openSessionGeneration) return;
  store.ensureEventCache(sessionId);
  rememberSessionHint(hydratedSessions, sessionId);
  prefetchedSessions.delete(sessionId);
  markSessionPerformance("messages_ingested", sessionId);
}

/** Fetch one chunk of history older than the cached window. Returns true when
 *  events were added, false at log start. Concurrent readers share the fetch. */
export async function loadOlderEvents(sessionId: string, chunk = BACKFILL_CHUNK): Promise<boolean> {
  const scope = scopedDraftCacheKey(sessionId);
  const generation = openSessionGeneration;
  const flightKey = JSON.stringify([scope, generation]);
  const existing = backfillInFlight.get(flightKey);
  if (existing) return existing;
  const oldest = store.oldestSeq(sessionId);
  if (oldest <= 1) return false; // nothing cached yet, or already at seq 1
  const request = api.getEvents(sessionId, 0, { beforeSeq: oldest, limit: chunk }).then((older) => {
    if (scope !== scopedDraftCacheKey(sessionId) || generation !== openSessionGeneration) return false;
    if (older.length === 0) return false;
    store.applyEvents(older, { notifySessionEvents: false });
    return true;
  });
  backfillInFlight.set(flightKey, request);
  try { return await request; }
  finally { if (backfillInFlight.get(flightKey) === request) backfillInFlight.delete(flightKey); }
}

/** True while more history should stream in without user interaction. */
function wantsAutoBackfill(sessionId: string): boolean {
  if (store.hasFullHistory(sessionId)) return false;
  const events = store.getState().events[sessionId];
  if (!events || events.length === 0) return false;
  if (events.length < AUTO_BACKFILL_TARGET) return true;
  // Rewind correctness: the undone range spans [atSeq, marker]; when the
  // marker is loaded but its target is older than the window, keep going.
  const model = store.reduceSessionModel(sessionId, events);
  return model.rewind !== null && model.rewind.atSeq < events[0]!.seq;
}

function scheduleAutoBackfill(sessionId: string, generation: number): void {
  const step = async (): Promise<void> => {
    if (generation !== openSessionGeneration) return; // another open took over
    if (store.getState().activeSessionId !== sessionId) return;
    if (!wantsAutoBackfill(sessionId)) return;
    const added = await loadOlderEvents(sessionId).catch(() => false);
    if (!added) return;
    setTimeout(() => void step(), 50); // yield between chunks; UI stays fluid
  };
  setTimeout(() => void step(), 200); // let the fresh window paint first
}

// ---- unread tracking (navigator bold) ------------------------------------
// The server keeps a per-session read cursor; the client advances it only
// when the user is actually looking at the session: on open, and whenever a
// projection broadcast lands the ACTIVE session in a non-working state (the
// user watched the turn end). A session the user leaves mid-stream keeps its
// cursor behind the tail, so the completed session's last agent message
// stays unread (bold) in the navigator.
const lastMarkedSeq = new Map<string, number>();
function markActiveSessionRead(): void {
  // Only what is on screen is read: a hidden page leaves the chat unread (and
  // its mention badge lit) until the person comes back to it.
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  const sessionId = store.getState().activeSessionId;
  if (!sessionId) return;
  const seq = store.lastSeq(sessionId);
  if (seq <= 0) return;
  if (lastMarkedSeq.get(sessionId) === seq) return; // already marked at this seq
  lastMarkedSeq.set(sessionId, seq);
  if (lastMarkedSeq.size > 64) lastMarkedSeq.delete(lastMarkedSeq.keys().next().value!);
  void api.markSessionRead(sessionId, seq).catch(() => {});
}

// A delegated session is adopted asynchronously: the task snapshot can reach
// the browser a few milliseconds before its projection. Revalidate the
// project list once instead of sending the user to a dead deep link.
async function loadSessionForOpen(sessionId: string): Promise<SessionProjection> {
  const matches = (session: SessionProjection): boolean =>
    session.id === sessionId || session.backendSessionId === sessionId;
  const cached = store.getState().sessions.find(matches);
  if (cached && !cached.summary) return cached;
  const preloaded = takePreloadedOpen(sessionId, "session");
  if (preloaded) {
    try {
      return await preloaded;
    } catch {
      // The reads below report it.
    }
  }
  try {
    return await api.getSession(sessionId, boundedRead());
  } catch (firstError) {
    const projectId = store.getState().activeProjectId;
    if (projectId) {
      store.upsertSessions(await api.listSessions(projectId, boundedRead()));
      const refreshed = store.getState().sessions.find(matches);
      if (refreshed) return refreshed;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
    try {
      return await api.getSession(sessionId, boundedRead());
    } catch {
      if (projectId) {
        store.upsertSessions(await api.listSessions(projectId, boundedRead()));
        const refreshed = store.getState().sessions.find(matches);
        if (refreshed) return refreshed;
      }
      throw firstError;
    }
  }
}

/** Lands on a chat the way opening it does, without opening it again when it
 *  is the one already loaded and selected. A notification tapped for the chat
 *  on screen must not reload it: the live subscription keeps its transcript
 *  current, and a second open re-read its draft, its record and its replay. */
export async function focusSession(sessionId: string): Promise<void> {
  const state = store.getState();
  const active = state.activeSessionId === null
    ? undefined
    : state.sessions.find((session) => session.id === state.activeSessionId);
  if (active && (active.id === sessionId || active.backendSessionId === sessionId)
    && state.openingSessionId === null && state.newSessionIntent === null
    && hydratedSessions.has(active.id) && state.events[active.id] !== undefined) {
    store.showSessionChat();
    markActiveSessionRead();
    return;
  }
  await openSession(sessionId);
}

interface OpenSessionOptions {
  /** User-driven switches (default) land in the session's chat view;
   *  non-pinned workspace windows close while pinned windows remain. Boot
   *  restoration passes false so the pinned companion stays visible. */
  showChat?: boolean;
  /** Where the chat's header leads Back to. `true`: to the place this was
   *  called from, for a link in a message or on a page. "keep": where it
   *  already does, for the browser's own Back, the other pane of a split and
   *  restoring a chat (the default with `showChat: false`). Otherwise
   *  nowhere: a chat chosen from a list was not left for another. */
  back?: boolean | "keep";
}

let latestOpen: { sessionId: string; generation: number; done: Promise<void> } | null = null;

/** The open of this chat that owns navigation now, if it is still running. */
function openUnderWay(sessionId: string): Promise<void> | null {
  return latestOpen?.sessionId === sessionId && latestOpen.generation === openSessionGeneration ? latestOpen.done : null;
}

export async function openSession(sessionId: string, opts: OpenSessionOptions = {}): Promise<void> {
  const generation = ++openSessionGeneration;
  const done = runOpenSession(sessionId, opts, generation);
  const open = latestOpen = { sessionId, generation, done };
  const settle = () => { if (latestOpen === open) latestOpen = null; };
  done.then(settle, settle);
  return done;
}

async function runOpenSession(sessionId: string, opts: OpenSessionOptions, generation: number): Promise<void> {
  const back = opts.back ?? (opts.showChat === false ? "keep" : false);
  const place = back === true ? placeNow() : null;
  const onScreen = store.getState().activePage === null ? store.getState().activeSessionId : null;
  const noteOrigin = (id: string): void => {
    // The chat on screen, asked for again, was not left.
    if (back !== "keep" && id !== onScreen) store.setSessionOrigin(id, place);
  };
  // A chat opened by the person replaces a page (an agent) at once, so the
  // loading row shows where the chat will be.
  if (opts.showChat !== false) store.closePage();
  const before = store.getState();
  const cachedSession = before.sessions.find((session) =>
    session.id === sessionId || session.backendSessionId === sessionId,
  );
  const cachedSessionId = cachedSession?.id ?? sessionId;
  noteOrigin(cachedSessionId);
  // The events entry can be LRU-evicted while the id stays in hydratedSessions;
  // an evicted session re-hydrates exactly like a first open.
  const cachedEvents = before.events[cachedSessionId];
  const useCachedView = hydratedSessions.has(cachedSessionId) && cachedSession !== undefined && cachedEvents !== undefined;
  const afterSeq = useCachedView ? store.lastSeq(cachedSessionId) : 0;

  // Revisited sessions render their canonical cached history immediately while
  // metadata and the append-only suffix revalidate. A first open remains in
  // the loading state so an incomplete WS fragment can never masquerade as the
  // full log.
  if (useCachedView) {
    // The composer needs its draft before it mounts. On the phone that read is
    // an HTTP request to the app's own loopback, and it waits for a socket like
    // any other, so it can take seconds on a busy page. The claim makes a slow
    // read show the loading layer: the previous chat must not stay on screen as
    // if the tap had done nothing. A fast read never reaches the layer's delay,
    // and a chat already on screen (a new one, opened as it is created) has
    // nothing to replace.
    const projectChanges = cachedSession.projectId !== before.activeProjectId;
    if (projectChanges || before.activeSessionId !== cachedSessionId) store.setOpeningSession(sessionId);
    // One publish for the cross-project switch: no transient
    // activeSessionId=null between the project and session activation.
    if (projectChanges) store.activateProjectSession(cachedSession.projectId, cachedSessionId);
    const hydrationClaim = store.getState();
    await hydrateComposerDraft(cachedSessionId);
    if (generation !== openSessionGeneration) return;
    const afterHydration = store.getState();
    if (afterHydration.activeProjectId !== hydrationClaim.activeProjectId
      || afterHydration.activeSessionId !== hydrationClaim.activeSessionId
      || afterHydration.newSessionIntent !== hydrationClaim.newSessionIntent
      || afterHydration.activePage !== hydrationClaim.activePage) {
      if (afterHydration.openingSessionId === sessionId) store.setOpeningSession(null);
      return;
    }
    void reconcileClientMutation(cachedSessionId, true);
    store.activateSession(cachedSessionId);
    activateRuntime(cachedSessionId);
    void loadRuntimeFeaturesForSession(cachedSessionId);
    if (opts.showChat !== false) store.showSessionChat();
    // Claim takeover: this open owns navigation now. A superseded first
    // open's loading claim must not survive it — a leaked claim renders every
    // hero-eligible surface (fresh spawn included) as an endless loading row.
    store.setOpeningSession(null);
  } else {
    store.setOpeningSession(sessionId);
  }
  // Navigation baseline, captured after the synchronous cached-path
  // transition: when the user moves elsewhere while this fetch is in flight
  // (new-chat intent, project switch, another session), the resolved open
  // still lands its data in the cache but never steals the surface back.
  // The intent compares by identity — an open STARTED from the new-chat
  // surface still activates; only an intent created during the flight blocks.
  const baseline = store.getState();
  const userNavigatedAway = (): boolean => {
    const now = store.getState();
    return now.newSessionIntent !== baseline.newSessionIntent
      || now.activeProjectId !== baseline.activeProjectId
      || now.activeSessionId !== baseline.activeSessionId
      || now.activePage !== baseline.activePage;
  };
  try {
    if (useCachedView) {
      await reconcileSession(cachedSessionId, afterSeq, generation);
      if (generation === openSessionGeneration) {
        maybeSeedFromReplay(cachedSessionId);
        scheduleAutoBackfill(cachedSessionId, generation);
        if (store.getState().activeSessionId === cachedSessionId) markActiveSessionRead();
      }
      return;
    }
    // Resolve metadata first: delegated snapshots may carry the backend id
    // briefly, and the canonical id is required for the event-tail request.
    // Keep the two reads parallel; an alias tail is retried against the
    // canonical id after metadata resolves. The first window is a passive read
    // (milliseconds): an interactive one waits while the server materializes
    // and reconciles the native runtime — seconds for an old session. That
    // revalidation runs after the transcript is on screen, below.
    const sessionPromise = cachedSession && !cachedSession.summary ? cachedSession : loadSessionForOpen(sessionId);
    const tailPromise = requestSessionTail(sessionId, true)
      .then(() => ({ ok: true as const }))
      .catch(() => ({ ok: false as const }));
    const [session, initialTail] = await Promise.all([sessionPromise, tailPromise]);
    const resolvedSessionId = session.id;
    if (resolvedSessionId !== cachedSessionId) noteOrigin(resolvedSessionId);
    if (resolvedSessionId !== sessionId || !initialTail.ok) {
      await requestSessionTail(resolvedSessionId, true);
    }
    if (generation !== openSessionGeneration) return;
    store.upsertSession(session);
    store.ensureEventCache(resolvedSessionId); // empty logs still count as cached
    rememberSessionHint(hydratedSessions, resolvedSessionId);
    maybeSeedFromReplay(resolvedSessionId);
    if (!userNavigatedAway()) {
      // One publish for the cross-project switch: no transient
      // activeSessionId=null between the project and session activation.
      if (session.projectId !== store.getState().activeProjectId) store.activateProjectSession(session.projectId, resolvedSessionId);
      const hydrationClaim = store.getState();
      await hydrateComposerDraft(resolvedSessionId);
      if (generation !== openSessionGeneration) return;
      const afterHydration = store.getState();
      if (afterHydration.activeProjectId !== hydrationClaim.activeProjectId
        || afterHydration.activeSessionId !== hydrationClaim.activeSessionId
        || afterHydration.newSessionIntent !== hydrationClaim.newSessionIntent
        || afterHydration.activePage !== hydrationClaim.activePage) return;
      void reconcileClientMutation(resolvedSessionId, true);
      store.activateSession(resolvedSessionId);
      activateRuntime(resolvedSessionId);
      void loadRuntimeFeaturesForSession(resolvedSessionId);
      if (opts.showChat !== false) store.showSessionChat();
      scheduleAutoBackfill(resolvedSessionId, generation);
      markActiveSessionRead();
      // Interactive revalidation (runtime materialization, queued-delivery
      // recovery, deferred history import) never holds the open; its suffix
      // lands through the normal event path when the server is done.
      void reconcileSession(resolvedSessionId, store.lastSeq(resolvedSessionId), generation).then(() => {
        // The suffix can carry events newer than the mark above — the user is
        // viewing, so those are read too.
        if (store.getState().activeSessionId === resolvedSessionId) markActiveSessionRead();
      }, (error: unknown) => console.warn("session revalidation failed", error));
    }
  } finally {
    // A newer concurrent open owns the claim and active-session transition.
    if (
      generation === openSessionGeneration
      && store.getState().openingSessionId === sessionId
    ) {
      store.setOpeningSession(null);
    }
  }
}

/** Replay-derived composer seeding: an active rewind marker
 *  or an unconsumed fork lineage marker seeds the draft at most once. Direct
 *  URL reload therefore restores the same editable draft; edited or cleared
 *  drafts are never overwritten (provenance in drafts.ts). */
function maybeSeedFromReplay(sessionId: string): void {
  const events = store.getState().events[sessionId] ?? [];
  if (events.length === 0) return;
  // Prime/reuse the shared incremental reducer cache. Timeline's first render
  // now receives this model instead of replaying a large history a second time.
  const model = store.reduceSessionModel(sessionId, events);
  if (model.rewind?.draft) {
    applyComposerSeed(sessionId, rewindSeedKey(model.rewind.markerSeq), model.rewind.draft);
  } else if (model.fork?.draft && !model.fork.seedConsumed) {
    applyComposerSeed(sessionId, forkSeedKey(model.fork.fromSessionId, model.fork.sourceAtSeq), model.fork.draft);
  }
}

const sessionListReads = new Map<string, Promise<void>>();

/** Show a project's rows: joins a read already on its way instead of sending
 *  the same pair again (boot opens the navigator while init lists the project).
 *  After a mutation, call refreshSessions — a read that started before the
 *  change could still return the old rows. */
export function ensureSessionsListed(projectId: string): Promise<void> {
  return sessionListReads.get(projectId) ?? refreshSessions(projectId);
}

export function refreshSessions(projectId: string): Promise<void> {
  const read = readSessionList(projectId);
  sessionListReads.set(projectId, read);
  void read.finally(() => {
    if (sessionListReads.get(projectId) === read) sessionListReads.delete(projectId);
  });
  return read;
}

async function readSessionList(projectId: string): Promise<void> {
  // Recent chats on the fresh-chat screen come from this page; a launch
  // waits for it instead of showing the list grow in — unless rows are on
  // screen already (the remembered navigator), which the answer then updates.
  const rowsShown = store.getState().sessions.some((session) => session.projectId === projectId);
  const releaseLaunch = rowsShown ? () => undefined : holdLaunchReveal("chats");
  const epoch = spaceEpoch;
  try {
    // Pinned chats are read on their own: the recency page holds only the
    // newest fifty, and an old pinned chat must not vanish from the list.
    const [page, pinned] = await Promise.all([
      api.listSessionSummaries({ projectId, limit: 50 }),
      api.listSessionSummaries({ projectId, pinned: true, limit: 100 }).catch((error: unknown) => {
        console.warn("list pinned sessions failed", error);
        return undefined;
      }),
    ]);
    // A list of the Space left meanwhile names nothing in this one.
    if (epoch !== spaceEpoch) return;
    // A partial page cannot delete known sessions, folders, or active details.
    const listed = pinned ? [...page.sessions, ...pinned.sessions] : page.sessions;
    store.upsertSessions(listed);
    // Remembered rows are the exception: this answer is what they stood for.
    if (pinned) retireProvisionalRows(projectId, new Set(listed.map((session) => session.id)));
  } catch (err) {
    console.error("list sessions failed", err);
  } finally {
    releaseLaunch();
  }
}

let pinnedSessionsRead: Promise<void> | null = null;

/** Every chat the reader pinned in this Space, whatever its project, for the
 *  navigator's Pinned group above the projects (`pinnedPlacement: "top"`). A
 *  project's own read covers only the projects whose list was opened. */
export function refreshPinnedSessions(): Promise<void> {
  const epoch = spaceEpoch;
  pinnedSessionsRead ??= api.listSessionSummaries({ pinned: true, archived: false, limit: 100 })
    .then((page) => { if (epoch === spaceEpoch) store.upsertSessions(page.sessions); })
    .catch((error: unknown) => { console.warn("list pinned sessions failed", error); })
    .finally(() => { pinnedSessionsRead = null; });
  return pinnedSessionsRead;
}

// Add/Create ordering: the POST response is authoritative for
// id, name, and canonical path. On success the store applies one atomic
// upsert-and-activate transition (mutationVersion increments, so any list
// captured before the mutation is discarded), then a non-blocking
// reconciliation list request starts. No session is created and no remote Git
// endpoint is contacted here; local branch enrichment follows activation.
export async function addProject(path: string, name?: string): Promise<Project> {
  const p = await api.addProject(path, name);
  store.applyProjectAdded(p);
  void refreshProjects("reconcile");
  return p;
}

export async function createProject(path: string, name?: string): Promise<Project> {
  const p = await api.createProject(path, name);
  store.applyProjectAdded(p);
  void refreshProjects("reconcile");
  return p;
}

/** A project in the Polyth folder: same atomic upsert-and-activate transition,
 *  with the folder chosen by the server. */
export async function createManagedProject(input: ManagedProjectInput): Promise<Project> {
  const p = await api.createManagedProject(input);
  store.applyProjectAdded(p);
  void refreshProjects("reconcile");
  return p;
}

/** Clone a repository, then activate the server-authoritative project record. */
export async function cloneProject(input: ProjectCloneInput): Promise<Project> {
  const p = await api.cloneProject(input);
  store.applyProjectAdded(p);
  void refreshProjects("reconcile");
  return p;
}

/** SSH-remote project: same atomic upsert-and-activate transition as
 *  addProject — the POST response is authoritative and already carries the
 *  remote binding validated on the server. */
export async function addSshProject(input: {
  connectionId: string;
  path: string;
  name?: string;
  createDirectory?: boolean;
}): Promise<Project> {
  const p = await api.sshCreateProject(input);
  store.applyProjectAdded(p);
  void refreshProjects("reconcile");
  return p;
}

/** Optimistic: the new name shows at once (the registry mutation version
 *  discards list responses captured before it); a rejection restores the old
 *  name unless something else renamed the project meanwhile. */
export async function renameProject(id: string, name: string): Promise<void> {
  const previous = store.getState().projectRegistry.projects.find((project) => project.id === id);
  if (previous) store.applyProjectUpsert({ ...previous, name });
  try {
    const updated = await api.patchProject(id, { name });
    store.applyProjectUpsert(updated);
  } catch (error) {
    const current = store.getState().projectRegistry.projects.find((project) => project.id === id);
    if (previous && current?.name === name) store.applyProjectUpsert({ ...current, name: previous.name });
    throw error;
  }
}

/** Persist presentation metadata in the project registry, rather than as a
 * browser-only sidebar preference. */
export async function updateProjectAppearance(
  id: string,
  patch: ProjectPatch,
): Promise<void> {
  const updated = await api.patchProject(id, patch);
  store.applyProjectUpsert(updated);
}

/** Optimistic project-defaults save: the control shows the new value at once
 *  (null clears a default, as on the server); one PATCH follows. A rejection
 *  restores the previous defaults unless another change replaced them, then
 *  rethrows for the caller's notice. */
export async function saveProjectDefaultsOptimistic(id: string, defaults: ProjectDefaults): Promise<void> {
  const find = () => store.getState().projectRegistry.projects.find((project) => project.id === id);
  const previous = find();
  let preview: ProjectDefaults | undefined;
  if (previous) {
    const merged: Record<string, unknown> = { ...previous.defaults };
    for (const [key, value] of Object.entries(defaults)) {
      if (value === null) delete merged[key];
      else if (value !== undefined) merged[key] = value;
    }
    preview = merged as ProjectDefaults;
    store.applyProjectUpsert({ ...previous, defaults: preview });
  }
  try {
    store.applyProjectUpsert(await api.patchProject(id, { defaults }));
  } catch (error) {
    const current = find();
    if (previous && current && current.defaults === preview) {
      const restored: Project = { ...current };
      if (previous.defaults === undefined) delete restored.defaults;
      else restored.defaults = previous.defaults;
      store.applyProjectUpsert(restored);
    }
    throw error;
  }
}

type ProjectAppearanceFields =Pick<Project, "name" | "color" | "icon" | "greeting" | "composition">;

/** Optimistic appearance save: the name, colour and greeting show at once;
 *  `prepare` may still resolve slow parts (the icon is fetched and inlined)
 *  before the one PATCH. A rejection restores every field that nothing else
 *  changed meanwhile, then rethrows for the caller's notice. */
export async function saveProjectAppearanceOptimistic(
  id: string,
  preview: Partial<ProjectAppearanceFields>,
  prepare: () => Promise<ProjectPatch>,
): Promise<void> {
  const find = () => store.getState().projectRegistry.projects.find((project) => project.id === id);
  const previous = find();
  if (previous) store.applyProjectUpsert({ ...previous, ...preview });
  try {
    const updated = await api.patchProject(id, await prepare());
    store.applyProjectUpsert(updated);
  } catch (error) {
    const current = find();
    if (previous && current) {
      const restored: Project = { ...current };
      for (const key of Object.keys(preview) as (keyof ProjectAppearanceFields)[]) {
        if (current[key] !== preview[key]) continue;
        if (previous[key] === undefined) delete restored[key];
        else (restored as unknown as Record<string, unknown>)[key] = previous[key];
      }
      store.applyProjectUpsert(restored);
    }
    throw error;
  }
}

/** Save a composer choice only for projects that opted into model memory. */
export async function rememberProjectModelSelection(id: string, model: ModelRef & { harnessId?: string }): Promise<void> {
  const project = store.getState().projectRegistry.projects.find((candidate) => candidate.id === id);
  if (!projectRemembersModelSelection(project?.defaults)) return;
  const updated = await api.patchProject(id, {
    defaults: { rememberModelSelection: true, model },
  });
  store.applyProjectUpsert(updated);
}

/** Optimistic: the project leaves the registry (and, when active, hands the
 *  workspace to its replacement) before the server answers. A rejection puts
 *  it back, reactivates it if the person is still on the replacement, and
 *  rethrows for the caller's notice; the reconcile list restores order. */
export async function removeProject(id: string): Promise<void> {
  const before = store.getState();
  const previous = before.projectRegistry.projects.find((project) => project.id === id);
  if (previous) store.applyProjectRemoved(id);
  const replacement = store.getState().activeProjectId;
  try {
    await api.deleteProject(id);
    if (!previous) store.applyProjectRemoved(id);
  } catch (error) {
    if (previous && !store.getState().projectRegistry.projects.some((project) => project.id === id)) {
      store.applyProjectUpsert(previous);
      if (before.activeProjectId === id && store.getState().activeProjectId === replacement) store.activateProject(id);
    }
    throw error;
  } finally {
    void refreshProjects("reconcile");
  }
}

interface CreateSessionOptions {
  repositoryIds?: readonly string[];
  harness?: HarnessSelection;
  title?: string;
  model?: ModelRef;
  agent?: string;
  /** Active chat lane. Omitted for an ordinary conversation. */
  purpose?: string;
  /** Session folder of the project the chat is filed in from the start. */
  folderId?: string;
  worktreePath?: string;
  /** What the chat does once it exists, sent with the create (one request). */
  start?: SessionStartRequest;
  /** The create's key, chosen by a caller that must be able to ask about this
   *  create after a reload (`holdNewSessionSend`). Default: a fresh one. */
  clientOperationId?: string;
  /** Start loading the chat without waiting for its initial replay. */
  precache?: boolean;
  /** Decided once the id is authoritative: open the new chat (default) or
   *  leave it running in the background because the user navigated away.
   *  Receives the new id before anything is focused. */
  activate?: (sessionId: string) => boolean;
  /** Nothing was chosen for this chat and the person has this usable default
   *  harness (Spaces §13): send no harness, model or agent and fill no
   *  project/session defaults, so the server pins the chat to it. */
  personDefaultHarnessId?: string;
  /** Who can open the chat from the moment it exists (Spaces §14.3). Applied
   *  before its first turn, so its agent knows others are here and never
   *  reaches the creator's personal notes. A chat with a `start` refuses it. */
  sharing?: SessionCreationSharing;
}

export interface IsolatedSessionOptions {
  repositoryIds?: readonly string[];
  harness?: HarnessSelection;
  title?: string;
  model?: ModelRef;
  agent?: string;
  /** Active chat lane. Omitted for an ordinary conversation. */
  purpose?: string;
  /** As for `createSession`; filed right after the create. */
  folderId?: string;
  targetBranch?: string;
  sourceSessionId?: string;
  /** As for `createSession`. */
  start?: SessionStartRequest;
  /** As for `createSession`. */
  clientOperationId?: string;
  precache?: boolean;
  activate?: (sessionId: string) => boolean;
  /** As for `createSession`. An isolated chat is created by the server's
   *  isolation service, which can't see a person default, so the harness is
   *  named instead (no model or agent: the harness's own default applies). */
  personDefaultHarnessId?: string;
  /** As for `createSession`. */
  sharing?: SessionCreationSharing;
}

/** A create that follows the person default carries no route of its own. */
function withoutRoute<T extends { harness?: unknown; model?: unknown; agent?: unknown }>(input: T): Omit<T, "harness" | "model" | "agent"> {
  const { harness: _harness, model: _model, agent: _agent, ...rest } = input;
  return rest;
}

function compatibleCreationDefaults(
  project: Project | undefined,
  options: Pick<CreateSessionOptions, "harness" | "model" | "agent">,
): { model?: ModelRef; agent?: string } {
  const defaults = getSessionDefaults();
  const defaultModel = resolveProjectModelDefault(project?.defaults, defaults.defaultModel);
  const defaultAgent = project?.defaults?.agent ?? defaults.defaultAgent;
  const state = store.getState();
  return creationModelAndAgent({
    ...(options.harness ? { harness: options.harness } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.agent ? { agent: options.agent } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(defaultAgent ? { defaultAgent } : {}),
    models: state.models,
    agents: state.agents,
  });
}

/** Create a session in a Polyth-managed isolated workspace and open it. */
export async function startIsolatedSession(
  projectId: string,
  opts: IsolatedSessionOptions = {},
): Promise<string> {
  return (await startIsolatedSessionWithStart(projectId, opts)).id;
}

/** `startIsolatedSession` that also answers whether the server took `start`. */
export async function startIsolatedSessionWithStart(
  projectId: string,
  opts: IsolatedSessionOptions = {},
): Promise<StartSessionResult> {
  const { precache = false, activate, personDefaultHarnessId, start, clientOperationId: createKey, ...requested } = opts;
  const input: typeof requested = personDefaultHarnessId
    ? { ...withoutRoute(requested), harness: { mode: "pinned", harnessId: personDefaultHarnessId } }
    : requested;
  const project = store.getState().projectRegistry.projects.find((candidate) => candidate.id === projectId);
  const { model, agent } = personDefaultHarnessId ? {} : compatibleCreationDefaults(project, opts);
  let result: StartSessionResult;
  try {
    const isolated = {
      projectId,
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(model ? { model } : {}),
      ...(agent ? { agent } : {}),
      ...(input.targetBranch ? { targetBranch: input.targetBranch } : {}),
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
      ...(input.repositoryIds ? { repositoryIds: input.repositoryIds } : {}),
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.sharing ? { sharing: input.sharing } : {}),
      ...(start ? { start } : {}),
    };
    // Keyed like createSession: a lost response resolves to the session (and
    // its managed worktree) the request made; a resend never allocates twice.
    result = await createSessionWithRecovery({
      create: (clientOperationId) => api.createIsolatedSession({ ...isolated, clientOperationId }),
      status: (clientOperationId) => api.sessionCreateOperation(clientOperationId),
      ...(start ? { resendWhenCreated: true } : {}),
      ...(createKey ? { newOperationId: () => createKey } : {}),
    });
  } catch (error) {
    cleanupFailedStartupSessionFromError(error);
    throw error;
  }
  const sessionId = result.id;
  await publishCreatedSession({
    id: sessionId,
    projectId,
    title: input.title ?? "",
    ...(input.harness ? { harness: input.harness } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.folderId ? { folderId: input.folderId } : {}),
  }, { precache, activate, starting: startTaken(result) });
  fileCreatedSession(sessionId, input.folderId);
  return result;
}

/** The server took the create's `start` and owns the first turn. An older
 *  server ignores `start` and answers the id alone. */
export function startTaken(result: StartSessionResult): boolean {
  return typeof result.queueId === "string" || typeof result.turnId === "string";
}

/** Instant spawn (UX): the id is authoritative and the session is seconds
 *  old, so publish an optimistic projection + empty canonical event window and
 *  open the chat NOW. openSession() then revalidates through its cached path in
 *  the background (metadata + any suffix), and refreshSessions reconciles the
 *  projection — zero blocking round trips after the POST. A user who navigated
 *  away meanwhile keeps their place; the session is listed, not focused. */
async function publishCreatedSession(
  seed: Omit<SessionProjection, "status" | "createdAt" | "updatedAt">,
  opts: { precache: boolean; activate: ((sessionId: string) => boolean) | undefined; starting?: boolean },
): Promise<void> {
  const now = Date.now();
  const { id: sessionId, projectId } = seed;
  // A started chat is reconciling until its runtime admits the first turn;
  // the server's projection then takes over.
  store.seedSessionCache({ ...seed, status: opts.starting ? "reconciling" : "idle", createdAt: now, updatedAt: now });
  rememberSessionHint(hydratedSessions, sessionId);
  if (opts.activate && !opts.activate(sessionId)) {
    void refreshSessions(projectId);
    return;
  }
  if (projectId !== store.getState().activeProjectId) store.activateProject(projectId);
  store.activateSession(sessionId);
  store.showSessionChat();
  const opening = openSession(sessionId);
  if (opts.precache) {
    void opening.catch((error) => {
      console.error("precache session failed", error);
      store.setUiError(friendlyError(tr("common.error"), error));
    });
  } else {
    await opening;
  }
  void refreshSessions(projectId);
}

/** Create a linked worktree on a fresh branch and return its path. Untitled
 *  sessions start with a unique codename; titled ones use the existing semantic
 *  template. `base` selects the starting ref, or the current HEAD when omitted. */
export async function createDefaultWorktree(
  projectId: string,
  title?: string,
  base?: string,
): Promise<string> {
  const [worktrees, branches] = await Promise.all([
    api.listWorktrees(projectId),
    api.gitBranches(projectId),
  ]);
  const taken = [
    ...worktrees.map((worktree) => worktree.branch).filter((branch): branch is string => !!branch),
    ...branches.branches.map((branch) => branch.name),
  ];
  const attempted: string[] = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const known = [...taken, ...attempted];
    const branch = title
      ? suggestWorktreeBranch(store.getState().settings.branchTemplate, title, known)
      : temporaryWorktreeBranch(known);
    attempted.push(branch);
    try {
      return (await api.createWorktree(
        projectId,
        branch,
        undefined,
        base || undefined,
        true,
      )).path;
    } catch (error) {
      // `newBranchOnly` makes Git the final collision authority. Another
      // device may win after our list call; choose a different codename.
      if (errorCodeOf(error) !== "conflict") throw error;
    }
  }
  throw Object.assign(new Error("could not allocate a unique worktree branch"), { code: "conflict" });
}

export async function createSession(projectId: string, opts: CreateSessionOptions = {}): Promise<string> {
  return (await createSessionWithStart(projectId, opts)).id;
}

/** `createSession` that also answers whether the server took `start`. */
export async function createSessionWithStart(projectId: string, opts: CreateSessionOptions = {}): Promise<StartSessionResult> {
  const { precache = false, activate, personDefaultHarnessId, start, clientOperationId: createKey, ...requested } = opts;
  const input: typeof requested = personDefaultHarnessId ? withoutRoute(requested) : requested;
  const project = store.getState().projectRegistry.projects.find((candidate) => candidate.id === projectId);
  const { model, agent } = personDefaultHarnessId ? {} : compatibleCreationDefaults(project, opts);
  if (
    !opts.worktreePath
    && project?.defaults?.worktreeBehavior === "fresh-worktree"
    && projectIsolationLevel(project.defaults) !== "off"
  ) {
    return startIsolatedSessionWithStart(projectId, {
      ...(opts.harness ? { harness: opts.harness } : {}),
      ...(opts.repositoryIds ? { repositoryIds: opts.repositoryIds } : {}),
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(opts.purpose ? { purpose: opts.purpose } : {}),
      ...(opts.folderId ? { folderId: opts.folderId } : {}),
      ...(personDefaultHarnessId ? { personDefaultHarnessId } : {}),
      ...(opts.sharing ? { sharing: opts.sharing } : {}),
      ...(start ? { start } : {}),
      precache,
      ...(activate ? { activate } : {}),
    });
  }
  const worktreePath = opts.worktreePath;
  let result: StartSessionResult;
  try {
    // Keyed: a lost response (phone on Polyth Link) resolves to the session the
    // request made instead of an "outcome unknown" or a duplicate on resend.
    result = await createSessionWithRecovery({
      create: (clientOperationId) => api.createSession({
        projectId,
        ...input,
        ...(model ? { model } : {}),
        ...(agent ? { agent } : {}),
        ...(worktreePath ? { worktreePath } : {}),
        ...(opts.sharing ? { sharing: opts.sharing } : {}),
        ...(start ? { start } : {}),
        clientOperationId,
      }),
      status: (clientOperationId) => api.sessionCreateOperation(clientOperationId),
      ...(start ? { resendWhenCreated: true } : {}),
      ...(createKey ? { newOperationId: () => createKey } : {}),
    });
  } catch (error) {
    cleanupFailedStartupSessionFromError(error);
    throw error;
  }
  const sessionId = result.id;
  await publishCreatedSession({
    id: sessionId,
    projectId,
    title: input.title ?? "",
    ...(input.harness ? { harness: input.harness } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(input.folderId ? { folderId: input.folderId } : {}),
    ...(worktreePath ? { worktreePath } : {}),
  }, { precache, activate, starting: startTaken(result) });
  return result;
}

/** The isolated and worktree creates take no folder: file the new chat right
 *  after. Best effort: a folder deleted meanwhile leaves the chat loose. */
function fileCreatedSession(sessionId: string, folderId: string | undefined): void {
  if (!folderId) return;
  void api.organizeSession(sessionId, { folderId }).catch(() => undefined);
}

/** Start a chat in a linked worktree the server allocates (`new-worktree` or
 *  `branch`): one keyed request instead of a client worktree step plus a
 *  create. Throws `{ status: 404 }` from a server without the route. */
export async function startWorktreeSession(
  projectId: string,
  target: StartWorktreeSessionInput["target"],
  opts: Omit<CreateSessionOptions, "worktreePath"> = {},
): Promise<StartSessionResult> {
  const { precache = false, activate, personDefaultHarnessId, start, clientOperationId: createKey, folderId, ...requested } = opts;
  const input: typeof requested = personDefaultHarnessId ? withoutRoute(requested) : requested;
  const project = store.getState().projectRegistry.projects.find((candidate) => candidate.id === projectId);
  const { model, agent } = personDefaultHarnessId ? {} : compatibleCreationDefaults(project, opts);
  let result: StartSessionResult;
  try {
    result = await createSessionWithRecovery({
      create: (clientOperationId) => api.startWorktreeSession({
        projectId,
        target,
        ...input,
        ...(model ? { model } : {}),
        ...(agent ? { agent } : {}),
        ...(start ? { start } : {}),
        clientOperationId,
      }),
      status: (clientOperationId) => api.sessionCreateOperation(clientOperationId),
      ...(start ? { resendWhenCreated: true } : {}),
      ...(createKey ? { newOperationId: () => createKey } : {}),
    });
  } catch (error) {
    cleanupFailedStartupSessionFromError(error);
    throw error;
  }
  await publishCreatedSession({
    id: result.id,
    projectId,
    title: input.title ?? "",
    ...(input.harness ? { harness: input.harness } : {}),
    ...(model ? { model } : {}),
    ...(agent ? { agent } : {}),
    ...(input.purpose ? { purpose: input.purpose } : {}),
    ...(folderId ? { folderId } : {}),
  }, { precache, activate, starting: startTaken(result) });
  fileCreatedSession(result.id, folderId);
  return result;
}

export async function forkSession(sessionId: string, atSeq?: number): Promise<void> {
  // The child id only exists once the server answers, so the chat area enters
  // its loading layer at once under a placeholder claim. A navigation made
  // while the fork is in flight wins: the child is created but not opened.
  const claim = `fork:${sessionId}:${atSeq ?? ""}`;
  const before = store.getState();
  store.setOpeningSession(claim);
  const releaseClaim = () => {
    if (store.getState().openingSessionId === claim) store.setOpeningSession(null);
  };
  let result: Awaited<ReturnType<typeof api.fork>>;
  try {
    result = await api.fork(sessionId, atSeq);
  } catch (error) {
    releaseClaim();
    throw error;
  }
  const now = store.getState();
  const navigatedAway = now.activeSessionId !== before.activeSessionId
    || now.activeProjectId !== before.activeProjectId
    || now.newSessionIntent !== before.newSessionIntent;
  // Per-message fork: persist the excluded prompt as the child's editable
  // draft BEFORE navigation, so the child composer mounts already seeded and
  // a reload replays the same state (marker-owned, applied at most once).
  if (result.draft) {
    applyComposerSeed(
      result.id,
      forkSeedKey(result.fromSessionId ?? sessionId, result.sourceAtSeq),
      result.draft,
    );
  }
  const proj = store.getState().sessions.find((s) => s.id === sessionId)?.projectId;
  if (navigatedAway || store.getState().openingSessionId !== claim) {
    releaseClaim();
    if (proj) void refreshSessions(proj);
    return;
  }
  try {
    await openSession(result.id);
  } finally {
    releaseClaim();
  }
  if (proj) void refreshSessions(proj);
}

/** Run one session lifecycle request behind an optimistic store change: the
 *  row reflects the action at once and is restored when the server rejects
 *  it. The request itself is sent exactly once and never replayed. */
export async function withOptimisticSessionChange<T>(
  sessionId: string,
  change: store.OptimisticSessionChange,
  request: () => Promise<T>,
): Promise<T> {
  const proj = store.getState().sessions.find((s) => s.id === sessionId)?.projectId;
  const optimistic = store.beginOptimisticSessionChange(sessionId, change);
  try {
    const result = await request();
    optimistic.settle();
    return result;
  } catch (error) {
    optimistic.rollback();
    throw error;
  } finally {
    if (proj) void refreshSessions(proj);
  }
}

export async function archiveSession(sessionId: string): Promise<void> {
  await withOptimisticSessionChange(sessionId, { kind: "patch", patch: { status: "archived" } }, () => api.archive(sessionId));
}

export async function restoreSession(sessionId: string): Promise<void> {
  await withOptimisticSessionChange(sessionId, { kind: "patch", patch: { status: "idle" } }, () => api.restore(sessionId));
}

/** Hard delete through the guarded server path. Callers confirm destructive
 *  intent for running/pending sessions BEFORE calling this.
 *
 *  A user delete is optimistic: the row disappears and an open chat closes
 *  before the request returns; a rejection restores the row (and the chat,
 *  when the person has not moved elsewhere meanwhile) and rethrows for the
 *  caller's error notice. A guarded background delete (`expectedLastEventSeq`
 *  / `expectedUpdatedAt`) may legitimately lose its precondition, so it keeps
 *  confirm-then-remove and never flickers a row the user is looking at. */
export async function deleteSession(sessionId: string, options?: SessionDeleteOptions): Promise<void> {
  const before = store.getState();
  const proj = before.sessions.find((s) => s.id === sessionId)?.projectId;
  const guarded = options?.expectedLastEventSeq !== undefined || options?.expectedUpdatedAt !== undefined;
  if (guarded) await api.deleteSession(sessionId, options);
  // Give a mounted uncontrolled Composer a synchronous local-only flush while
  // its session id is still active. React's outgoing layout effect runs after
  // activateSession(null), which is too late for recovery to read live input.
  store.flushComposerDraftBeforeSessionRemoval(sessionId);
  if (!guarded) {
    const wasActive = before.activeSessionId === sessionId;
    const optimistic = store.beginOptimisticSessionChange(sessionId, { kind: "hide" });
    if (wasActive) store.activateSession(null);
    try {
      await api.deleteSession(sessionId, options);
      optimistic.settle();
    } catch (error) {
      optimistic.rollback();
      const now = store.getState();
      if (wasActive && now.activeSessionId === null && now.newSessionIntent === null
        && now.activeProjectId === before.activeProjectId
        && now.sessions.some((s) => s.id === sessionId)) {
        store.activateSession(sessionId);
        // Revalidate history that inactive-cache bounding may have evicted.
        void openSession(sessionId).catch(() => {});
      }
      if (proj) void refreshSessions(proj);
      throw error;
    }
  }
  store.removeSession(sessionId);
  if (store.getState().activeSessionId === sessionId) store.activateSession(null);
  if (proj) void refreshSessions(proj);
}

interface SendOptions {
  /** Captured target; falls back to the active session when omitted. */
  targetSessionId?: string | null;
  delivery?: "normal" | "steer" | "queue" | "interrupt";
  /** Atomically reject open questions / deny open permissions before admission. */
  dismissPending?: boolean;
  /** Queue row this send promotes; the server removes it with the accepted send. */
  consumesQueueId?: string;
  /** Reusable execution configuration resolved server-side. A string
   *  selects a profile, `null` explicitly clears the session's stored one,
   *  omitted inherits it. */
  agentProfileId?: string | null;
  /** Retry/regeneration of an already-visible prompt: model-visible, chat-hidden. */
  hiddenUserMessage?: boolean;
  /** Composer pills; validated + persisted server-side before the model sees them. */
  attachments?: AttachmentRef[];
  /** Exact native command selected by the composer catalog. */
  command?: { id: string; args?: string };
  /** Captured reliability namespace for async create-then-send flows. */
  reliabilityScope?: PersistenceScope;
  /** Browser-staged harness route, committed only with this submission. */
  harness?: HarnessSelection;
  /** First send in a newly-created session: remove only after a confirmed
   * startup failure whose canonical history has no assistant output. */
  deleteIfFailedToStart?: boolean;
}

/** Returns true when the server accepted the message (callers that persist
 *  pending composer configuration consume it only on success). */
export async function sendMessage(text: string, model?: JsonObject, agent?: string, opts?: SendOptions): Promise<boolean> {
  const id = opts?.targetSessionId ?? store.getState().activeSessionId;
  if (!id) return false;
  const trackFailedStartup = opts?.deleteIfFailedToStart === true
    && store.getState().settings.autoDeleteFailedStartupSessions;
  if (trackFailedStartup) trackFailedStartupCandidate(id);
  const capturedScope = opts?.reliabilityScope;
  const failureScopeKey = scopedDraftCacheKey(id, capturedScope);
  // The server records an auto title with the first admitted user message.
  // Keeping this durable prevents later projection broadcasts, refreshes, and
  // reconnects from restoring the "New session" placeholder.
  const session = store.getState().sessions.find((s) => s.id === id);
  const autoTitle = store.getState().settings.autoTitleSessions
    && !!session
    && isPlaceholderTitle(session.title, session.id);
  try {
    const delivery = opts?.delivery;
    const body = {
      text, model, agent, ...(autoTitle ? { autoTitle: true } : {}),
      ...(opts?.hiddenUserMessage ? { hiddenUserMessage: true } : {}),
      ...(opts?.command ? { command: opts.command } : {}),
      ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}),
      ...(opts?.harness ? { harness: opts.harness } : {}),
      ...(opts?.dismissPending ? { dismissPending: true } : {}),
      ...(opts?.consumesQueueId ? { consumesQueueId: opts.consumesQueueId } : {}),
      // Explicit null must reach the wire (it clears the stored profile);
      // only an omitted field means "inherit".
      ...(opts?.agentProfileId !== undefined ? { agentProfileId: opts.agentProfileId } : {}),
    };
    if (!delivery || delivery === "normal" || delivery === "queue") {
      await submitDirectPrompt(id, {
        ...body,
        ...(delivery ? { delivery } : {}),
      }, capturedScope);
    } else {
      if (capturedScope && !persistenceScopeIsCurrent(capturedScope)) {
        throw Object.assign(new Error("session context changed before admission"), {
          code: "client-context-changed",
          status: 409,
        });
      }
      await api.sendMessage(id, { ...body, delivery });
    }
    clearSendFailure(id, failureScopeKey);
    return true;
  } catch (err) {
    console.error("send message failed", err);
    const failure = reportSendFailure(id, err, failureScopeKey);
    const errorCode = errorCodeOf(err);
    if (isStaleModelRefusal(errorCode)) refreshStaleModelCatalog();
    // An early cancel is the user's own Stop winning the preparation race. The
    // composer gets its text back below; an error banner would contradict that.
    if (errorCode !== "turn-cancelled" && failure?.kind !== "unknown") {
      store.setUiError(friendlyError(tr("common.error"), err));
    }
    const status = typeof (err as { status?: unknown })?.status === "number"
      ? (err as { status: number }).status
      : 0;
    // A retryable HTTP response can still accompany a durable turn/failed
    // event. Ask the canonical store to verify both facts instead of treating
    // the transport classification as the deletion decision.
    const shouldVerifyStartupFailure = trackFailedStartup
      && errorCode !== "outcome-unknown"
      && (failure === null || status >= 500);
    if (shouldVerifyStartupFailure) cleanupFailedStartupCandidate(id);
    else if (trackFailedStartup && (status !== 0 || errorCode === "outcome-unknown")) {
      clearFailedStartupCandidate(id);
    }
    return false;
  }
}

export async function abortSession(source = "composer"): Promise<void> {
  const id = store.getState().activeSessionId;
  if (!id) return;
  try {
    await api.abort(id, source);
  } catch (err) {
    console.error("abort failed", err);
    store.setUiError(friendlyError(tr("composer.stopTheCurrentResponse"), err));
  }
}

/** Rate-limit wait: stop the scheduled auto-resume; the turn stays failed. */
export async function cancelResume(sessionId: string): Promise<void> {
  try {
    await api.cancelResume(sessionId);
  } catch (err) {
    console.error("cancel resume failed", err);
    store.setUiError(friendlyError(tr("common.error"), err));
  }
}

/** Cancels what the chat waits for, so it no longer wakes the chat. False when
 *  the server kept it. */
export async function cancelWait(sessionId: string, waitId: string): Promise<boolean> {
  try {
    await api.cancelWait(sessionId, waitId);
    return true;
  } catch (err) {
    console.error("cancel wait failed", err);
    store.setUiError(friendlyError(tr("sessionwaits.cancelFailed"), err));
    return false;
  }
}

/** Rate-limit wait: compact the native context before the resend runs. */
export async function setResumeCompact(sessionId: string, compact: boolean): Promise<void> {
  try {
    await api.setResumeCompact(sessionId, compact);
  } catch (err) {
    console.error("set resume compaction failed", err);
    store.setUiError(friendlyError(tr("common.error"), err));
  }
}

/** Rate-limit wait: resend the last message now on an optional model/route. */
export async function resumeNow(sessionId: string, options?: ResumeTurnOptions): Promise<void> {
  try {
    await api.resumeNow(sessionId, options);
  } catch (err) {
    console.error("resume now failed", err);
    store.setUiError(friendlyError(tr("common.error"), err));
  }
}

/** Pause a chat's running turn; Continue (or Stop) ends the pause. Resolves
 *  false when it failed. */
export async function pauseSession(sessionId: string, source: string): Promise<boolean> {
  try {
    await api.pause(sessionId, source);
    return true;
  } catch (err) {
    console.error("pause failed", err);
    store.setUiError(friendlyError(tr("subagentdock.pause"), err));
    return false;
  }
}

/** Continue a paused chat on the same history. Resolves false when it failed. */
export async function continuePausedSession(sessionId: string, source: string): Promise<boolean> {
  try {
    await api.continuePaused(sessionId, source);
    return true;
  } catch (err) {
    console.error("continue failed", err);
    store.setUiError(friendlyError(tr("subagentdock.continue"), err));
    return false;
  }
}

/** Interactive replies MUST target the originating session — never live
 *  `activeSessionId`, which can change after the user opened the card. */
export function replyPermission(
  sessionId: string,
  requestId: string,
  reply: "once" | "always" | "reject",
  scope?: "session" | "project",
): void {
  if (reply === "reject") warningFeedback(); else successFeedback();
  void api.replyPermission(sessionId, requestId, reply, scope).catch((err) => console.error("permission reply failed", err));
}

export function answerQuestion(sessionId: string, requestId: string, answers: JsonObject): void {
  void api.answerQuestion(sessionId, requestId, answers).catch((err) => console.error("question reply failed", err));
}

export function rejectQuestion(sessionId: string, requestId: string): void {
  void api.rejectQuestion(sessionId, requestId).catch((err) => console.error("question reject failed", err));
}

export async function replySecret(
  sessionId: string,
  requestId: string,
  action: "save" | "dismiss",
  value?: string,
): Promise<void> {
  try {
    await api.replySecret(sessionId, requestId, action, value);
  } catch (err) {
    console.error("secret reply failed", err);
    store.setUiError(friendlyError(tr("common.error"), err));
    throw err;
  }
}

/** The Markdown of one session, with its history loaded first. A session whose
 *  earlier history cannot be loaded is marked partial, never silently cut. */
export async function buildSessionMarkdown(
  sessionId: string,
): Promise<{ title: string; markdown: string; complete: boolean }> {
  if (!store.getState().events[sessionId]?.length) await requestSessionTail(sessionId, true).catch(() => []);
  // One more chunk per round trip; the cap keeps a runaway log from looping.
  for (let round = 0; round < 500 && !store.hasFullHistory(sessionId); round += 1) {
    const added = await loadOlderEvents(sessionId).catch(() => false);
    if (!added) break;
  }
  const s = store.getState();
  const events = s.events[sessionId] ?? [];
  const complete = events.length === 0 || store.hasFullHistory(sessionId);
  const model = store.reduceSessionModel(sessionId, events);
  const stored = s.sessions.find((x) => x.id === sessionId)?.title ?? "";
  const firstUser = model.messages.find((m) => m.kind === "user");
  const title = displaySessionTitle(stored, sessionId, firstUser?.kind === "user" ? firstUser.text : undefined);
  const note = complete ? "" : `> ${tr("sidebar.sessionlist.exportPartial")}\n\n`;
  return { title, markdown: note + modelToMarkdown(model), complete };
}

/** Download a session (the open one by default) as a Markdown file. */
export async function exportSessionMarkdown(sessionId: string | null = store.getState().activeSessionId): Promise<void> {
  if (!sessionId) return;
  try {
    const { title, markdown, complete } = await buildSessionMarkdown(sessionId);
    const blob = new Blob([markdown], { type: "text/markdown" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${title}${complete ? "" : " (partial)"}.md`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (err) {
    store.setUiError(friendlyError(tr("common.error"), err));
  }
}
