// Polyth server boot. Composition root: kernel context + plugins + gateway.
//
// Feature packages are NOT imported here. Every workspace package that
// declares a polyth.serverEntry marker is discovered at boot, constructs its
// own services, and publishes them in the shared service registry
// (serverServiceKey). This file only composes infrastructure (session store,
// runtime pool, HTTP/WS gateway) plus the few genuinely cross-cutting seams
// (session service wiring and track workflow).
import { mayOpenWebSocket, refreshWebSocketPrincipal } from "./wsAccess.ts";
import { createHash } from "node:crypto";
import { createConnection, createServer as createNetServer } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createCapabilityContributionRegistry, createHarnessPool, createHarnessRegistry, packageCapabilityContributions, releaseProcessExecution, type RuntimeAcquisitionInfo } from "@polyth/harness-runtime";
import { createStandbyLedger, hostHasMemoryToSpare, hostHasProcessorToSpare } from "./standbyRuntimes.ts";
import { createSessionCreateAliases } from "./sessionCreateIdempotency.ts";
import { createContext, loadPlugin } from "@polyth/kernel";
import { findChromiumExecutable } from "@polyth/kernel/chromium-executable";
import { refreshWindowsPath, watchWindowsPath } from "@polyth/kernel/windows-path";
import {
  activePinnedMessages,
  compactionRecoveryText,
  createStore,
  deriveMessages,
  unrestoredCompactionSeq,
} from "@polyth/session";
import { SessionOutputCache } from "@polyth/session/output-cache";
import { VAULT_RUN_SERVICE, VAULT_RUN_TOOL_ID, vaultRunApprovalMetadata, type VaultRunService } from "@polyth/credential-vault";
import {
  accountLimitSeparated,
  CAP,
  HARNESS_PERSON_DEFAULTS_SERVICE,
  SERVER_CAPABILITY_IDS,
  type AgentRuntime,
  type Disposable,
  type HarnessConfigurationMetadata,
  type HarnessContext,
  type HarnessPersonDefaults,
  type HarnessProvider,
  type NotificationRecord,
  type PackageDescriptorDto,
  type RemoteHost,
  type RuntimeEndpoint,
  type RuntimeEvent,
  type RuntimeSessionBinding,
  type RuntimeSnapshot,
  type SessionEvent,
  type SessionProjection,
  type SessionService,
} from "@polyth/contracts";
import { projectRepositories } from "@polyth/contracts/workspace";
import {
  createConfigApplier,
  createOpenCodeRuntime,
  createRemoteOpenCodeRuntime,
  installRemoteOpenCode,
  inspectOpenCodeEngine,
  peekOpenCodeLaunchOverlay,
  probeRemoteOpenCode,
  resolveOpenCodeBinary,
  sweepOpenCodeRuntimes,
  type OpenCodeAdapterOptions,
} from "@polyth/backend-opencode";
import {
  bindPackageServices,
  createServerServiceRegistry,
  discoverServerPackages,
  packageDataRoot,
  SERVER_OPENCODE_RUNTIME_POLICY,
  PairedSocketRegistry,
  SERVER_APPLICATION_SURFACE,
  SERVER_NATIVE_WEB_VIEWS,
  type NativeWebViewHost,
  SERVER_SESSION_TITLE_GENERATOR,
  SERVER_SESSION_WATCHES,
  SERVER_TURN_NOTICES,
  SERVER_MODEL_FAVORITES,
  SERVER_RUNTIME_CATALOG,
  SERVER_TURN_COMPLETION_BUS,
  SERVER_TURN_STARTED_BUS,
  SERVER_TURN_STOPPED_BUS,
  SERVER_PERMISSION_WAITING_BUS,
  SERVER_TOOL_QUIET_BUS,
  SERVER_ACCOUNT_ACCESS,
  SERVER_ACCOUNT_REMOVAL_BUS,
  SERVER_JOINED_SPACES,
  SERVER_SETTINGS_TREE,
  UNATTENDED_SETTINGS_ASKS,
  isJoinedSpaceId,
  SERVER_PERSON_DATA_VOLUME,
  type WorkspaceCheckpointService,
  SERVER_PERSON_NAME,
  SERVER_PERSON_NOTICES,
  SERVER_VOICE_NOTICES,
  SERVER_CALENDAR_SOURCES,
  SERVER_SELF_UPDATE,
  SERVER_SESSION_WAITS,
  SERVER_SESSION_WAIT_OWNERS,
  SESSION_ATTENTION_SERVICE,
  SESSION_PURPOSES,
  SESSION_START_STEPS,
  SERVER_BEHAVIOR_SECTIONS,
  CONTEXT_SOURCES,
  SERVER_NATIVE_SKELETONS,
  TURN_CONTEXT,
  serverServiceKey,
  type HttpServerContext,
  type PluginRegistry,
  type ServerPackageFactory,
  type ServerPackageHost,
} from "@polyth/plugins";
import { createProjectService } from "./projects.ts";
import { createPeopleRoomFiles, PEOPLE_ROOM_FILES_SERVICE } from "./peopleRoomFiles.ts";
import { bindGitDiscoveryToDataDir } from "./gitDiscoveryBoundary.ts";
import { createPermissionWaitingBus } from "./permissionWaiting.ts";
import { sampleRuntimeActivity } from "./toolActivity.ts";
import { createToolQuietBus } from "./toolQuiet.ts";
import { defaultStallReport, watchEventLoopStalls, type EventLoopStall } from "./eventLoopStall.ts";
import {
  createSpaceGateway,
  spaceCookieHeader,
  parseSpaceCookie,
  type SpaceGateway,
} from "./spaces.ts";
import { spaceRoutes } from "./routes/spaces.ts";
import { AUDIT, createAuditSink, createSpaceStorage, spaceStorageDir } from "@polyth/tenancy";
import { projectRoutes } from "./routes/projects.ts";
import { createPackageRegistry } from "./packages.ts";
import { createPeopleStore, peopleRootDir } from "./people.ts";
import { harnessAccessOf } from "./accountPermissions.ts";
import {
  createSessionService,
  runWithSessionArchiveActor,
  type Broadcaster,
  type RuntimeEpochSessionService,
  type RuntimePool,
} from "./sessions.ts";
import { createSessionCleanup, type SessionIsolationCleanup } from "./sessionCleanup.ts";
import { resolveSessionRuntimeBinding } from "./sessionRuntime.ts";
import { sessionStatusAfterBoot, type BootTurnState } from "./resourceStartupReconciliation.ts";
import {
  PRISTINE_SESSION_FIRST_SWEEP_DELAY_MS,
  PRISTINE_SESSION_SWEEP_INTERVAL_MS,
  sweepPristineSessions,
} from "./sessionSweep.ts";
import { createRuntimeCatalog } from "./runtimeCatalog.ts";
import { createHttpHandler, createInternalControlServer, createPublicHttpServer, createTunnelIngress, type RouteHandler } from "./http.ts";
import { createProxyTrust } from "./trustedProxy.ts";
import { drainAndCloseServer, HTTP_DRAIN_MS } from "./httpDrain.ts";
import { createHttpAdmission } from "./httpAdmission.ts";
import { packageRoutes } from "./routes/packages.ts";
import { createPackageResidue, personPackageResidueRoots, type PackageResidueRoot } from "./packageResidue.ts";
import { adoptRenamedPackageData } from "./packageRename.ts";
import { contextRoutes } from "./routes/context.ts";
import { orgRoutes } from "./routes/org.ts";
import { sessionRetentionRoutes } from "./routes/sessionRetention.ts";
import { settingsRoutes } from "./routes/settings.ts";
import { settingsTreeRoute } from "./routes/settingsTree.ts";
import { createServerSettingsTree } from "./settingsTree/server.ts";
import { opencodePendingRoutes } from "./routes/opencodePending.ts";
import { browseRoutes } from "./routes/browse.ts";
import { iconifyRoutes } from "./routes/iconify.ts";
import { releasesRoutes } from "./routes/releases.ts";
import { authRequestLike, createAuthService, publicHttpIngress } from "./auth.ts";
import { createSessionEventWaiters, MAX_LONG_POLL_MS } from "./sessionEventWaiters.ts";
import { createServerApplicationSurface } from "./applicationSurface.ts";
import { authRoutes } from "./routes/auth.ts";
import { mcpCallbackRoutes } from "./routes/mcpCallback.ts";
import { watchClaimRoutes } from "./routes/watchClaim.ts";
import { createLimitAnnouncements, createPushNotifier, createPushService, plainTextExcerpt, type PushPayload } from "./push.ts";
import { pushRoutes } from "./routes/push.ts";
import {
  createNotificationStore, createRecipientDelivery, notificationRoomProjects, sessionNoticeOrigin, shownNotificationProjects,
  type RecipientDelivery,
} from "./notifications.ts";
import { createPersonNotices } from "./notificationsPersonNotices.ts";
import { createPackageNotify } from "./packageNotify.ts";
import { createTurnNotificationClaims, type AttentionRequest } from "./turnNotificationClaims.ts";
import { resolveSessionAccount } from "./sessionAccount.ts";
import { notificationRoutes } from "./routes/notifications.ts";
import { apnsFromDir, createNativePushService, nativePushRoutes, relaySender } from "./nativePush.ts";
import { createNotificationSounds, notificationSoundRoutes } from "./notificationSounds.ts";
import { createNoticeActionHandlers, createVoiceNotices } from "./voiceNotices.ts";
import { createCalendarSources } from "./calendarSources.ts";
import { workstationPushDisabled } from "./workstationPolicy.ts";
import { registerBundledPackages, registerDiscoveredPackages } from "./packageDiscovery.ts";
import { queueRoutes } from "./routes/queue.ts";
import { behaviorSectionTitle, createBehaviorSectionRegistry, createBehaviorService, type BehaviorSection } from "./behavior.ts";
import { BEHAVIOR_UPDATE_TOOL_ID, behaviorUpdateApprovalMetadata, createBehaviorAgentTools } from "./behaviorTools.ts";
import { confirmedWorktrees, createPeopleSeparation } from "./peopleSeparation.ts";
import { alwaysAsksPerson } from "./sessions/personApprovedTools.ts";
import { holdsOutgoing, withinMatter, type OutgoingEditor } from "./sessions/outgoingHold.ts";
import { createContextSourceStates } from "./contextSources.ts";
import { isDelegatedWorker } from "./delegatedWorker.ts";
import { createSessionStartStepRegistry } from "./sessionStartSteps.ts";
import { createTurnContextRegistry } from "./turnContext.ts";
import { createClientSettings, modelFavoriteKeys } from "./clientSettings.ts";
import { parseCompactionPreference } from "@polyth/contracts/compaction-policy";
import { resolveModelContextLimit } from "@polyth/contracts/model-context";
import { createFailedStartupCleanupPolicy, type SessionAccountDeps } from "./failedStartupCleanup.ts";
import { createExpiredSessionPolicy, sessionsKeptByPeople, startExpiredSessionCleanup } from "./expiredSessionCleanup.ts";
import { createMcpConfigService, mcpEntriesFromBackendConfig, PERSONAL_MCP_PACKAGE } from "./mcp.ts";
import { createMcpRelay, mcpRelayKey } from "./mcpRelay.ts";
import { createCapabilityProvisioningController, reconcilePinnedHarness } from "./capabilityProvisioning.ts";
import { guardedPermissions, spaceHasGuardedMember } from "./accountGuardrails.ts";
import { AGENT_TOOLS_PATH, POLYTH_SESSION_CONTROL_TOOL_ID, authorizePackageToolAfterPermissions, createAgentToolBridge, packageAnswersHarness, redactToolInput, summarizeToolInput } from "./agentTools.ts";
import { createSecureSafeService, secureSafeBehaviorSection } from "./secureSafe.ts";
import { createModelVisibilityService, parseVisibility } from "./modelVisibility.ts";
import { createVoiceSettings } from "./voice.ts";
import {
  buildNotePrompt,
  parseNoteReply,
} from "./assist.ts";
import { assistRoutes } from "./routes/assist.ts";
import { launchTimelineRoutes } from "./routes/launchTimelines.ts";
import { promptHistoryRoutes } from "./routes/promptHistory.ts";
import { sharingRoutes } from "./routes/sharing.ts";
import { createSessionSharingService, personDisplayName, personPromptName, privateSessionOwner, rowForReader, sessionAccess, sessionPrivacy } from "./sessionSharing.ts";
import { erasePrivateChats, privateDataBytes, privateDataRoutes } from "./routes/privateData.ts";
import { accountDeletionRoutes } from "./routes/accountDeletion.ts";
import { createAccountLifecycle } from "./accountLifecycle.ts";
import { createStartTimeline, createStopTimeline } from "./stageTimeline.ts";
import { limitsForUser, projectVisibleToUser, setPeopleRoomLookup, setPrivateRoomParentLookup } from "./accountLimits.ts";
import { setProjectPlacementRoot } from "./projectResourceAuthority.ts";
import { createPersonalMcpReprovisioner, type PersonalMcpReprovisioner } from "./personalMcpReprovision.ts";
import { assertRemoteOpenCodeUsable, type RemoteOpenCodeAccessDeps } from "./remoteOpenCodeAccess.ts";
import { canonicalSecurity, isSourceEntrypoint } from "./runtimeSecurity.ts";
import { serverVersion, updateCommand } from "./version.ts";
import {
  createSelfUpdateDrivers,
  createServerAutoUpdater,
  EXIT_FOR_UPDATE,
  restartingService,
  serverAutoUpdateRoutes,
  type ServerSelfUpdater,
} from "./serverAutoUpdate.ts";
import { snapshotBeforeMigrations } from "./preMigrationSnapshot.ts";
import { oneShot } from "./oneshot.ts";
import {
  createSmallModelService,
  smallModelExecutionRoute,
  compactionModelPreference,
  smallModelPreference,
  summarizeSessionFirst,
} from "./smallModel.ts";
import { createWsGateway, type WsGateway } from "./ws.ts";
import { createDevicePresence } from "./devicePresence.ts";
import { createRouteRegistry } from "./routeRegistry.ts";
import { createPackageLifecycle } from "./packageLifecycle.ts";
import {
  createDeferredConfigApplier,
  createOpenCodePendingService,
  inspectOpenCodeConfiguration,
  physicalRestartKeysFor,
  type PendingRestartPlan,
} from "./opencodePending.ts";
import { restartAssessmentSkips } from "./opencodeRestartSafety.ts";
import { agentSessionRoutes, type AgentGoalService } from "./routes/agentSessions.ts";
import { runtimeEpochRoutes } from "./routes/runtimeEpoch.ts";
import { runtimeDiagnosticsRoutes } from "./routes/runtimeDiagnostics.ts";
import { createRuntimeDiagnostics } from "./runtimeDiagnostics.ts";
import { createSessionWatchCoordinator } from "./sessionWatches.ts";
import { createSessionWaitOwners } from "./sessionWaitOwners.ts";
import { settleAllOrThrow } from "./settle.ts";
import {
  createRuntimeIdleController,
  idleRuntimeEvictable,
  type RuntimeIdleController,
} from "./runtimeIdle.ts";
import { createRuntimeWarmPolicy } from "./runtimeWarmPolicy.ts";
import { admissionBlockingOperations } from "./operationAdmission.ts";
import {
  createKeyedRuntimeOwner,
  createRuntimeAcquisitionTracker,
  type SharedRuntimeOccupancy,
} from "./runtimeOccupancy.ts";
import { createRuntimeStorageMaintenance } from "./runtimeStorageMaintenance.ts";

/** POLYTH_SMALL_MODEL="provider/model-id" — cheap model for auditors/commit messages. */
/** /proc/self/cgroup: which systemd unit runs this server, on Linux. */
const readProcCgroup = (): string => {
  try {
    return readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    return "";
  }
};

const smallModel = (): { providerID: string; modelID: string } | undefined => {
  const raw = process.env.POLYTH_SMALL_MODEL;
  if (!raw || !raw.includes("/")) return undefined;
  const i = raw.indexOf("/");
  return { providerID: raw.slice(0, i), modelID: raw.slice(i + 1) };
};

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface BootOptions {
  port?: number;
  dataDir?: string;
  /** Optional listen address. The desktop host pins this to loopback. */
  hostname?: string;
  /** Operator-declared canonical identity origin from the trusted bootstrap.
   *  Hosts must not derive it from request input. */
  canonicalOrigin?: string;
  /** Refuse every provider turn (agent-beta test servers without
   *  POLYTH_AGENT_BETA_MODEL_TURNS=1). */
  modelTurnsDisabled?: boolean;
  /** Static SPA directory override for packaged hosts. */
  webDist?: string;
  /** The Polyth version a packaged host ships (its release version). A
   *  checkout reports its root package.json (version.ts). */
  version?: string;
  /** How this install updates, shown with a newer release (Settings → About):
   *  the packaged server passes `polyth update` or Homebrew's command; without
   *  it a container or a checkout is assumed (version.ts). */
  updateCommand?: string;
  /** A packaged install that can install its own releases (npm, Homebrew)
   *  and is restarted by a service when it exits (serverAutoUpdate.ts). A
   *  package may contribute a driver for another kind of install through
   *  `SERVER_SELF_UPDATE`; this one wins over it. */
  selfUpdate?: ServerSelfUpdater;
  /** Why this host cannot update itself, shown in Settings → About when
   *  `selfUpdate` is absent. */
  selfUpdateUnavailable?: string;
  opencode?: Partial<OpenCodeAdapterOptions>;
  /** Workspace packages/ directory scanned for polyth.serverEntry markers. */
  packagesDir?: string;
  /** Optional packages root override used only for built web assets. */
  webPackagesDir?: string;
  /**
   * Statically bundled feature entries. Packaged hosts use this because their
   * server code lives in one bundle and cannot be found through filesystem
   * discovery. Omit it for the normal workspace package scan.
   */
  serverPackages?: readonly ServerPackageRegistration[];
  /**
   * Polyth Desktop only. Exposes, in-process and never over HTTP, the first-run
   * `completeLocalSetup` (an owner without a credential) and
   * `issueDesktopOwnerSession` (the Desktop window's owner session: always
   * while that owner has no credential, and on a loopback-only server also
   * once they have a password) and `resetDesktopOwnerPassword` (a forgotten
   * owner password, after Desktop asked the operating system). Other hosts
   * leave it unset.
   */
  desktopOwnerChannel?: boolean;
  /** Told about each event-loop stall as well. A packaged desktop app has no
   *  console, so without this its log never shows why the window froze. */
  onEventLoopStall?: (stall: EventLoopStall) => void;
  /** Polyth Desktop only: real Chromium pages hosted by the app beside this
   *  in-process server, published to packages as `SERVER_NATIVE_WEB_VIEWS`. */
  nativeWebViews?: NativeWebViewHost;
}

/** Keep protocol identity behind the runtime pool's stable facade, including
 * lifecycle-backed runtimes and generation replacement. */
export function createRuntimeProtocolForwarder(
  current: () => AgentRuntime,
): NonNullable<AgentRuntime["protocol"]> {
  return async () => {
    const runtime = current();
    if (typeof runtime.protocol === "function") return runtime.protocol();
    const lifecycle = (
      runtime as AgentRuntime & {
        lifecycle?: Pick<Required<AgentRuntime>, "protocol">;
      }
    ).lifecycle;
    if (typeof lifecycle?.protocol === "function") return lifecycle.protocol();
    throw Object.assign(new Error("runtime protocol identity is unavailable"), {
      code: "unsupported",
    });
  };
}

/** A feature package entry supplied by a bundled host such as Electron. */
export interface ServerPackageRegistration {
  id: string;
  descriptor: PackageDescriptorDto;
  factory: ServerPackageFactory;
  /** Ids the package was installed under before (`polyth.formerIds`). */
  formerIds?: readonly string[];
}

export { isPackageEnabled } from "./packages.ts";

export function openCodeRuntimeId(projectId: string, cwd: string): string {
  return createHash("sha256")
    .update(projectId)
    .update("\0")
    .update(resolve(cwd))
    .digest("hex")
    .slice(0, 24);
}

export function openCodeRemoteRuntimeId(
  connectionIdentity: string,
  projectId: string,
  cwd: string,
): string {
  return createHash("sha256")
    .update(connectionIdentity)
    .update("\0")
    .update(projectId)
    .update("\0")
    .update(posix.normalize(cwd))
    .digest("hex")
    .slice(0, 24);
}

export interface DataDirectoryLease {
  canonicalDataDir: string;
  release(): Promise<void>;
}

export interface RuntimeAdmissionBarrier {
  fenced(): boolean;
  admit<T>(action: () => Promise<T>): Promise<T>;
  run<T>(action: () => Promise<T>): Promise<T>;
  trackTurn(sessionId: string, active: boolean): void;
  drain<T>(action: () => Promise<T>): Promise<T>;
}

/** Reader/exclusive gate for turn admission versus config replacement.
 * Admissions join synchronously before their first await. An exclusive caller
 * fences new admissions, waits for current admissions to settle, then holds
 * the fence through its complete critical section. */
export function createRuntimeAdmissionBarrier(options?: {
  isShuttingDown?: () => boolean;
}): RuntimeAdmissionBarrier {
  let fenceDepth = 0;
  let activeAdmissions = 0;
  let exclusiveTail = Promise.resolve();
  const idleWaiters = new Set<() => void>();
  const activeTurns = new Set<string>();
  const turnIdleWaiters = new Set<() => void>();

  const waitForIdle = (): Promise<void> => {
    if (activeAdmissions === 0) return Promise.resolve();
    return new Promise<void>((resolveIdle) => {
      idleWaiters.add(resolveIdle);
    });
  };

  const waitForTurnsIdle = (): Promise<void> => {
    if (activeTurns.size === 0) return Promise.resolve();
    return new Promise<void>((resolveIdle) => {
      turnIdleWaiters.add(resolveIdle);
    });
  };

  const runExclusive = async <T,>(
    action: () => Promise<T>,
    waitForTurns: boolean,
  ): Promise<T> => {
    const previous = exclusiveTail;
    let releaseExclusive!: () => void;
    exclusiveTail = new Promise<void>((resolveExclusive) => {
      releaseExclusive = resolveExclusive;
    });
    fenceDepth += 1;
    try {
      await previous;
      await waitForIdle();
      if (waitForTurns) await waitForTurnsIdle();
      return await action();
    } finally {
      fenceDepth -= 1;
      releaseExclusive();
    }
  };

  return {
    fenced: () => fenceDepth > 0,
    async admit<T>(action: () => Promise<T>): Promise<T> {
      if (options?.isShuttingDown?.()) {
        throw Object.assign(
          new Error("runtime admission is fenced for shutdown"),
          { code: "shutting_down" },
        );
      }
      if (fenceDepth > 0) {
        throw Object.assign(
          new Error("runtime admission is fenced for configuration restart"),
          { code: "restart-deferred" },
        );
      }
      activeAdmissions += 1;
      try {
        return await action();
      } finally {
        activeAdmissions -= 1;
        if (activeAdmissions === 0) {
          for (const resolveIdle of idleWaiters) resolveIdle();
          idleWaiters.clear();
        }
      }
    },
    run: (action) => runExclusive(action, false),
    trackTurn(sessionId, active) {
      if (active) {
        activeTurns.add(sessionId);
      } else {
        activeTurns.delete(sessionId);
        if (activeTurns.size === 0) {
          for (const resolveIdle of turnIdleWaiters) resolveIdle();
          turnIdleWaiters.clear();
        }
      }
    },
    drain: (action) => runExclusive(action, true),
  };
}

/** Turn notifications a person's mute or own archive silences. Permission
 *  and question alerts need an answer, so they are never on this list. */
const QUIET_TURN_KINDS: ReadonlySet<string | undefined> = new Set(["completed", "failed", "subagent"]);

const DATA_DIRECTORY_LEASE_HOST = "127.0.0.1";
const DATA_DIRECTORY_LEASE_PORT_BASE = 49_152;
const DATA_DIRECTORY_LEASE_PORT_SPAN = 16_384;
const DATA_DIRECTORY_LEASE_PREFIX = "polyth-writer-v1:";
const DATA_DIRECTORY_LEASE_FILE = ".polyth-writer.lock";
const SQLITE_BUSY = 5;

const dataDirectoryLeaseIdentity = (canonicalDataDir: string): string =>
  createHash("sha256")
    .update(process.platform === "win32" ? canonicalDataDir.toLowerCase() : canonicalDataDir)
    .digest("hex");

const dataDirectoryLeasePort = (identity: string): number =>
  DATA_DIRECTORY_LEASE_PORT_BASE
  + (Number.parseInt(identity.slice(0, 4), 16) % DATA_DIRECTORY_LEASE_PORT_SPAN);

const openDataDirectoryFileLease = (canonicalDataDir: string): DatabaseSync => {
  const file = join(canonicalDataDir, DATA_DIRECTORY_LEASE_FILE);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file);
    db.exec(
      "PRAGMA busy_timeout=0; "
      + "CREATE TABLE IF NOT EXISTS lease(singleton INTEGER PRIMARY KEY CHECK(singleton=1)); "
      + "BEGIN EXCLUSIVE;",
    );
    chmodSync(file, 0o600);
    return db;
  } catch (error) {
    try { db?.close(); } catch { /* preserve the acquisition failure */ }
    const sqliteError = error as Error & { errcode?: number };
    if (sqliteError.errcode === SQLITE_BUSY || /database is locked/i.test(sqliteError.message)) {
      throw Object.assign(
        new Error(`another Polyth server already owns data directory ${canonicalDataDir}`),
        { code: "data-directory-locked" },
      );
    }
    throw Object.assign(
      new Error(`OS data-directory lease is unavailable: ${sqliteError.message}`),
      { code: "data-directory-lock-unavailable" },
    );
  }
};

type DataDirectoryLeaseProbe = "same-owner" | "occupied" | "gone";

const probeDataDirectoryLease = (
  port: number,
  identity: string,
): Promise<DataDirectoryLeaseProbe> =>
  new Promise((resolveProbe) => {
    const socket = createConnection({ host: DATA_DIRECTORY_LEASE_HOST, port });
    let output = "";
    let settled = false;
    const finish = (result: DataDirectoryLeaseProbe): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolveProbe(result);
    };
    const timer = setTimeout(() => finish("occupied"), 250);
    timer.unref?.();
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      if (output.length < 256) {
        const text = String(chunk);
        output += text.slice(0, 256 - output.length);
      }
      const newline = output.indexOf("\n");
      if (newline < 0) return;
      finish(
        output.slice(0, newline) === `${DATA_DIRECTORY_LEASE_PREFIX}${identity}`
          ? "same-owner"
          : "occupied",
      );
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      finish(error.code === "ECONNREFUSED" ? "gone" : "occupied");
    });
    socket.once("close", () => finish("occupied"));
  });

const listenDataDirectoryLease = (
  port: number,
  identity: string,
): Promise<ReturnType<typeof createNetServer>> =>
  new Promise((resolveListen, rejectListen) => {
    const server = createNetServer((socket) => {
      socket.end(`${DATA_DIRECTORY_LEASE_PREFIX}${identity}\n`);
    });
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      rejectListen(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({
      host: DATA_DIRECTORY_LEASE_HOST,
      port,
      exclusive: true,
    });
  });

/** Hold a kernel-owned writer lease for the canonical data directory without
 * relying on platform utilities. SQLite provides the primary cross-platform
 * file lock; the legacy loopback listener is retained as a compatibility guard
 * against older Polyth processes that do not yet participate in the file lease. */
export async function acquireDataDirectoryLease(dataDir: string): Promise<DataDirectoryLease> {
  mkdirSync(dataDir, { recursive: true });
  const canonicalDataDir = realpathSync.native(dataDir);
  const fileLease = openDataDirectoryFileLease(canonicalDataDir);
  const identity = dataDirectoryLeaseIdentity(canonicalDataDir);
  const port = dataDirectoryLeasePort(identity);
  let holder: ReturnType<typeof createNetServer> | undefined;
  let compatibilityListenerOptional = false;

  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        holder = await listenDataDirectoryLease(port, identity);
        holder.unref();
        break;
      } catch (error) {
        const systemError = error as NodeJS.ErrnoException;

        // Windows can reserve dynamic TCP ranges and reports WSAEACCES for a
        // bind inside them. The SQLite EXCLUSIVE transaction above is already
        // the authoritative OS-backed writer lease, so the compatibility
        // listener may be omitted only for this Windows-specific condition.
        if (process.platform === "win32" && systemError.code === "EACCES") {
          compatibilityListenerOptional = true;
          break;
        }

        if (systemError.code !== "EADDRINUSE") {
          throw Object.assign(
            new Error(`OS data-directory lease is unavailable: ${systemError.message}`),
            { code: "data-directory-lock-unavailable" },
          );
        }

        const probe = await probeDataDirectoryLease(port, identity);
        if (probe === "same-owner") {
          throw Object.assign(
            new Error(`another Polyth server already owns data directory ${canonicalDataDir}`),
            { code: "data-directory-locked" },
          );
        }
        if (probe === "gone") {
          await new Promise<void>((resolveRetry) => setTimeout(resolveRetry, 10));
          continue;
        }

        throw Object.assign(
          new Error(
            `cannot safely acquire the Polyth writer lease for ${canonicalDataDir}: local lease port ${port} is already used by another service`,
          ),
          { code: "data-directory-lock-unavailable" },
        );
      }
    }

    if (!holder && !compatibilityListenerOptional) {
      throw Object.assign(
        new Error(
          `cannot safely acquire the Polyth writer lease for ${canonicalDataDir} after transient local port contention`,
        ),
        { code: "data-directory-lock-unavailable" },
      );
    }

    let released = false;
    return {
      canonicalDataDir,
      async release() {
        if (released) return;
        released = true;
        try {
          if (holder) {
            await new Promise<void>((resolveClose) => holder!.close(() => resolveClose()));
          }
        } finally {
          fileLease.close();
        }
      },
    };
  } catch (error) {
    try { holder?.close(); } catch { /* preserve acquisition failure */ }
    try { fileLease.close(); } catch { /* preserve acquisition failure */ }
    throw error;
  }
}

// ---- structural views of package-owned services -----------------------------------
// The composition root never imports feature packages; where it consumes their
// services it declares only the surface it calls.

type SessionDeps = Parameters<typeof createSessionService>[0];

/** The SSH transport surface used by the runtime pool and shutdown. */
interface SshTransportService {
  host(connectionId: string): RemoteHost;
  /** Optional so older transports keep the default (local configuration). */
  get?(connectionId: string): { harnessConfig?: Record<string, string> } | undefined;
  /** Connection ownership (Spaces §14.6); absent on older transports. */
  usable?: RemoteOpenCodeAccessDeps["usable"];
  disconnectAll(): Promise<void>;
}

/** @polyth/commands' expansion surface consumed by the session service. */
interface CommandExpandService {
  expand(
    root: string,
    text: string,
    context?: {
      space?: import("@polyth/contracts").SpaceContext;
      projectId?: string;
      /** The admitted author; their personal commands expand too. */
      actorUserId?: string;
    },
  ): Promise<{ text: string; raw: string; usedCommand?: string; agent?: string; model?: string }>;
}

/** The goals workflow surface consumed by the composition root. */
interface GoalServiceForCore {
  get(sessionId: string): { status?: string; objective?: string } | undefined;
  rehydrate(
    sessionId: string,
    events: readonly SessionEvent[],
  ): { status?: string; objective?: string } | undefined
    | Promise<{ status?: string; objective?: string } | undefined>;
  onTurnCompleted(sessionId: string, assistantText: string): Promise<unknown>;
  onSessionStopped(sessionId: string): Promise<unknown>;
  recordUsage(sessionId: string, usage: unknown): unknown;
}

type BrowserForWs = NonNullable<Parameters<typeof createWsGateway>[1]>;
type DictationForWs = NonNullable<Parameters<typeof createWsGateway>[2]>;

export async function boot(opts: BootOptions = {}) {
  const port = opts.port ?? Number(process.env.PORT ?? 4400);
  const version = serverVersion(opts.version);
  opts.hostname ??= process.env.HOST;
  const localhostAuthOptional = process.env.POLYTH_UI_PASSWORD_LOCALHOST === "optional";
  let publicServerForSurface: import("node:http").Server | null = null;
  let uiAuthentication: Pick<ReturnType<typeof createAuthService>, "enabled"> | null = null;
  const requestedDataDir = resolve(opts.dataDir ?? process.env.POLYTH_DATA_DIR ?? "./data");
  const writerLease = await acquireDataDirectoryLease(requestedDataDir);
  const dataDir = writerLease.canonicalDataDir;
  bindGitDiscoveryToDataDir(dataDir);
  try {
  // Under the writer lease, before any database is opened for writing: a copy
  // of each one this version is about to migrate (an update's way back).
  snapshotBeforeMigrations(dataDir, { version });
  // Warm the engine identity cache while the rest of boot (sweep, packages,
  // HTTP) runs so the first owned spawn does not wait on `--version`/`db path`
  // / hashing the OpenCode binary.
  void resolveOpenCodeBinary({
    ...(opts.opencode?.bin ? { bin: opts.opencode.bin } : {}),
    ...(opts.opencode?.binarySource
      ? { binarySource: opts.opencode.binarySource }
      : {}),
  })
    .then((binary) => inspectOpenCodeEngine(binary.executablePath))
    .catch(() => {});
  const openCodeRuntimesDir = join(dataDir, "runtimes", "opencode");
  await sweepOpenCodeRuntimes(openCodeRuntimesDir);
  const packagesDir = opts.packagesDir ?? resolve(__dirname, "../..");
  const bundledServerPackages = opts.serverPackages;
  const discoveredPackageManifests = bundledServerPackages
    ? []
    : await discoverServerPackages(packagesDir);
  const packageDescriptors = bundledServerPackages?.map((pkg) => pkg.descriptor)
    ?? discoveredPackageManifests.map((pkg) => pkg.descriptor);
  // Packages installed under another id before (`polyth.formerIds`).
  const renameSources: ReadonlyArray<{ id: string; formerIds?: readonly string[] }> = bundledServerPackages ?? discoveredPackageManifests;
  const packageRenames = renameSources.flatMap((pkg) => pkg.formerIds?.length ? [{ id: pkg.id, formerIds: pkg.formerIds }] : []);
  const routeRegistry = createRouteRegistry();
  const packageLifecycle = createPackageLifecycle(routeRegistry);
  let capabilityController: ReturnType<typeof createCapabilityProvisioningController> | null = null;
  let personalMcpReprovision: PersonalMcpReprovisioner | undefined;

  // Sessions and package transitions can emit before WS attaches. This box
  // starts forwarding as soon as the live broadcaster is installed.
  let live: WsGateway | null = null;
  // Phone Live Activities that show a chat re-evaluate when it changes; set
  // once the native push service exists (sessions may emit before that).
  let liveActivityTouched: ((sessionId: string) => void) | null = null;
  const eventWaiters = createSessionEventWaiters();
  const broadcast: Broadcaster = {
    event: (e: SessionEvent) => { live?.event(e); eventWaiters.event(e.sessionId); liveActivityTouched?.(e.sessionId); },
    projection: (p: SessionProjection) => {
      live?.projection(p);
      eventWaiters.projection();
      personalMcpReprovision?.projectionChanged(p);
      liveActivityTouched?.(p.id);
    },
    notification: (n, recipient) => live?.notification?.(n, recipient),
    pluginChanged: (packageId) => live?.pluginChanged?.(packageId),
    packageChanged: (pkg) => live?.packageChanged?.(pkg),
    clientSettingsChanged: (userId, settings) => live?.clientSettingsChanged?.(userId, settings),
    projectPresentationChanged: (spaceId, projectId, settings) => live?.projectPresentationChanged?.(spaceId, projectId, settings),
    worktreesChanged: (projectId) => live?.worktreesChanged?.(projectId),
    toolProgress: (sessionId, callId, at) => live?.toolProgress?.(sessionId, callId, at),
    sessionAccessChanged: (projections, formerReaders) => {
      live?.sessionAccessChanged?.(projections, formerReaders);
      eventWaiters.projection();
    },
  };
  const packageRegistry = createPackageRegistry({
    file: `${dataDir}/packages.json`,
    descriptors: packageDescriptors,
    formerIds: Object.fromEntries(packageRenames.map(({ id, formerIds }) => [id, formerIds])),
    onSetEnabled: (id, enabled) => enabled
      ? packageLifecycle.enable(id)
      // Whatever templates the package still holds go with it, disposed or not.
      : packageLifecycle.disable(id).then(() => projects.projectTemplates.dropOwner(id)),
    onChanged: (pkg) => {
      broadcast.packageChanged?.(pkg);
      if (capabilityController) {
        void capabilityController.reconcileAllActiveTargets().catch((error) => {
          console.warn("[polyth] capability reconcile after package change failed", error);
        });
      }
    },
  });

  const startTimeline = createStartTimeline();
  startTimeline.mark("code");
  // --- kernel composition root
  const root = createContext("root");
  const store = createStore(`${dataDir}/sessions.db`);
  await store.recoverExecutingOperations();
  // Only these chats are asked about their operations: a large store holds
  // hundreds of thousands, and the start would read them all.
  const uncertain = await store.sessionsWithUnknownOperation();
  for (const projection of await store.projections()) {
    // An archived chat keeps its status.
    if (projection.status === "archived") continue;
    // The same gate as send admission and idle release: an `unknown` outcome
    // that a later confirmed epoch reset or restart recovery superseded is
    // audit history, not a reason to publish the session as uncertain again.
    const interrupted = uncertain.has(projection.id)
      && (await admissionBlockingOperations(store, projection.id)).some((operation) => operation.state === "unknown");
    // Durable turn closure is only consulted for uncertain statuses, and never
    // when an operation outcome is still unknown. `lastTurnEventType` is an
    // indexed lookup; a store without it simply keeps the conservative path.
    const lastTurn = !interrupted
      && (projection.status === "working"
        || projection.status === "reconciling"
        || projection.status === "unknown")
      ? await store.lastTurnEventType?.(projection.id)
      : undefined;
    const turnState: BootTurnState = lastTurn === "stopped"
      ? "closed"
      : lastTurn === "started" ? "open" : "none";
    const recoveredStatus = sessionStatusAfterBoot(projection.status, interrupted, turnState);
    if (!recoveredStatus) continue;
    await store.upsertProjection({
      ...projection,
      status: recoveredStatus,
      updatedAt: Date.now(),
    });
  }
  root.provide(CAP.sessionPersistence, store);
  startTimeline.mark("chats");
  // Windows: what is started from here on also gets the folders added to PATH
  // after this server started (`withFreshPath`).
  const stopWatchingWindowsPath = watchWindowsPath();
  let shuttingDown = false;
  const isShuttingDown = (): boolean => shuttingDown;
  let packagesLeaving = false;
  const beginShutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log("[polyth] server.shutdown.quiescing reason=signal");
  };
  const admissionBarrier = createRuntimeAdmissionBarrier({
    isShuttingDown,
  });
  let cleanupProjectCapabilities: (project: import("@polyth/contracts").Project) => void | Promise<void> = () => {};
  const projects = createProjectService(dataDir, {
    onRemoved: (project) => cleanupProjectCapabilities(project),
  });
  root.provide(CAP.projects, projects);
  setPrivateRoomParentLookup((projectId) => projects.parentOfRoom(projectId));
  setPeopleRoomLookup((projectId) => projects.isPeopleRoom(projectId));
  // Read per call: people separation is composed further down.
  setProjectPlacementRoot((ctx) => peopleSeparation.projectRootFor(ctx.userId, ctx.spaceId));

  // --- tenancy boundary. Built as early as possible so that package hosts,
  // route wiring, and the WS gateway can only ever be handed SCOPED services.
  // `sessions` is captured lazily: the session service is composed further
  // down from package-owned dependencies.
  let sessionsRef: SessionService | null = null;
  // Who may use each restricted harness account (private owner, shared
  // allowlists). Called at request time, after the harness registry below
  // exists; descriptors read their account record live.
  const harnessAccess = () => harnessAccessOf(harnesses.providers().map((provider) => provider.descriptor));
  // Its seams resolve per call: everything they reach is composed further down.
  const sessionSharing = createSessionSharingService({
    projection: (sessionId) => store.projection(sessionId),
    accessChanged: (projections, formerReaders) => broadcast.sessionAccessChanged?.(projections, formerReaders),
    hasPersonalMcpServers: (userId) => mcp.hasPersonalServers(userId),
    isPrivateRoom: (projectId) => projects.parentOfRoom(projectId) !== undefined,
    leftPrivate: (spaceId, chats) => personalMcpReprovision?.leftPrivate(spaceId, chats),
  });
  const { gateway: spaceGateway } = await createSpaceGateway({
    dataDir,
    registry: projects,
    store,
    sessions: () => {
      if (!sessionsRef) throw new Error("session service is not composed yet");
      return sessionsRef;
    },
    sharing: () => sessionSharing,
    // Read per call, after the harness registry below exists.
    harnessAccess,
    // harness-runtime owns the person's saved default; resolved per create.
    personHarnessDefault: async (ctx) => services
      .get(serverServiceKey<HarnessPersonDefaults>(HARNESS_PERSON_DEFAULTS_SERVICE))
      ?.usableDefault(ctx),
  });
  // Every directory that holds `<id>` package data: deployment-wide, per
  // Space, and each person's own storage and secrets.
  const packageDataRoots = (): PackageResidueRoot[] => [
    { spaceId: null, dir: packageDataRoot(dataDir) },
    ...spaceGateway.store.allSpaces().map((space) => ({
      spaceId: space.id,
      dir: join(spaceStorageDir(dataDir, space), "packages"),
    })),
    ...personPackageResidueRoots(peopleRootDir(dataDir)),
  ];
  // A renamed package finds its data under its new id before anything at boot
  // can create the new directory (registration, storage or route wiring).
  if (packageRenames.length > 0) {
    const adopted = adoptRenamedPackageData(packageDataRoots(), packageRenames);
    for (const { from, to } of adopted.moved) console.log(`[polyth] renamed package data ${from} -> ${to}`);
    for (const path of adopted.kept) console.warn(`[polyth] package data ${path} is left in place: its package already has data under its new id`);
    for (const { path, error } of adopted.failed) console.error(`[polyth] could not move renamed package data ${path}`, error);
    try {
      const projectsChanged = projects.renamePackageChoices(packageRenames);
      if (projectsChanged > 0) console.log(`[polyth] moved renamed package choices in ${projectsChanged} project(s)`);
    } catch (error) {
      console.error("[polyth] could not move renamed package choices", error);
    }
  }
  const spaceServices = (ctx: Parameters<SpaceGateway["services"]>[0]) =>
    spaceGateway.services(ctx);


  // --- cross-package service seam. Discovered packages publish the services
  // they construct here; the composition root publishes the infrastructure
  // seams packages consume. Everything cross-package resolves lazily.
  const services = createServerServiceRegistry();
  services.provide(SERVER_APPLICATION_SURFACE, createServerApplicationSurface({
    localTrustedDeployment: spaceGateway.deployment === "local-trusted",
    hostname: opts.hostname,
    listener: () => publicServerForSurface,
    authenticationRequired: () => uiAuthentication?.enabled() ?? false,
    localhostAuthOptional,
    canonicalOrigin: opts.canonicalOrigin ?? null,
  }));
  if (opts.nativeWebViews) services.provide(SERVER_NATIVE_WEB_VIEWS, opts.nativeWebViews);
  // The people room is no workspace: no harness probes, discovers or runs there.
  const harnesses = createHarnessRegistry({ refusesProject: (projectId) => projects.isPeopleRoom(projectId) });
  services.provide(serverServiceKey("harnesses"), harnesses);
  // The server's own registry: built-in tools register as `polyth.*`. Packages
  // get the view below, so that namespace stays the server's.
  const capabilityContributions = createCapabilityContributionRegistry({ serverOwner: true });
  services.provide(
    serverServiceKey("harness.capabilities"),
    packageCapabilityContributions(capabilityContributions),
  );
  const provideService = <T,>(name: string, service: T): void =>
    services.provide(serverServiceKey<T>(name), service);
  const svc = <T,>(name: string): T | undefined => services.get(serverServiceKey<T>(name));
  const requireSvc = <T,>(name: string): T => services.require(serverServiceKey<T>(name));
  provideService(PEOPLE_ROOM_FILES_SERVICE, createPeopleRoomFiles({ registry: projects, forSpace: spaceServices }));
  // The bootstrap owner exists even when local password auth is disabled.
  // Secondary account existence is wired to the auth store later in boot;
  // until then notification delivery for them fails closed.
  let notificationAccountExists = (userId: string): boolean => userId === "usr_owner";
  const notificationAccess = ({ userId, spaceId }: { userId: string; spaceId: string }): boolean =>
    notificationAccountExists(userId) && Boolean(spaceGateway.store.roleOf(userId, spaceId));
  provideService("tenancy.membership", {
    hasAccess: (userId: string, spaceId: string) => notificationAccess({ userId, spaceId }),
  });
  // Oversized package-tool output is paged through a bounded in-memory cache.
  // One process-wide instance owns every session's entries; the session service
  // ages them per turn and clears them on archive/close, and the agent-tool
  // bridge mints the virtual URIs the model pages with `read_file`.
  const outputCache = new SessionOutputCache();
  provideService("session.output-cache", outputCache);

  // --- per-project opencode runtime pool (lazy spawn, one serve process per project)
  const runtimeDiagnostics = createRuntimeDiagnostics();
  const openCodeRuntimes = createKeyedRuntimeOwner<AgentRuntime>();
  const occupancyByFacade = new WeakMap<AgentRuntime, SharedRuntimeOccupancy>();
  const spawnTimingByRuntime = new WeakMap<AgentRuntime, number>();
  const openCodeAcquisitionInfo = createRuntimeAcquisitionTracker<AgentRuntime>();
  const idleByFacade = new WeakMap<AgentRuntime, RuntimeIdleController>();
  const warmRegistrationByFacade = new WeakMap<AgentRuntime, Disposable>();
  let hasCanonicalRuntimeLease = (_runtime: AgentRuntime): boolean => false;
  const warmPolicy = createRuntimeWarmPolicy({
    readPolicy: (spaceId) => services.get(SERVER_OPENCODE_RUNTIME_POLICY)?.read(spaceGateway.resolveInternal(spaceId)),
    onError: () => console.warn("[polyth] OpenCode warm retention check unavailable"),
  });
  const runtimeRestarters = new Map<string, {
    runtime: AgentRuntime;
    localConfigAuthority: boolean;
    restart(): Promise<void>;
    withConfigRestart<T>(
      action: (restart: () => Promise<void>) => Promise<T>,
    ): Promise<T>;
  }>();
  const localConfigRuntimeKeys = new Set<string>();
  const runtimeRestartListeners = new Set<(runtime: AgentRuntime) => Promise<void>>();
  const runtimeEvictionListeners = new Set<
    (runtime: AgentRuntime) => void | Promise<void>
  >();
  let canEvictRuntime = async (
    _runtime: AgentRuntime,
    _inspectionRuntime: AgentRuntime,
    _expected: { authorityId: string; generation: number },
    _liveStreamSessionIds: readonly string[],
  ): Promise<{ safe: true } | { safe: false; reason: string }> => ({
    safe: false,
    reason: "runtime eviction safety is not initialized",
  });
  let runtimeCreationFenceDepth = 0;
  const sessionIdMap = new Map<string, string>(); // canonical -> backend
  const configDir = opts.opencode?.configDir ?? opts.opencode?.dataDir;
  const configIdentityProbe = createConfigApplier({
    ...(configDir ? { configDir } : {}),
  });
  const localConfigTargetId =
    opts.opencode?.configTargetId ?? configIdentityProbe.configTargetId!();
  const directConfigApplier = createConfigApplier({
    ...(configDir ? { configDir } : {}),
    targetId: localConfigTargetId,
    // Local configuration is writable only while an exact owned-local lease
    // for this target is live. SSH/borrowed-only pools remain read-only.
    authority: () => localConfigRuntimeKeys.size > 0
      ? { kind: "writable", targetId: localConfigTargetId }
      : { kind: "read-only" },
  });
  let refreshSafeBehavior: () => Promise<void> = async () => {};

  const isTransportError = (err: unknown): boolean =>
    /fetch failed|terminated|ECONNRESET|ECONNREFUSED/i.test(
      err instanceof Error ? `${err.message} ${String(err.cause ?? "")}` : String(err),
    );

  // The pool key must be the *resolved* cwd, never the raw argument: callers
  // that only know the project (`/api/models`) and callers that also pass the
  // project path (session start) address the same working tree. Keying them
  // apart spawned two `opencode serve` for one cwd, and the second spawn reaps
  // the first through the cwd-keyed pidfile — leaving the surviving facade
  // pointing at a killed process, so model/agent lookups came back empty.
  const cwdFor = async (projectId: string, cwd?: string): Promise<string> =>
    resolve(cwd ?? (await projects.get(projectId))?.path ?? process.cwd());

  // In-memory lifecycle key. Disk identity stays `openCodeRuntimeId` /
  // `openCodeRemoteRuntimeId` and must not change. Remote scope includes the
  // SSH connection; local does not.
  const sharedRuntimePoolKey = (
    projectId: string,
    cwd: string,
    connectionId?: string,
  ): string => `opencode:${connectionId ?? "local"}:${projectId}:${cwd}`;

  const remoteOpenCodeAccess = (ssh: SshTransportService): RemoteOpenCodeAccessDeps => ({
    ...(ssh.usable ? { usable: ssh.usable.bind(ssh) } : {}),
    actorOf: async (sessionId) => (await store.projection(sessionId))?.actor?.userId,
    personSpaceContext: (userId, spaceId) => {
      if (!canonicalSecurity() || userId.startsWith("system:")) return undefined;
      try {
        return spaceGateway.resolver.forUser(userId, spaceId) as { instanceOwner?: boolean };
      } catch {
        return undefined;
      }
    },
  });

  const spawnRuntime = async (projectId: string, cwd: string): Promise<AgentRuntime> => {
    // Remote-bound projects run `opencode serve` ON the remote host through
    // the SSH transport. Runtime HTTP uses a local forward; scoped package
    // tools add a reverse loopback forward for the Polyth MCP bridge.
    const project = await projects.get(projectId);
    const spaceId = project ? spaceGateway.resolveInternal(project.spaceId).spaceId : undefined;
    const remoteBinding = project?.remote;
    if (remoteBinding?.kind === "ssh") {
      const ssh = svc<SshTransportService>("ssh");
      if (!ssh) {
        throw Object.assign(new Error("SSH support unavailable: the ssh package did not load"), { code: "unavailable" });
      }
      // A (re)spawn nobody asked for in person runs on the project's binding.
      if (spaceId) await assertRemoteOpenCodeUsable(remoteOpenCodeAccess(ssh), { connectionId: remoteBinding.connectionId, spaceId });
      const remoteStateKey = openCodeRemoteRuntimeId(
        remoteBinding.connectionId,
        projectId,
        cwd,
      );
      // Each SSH connection chooses per harness whether the host runs on this
      // machine's configuration (default) or only on its own.
      const usesLocalConfig =
        ssh.get?.(remoteBinding.connectionId)?.harnessConfig?.opencode !== "remote";
      return createRemoteOpenCodeRuntime({
        host: ssh.host(remoteBinding.connectionId),
        ...(usesLocalConfig ? { localConfig: () => directConfigApplier.readConfig() } : {}),
        connectionIdentity: remoteBinding.connectionId,
        projectId,
        ...(spaceId ? { spaceId } : {}),
        remotePath: cwd,
        remoteStateKey,
        capabilityOverlay: () => peekOpenCodeLaunchOverlay({
          cwd,
          ...(spaceId ? { spaceId } : {}),
          projectId,
        }),
        ...(opts.opencode?.runtimeDir
          ? { runtimeDir: posix.join(opts.opencode.runtimeDir, remoteStateKey) }
          : {}),
        leaseStateFile: join(dataDir, "opencode-ssh", `${remoteStateKey}.lease.json`),
        sessionIdMap,
      });
    }
    const localStateKey = openCodeRuntimeId(projectId, cwd);
    let runtimeSpawnMs: number | undefined;
    const runtime = await createOpenCodeRuntime({
        projectId, cwd, sessionIdMap,
        ...(spaceId ? { spaceId } : {}),
        ...(opts.opencode?.port ? { port: opts.opencode.port } : {}),
        ...(opts.opencode?.bin ? { bin: opts.opencode.bin } : {}),
        ...(opts.opencode?.binarySource
          ? { binarySource: opts.opencode.binarySource }
          : {}),
        ...(opts.opencode?.hostname ? { hostname: opts.opencode.hostname } : {}),
        ...(configDir ? { configDir } : {}),
        runtimeDir: join(openCodeRuntimesDir, localStateKey),
        stateFile: opts.opencode?.stateFile
          ?? join(dataDir, "opencode-local", `${localStateKey}.lease.json`),
        ...(opts.opencode?.protocol ? { protocol: opts.opencode.protocol } : {}),
        ...(opts.opencode?.startupDeadlineMs
          ? { startupDeadlineMs: opts.opencode.startupDeadlineMs }
          : {}),
        ...(opts.opencode?.probeDeadlineMs
          ? { probeDeadlineMs: opts.opencode.probeDeadlineMs }
          : {}),
        configTargetId: localConfigTargetId,
        onRuntimeSpawnTiming: (durationMs) => { runtimeSpawnMs = durationMs; },
      });
    if (runtimeSpawnMs !== undefined) spawnTimingByRuntime.set(runtime, runtimeSpawnMs);
    return runtime;
  };

  // Stable facade per pool key. Neither queries nor mutations destructively
  // respawn it: owned replacement is admitted only through the pool restart
  // barrier, while lifecycle disconnect handling owns natural-death recovery.
  const facadeFor = (
    key: string,
    projectId: string,
    cwd: string,
    first: AgentRuntime,
    configRestartable: boolean,
    localConfigAuthority: boolean,
    occupancy: SharedRuntimeOccupancy,
  ): { facade: AgentRuntime; dispose: () => Promise<void> } => {
    let inner = first;
    let idleController: RuntimeIdleController | undefined;
    const liveStreamSessionIds = new Set<string>();
    const setTurnActive = (sessionId: string, active: boolean): void => {
      const transient = sessionId.startsWith("oneshot-");
      if (active) {
        if (liveStreamSessionIds.has(sessionId)) return;
        if (!(transient
          ? occupancy.beginTransientExecution(sessionId)
          : occupancy.beginExecution(sessionId))) {
          throw Object.assign(
            new Error(`runtime ${occupancy.key} is not accepting executions`),
            { code: "unavailable" },
          );
        }
        liveStreamSessionIds.add(sessionId);
      } else if (!liveStreamSessionIds.delete(sessionId)) {
        return;
      } else {
        if (transient) occupancy.endTransientExecution(sessionId);
        else occupancy.endExecution(sessionId);
      }
      admissionBarrier.trackTurn(sessionId, active);
    };
    const clearActiveTurns = (): void => {
      for (const sessionId of liveStreamSessionIds) {
        admissionBarrier.trackTurn(sessionId, false);
        if (sessionId.startsWith("oneshot-")) occupancy.endTransientExecution(sessionId);
        else occupancy.endExecution(sessionId);
      }
      liveStreamSessionIds.clear();
    };
    const listeners = new Set<(sessionId: string, ev: RuntimeEvent) => void>();
    const observationListeners = new Set<
      Parameters<NonNullable<AgentRuntime["onObservation"]>>[0]
    >();
    const lifecycleListeners = new Set<
      Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0]
    >();
    const observeRuntimeEvent = (sessionId: string, ev: RuntimeEvent): void => {
      if (ev.type === "turn/started") setTurnActive(sessionId, true);
      else if (ev.type === "turn/stopped") setTurnActive(sessionId, false);
      idleController?.touch();
    };
    const fanout = (sessionId: string, ev: RuntimeEvent) => {
      observeRuntimeEvent(sessionId, ev);
      for (const cb of listeners) cb(sessionId, ev);
    };
    const fanoutObservation: Parameters<NonNullable<AgentRuntime["onObservation"]>>[0] =
      (sessionId, observation) => {
        for (const event of observation.events) observeRuntimeEvent(sessionId, event);
        for (const cb of observationListeners) cb(sessionId, observation);
      };
    const fanoutLifecycle: Parameters<NonNullable<AgentRuntime["onLifecycle"]>>[0] =
      (notification) => {
        idleController?.touch();
        for (const cb of lifecycleListeners) cb(notification);
      };
    const subscribeInner = (): Disposable[] => [
      inner.onEvent(fanout),
      ...(inner.onObservation ? [inner.onObservation(fanoutObservation)] : []),
      ...(inner.onLifecycle ? [inner.onLifecycle(fanoutLifecycle)] : []),
    ];
    let innerSubs = subscribeInner();
    let restarting: Promise<void> | null = null;

    type RuntimeReliabilityBridge = {
      endpoint(): Promise<RuntimeEndpoint>;
      protocol?(): Promise<"legacy" | "v2">;
      reconcile(
        binding: RuntimeSessionBinding & {
          protocol?: "legacy" | "v2";
          reconciliationOrdinal?: number;
        },
        after?: string,
      ): Promise<RuntimeSnapshot>;
    };
    const directReliability = (): Partial<RuntimeReliabilityBridge> =>
      inner as AgentRuntime & Partial<RuntimeReliabilityBridge>;
    const lifecycleReliability = (): Partial<RuntimeReliabilityBridge> | undefined =>
      (inner as AgentRuntime & { lifecycle?: Partial<RuntimeReliabilityBridge> }).lifecycle;
    const endpoint = async (): Promise<RuntimeEndpoint> => {
      const direct = directReliability();
      if (typeof direct.endpoint === "function") return direct.endpoint();
      const lifecycle = lifecycleReliability();
      if (typeof lifecycle?.endpoint === "function") return lifecycle.endpoint();
      throw Object.assign(new Error("runtime endpoint identity is unavailable"), {
        code: "unsupported",
      });
    };
    const protocol = createRuntimeProtocolForwarder(() => inner);
    const reconcile = async (
      binding: RuntimeSessionBinding & { reconciliationOrdinal?: number },
      after?: string,
    ): Promise<RuntimeSnapshot> => {
      const direct = directReliability();
      let snapshot: RuntimeSnapshot;
      if (typeof direct.reconcile === "function") {
        snapshot = await direct.reconcile(binding, after);
      } else {
        const lifecycle = lifecycleReliability();
        if (typeof lifecycle?.reconcile !== "function") {
          throw Object.assign(new Error("runtime reconciliation is unavailable"), {
            code: "unsupported",
          });
        }
        snapshot = await lifecycle.reconcile({ ...binding, protocol: await protocol() }, after);
      }
      if (snapshot.state.value === "running") setTurnActive(binding.canonicalSessionId, true);
      else if (snapshot.state.value !== "unknown") setTurnActive(binding.canonicalSessionId, false);
      return snapshot;
    };

    const respawnOnce = async (): Promise<void> => {
      for (const subscription of innerSubs) subscription.dispose();
      await inner.dispose().catch(() => {});
      inner = await spawnRuntime(projectId, cwd);
      clearActiveTurns();
      innerSubs = subscribeInner();
      await settleAllOrThrow(
        [...runtimeRestartListeners].map((listener) => listener(facade)),
      );
    };
    const replaceGeneration = async (): Promise<void> => {
      const lifecycle = (
        inner as AgentRuntime & {
          lifecycle?: {
            control: RuntimeEndpoint["control"];
            restart?(reason: "crash" | "config" | "manual"): Promise<RuntimeEndpoint>;
          };
        }
      ).lifecycle;
      if (lifecycle?.control.kind === "owned" && lifecycle.restart) {
        await lifecycle.restart("config");
        await settleAllOrThrow(
          [...runtimeRestartListeners].map((listener) => listener(facade)),
        );
        return;
      }
      // Compatibility runtimes without the lifecycle seam are replaced as a
      // unit. Production OpenCode runtimes always take the generation path.
      await respawnOnce();
    };
    const withConfigRestart = async <T,>(
      action: (restart: () => Promise<void>) => Promise<T>,
    ): Promise<T> => {
      const lifecycle = (
        inner as AgentRuntime & {
          lifecycle?: {
            control: RuntimeEndpoint["control"];
            withConfigRestart?<R>(
              action: (restart: () => Promise<RuntimeEndpoint>) => Promise<R>,
            ): Promise<R>;
          };
        }
      ).lifecycle;
      if (lifecycle?.control.kind === "owned" && lifecycle.withConfigRestart) {
        return lifecycle.withConfigRestart(async (restartGeneration) =>
          action(async () => {
            await restartGeneration();
            await settleAllOrThrow(
              [...runtimeRestartListeners].map((listener) => listener(facade)),
            );
          }));
      }
      // Compatibility runtimes have no autonomous lifecycle replacement path,
      // so the server-owned facade restart itself is the complete interlock.
      return action(restart);
    };
    const restart = (): Promise<void> => {
      if (!restarting) {
        restarting = replaceGeneration().finally(() => { restarting = null; });
      }
      return restarting;
    };

    const useRuntime = <T,>(action: () => Promise<T>): Promise<T> =>
      idleController ? idleController.use(action) : action();
    let disposal: Promise<void> | undefined;
    const teardownPhysical = (): Promise<void> => {
      if (disposal) return disposal;
      disposal = (async () => {
        for (const subscription of innerSubs) subscription.dispose();
        innerSubs = [];
        clearActiveTurns();
        await inner.dispose();
      })();
      return disposal;
    };
    const facade: AgentRuntime = {
      capabilities: () => useRuntime(() => inner.capabilities()),
      models: () => useRuntime(() => inner.models()),
      agents: () => useRuntime(() => inner.agents()),
      ...(inner.listAllProviders
        ? { listAllProviders: () => useRuntime(() => inner.listAllProviders!()) }
        : {}),
      ...(inner.providerAuthMethods
        ? { providerAuthMethods: () => useRuntime(() => inner.providerAuthMethods!()) }
        : {}),
      ...(inner.providerAuthorize
        ? {
            providerAuthorize: (providerID: string, method: number, inputs?: Record<string, string>) =>
              useRuntime(() => inner.providerAuthorize!(providerID, method, inputs)),
          }
        : {}),
      ...(inner.providerAuthCallback
        ? {
            providerAuthCallback: (providerID: string, method: number, code?: string) =>
              useRuntime(() => inner.providerAuthCallback!(providerID, method, code)),
          }
        : {}),
      ...(inner.setProviderApiKey
        ? {
            setProviderApiKey: (providerID: string, key: string, metadata?: Record<string, string>) =>
              useRuntime(() => inner.setProviderApiKey!(providerID, key, metadata)),
          }
        : {}),
      ...(inner.setProviderAuth
        ? {
            setProviderAuth: (providerID: string, info: import("@polyth/contracts").ProviderAuthWrite) =>
              useRuntime(() => inner.setProviderAuth!(providerID, info)),
          }
        : {}),
      ...(inner.removeProviderAuth
        ? { removeProviderAuth: (providerID: string) => useRuntime(() => inner.removeProviderAuth!(providerID)) }
        : {}),
      sessions: () => useRuntime(() => inner.sessions()),
      history: (sessionId) => useRuntime(() => inner.history(sessionId)),
      ensureSession: (canonical) => useRuntime(() => inner.ensureSession(canonical)),
      createSessionOperation: (canonical, operationId) =>
        useRuntime(() => inner.createSessionOperation
          ? inner.createSessionOperation(canonical, operationId)
          : Promise.resolve({
              kind: "unknown",
              operationId,
              message: "runtime lacks operation-aware session creation",
            })),
      async resetSession(canonical) {
        return useRuntime(async () => {
          if (!inner.resetSession) throw Object.assign(new Error("runtime cannot reset session history"), { code: "unsupported" });
          const backendSessionId = await inner.resetSession(canonical);
          setTurnActive(canonical.sessionId, false);
          return backendSessionId;
        });
      },
      resetSessionOperation: (canonical, operationId) =>
        useRuntime(async () => {
          const outcome = inner.resetSessionOperation
          ? inner.resetSessionOperation(canonical, operationId)
          : Promise.resolve({
              kind: "rejected" as const,
              code: "capability-unsupported",
              message: "runtime lacks operation-aware session reset",
            });
          const result = await outcome;
          if (result.kind === "confirmed") setTurnActive(canonical.sessionId, false);
          return result;
        }),
      // Exact-history branching passes through the facade so
      // the session service never learns backend/OpenCode details.
      async branchSession(request) {
        return useRuntime(async () => {
          if (!inner.branchSession) throw Object.assign(new Error("runtime cannot branch exact history"), { code: "unsupported" });
          const backendSessionId = await inner.branchSession(request);
          setTurnActive(request.target.sessionId, false);
          return backendSessionId;
        });
      },
      branchSessionOperation: (request, operationId) =>
        useRuntime(async () => {
          const outcome = inner.branchSessionOperation
          ? inner.branchSessionOperation(request, operationId)
          : Promise.resolve({
              kind: "rejected" as const,
              code: "capability-unsupported",
              message: "runtime lacks operation-aware session branching",
            });
          const result = await outcome;
          if (result.kind === "confirmed") setTurnActive(request.target.sessionId, false);
          return result;
        }),
      async discardSession(sessionId) {
        await useRuntime(async () => {
          await inner.discardSession?.(sessionId);
          setTurnActive(sessionId, false);
        });
      },
      discardSessionOperation: (sessionId, operationId) =>
        useRuntime(async () => {
          const outcome = inner.discardSessionOperation
          ? inner.discardSessionOperation(sessionId, operationId)
          : Promise.resolve({
              kind: "unknown" as const,
              operationId,
              message: "runtime lacks operation-aware session deletion",
            });
          const result = await outcome;
          if (result.kind === "confirmed") setTurnActive(sessionId, false);
          return result;
        }),
      startTurn: (req) => useRuntime(async () => {
        setTurnActive(req.sessionId, true);
        try {
          await inner.startTurn(req);
        } catch (error) {
          setTurnActive(req.sessionId, false);
          throw error;
        }
      }),
      startTurnOperation: (req, operationId) =>
        useRuntime(async () => {
          setTurnActive(req.sessionId, true);
          const outcome = inner.startTurnOperation
          ? inner.startTurnOperation(req, operationId)
          : Promise.resolve({
              kind: "unknown" as const,
              operationId,
              message: "runtime lacks operation-aware turn submission",
            });
          const result = await outcome;
          if (result.kind === "rejected") setTurnActive(req.sessionId, false);
          return result;
        }),
      ...(inner.completeSmallModel
        ? { completeSmallModel: (request: Parameters<NonNullable<AgentRuntime["completeSmallModel"]>>[0]) =>
            useRuntime(() => inner.completeSmallModel!(request)) }
        : {}),
      // Image generation is the same kind of stateless direct request: the
      // capability probe is synchronous and touches no process, the request
      // itself holds the runtime like any other provider call.
      ...(inner.canGenerateImage
        ? { canGenerateImage: (model: Parameters<NonNullable<AgentRuntime["canGenerateImage"]>>[0]) =>
            inner.canGenerateImage!(model) }
        : {}),
      ...(inner.generateImage
        ? { generateImage: (request: Parameters<NonNullable<AgentRuntime["generateImage"]>>[0]) =>
            useRuntime(() => inner.generateImage!(request)) }
        : {}),
      steer: (sessionId, text, model, agent) =>
        useRuntime(() => inner.steer?.(sessionId, text, model, agent) ?? Promise.resolve(false)),
      steerOperation: (sessionId, text, operationId, model, agent) =>
        useRuntime(() => inner.steerOperation
          ? inner.steerOperation(sessionId, text, operationId, model, agent)
          : Promise.resolve({
              kind: "unknown",
              operationId,
              message: "runtime lacks operation-aware steering",
            })),
      abort: (sessionId) => useRuntime(() => inner.abort(sessionId)),
      abortOperation: (sessionId, operationId) =>
        useRuntime(() => inner.abortOperation
          ? inner.abortOperation(sessionId, operationId)
          : Promise.resolve({
              kind: "unknown",
              operationId,
              message: "runtime lacks operation-aware abort",
            })),
      commands: (sessionId) => useRuntime(() => inner.commands?.(sessionId) ?? Promise.resolve([])),
      compact: (sessionId, model) => useRuntime(async () => {
        if (!inner.compact) throw Object.assign(new Error("runtime does not support compaction"), { code: "unsupported" });
        await inner.compact(sessionId, model);
      }),
      compactOperation: (sessionId, operationId, model) =>
        useRuntime(() => inner.compactOperation
          ? inner.compactOperation(sessionId, operationId, model)
          : Promise.resolve({
              kind: "rejected",
              code: "capability-unsupported",
              message: "runtime lacks operation-aware compaction",
            })),
      replyPermission: (sessionId, requestId, reply) =>
        useRuntime(() => inner.replyPermission(sessionId, requestId, reply)),
      replyPermissionOperation: (sessionId, requestId, reply, operationId) =>
        useRuntime(() => inner.replyPermissionOperation
          ? inner.replyPermissionOperation(sessionId, requestId, reply, operationId)
          : Promise.resolve({
              kind: "unknown",
              operationId,
              message: "runtime lacks operation-aware permission reply",
            })),
      replyQuestion: (sessionId, requestId, answers) =>
        useRuntime(() => inner.replyQuestion(sessionId, requestId, answers)),
      replyQuestionOperation: (sessionId, requestId, answers, operationId) =>
        useRuntime(() => inner.replyQuestionOperation
          ? inner.replyQuestionOperation(sessionId, requestId, answers, operationId)
          : Promise.resolve({
              kind: "unknown",
              operationId,
              message: "runtime lacks operation-aware question reply",
            })),
      ...(inner.replySecret
        ? { replySecret: (sessionId: string, requestId: string, result: Parameters<NonNullable<AgentRuntime["replySecret"]>>[2]) =>
            useRuntime(() => inner.replySecret!(sessionId, requestId, result)) }
        : {}),
      ...(inner.replySecretOperation
        ? {
            replySecretOperation: (
              sessionId: string,
              requestId: string,
              result: Parameters<NonNullable<AgentRuntime["replySecretOperation"]>>[2],
              operationId: string,
            ) => useRuntime(() =>
              inner.replySecretOperation!(sessionId, requestId, result, operationId)),
          }
        : {}),
      releaseExecution: (binding, operationId) => admissionBarrier.run(async () => {
        if (!inner.releaseExecution) {
          return {
            kind: "unknown" as const,
            operationId,
            message: "This harness cannot prove execution has stopped",
          };
        }
        const outcome = await inner.releaseExecution(binding, operationId);
        if (outcome.kind !== "confirmed") return outcome;
        if (
          outcome.value.authorityId !== binding.authorityId
          || outcome.value.generation !== binding.generation
          || outcome.value.backendSessionId !== binding.backendSessionId
        ) {
          return {
            kind: "unknown" as const,
            operationId,
            message: "release proof does not name this execution incarnation",
          };
        }
        setTurnActive(binding.canonicalSessionId, false);
        return outcome;
      }),
      endpoint: () => useRuntime(endpoint),
      protocol: () => useRuntime(protocol),
      reconcile: (binding, after) => useRuntime(() => reconcile(binding, after)),
      onObservation(cb) {
        observationListeners.add(cb);
        return { dispose: () => { observationListeners.delete(cb); } };
      },
      onLifecycle(cb) {
        lifecycleListeners.add(cb);
        return { dispose: () => { lifecycleListeners.delete(cb); } };
      },
      onEvent(cb) {
        listeners.add(cb);
        return { dispose: () => { listeners.delete(cb); } };
      },
      dispose: async () => {
        await openCodeRuntimes.dispose(key);
      },
    };
    idleController = createRuntimeIdleController({
      onActivity: warmPolicy.activity,
      withAdmissionBarrier: (action) => admissionBarrier.run(action),
      canEvict: async () => {
        // A new physical facade can precede canonical wiring. Discovery,
        // factory completion and the native-create lease protect that gap.
        if (isShuttingDown()
          || openCodeRuntimes.peek(key)?.value !== facade
          || warmPolicy.isAcquiring(key)
          || hasCanonicalRuntimeLease(facade)) return false;
        return idleRuntimeEvictable({
          occupancy: occupancy.snapshot(),
          liveStreams: liveStreamSessionIds.size,
          endpoint,
          canEvictRuntime: (expected) => canEvictRuntime(
            facade,
            inner,
            expected,
            [...liveStreamSessionIds],
          ),
        });
      },
      evict: async () => {
        await facade.dispose();
      },
    });
    idleByFacade.set(facade, idleController);
    if (configRestartable) {
      runtimeRestarters.set(key, {
        runtime: facade,
        localConfigAuthority,
        restart,
        withConfigRestart,
      });
    }
    if (localConfigAuthority) localConfigRuntimeKeys.add(key);
    stampRuntimeIdentity(facade, projectId, cwd);
    occupancyByFacade.set(facade, occupancy);
    return {
      facade,
      dispose: async () => {
        idleController?.stop();
        runtimeRestarters.delete(key);
        localConfigRuntimeKeys.delete(key);
        await teardownPhysical();
        warmRegistrationByFacade.get(facade)?.dispose();
        warmRegistrationByFacade.delete(facade);
        await settleAllOrThrow(
          [...runtimeEvictionListeners].map(async (listener) => listener(facade)),
        );
      },
    };
  };

  const stampRuntimeIdentity = (runtime: AgentRuntime, projectId: string, cwd: string) => {
    Object.defineProperty(runtime, "projectId", { value: projectId, configurable: true });
    Object.defineProperty(runtime, "cwd", { value: cwd, configurable: true });
  };

  type RuntimeRestartFingerprint = {
    authorityId: string;
    generation: number;
  };
  type RuntimeRestartState = Map<string, RuntimeRestartFingerprint>;
  let reconcileRuntimeForConfigRestart = async (
    sessionId: string,
    _runtime: AgentRuntime,
    _expected: RuntimeRestartFingerprint,
  ): Promise<{ safe: true } | { safe: false; reason: string }> => ({
    safe: false,
    reason: `session ${sessionId} restart reconciliation is not initialized`,
  });

  const runtimeRestarterEntries = (plan?: PendingRestartPlan) => {
    const entries = [...runtimeRestarters];
    if (!plan || plan.mode === "all") return entries;
    if (plan.mode === "exact") {
      return entries.filter(([key]) => plan.keys.has(key));
    }
    return entries.filter(([key, restarter]) =>
      restarter.localConfigAuthority || plan.keys.has(key));
  };

  const captureRuntimeRestartState = async (plan?: PendingRestartPlan): Promise<RuntimeRestartState> => {
    const state: RuntimeRestartState = new Map();
    const entries = runtimeRestarterEntries(plan);
    await settleAllOrThrow(entries.map(async ([key, restarter]) => {
      const endpoint = await restarter.runtime.endpoint?.();
      if (!endpoint) {
        throw Object.assign(
          new Error(`runtime ${key} endpoint identity is unavailable for config restart`),
          { code: "restart-deferred" },
        );
      }
      state.set(key, {
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
      });
    }));
    return state;
  };

  const restartRuntimeEntries = async (
    expected?: RuntimeRestartState,
    plan?: PendingRestartPlan,
  ): Promise<number> => {
    const entries = runtimeRestarterEntries(plan);
    const restarted = await settleAllOrThrow(entries.map(async ([key, restarter]) => {
      const prior = expected?.get(key);
      if (expected && !prior) {
        throw Object.assign(
          new Error(`runtime ${key} materialized after config restart capture`),
          { code: "restart-deferred" },
        );
      }
      if (prior) {
        const current = await restarter.runtime.endpoint?.().catch(() => undefined);
        if (
          current
          && (
            current.authorityId !== prior.authorityId
            || current.generation !== prior.generation
          )
        ) {
          // The config transaction holds every owned lifecycle replacement
          // lock, so drift here means the interlock was not established. A
          // generation number alone cannot prove which config was loaded.
          throw Object.assign(
            new Error(`runtime ${key} changed generation during config apply`),
            { code: "restart-deferred" },
          );
        }
      }
      const restart = activeConfigRestartCapabilities?.get(key);
      if (activeConfigRestartCapabilities && !restart) {
        throw Object.assign(
          new Error(`runtime ${key} is outside the config replacement interlock`),
          { code: "restart-deferred" },
        );
      }
      await (restart ?? restarter.restart)();
      return true;
    }));
    return restarted.filter(Boolean).length;
  };

  let activeConfigRestartCapabilities: ReadonlyMap<
    string,
    () => Promise<void>
  > | null = null;
  const withRuntimeReplacementInterlock = async <T,>(
    action: () => Promise<T>,
    plan?: PendingRestartPlan,
  ): Promise<T> => {
    runtimeCreationFenceDepth += 1;
    try {
      // A pool promise created before the synchronous fence may still be
      // installing its facade. Let it finish so it is included below.
      await openCodeRuntimes.settleCreates();
      const entries = runtimeRestarterEntries(plan);
      const capabilities = new Map<string, () => Promise<void>>();
      const acquire = async (index: number): Promise<T> => {
        const entry = entries[index];
        if (!entry) {
          activeConfigRestartCapabilities = capabilities;
          try {
            return await action();
          } finally {
            activeConfigRestartCapabilities = null;
          }
        }
        const [key, restarter] = entry;
        return restarter.withConfigRestart(async (restart) => {
          capabilities.set(key, restart);
          try {
            return await acquire(index + 1);
          } finally {
            capabilities.delete(key);
          }
        });
      };
      return await acquire(0);
    } finally {
      runtimeCreationFenceDepth -= 1;
    }
  };

  // Cold-boot `/api/models` (and the eager catalog warm-up below) fans out to
  // every project with Promise.allSettled. Spawning all `opencode serve`
  // processes at once OOMs/swap-thrashes the host — the Node event loop then
  // stalls in memory reclaim and HTTP stops answering. Cap concurrent first
  // spawns; cached lookups still share the same Promise.
  const maxConcurrentSpawns = Math.max(
    1,
    Number(process.env.POLYTH_RUNTIME_SPAWN_CONCURRENCY ?? 2) || 2,
  );
  let activeSpawns = 0;
  const spawnWaiters: Array<() => void> = [];
  const withSpawnSlot = async <T>(work: () => Promise<T>): Promise<T> => {
    // Re-check after every wake: a single release can race with a fresh
    // caller that saw the free slot first.
    while (activeSpawns >= maxConcurrentSpawns) {
      await new Promise<void>((resolve) => { spawnWaiters.push(resolve); });
    }
    activeSpawns += 1;
    try {
      return await work();
    } finally {
      activeSpawns -= 1;
      spawnWaiters.shift()?.();
    }
  };

  const occupancyOf = (runtime: AgentRuntime): SharedRuntimeOccupancy | undefined =>
    occupancyByFacade.get(runtime);

  const acquireOpenCodeRuntime = async (projectId: string, cwd?: string, sessionId?: string): Promise<{
    runtime: AgentRuntime;
    info: RuntimeAcquisitionInfo;
  }> => {
    // The `opencode.runtime` service reaches this without the harness registry.
    if (projects.isPeopleRoom(projectId)) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const dir = await cwdFor(projectId, cwd);
    const project = await projects.get(projectId);
    const spaceId = spaceGateway.resolveInternal(project?.spaceId).spaceId;
    const connectionId = project?.remote?.kind === "ssh" ? project.remote.connectionId : undefined;
    // The chat's acting person must be able to use the SSH connection, warm
    // runtime or not (§14.6); without one the project's binding decides.
    const ssh = connectionId ? svc<SshTransportService>("ssh") : undefined;
    if (connectionId && ssh) {
      await assertRemoteOpenCodeUsable(remoteOpenCodeAccess(ssh), { connectionId, spaceId, ...(sessionId ? { sessionId } : {}) });
    }
    const key = sharedRuntimePoolKey(projectId, dir, connectionId);
    if (isShuttingDown()) {
      const existing = openCodeRuntimes.peek(key);
      if (!existing) {
        throw Object.assign(
          new Error("runtime creation is fenced for shutdown"),
          { code: "shutting_down" },
        );
      }
      return { runtime: existing.value, info: { warmRuntimeHit: true } };
    }
    if (runtimeCreationFenceDepth > 0 && !openCodeRuntimes.busy(key)) {
      throw Object.assign(
        new Error("runtime creation is fenced for configuration restart"),
        { code: "restart-deferred" },
      );
    }
    const record = await runtimeDiagnostics.observe(key, { projectId, cwd: dir }, () =>
      openCodeRuntimes.acquire(key, async (occupancy) => withSpawnSlot(async () => {
        // Physical creation flight. Harness-cache beforeCreate may have run
        // before this acquire waited out a previous dispose; that dispose's
        // onEvict drops the overlay. Reconcile here so spawn sees the overlay
        // for THIS generation.
        if (capabilityController) {
          const project = await projects.get(projectId);
          const space = spaceGateway.resolveInternal(project?.spaceId);
          const context = {
            projectId,
            spaceId: space.spaceId,
            space,
            cwd: dir,
            remote: Boolean(project?.remote),
          };
          await reconcilePinnedHarness(capabilityController, harnesses, "opencode", context);
        }
        const localConfigAuthority = !(await projects.get(projectId))?.remote;
        const spawn = async () => {
          const inner = await spawnRuntime(projectId, dir);
          const built = facadeFor(
            key,
            projectId,
            dir,
            inner,
            true,
            localConfigAuthority,
            occupancy,
          );
          const runtimeSpawnMs = spawnTimingByRuntime.get(inner);
          if (runtimeSpawnMs !== undefined) spawnTimingByRuntime.set(built.facade, runtimeSpawnMs);
          if (localConfigAuthority) await refreshSafeBehavior();
          return { value: built.facade, dispose: built.dispose };
        };
        try {
          return await spawn();
        } catch (err) {
          if (!isTransportError(err)) throw err;
          return spawn();
        }
      })));
    // Register retention only after the physical owner committed creation.
    // A failed spawn/config preparation must not leave a policy entry behind.
    if (!warmRegistrationByFacade.has(record.value)) {
      const controller = idleByFacade.get(record.value)!;
      const registration = warmPolicy.register(key, spaceId, controller, () => {
        const state = record.occupancy.snapshot();
        return state.bindings > 0 || state.executions > 0
          || openCodeRuntimes.peek(key)?.value !== record.value || hasCanonicalRuntimeLease(record.value);
      });
      warmRegistrationByFacade.set(record.value, registration);
    }
    const runtimeSpawnMs = record.warmRuntimeHit ? undefined : spawnTimingByRuntime.get(record.value);
    return {
      runtime: record.value,
      info: {
        warmRuntimeHit: record.warmRuntimeHit,
        ...(runtimeSpawnMs !== undefined ? { runtimeSpawnMs } : {}),
      },
    };
  };

  const openCodePool: RuntimePool = {
    async forProject(projectId, cwd) {
      return (await acquireOpenCodeRuntime(projectId, cwd)).runtime;
    },
    async restartAll() {
      return restartRuntimeEntries();
    },
    onRestart(listener) {
      runtimeRestartListeners.add(listener);
      return { dispose: () => { runtimeRestartListeners.delete(listener); } };
    },
    onEvict(listener) {
      runtimeEvictionListeners.add(listener);
      return { dispose: () => { runtimeEvictionListeners.delete(listener); } };
    },
    bindSession(sessionId, runtime) {
      occupancyOf(runtime)?.acquireBinding(sessionId);
      idleByFacade.get(runtime)?.touch();
    },
    unbindSession(sessionId, runtime) {
      const occupancy = occupancyOf(runtime);
      if (!occupancy) return;
      occupancy.releaseBinding(sessionId, {
        abandonExecution: !occupancy.snapshot().accepting,
      });
      idleByFacade.get(runtime)?.touch();
    },
  };
  const runtimeStorageMaintenance = createRuntimeStorageMaintenance({
    root: openCodeRuntimesDir,
    pool: openCodeRuntimes,
    storageKey: openCodeRuntimeId,
    poolKey: sharedRuntimePoolKey,
    withReferencesLease: (projectId, cwd, work) => store.withRuntimeStorageLease(projectId, cwd, work),
    shuttingDown: isShuttingDown,
  });
  services.provide(serverServiceKey("opencode.storage-maintenance"), { snapshot: runtimeStorageMaintenance.snapshot });
  // The desktop supplies its pinned download as the bundled binary. Expose the
  // effective source so backend-opencode can register that Polyth-owned runtime
  // as an Auto fallback instead of preempting a harness the user installed and
  // authorized on the host.
  services.provide(
    serverServiceKey<"bundled" | "configured">("opencode.binary-source"),
    opts.opencode?.binarySource ?? "configured",
  );
  services.provide(serverServiceKey("opencode.runtime"), async (context: HarnessContext) => {
    const { runtime, info } = await acquireOpenCodeRuntime(context.projectId, context.cwd, context.sessionId);
    // Resolution may start the physical runtime during discovery, then the
    // factory looks it up again with this same acquisition context. Retain
    // that cold evidence rather than mislabeling the whole lookup as warm.
    openCodeAcquisitionInfo.observe(context, runtime, info);
    return runtime;
  });
  services.provide(
    serverServiceKey<NonNullable<HarnessProvider["releaseExecution"]>>("opencode.runtime.release-execution"),
    async (context, binding, operationId) => {
      if (context.remote || process.platform !== "linux") {
        return { kind: "rejected", code: "unsupported", message: "local Linux runtime authority required" };
      }
      const localStateKey = openCodeRuntimeId(context.projectId, context.cwd);
      return releaseProcessExecution(
        join(openCodeRuntimesDir, localStateKey, "opencode.pid.json.supervisor.json"),
        binding,
        operationId,
      );
    },
  );
  services.provide(serverServiceKey<{
    onRestart(listener: (runtime: AgentRuntime) => void | Promise<void>): Disposable;
  }>("opencode.runtime.events"), {
    onRestart: (listener) => openCodePool.onRestart?.(async (runtime) => { await listener(runtime); })
      ?? { dispose() {} },
  });
  const isInstanceOwnerAccount = (userId: string, spaceId: string | undefined): boolean => {
    if (userId.startsWith("system:")) return false;
    // A pre-canonical installation has one person, who owns it.
    if (!canonicalSecurity()) return true;
    if (!spaceId) return false;
    try {
      return (spaceGateway.resolver.forUser(userId, spaceId) as { instanceOwner?: boolean }).instanceOwner === true;
    } catch {
      return false;
    }
  };
  // People separation (Spaces §14.7): whose identity a process started for a
  // person takes. One decision for harnesses, terminals and bounded shell runs.
  const peopleSeparation = createPeopleSeparation({
    dataDir,
    isInstanceOwner: isInstanceOwnerAccount,
    separated: (userId) => accountLimitSeparated(limitsForUser(userId)),
  });
  // Processes kept ready for the next new chat (multi-harness.md, "A process
  // kept ready"): each is noted here before it starts.
  const standbyLedger = createStandbyLedger(join(dataDir, "standby-runtimes.json"));
  const harnessPool = createHarnessPool({
    registry: harnesses,
    legacyHarnessId: "opencode",
    standby: {
      allow: () => !isShuttingDown() && hostHasMemoryToSpare(),
      spare: () => hostHasProcessorToSpare(),
      ledger: standbyLedger,
      log: (message) => console.warn(`[polyth] ${message}`),
      ...(process.env.POLYTH_TRACE_STANDBY === "1" ? { trace: (message: string) => console.log(`[polyth] ${message}`) } : {}),
      // What was staged for a reserved id no chat took.
      discarded: (context) => { capabilityController?.release(context); },
    },
    acquisitionInfo: (_provider, context, runtime) => openCodeAcquisitionInfo.get(context, runtime),
    async context(projectId, cwd, sessionId) {
      const project = await projects.get(projectId);
      const space = spaceGateway.resolveInternal(project?.spaceId);
      // The acting person lets contextual tools offer only what they can use;
      // the list is minted with the runtime, calls resolve the actor again.
      const actorUserId = sessionId ? (await store.projection(sessionId))?.actor?.userId : undefined;
      return {
        projectId, spaceId: space.spaceId, space, cwd: await cwdFor(projectId, cwd), sessionId, remote: Boolean(project?.remote),
        ...(actorUserId ? { actorUserId } : {}),
      };
    },
    async releaseRuntime(runtime, dispose) {
      const occupancy = occupancyOf(runtime)?.snapshot();
      if (occupancy && (occupancy.bindings > 0 || occupancy.executions > 0)) return;
      await dispose();
    },
    async beforeCreate(provider, context) {
      refreshWindowsPath();
      const launchRevision = capabilityController
        ? { launchRevision: (await capabilityController.reconcile(provider, context)).desiredRevision }
        : {};
      // The chat's shell reaches the same tools through `polyth-tools`.
      const tools = capabilityController?.launchEnv(context, provider.descriptor.id);
      // A local process for a person who does not own the installation takes
      // its Git/GitHub/SSH identity from their own home, not from the host.
      const personHome = context.remote ? undefined : peopleSeparation.homeFor(context.actorUserId, context.spaceId);
      // Read from the chat's row for every new runtime, never from the chat.
      const bare = await capabilityController?.withoutAccountConnectors(context, provider.descriptor.id)
        ? { ...launchRevision, withoutAccountConnectors: true as const } : launchRevision;
      // A test suite the agent runs drives the browser this server already
      // uses, instead of searching the disk for one or downloading its own.
      const chromium = context.remote ? null : await findChromiumExecutable().catch(() => null);
      if (!tools && !personHome && !chromium) return bare;
      // Where the host can contain files too, the process starts in the
      // person's sandbox. It sees the tools' launchers and this chat's own
      // grant folder, never the other chats' grants.
      const policy = personHome ? peopleSeparation.sandboxFor(personHome) : undefined;
      if (policy && !provider.descriptor.personSandbox) {
        // A harness that has not named its folders cannot start in there, and
        // "their files are closed" must hold for every chat of the person:
        // refuse, rather than run this one on the host.
        throw Object.assign(new Error(`${provider.descriptor.name} cannot run for a person who is kept apart on this server yet. Choose another assistant, or ask the owner.`), { code: "forbidden" });
      }
      const grantFile = tools?.env.POLYTH_TOOLS_GRANT_FILE;
      // The project's folders as the registry names them: the launch mounts
      // one of those, never the working directory it was handed.
      const launchProject = policy ? await projects.get(context.projectId) : undefined;
      const sandbox = policy
        ? {
          policy,
          projectRoots: launchProject ? projectRepositories(launchProject).map((repository) => repository.path) : [],
          readOnly: [...(tools?.pathPrepend ?? []), ...(grantFile ? [dirname(grantFile)] : [])], readWrite: [],
        }
        : undefined;
      return {
        ...bare,
        launchEnv: {
          // A person's sandbox may not reach the browser's own files.
          env: { ...(chromium && !policy ? { POLYTH_CHROMIUM_PATH: chromium } : {}), ...tools?.env },
          pathPrepend: tools?.pathPrepend ?? [],
          ...(personHome ? { personHome } : {}), ...(sandbox ? { sandbox } : {}),
        },
      };
    },
    allowProviderUnregistration: isShuttingDown,
  });
  hasCanonicalRuntimeLease = harnessPool.hasSessionLease;
  const acquireWorkspaceRuntime = async <T,>(projectId: string, cwd: string | undefined, action: () => Promise<T>): Promise<T> => {
    const dir = await cwdFor(projectId, cwd);
    const project = await projects.get(projectId);
    const connectionId = project?.remote?.kind === "ssh" ? project.remote.connectionId : undefined;
    return warmPolicy.acquire(sharedRuntimePoolKey(projectId, dir, connectionId), action);
  };
  const runtimes: RuntimePool = {
    ...harnessPool,
    forSession: (projection, cwd, targetHarnessId) => acquireWorkspaceRuntime(projection.projectId, cwd, () => harnessPool.forSession(projection, cwd, targetHarnessId)),
    forProject: (projectId, cwd, targetHarnessId) => acquireWorkspaceRuntime(projectId, cwd, () => harnessPool.forProject(projectId, cwd, targetHarnessId)),
    async retireSession(sessionId) {
      try { await harnessPool.retireSession(sessionId); }
      finally { warmPolicy.activity(); }
    },
    async retireWorkspace(cwd) {
      try { await harnessPool.retireWorkspace(cwd); }
      finally { warmPolicy.activity(); }
    },
    forgetSession(sessionId) {
      harnessPool.forgetSession(sessionId);
      warmPolicy.activity();
    },
    restartAll: openCodePool.restartAll,
    onRestart: openCodePool.onRestart,
    onEvict: openCodePool.onEvict,
    bindSession: openCodePool.bindSession,
    unbindSession: openCodePool.unbindSession,
  };
  openCodePool.onEvict?.(async (runtime) => {
    try {
      harnessPool.forgetRuntime(runtime);
    } catch (err) {
      console.warn("[polyth] harness pool forgetRuntime on evict skipped", err);
    }
    if (!capabilityController) return;
    const projectId = (runtime as AgentRuntime & { projectId?: string }).projectId;
    const cwd = (runtime as AgentRuntime & { cwd?: string }).cwd;
    if (!projectId || !cwd) return;
    try {
      const project = await projects.get(projectId);
      const space = spaceGateway.resolveInternal(project?.spaceId);
      // Physical OpenCode eviction — not a session occupancy release.
      capabilityController.release({
        spaceId: space.spaceId,
        space,
        projectId,
        cwd,
        remote: Boolean(project?.remote),
      }, "opencode");
    } catch (err) {
      console.warn("[polyth] capability overlay release on evict skipped", err);
    }
  });
  // The server catalog cache and the harness snapshot cache both hold model
  // lists, so they are invalidated as one: a stale half is what makes "only
  // some models show up" survive until a restart.
  let invalidateModelCatalog = (): void => {};
  openCodePool.onRestart?.(async () => { harnesses.invalidate({ harnessId: "opencode" }); invalidateModelCatalog(); });
  const runtimeCatalog = createRuntimeCatalog({
    projects,
    runtimes,
    enrichModels: async (models) => svc<{
      enrich(models: readonly import("@polyth/contracts").ModelDescriptor[]): Promise<import("@polyth/contracts").ModelDescriptor[]>;
    }>("models.context")?.enrich(models) ?? [...models],
    onModelsInvalidated: () => harnesses.invalidate({ harnessId: "opencode" }),
    invalidateHarness: (harnessId) => harnesses.invalidate({ harnessId }),
  });
  invalidateModelCatalog = () => runtimeCatalog.invalidateModels();
  // The aggregate is built from registry discoveries and kept without a
  // lifetime. When a later discovery lists something else (a provider added or
  // removed in the harness's own configuration, a CLI update), the aggregate
  // built from the earlier one is no longer what the harness offers.
  harnesses.onCatalogChange(() => runtimeCatalog.invalidateModels());
  services.provide(SERVER_RUNTIME_CATALOG, {
    invalidateModels: () => runtimeCatalog.invalidateModels(),
    models: (options) => runtimeCatalog.models(options),
  });

  const parseModel = (raw?: string) => {
    if (!raw || !raw.includes("/")) return undefined;
    const i = raw.indexOf("/");
    return { providerID: raw.slice(0, i), modelID: raw.slice(i + 1) };
  };

  // --- goals workflow package (listens on the turn seam, never touches the
  // loop). The service itself lives in its own package and is resolved lazily.
  const trackWorkflow = () =>
    svc<{ completeForSession(sessionId: string): Promise<unknown> }>("tracks.workflow");
  const goalService = () => svc<GoalServiceForCore>("goals");
  const ensureGoalState = async (sessionId: string) => {
    const goals = goalService();
    if (!goals) return null;
    const known = goals.get(sessionId);
    if (known) return known;
    return goals.rehydrate(sessionId, await store.events(sessionId)); // survives restart
  };

  // Streaming dictation: the settings live here (server-owned data
  // dir); the dictation package builds its adapter from them on every call.
  const voiceSettings = createVoiceSettings({ file: `${dataDir}/voice.json` });
  provideService("voice.settings", voiceSettings);

  // --- behavior instructions, MCP config, managed plugins (adapter-applied)
  const pendingOpenCode = createOpenCodePendingService({
    canRestart: async (captured, plan) => {
      const expected = captured as RuntimeRestartState | undefined;
      const selectedKeys = new Set(runtimeRestarterEntries(plan).map(([key]) => key));
      // Sequential, first refusal wins: a workspace can hold hundreds of
      // sessions, and assessing them all at once is a reconcile storm.
      for (const projection of await store.projections()) {
        const project = await projects.get(projection.projectId);
        const cwd = projection.worktreePath ?? project?.path ?? process.cwd();
        const connectionId = project?.remote?.kind === "ssh" ? project.remote.connectionId : undefined;
        const key = sharedRuntimePoolKey(projection.projectId, cwd, connectionId);
        // A scoped restart (runtime-capabilities for one physical target)
        // must not be blocked by an unrelated project's live session — only
        // sessions on the restarting target(s) need to be safety-checked.
        if (!selectedKeys.has(key)) continue;
        const restarter = runtimeRestarters.get(key);
        if (!restarter) continue;
        const fingerprint = expected?.get(key);
        if (!fingerprint) {
          return {
            safe: false as const,
            reason: `runtime ${key} was not captured before config restart`,
          };
        }
        // Sharing the workspace key is not sharing the runtime: per-session
        // harnesses (Claude, Codex, Pi, ...) and older OpenCode generations
        // are bound elsewhere, and this restart cannot touch them. Reconciling
        // them against the OpenCode facade reads as a binding mismatch, marks
        // every one epoch-pending and replaces its native session.
        if (restartAssessmentSkips(projection, fingerprint)) continue;
        const assessment = await reconcileRuntimeForConfigRestart(
          projection.id,
          restarter.runtime,
          fingerprint,
        );
        if (!assessment.safe) return assessment;
      }
      return { safe: true as const };
    },
    withAdmissionBarrier: (action, plan) =>
      admissionBarrier.run(() => withRuntimeReplacementInterlock(action, plan)),
    captureRestartState: (plan) => captureRuntimeRestartState(plan),
    restart: (state, plan) => restartRuntimeEntries(state as RuntimeRestartState | undefined, plan),
  });
  const configApplier = createDeferredConfigApplier(directConfigApplier, pendingOpenCode);
  provideService(
    "opencode.configuration-status",
    (context: HarnessContext): HarnessConfigurationMetadata | undefined =>
      inspectOpenCodeConfiguration(pendingOpenCode, context),
  );
  const credentialAudit = createAuditSink();
  const secureSafe = createSecureSafeService({
    dataDir,
    onChanged: () => refreshSafeBehavior(),
    onResolved: ({ space, projectId, handles }) => {
      if (!space) return;
      for (const handle of handles) {
        credentialAudit.record(space, AUDIT.secretResolved, {
          resource: { kind: "credential", id: handle },
          detail: { projectId },
        });
      }
    },
  });
  // Package-owned behavior sections (e.g. the Todos rule), appended after the
  // host-owned credential boundary.
  const behaviorSections = createBehaviorSectionRegistry();
  const serverBehaviorSections = (): BehaviorSection[] => {
    const text = secureSafeBehaviorSection(`${dataDir}/forbidden-config.json`, secureSafe.manifest());
    return [
      { id: "credential-boundary", owner: "secure-safe", title: behaviorSectionTitle(text, "Credential boundary"), text, locked: true },
      ...behaviorSections.sections(),
    ];
  };
  const reconcileLive = async (): Promise<void> => {
    if (!capabilityController) return;
    await capabilityController.reconcileAllActiveTargets();
  };
  const reprojectBehavior = async (): Promise<void> => {
    try {
      await reconcileLive();
    } catch (err) {
      console.warn("[polyth] behavior section refresh skipped", err);
    }
  };
  services.provide(SERVER_BEHAVIOR_SECTIONS, behaviorSections.registry(reprojectBehavior));
  // The one package policy that may leave Polyth's own context out
  // (`CONTEXT_SOURCES`), consulted by capability provisioning.
  const contextSources = createContextSourceStates();
  services.provide(CONTEXT_SOURCES, {
    setPolicy: (owner, policy) => contextSources.setPolicy(owner, policy),
    changed: reprojectBehavior,
    async report(scope) {
      if (!capabilityController) return [];
      const spaceId = scope.space.spaceId;
      // A project of another Space reports like no project at all, so the
      // answer never confirms that it exists.
      const found = scope.projectId ? await projects.get(scope.projectId) : undefined;
      const project = found && spaceGateway.resolveInternal(found.spaceId).spaceId === spaceId ? found : undefined;
      const session = project && scope.sessionId ? await store.projection(scope.sessionId) : undefined;
      return capabilityController.contextReport({
        space: scope.space,
        spaceId,
        projectId: project?.id ?? "__default__",
        cwd: project?.path ?? process.cwd(),
        remote: Boolean(project?.remote),
        ...(session && session.projectId === project?.id ? { sessionId: scope.sessionId } : {}),
      }, scope.harnessId);
    },
    async perChat(scope) {
      if (!capabilityController) return true;
      const spaceId = scope.space.spaceId;
      const found = await projects.get(scope.projectId);
      const project = found && spaceGateway.resolveInternal(found.spaceId).spaceId === spaceId ? found : undefined;
      return capabilityController.perChat({
        space: scope.space,
        spaceId,
        projectId: project?.id ?? "__default__",
        cwd: project?.path ?? process.cwd(),
        remote: Boolean(project?.remote),
      }, scope.harnessId);
    },
  });
  // Package-owned steps of a chat's start (`SessionStartRequest.extensions`).
  const sessionStartSteps = createSessionStartStepRegistry();
  services.provide(SESSION_START_STEPS, sessionStartSteps);
  // Package-owned per-turn context blocks (`TURN_CONTEXT`); the Space is
  // resolved server-side, never from the message.
  const turnContext = createTurnContextRegistry({ space: (spaceId) => spaceGateway.resolveInternal(spaceId) });
  services.provide(TURN_CONTEXT, turnContext);
  const behavior = createBehaviorService({
    file: `${dataDir}/behavior.md`,
    policyFile: `${dataDir}/behavior-policy.json`,
    onChanged: reconcileLive,
    sections: serverBehaviorSections,
    toolSilenceMinutes: (spaceId) =>
      (svc<NonNullable<SessionDeps["toolSilence"]>>("permissions.tool-silence")?.limitMs(spaceId, Date.now()) ?? 600_000) / 60_000,
  });
  // Read and change global instructions from a chat. Only the instance
  // owner's own turn may change them, and a person approves every change.
  for (const tool of createBehaviorAgentTools({
    behavior,
    isInstanceOwner: isInstanceOwnerAccount,
  })) capabilityContributions.register("polyth", tool);
  // Every settings page, for agents to read and, once the person allows it,
  // change (settings-tree.md). Packages add theirs as they are enabled.
  const settingsTree = createServerSettingsTree({
    handler: () => httpHandlerRef!,
    personSpace: (userId, spaceId) => userId
      ? spaceGateway.resolver.forUser(userId, spaceId)
      // A pre-canonical installation has one person; elsewhere nobody is meant.
      : canonicalSecurity() ? undefined : spaceGateway.resolveInternal(spaceId),
    isInstanceOwner: isInstanceOwnerAccount,
    requestPermission: (request) => requestAgentToolPermission!(request),
    unattended: () => services.get(UNATTENDED_SETTINGS_ASKS),
  });
  services.provide(SERVER_SETTINGS_TREE, settingsTree.service);
  capabilityContributions.register("polyth", settingsTree.tool);
  refreshSafeBehavior = async () => {
    try {
      await reconcileLive();
    } catch (err) {
      console.warn("[polyth] Credential Vault behavior refresh skipped", err);
    }
  };
  await secureSafe.syncForbiddenConfig();
  // Person-owned MCP servers (§14.6) use host.people, built further down.
  let personalMcpPeople: import("@polyth/plugins").PeopleHost | undefined;
  const mcp = createMcpConfigService({
    dataDir,
    deployment: spaceGateway.deployment,
    defaultSpaceId: spaceGateway.resolveInternal().spaceId,
    assertProject: (space, projectId) => {
      if (projects.spaceOfProject(projectId) !== space.spaceId) {
        throw Object.assign(new Error("project not found"), { code: "not-found" });
      }
    },
    projectForProbe: (space, projectId) => projects.forSpace(space).get(projectId),
    onChanged: async (space) => {
      await capabilityController?.reconcileSpace(space);
    },
    people: () => personalMcpPeople,
    privateOwner: privateSessionOwner,
    // The page's own origin when it is https: the browser comes back to where
    // the person is signed in. Otherwise the configured one, or this computer.
    signInOrigin: (requested) => (requested?.startsWith("https://") && URL.canParse(requested) ? new URL(requested).origin : undefined)
      ?? services.get(SERVER_APPLICATION_SURFACE)?.publicOrigin?.() ?? `http://127.0.0.1:${port}`,
    liveSpace: (space) => canonicalSecurity() ? spaceGateway.resolver.forUser(space.userId, space.spaceId) : space,
    relay: () => mcpRelay,
  });
  const mcpRelay = createMcpRelay({
    key: mcpRelayKey(dataDir),
    origin: () => `http://127.0.0.1:${port}`,
    resolve: (claims) => mcp.relayTarget(spaceGateway.resolveInternal(claims.spaceId), claims),
  });
  cleanupProjectCapabilities = (project) => {
    if (!project.spaceId) return;
    const space = spaceGateway.resolveInternal(project.spaceId);
    mcp.removeProject(space, project.id);
    svc<{ removeProject(space: import("@polyth/contracts").SpaceContext, projectId: string): void }>("skills")
      ?.removeProject(space, project.id);
  };

  // Provider/model visibility: seeds from opencode.json (disabled_providers +
  // provider blacklists), then mirrors every toggle back to it. The toggles
  // themselves are account-owned (see {@link VisibilityAccounts}); the host
  // store is the physical OpenCode mirror plus the migration seed for accounts
  // that predate the synced `modelVisibility` section. `clientSettings` is
  // created later in boot, so the port resolves it lazily on first use.
  let clientSettingsForVisibility: ReturnType<typeof createClientSettings> | undefined;
  /** The account store is created later in boot; a visibility read or write
   *  that reaches this port before then is a boot-order bug, not a reason to
   *  silently fall back to another account's list. */
  const requireClientSettings = (): ReturnType<typeof createClientSettings> => {
    if (!clientSettingsForVisibility) {
      throw Object.assign(new Error("client settings are not available yet"), { code: "unavailable" });
    }
    return clientSettingsForVisibility;
  };
  const visibility = createModelVisibilityService({
    file: `${dataDir}/model-visibility.json`,
    applier: configApplier,
    accounts: {
      read: (userId) => {
        const section = requireClientSettings().get(userId).settings.modelVisibility;
        return section === undefined ? undefined : parseVisibility(section);
      },
      write: (userId, state) => {
        if (!userId) return false;
        requireClientSettings().patchSection(userId, "modelVisibility", state);
        return true;
      },
      states: () => requireClientSettings().userIds()
        .map((userId) => requireClientSettings().get(userId).settings.modelVisibility)
        .map((section) => section === undefined ? undefined : parseVisibility(section)),
    },
    // Another client of the same account must see the change without a reload.
    onAccountChange: (userId) => {
      broadcast.clientSettingsChanged?.(userId, requireClientSettings().get(userId));
    },
  });
  await visibility.seed();

  // An empty Polyth MCP store adopts whatever OpenCode already has configured,
  // so the settings page reflects reality instead of an empty list. Adoption is
  // default-Space + local-trusted only.
  const defaultSpace = spaceGateway.resolveInternal();
  if (spaceGateway.deployment === "local-trusted" && mcp.list(defaultSpace).length === 0) {
    try {
      for (const entry of mcpEntriesFromBackendConfig(await configApplier.readConfig())) {
        await mcp.create(defaultSpace, entry).catch((err: unknown) =>
          console.warn(`[polyth] MCP seed skipped for "${entry.name}"`, err));
      }
    } catch (err) {
      console.warn("[polyth] MCP seed from backend config skipped", err);
    }
  }
  const holdingPurposes = new Set<string>();
  const purposeHoldsOutgoing = (purpose: string): boolean => holdingPurposes.has(purpose);
  let requestAgentToolPermission:
    RuntimeEpochSessionService["requestAgentToolPermission"] | undefined;
  let awaitsRewording: RuntimeEpochSessionService["awaitsRewording"] | undefined;
  let resolveAgentToolSession: RuntimeEpochSessionService["resolveAgentToolSession"] | undefined;
  let requestAgentToolSecret: RuntimeEpochSessionService["requestAgentToolSecret"] | undefined;
  const agentTools = createAgentToolBridge({
    executor: (id) => capabilityContributions.executor(id),
    contribution: (id) => capabilityContributions.contribution(id),
    outputCache,
    actorOf: async (sessionId) => (await store.projection(sessionId))?.actor?.userId,
    takeNotices: async (grant, runtimeSessionId) => {
      const sessionId = await resolveAgentToolSession?.({ ...grant, runtimeSessionId });
      return sessionId ? sessionsImpl?.takeNotices?.(sessionId, "tool") : undefined;
    },
    requestSecret: (sessionId, request, tool, signal) => {
      if (!requestAgentToolSecret) {
        return Promise.reject(Object.assign(new Error("Credential Vault requests are unavailable"), { code: "unsupported" }));
      }
      return requestAgentToolSecret(sessionId, request, tool, signal);
    },
    resolveSession: (grant, runtimeSessionId) => resolveAgentToolSession?.({ ...grant, runtimeSessionId }) ?? Promise.resolve(undefined),
    requested: async (tool, grant) => {
      const event = await store.append(grant.sessionId!, "package-tool/requested", {
        toolId: tool.id, toolName: tool.name, owner: tool.owner,
      }, { ignorable: true, producerPlugin: tool.owner });
      broadcast.event(event);
    },
    authorize: async (tool, grant, signal, input) => {
      const ownerAllowed = (() => {
        if (tool.owner === "polyth") return true;
        try {
          const space = spaceGateway.resolveInternal(grant.spaceId);
          const managed = svc<import("@polyth/plugins").PluginRegistry>("plugins.managed");
          if (managed?.has(tool.owner)) {
            const storage = createSpaceStorage(space.storageDir);
            if (managed.detail(tool.owner, storage).runtimeKind === "sandboxed") return false;
            return managed.isEnabled(tool.owner, storage);
          }
          const known = packageRegistry.get(tool.owner);
          return known ? known.enabled : true;
        } catch {
          return false;
        }
      })();
      if (!ownerAllowed) return "deny";
      const permissions = svc<{
        evaluate(permission: string, patterns: string[], projectId?: string, sessionId?: string): "allow" | "deny" | "ask";
      }>("permissions");
      if (tool.trust === "pure" && tool.mutating === false) {
        return permissions?.evaluate("package-tool", [tool.id], grant.projectId, grant.sessionId) === "deny"
          ? "deny"
          : "allow";
      }
      const guardedSpace = spaceHasGuardedMember(grant.spaceId);
      const rawVerdict = permissions?.evaluate("package-tool", [tool.id], grant.projectId, grant.sessionId) ?? "ask";
      // Guarded Spaces never act on standing approvals or tool auto-approve,
      // and a global-instructions change never acts on an allow rule.
      const verdict = (guardedSpace || alwaysAsksPerson(tool.id)) && rawVerdict === "allow" ? "ask" : rawVerdict;
      let storage: ReturnType<typeof createSpaceStorage> | undefined;
      try {
        storage = createSpaceStorage(spaceGateway.resolveInternal(grant.spaceId).storageDir);
      } catch {
        storage = undefined;
      }
      const leavesMatter = Boolean(tool.outgoing)
        && (!grant.sessionId || await withinMatter((id) => store.projection(id), grant.sessionId));
      // Read whole, may be changed and is held once it asks, as in a matter.
      const readWhole = leavesMatter || (Boolean(tool.outgoing)
        && await holdsOutgoing((id) => store.projection(id), grant.sessionId, purposeHoldsOutgoing));
      // The very arguments that will run: a person's change replaces them, and
      // whatever is asked about the call afterwards is asked about the new ones.
      let current = input;
      const editing = readWhole && input && !guardedSpace ? capabilityContributions.contribution(tool.id)?.edit : undefined;
      const edit: OutgoingEditor | undefined = editing && {
        fields: () => editing.fields(current!),
        input: () => current!,
        apply(changes) {
          current = editing.apply(current!, changes);
          return redactToolInput(current, tool.inputSchema);
        },
      };
      const permissionRequester = requestAgentToolPermission;
      const summary = input
        ? tool.id === VAULT_RUN_TOOL_ID
          ? vaultRunApprovalMetadata(input, grant.cwd)
          : tool.id === BEHAVIOR_UPDATE_TOOL_ID
            ? behaviorUpdateApprovalMetadata(input)
            : summarizeToolInput(input)
        : undefined;
      return authorizePackageToolAfterPermissions({
        tool,
        grant: {
          spaceId: grant.spaceId,
          projectId: grant.projectId,
          cwd: grant.cwd,
          ...(grant.harnessId ? { harnessId: grant.harnessId } : {}),
          ...(grant.sessionId ? { sessionId: grant.sessionId } : {}),
        },
        contribution: guardedSpace ? undefined : capabilityContributions.contribution(tool.id),
        permissionVerdict: verdict,
        ...(leavesMatter || (grant.sessionId && awaitsRewording?.(grant.sessionId, tool.name)) ? { personOnly: true } : {}),
        ...(tool.outgoing && input ? { input: redactToolInput(input, tool.inputSchema) } : {}),
        ...(readWhole && input && capabilityContributions.contribution(tool.id)?.about ? {
          // Looked up at each read, like the call itself: the tool may be
          // gone, and the account is the one of the person acting now.
          about: async (reading: AbortSignal) => {
            const about = capabilityContributions.contribution(tool.id)?.about;
            if (!about) throw new Error("the tool is no longer available");
            const actorUserId = grant.sessionId ? (await store.projection(grant.sessionId))?.actor?.userId : undefined;
            return about(current ?? input, {
              sessionId: grant.sessionId ?? "",
              signal: reading,
              projectId: grant.projectId,
              cwd: grant.cwd,
              spaceId: grant.spaceId,
              ...(actorUserId ? { actorUserId } : {}),
            });
          },
        } : {}),
        ...(edit ? { edit } : {}),
        storage,
        signal,
        ...(summary ? { metadata: summary } : {}),
        requestPermission: permissionRequester
          ? (input) => permissionRequester(input)
          : undefined,
      });
    },
  });
  capabilityController = createCapabilityProvisioningController({
    contributions: capabilityContributions,
    harnesses,
    behavior,
    mcp,
    file: `${dataDir}/capability-status.json`,
    packagesLeaving: () => packagesLeaving,
    contextSources,
    delegatedWorker: async (sessionId) => isDelegatedWorker(await store.projection(sessionId), sessionId),
    contributionAllowed: (owner, context) => {
      if (owner === "polyth") return true;
      const managed = svc<import("@polyth/plugins").PluginRegistry>("plugins.managed");
      if (managed?.has(owner)) {
        if (!context.space) return false;
        const storage = createSpaceStorage(context.space.storageDir);
        const detail = managed.detail(owner, storage);
        if (detail.runtimeKind === "sandboxed") return false;
        return managed.isEnabled(owner, storage);
      }
      const known = packageRegistry.get(owner);
      return known ? known.enabled : true;
    },
    onOpenCodeCapabilityRestart: (context, desiredRevision) => {
      // Stage synchronously. pending-restart is only raised for a live
      // physical generation, so `runtimeRestarters` already holds the exact
      // pool key (local or remote). An async `projects.get` here used to
      // leave applyAndRestart racing an empty queue.
      const fallback = sharedRuntimePoolKey(context.projectId, context.cwd);
      pendingOpenCode.stage({
        id: `runtime-capabilities:${context.spaceId}:${context.projectId}:${context.cwd}`,
        kind: "runtime-capabilities",
        label: "OpenCode runtime capabilities",
        desiredRevision,
        restartKeys: physicalRestartKeysFor(
          runtimeRestarters.keys(),
          context.projectId,
          context.cwd,
          fallback,
        ),
        apply: async () => {},
      });
    },
    onOpenCodeCapabilitySettled: (input) => {
      pendingOpenCode.settleRuntimeCapabilities(input);
    },
    tools: agentTools,
    toolsEndpoint: () => `http://127.0.0.1:${port}${AGENT_TOOLS_PATH}`,
    shellToolsDir: `${dataDir}/runtime/agent-tools`,
  });
  provideService("harness.provisioning", {
    status: (context: import("@polyth/contracts").HarnessContext, harnessId?: string) =>
      capabilityController!.status(context, harnessId),
    reconcileSpace: (space: Pick<import("@polyth/contracts").SpaceContext, "spaceId">) =>
      capabilityController!.reconcileSpace(space),
  });

  // Infrastructure seams consumed by discovered packages.
  provideService("mcp.project", mcp);
  provideService("secure-safe", secureSafe);
  provideService("plugins.config", configApplier);
  provideService("models.visibility", visibility);
  provideService("models.invalidate-catalog", () => { runtimeCatalog.invalidateModels(); });
  // The probe stays bound here so no feature package ever imports
  // backend-opencode; routes consuming it never learn OpenCode specifics.
  provideService("ssh.probe-runtime", async (connectionId: string) => {
    const ssh = svc<SshTransportService>("ssh");
    if (!ssh) {
      throw Object.assign(new Error("SSH support unavailable: the ssh package did not load"), { code: "unavailable" });
    }
    return probeRemoteOpenCode(ssh.host(connectionId));
  });
  provideService("ssh.install-runtime", async (connectionId: string) => {
    const ssh = svc<SshTransportService>("ssh");
    if (!ssh) {
      throw Object.assign(new Error("SSH support unavailable: the ssh package did not load"), { code: "unavailable" });
    }
    await installRemoteOpenCode(ssh.host(connectionId));
  });

  // Packages that report their own sessions' outcomes (agents) take over the
  // routine turn notifications of exactly those sessions.
  const requestOpen = async (sessionId: string, kind: "question" | "permission"): Promise<boolean> => {
    const counts = (await store.attentionFor([sessionId]))[sessionId];
    return ((kind === "question" ? counts?.questions : counts?.permissions) ?? 0) > 0;
  };
  const turnNotificationClaims = createTurnNotificationClaims<AttentionRequest & { questions?: import("@polyth/contracts").JsonObject[] }>({
    open: ({ sessionId, kind }) => requestOpen(sessionId, kind),
    announce: ({ sessionId, kind, requestId, questions }) => { pushNotifier.attention(sessionId, kind, requestId, questions); },
    stopping: isShuttingDown,
  });
  // --- Web push (VAPID keys minted once into the data dir) + the
  // notifier bridging the session service's attention/turn-stopped seam.
  // Auto-accepted permissions never reach this seam, so they never push.
  // Which device each person is using now: alerts and the phone's Live
  // Activity go only there while they work (pages report it over /ws).
  const devicePresence = createDevicePresence();
  const push = createPushService({
    file: `${dataDir}/push.json`,
    hasAccess: notificationAccess,
    activeDevice: devicePresence.activeDevice,
  });
  // NTF-01: durable inbox recorded at the ONE transition-tight seam — the
  // notifier's send sink, after buildPushPayload. Order per record: JSON
  // store commit → recipient-filtered WS broadcast → independent Web/native
  // push attempts. A transport failure keeps the durable row; a store failure
  // emits nothing (contained by the notifier's fire-and-forget boundary). /api/push/test calls
  // push.send directly and therefore never creates a centre row.
  const notifications = createNotificationStore({
    file: `${dataDir}/notifications.json`,
    hasAccess: notificationAccess,
  });
  // Each person's approved voice cues; a push names the matching one.
  const notificationSounds = createNotificationSounds({
    dataDir,
    spaceOf: ({ userId, spaceId }) => spaceGateway.store.requireMembership(userId, spaceId).space,
  });
  const nativePush = createNativePushService({
    file: `${dataDir}/native-push.json`,
    soundFor: notificationSounds.soundFor,
    // Phones register over Polyth Link; pushes go out through Polyth's push
    // service, or straight to APNs when this server's owner placed the app's key.
    // The workstation edition sends none (workstationPolicy.ts).
    relay: workstationPushDisabled(process.env) ? undefined : relaySender(process.env.POLYTH_NATIVE_PUSH_RELAY_ORIGIN),
    apns: workstationPushDisabled(process.env) ? () => undefined : apnsFromDir(`${dataDir}/native-push`),
    authority: () => svc<import("./nativePush.ts").NativePushAuthority>("tunnel.native-push"),
    activeDevice: devicePresence.activeDevice,
    // A Live Activity only ever reflects chats this person could open in the
    // navigator: same Space, visible project, readable row (as the WS fan-out).
    activityViews: async ({ userId, spaceId }, sessionIds) => {
      const views = new Map<string, import("./nativePush.ts").LiveActivityView>();
      const attention = await store.attentionFor(sessionIds, userId);
      for (const id of sessionIds) {
        const row = await store.projection(id);
        if (!row || row.spaceId !== spaceId || !projectVisibleToUser(userId, row.projectId) || !rowForReader(row, userId, spaceId)) continue;
        views.set(id, {
          status: row.status, backgroundWork: row.backgroundWork, resume: row.resume, lastTurnAt: row.lastTurnAt, updatedAt: row.updatedAt,
          ...(attention[id] ? { attention: attention[id] } : {}),
        });
      }
      return views;
    },
  });
  liveActivityTouched = nativePush.sessionTouched;
  devicePresence.subscribe(nativePush.presenceChanged);
  // One recipient's delivery leg (inbox row -> WS -> pushes); what the device
  // in use could not show is held for their other devices.
  const recipientDelivery = createRecipientDelivery({
    store: notifications, push, nativePush, presence: devicePresence,
    broadcast: (record, recipient) => broadcast.notification?.(record, recipient),
    readCursor: (account, sessionId) => store.personStates?.([sessionId], account.userId)[sessionId]?.readSeq,
    requestOpen,
  });
  // Notices from Spaces a person joined on other servers (Polyth Link).
  services.provide(SERVER_PERSON_NOTICES, {
    ...createPersonNotices({
      store: notifications, push, nativePush, presence: devicePresence,
      spacesOf: (userId) => spaceGateway.store.spacesFor(userId).map((space) => space.id)
        .filter((spaceId) => notificationAccess({ userId, spaceId })),
      broadcast: (record, recipient) => broadcast.notification?.(record, recipient),
    }),
    // A notice about this server (an invitation was used), not a chat's.
    notify: (account, notice) => {
      const payload: PushPayload = {
        kind: "message", sessionId: "", projectId: "", key: notice.key,
        title: notice.title, body: notice.body, tag: `polyth-${notice.key}`,
      };
      void deliverToRecipient(account, payload, {
        ...(notice.author ? { author: notice.author } : {}),
        settings: notice.settings,
      }).catch((error: unknown) => console.error("[polyth] server notice failed", error));
    },
  });
  const deliverToRecipient = async (...[recipient, payload, extra]: Parameters<RecipientDelivery>): Promise<void> => {
    await (await recipientDelivery.deliver(recipient, payload, extra))?.sent;
  };
  // Calendars a package can read for one person (server.calendar-sources).
  services.provide(SERVER_CALENDAR_SOURCES, createCalendarSources());
  // Spoken reminders a package files for one person (server.voice-notices).
  const noticeProjects = async ({ userId, spaceId }: { userId: string; spaceId: string }) => new Set(
    (await spaceServices(spaceGateway.resolver.forUser(userId, spaceId)).projects.list()).map((project) => project.id));
  const noticeChat = (sessionId: string) => store.projection(sessionId);
  const noticeMayRead = ({ userId, spaceId }: { userId: string; spaceId: string }, row: Parameters<typeof rowForReader>[0]) =>
    Boolean(rowForReader(row, userId, spaceId));
  // The buttons on those notices, answered by the package whose key prefix they carry.
  const noticeActionHandlers = createNoticeActionHandlers({ chat: noticeChat, mayRead: noticeMayRead, projects: noticeProjects });
  services.provide(SERVER_VOICE_NOTICES, createVoiceNotices({
    sounds: notificationSounds,
    soundsChanged: (account) => live?.notificationSoundsChanged(account),
    member: notificationAccess,
    chat: noticeChat,
    mayRead: noticeMayRead,
    projects: noticeProjects,
    deliver: recipientDelivery.deliver,
    actions: noticeActionHandlers,
    inbox: notifications,
    broadcast: (record, recipient) => broadcast.notification?.(record, recipient),
  }));
  // One provider-limit notice per recipient and limit window, however many
  // chats stop on it (read by the notifier's send sink below).
  const limitAnnouncements = createLimitAnnouncements();
  // A `person/message`: named people get kind `mention`; a conversation's
  // other participants get kind `message`. Access and mute are rechecked at
  // delivery, so a person who can no longer open the chat is never told.
  const deliverPersonMessage = async (input: {
    sessionId: string;
    seq: number;
    author: { userId: string; name?: string };
    text: string;
    mentions: Array<{ userId: string; name?: string }>;
    audience: Array<{ userId: string; name?: string }>;
    accessRequest?: { approver: { userId: string }; people: Array<{ userId: string; name?: string }> };
    chatRequest?: { approver: { userId: string }; action: "archive" | "delete" };
  }): Promise<void> => {
    const target = await store.projection(input.sessionId);
    if (!target || !target.spaceId) return;
    const spaceId = target.spaceId;
    const authorName = input.author.name?.trim() || input.author.userId;
    const sessionTitle = target.title || "Session";
    const excerpt = plainTextExcerpt(input.text, 200);
    const deliver = (
      person: { userId: string },
      kind: "mention" | "message",
      asked?: NonNullable<NotificationRecord["accessRequest"]>["people"],
      chatAction?: "archive" | "delete",
    ): void => {
      // Recheck at delivery: content never reaches someone outside the audience.
      if (!sessionAccess(person.userId, spaceId, input.sessionId)) return;
      // Read like a messenger: who and where in the title, the words in the body.
      const title = asked
        ? `${authorName} asks you to share · ${sessionTitle}`
        : chatAction === "archive" ? `${authorName} asks you to archive · ${sessionTitle}`
          : chatAction === "delete" ? `${authorName} asks you to delete · ${sessionTitle}`
            : kind === "mention" ? `${authorName} mentioned you · ${sessionTitle}` : `${authorName} · ${sessionTitle}`;
      const payload: PushPayload = {
        kind,
        sessionId: input.sessionId,
        title: plainTextExcerpt(title, 100),
        // A request without a note still says what it asks.
        body: excerpt || (chatAction === "archive" ? "Asks you to archive this chat"
          : chatAction === "delete" ? "Asks you to delete this chat" : sessionTitle),
        // One notification per chat: the service worker stacks a burst into
        // it (`chat`/`line`) instead of piling up one alert per message.
        tag: `polyth-people-${input.sessionId}`,
        key: `person-message:${input.sessionId}:${input.seq}:${asked ? "access-request" : chatAction ? "chat-request" : kind}`,
        projectId: target.projectId,
        chat: plainTextExcerpt(sessionTitle, 100),
        line: plainTextExcerpt(`${authorName}: ${excerpt}`, 160),
      };
      // The inbox row also names the author and chat, so a client can draw
      // who wrote it (identity colour, monogram) without parsing the title.
      // A request is a `mention`: it needs the same urgency and alert routing,
      // and a client that predates it still shows the message.
      const people = {
        author: { userId: input.author.userId, name: authorName },
        chat: plainTextExcerpt(sessionTitle, 100),
        ...(asked ? { accessRequest: { messageSeq: input.seq, people: asked } } : {}),
      };
      void deliverToRecipient({ userId: person.userId, spaceId }, payload, people).catch((error) => {
        console.error("[polyth] person message notification failed", error);
      });
    };
    for (const person of input.mentions) deliver(person, "mention");
    for (const person of input.audience) deliver(person, "message");
    if (input.accessRequest) {
      deliver(input.accessRequest.approver, "mention", input.accessRequest.people.map((person) => ({
        userId: person.userId,
        name: person.name?.trim() || person.userId,
      })));
    }
    // Asked as a mention, so it alerts like one on every client.
    if (input.chatRequest) deliver(input.chatRequest.approver, "mention", undefined, input.chatRequest.action);
  };
  const pushNotifier = createPushNotifier({
    send: async (payload) => {
      const { key, projectId } = payload;
      if (!key || !payload.sessionId || !projectId) {
        throw Object.assign(new Error("notification payload missing key/session/project"), { code: "invalid-input" });
      }
      // Ownership: the target session (when it still exists) must belong to
      // the payload's project before the record is published.
      const target = await store.projection(payload.sessionId);
      if (!target || target.projectId !== projectId || !target.spaceId) {
        throw Object.assign(new Error("notification target belongs to another project"), { code: "invalid-input" });
      }
      const recipient = await notifications.recipientForSession(payload.sessionId, { spaceId: target.spaceId });
      if (!recipient) return;
      // A chat its recipient muted or archived for themselves no longer says
      // a turn ended; what needs their answer (a permission, a question) still
      // reaches them.
      if (QUIET_TURN_KINDS.has(payload.kind)) {
        const own = store.personStates([payload.sessionId], recipient.userId)[payload.sessionId];
        if (own?.muted === true || own?.archivedAt !== undefined) return;
      }
      // An exhausted provider limit reaches every chat on that account at
      // once. One notice per recipient and limit window: later chats stopping
      // on it add neither an inbox row nor a push. Keyed by the recipient so
      // two people who share a Space are never silenced for each other. The
      // episode is claimed before anything is awaited, so two chats stopping
      // together cannot both publish it.
      const audience = `${recipient.userId}\0${recipient.spaceId}`;
      if (payload.limitKey !== undefined) {
        if (limitAnnouncements.announced(audience, payload.limitKey)) return;
        limitAnnouncements.remember(audience, payload.limitKey, payload.limitUntil);
        try {
          await deliverToRecipient(recipient, payload);
        } catch (error) {
          limitAnnouncements.release(audience, payload.limitKey);
          throw error;
        }
        return;
      }
      // A session an automation started (an agent's own conversation) says so
      // on its row, so the inbox marks it apart from a person's chat.
      await deliverToRecipient(recipient, payload, sessionNoticeOrigin(target));
    },
    projection: (sessionId) => store.projection(sessionId),
    attention: async (sessionId) => (await store.attentionFor([sessionId]))[sessionId],
    // Bounded keyset paging backwards (indexed, size-capped): notification
    // content never replays a session log, and walks at most a few pages.
    tail: (sessionId, beforeSeq) => store.events(sessionId, 0, {
      limit: 80,
      maxBytes: 128 * 1024,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    }),
    watches: (sourceSessionId) => store.sessionWatches({ sourceSessionId }),
    // Long enough for the queue or a wake watch to start the next turn, so a
    // chat that keeps working is not announced as finished.
    settleMs: 2_000,
    claimed: turnNotificationClaims.turn,
  });

  // --- multirun/fusion/goals resolve the parent session's project/runtime
  // lazily through this binding, so they work for any session.
  const resolveSessionRuntime = (sessionId: string) =>
    resolveSessionRuntimeBinding(sessionId, { store, projects, runtimes });

  // --- autonomous package discovery. The session service is composed AFTER
  // the packages load (it consumes their services: permissions, git
  // worktrees, terminal shell, command expansion, attachment stat). Packages
  // capture this stable delegate; invoking it before composition finishes is
  // a package bug surfaced with an explicit error.
  let sessionsImpl: SessionService | null = null;
  const httpAdmission = createHttpAdmission();
  const lazySessions: SessionService = new Proxy({} as SessionService, {
    get(_target, property) {
      httpAdmission.assertLive();
      if (!sessionsImpl) {
        throw new Error(
          `session service accessed during package load (property "${String(property)}"); resolve it lazily inside onEnable or route handlers`,
        );
      }
      const value = Reflect.get(sessionsImpl, property) as unknown;
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(sessionsImpl)
        : value;
    },
  });

  const sessionWatches = createSessionWatchCoordinator({
    store,
    sessions: () => {
      if (!sessionsImpl) {
        throw Object.assign(new Error("session service is not composed yet"), { code: "unavailable" });
      }
      return sessionsImpl;
    },
    broadcast,
  });
  services.provide(SERVER_SESSION_WATCHES, sessionWatches);
  const waitOwners = createSessionWaitOwners();
  services.provide(SERVER_SESSION_WAIT_OWNERS, { register: waitOwners.register });
  // A watch on another chat is its durable row: without it nothing fires.
  waitOwners.register(({ spaceId, sessionId, id }) => store.deleteSessionWatch(id, { spaceId, targetSessionId: sessionId }));
  services.provide(SERVER_TURN_NOTICES, {
    take: async (sessionId) => sessionsImpl?.takeNotices?.(sessionId, "harness"),
  });

  // WS upgrade channels registered by packages (e.g. the terminal channel)
  // attach through this seam once the HTTP server exists — always BEFORE the
  // core session gateway, which aborts upgrades whose path it does not match.
  const httpServerCallbacks: Array<(ctx: HttpServerContext) => void> = [];
  let httpServerContext: HttpServerContext | null = null;
  const attachedHttpServers = new WeakSet<import("node:http").Server>();
  let httpHandlerRef: import("./http.ts").HttpHandler | null = null;
  const pairedSockets = new PairedSocketRegistry();
  const attachHttpChannels = (ctx: HttpServerContext): void => {
    if (attachedHttpServers.has(ctx.server)) return;
    attachedHttpServers.add(ctx.server);
    for (const cb of httpServerCallbacks) cb(ctx);
    live?.attach(ctx.server, {
      authorize: ctx.authorize,
      identity: ctx.identity,
      refreshPrincipal: ctx.refreshPrincipal,
      pairedSockets: ctx.pairedSockets,
    });
  };
  const onHttpServer = (cb: (ctx: HttpServerContext) => void): void => {
    httpServerCallbacks.push(cb);
    if (httpServerContext) cb(httpServerContext);
  };
  const startTunnelIngress = async (opts: {
    socketPath: string;
    secret: string;
    lookup(connectionId: string): Extract<import("@polyth/contracts").RequestIngress, { kind: "polyth-link" }> | null;
  }) => {
    if (!httpHandlerRef) {
      throw Object.assign(new Error("HTTP handler not ready"), { code: "unavailable" });
    }
    const handle = createTunnelIngress({
      handler: httpHandlerRef,
      secret: opts.secret,
      socketPath: opts.socketPath,
      lookup: opts.lookup,
      resolve: (request, ingress) => auth.resolve(request, ingress),
      attachChannels: attachHttpChannels,
      pairedSockets,
    });
    await handle.listen();
    return { close: () => handle.close() };
  };
  const queuedPairedResolvers: Array<(ingress: Extract<import("@polyth/contracts").RequestIngress, { kind: "polyth-link" }>) => import("@polyth/contracts").AuthPrincipal | null> = [];
  type PairedDeviceResolverFn = typeof queuedPairedResolvers[number];
  let attachLivePairedResolver: ((resolver: PairedDeviceResolverFn) => void) | null = null;
  const attachPairedDeviceResolver = (
    resolver: (ingress: Extract<import("@polyth/contracts").RequestIngress, { kind: "polyth-link" }>) => import("@polyth/contracts").AuthPrincipal | null,
  ): void => {
    queuedPairedResolvers.push(resolver);
    attachLivePairedResolver?.(resolver);
  };

  let companionResolver: import("./auth.ts").CompanionTokenResolver | null = null;
  let attachLiveCompanionResolver: ((resolver: import("./auth.ts").CompanionTokenResolver) => void) | null = null;
  const attachCompanionResolver = (resolver: import("./auth.ts").CompanionTokenResolver): void => {
    companionResolver = resolver;
    attachLiveCompanionResolver?.(resolver);
  };

  const smallModels = createSmallModelService(store, {
    modelCatalogStale: (signal) => { runtimeCatalog.modelsStale(signal); },
  });

  // Server-persisted, cross-device client preferences. Created here (ahead of
  // the settings route) so small-model generation can honour the model the user
  // picked in Settings → Sessions → Small Model, not just POLYTH_SMALL_MODEL.
  const clientSettings = createClientSettings({ file: `${dataDir}/client-settings.json` });
  clientSettingsForVisibility = clientSettings;
  services.provide(SERVER_MODEL_FAVORITES, {
    favorites: (userId) => modelFavoriteKeys(clientSettings.get(userId).settings),
  });
  const resolveSmallModel = (userId?: string): ({ providerID: string; modelID: string } & { harnessId?: string }) | undefined =>
    (userId ? smallModelPreference(clientSettings.get(userId).settings) : undefined)
    ?? smallModel();
  // "Delete failed startup sessions" is a synced client setting; every
  // server-side automatic removal honours the owning account's choice.
  const sessionAccounts: SessionAccountDeps = {
    spaceOf: (projection) => projection.spaceId ?? projects.spaceOfProject(projection.projectId),
    accountForSession: async (sessionId, spaceId) =>
      (await notifications.recipientForSession(sessionId, { spaceId }))?.userId,
    members: (spaceId) => spaceGateway.store.users()
      .map((user) => user.id)
      .filter((userId) => Boolean(spaceGateway.store.roleOf(userId, spaceId))),
    settingsFor: (userId) => clientSettings.get(userId).settings,
    projection: (sessionId) => store.projection(sessionId),
  };
  const failedStartupCleanupAllowed = createFailedStartupCleanupPolicy(sessionAccounts);

  const turnCompletedListeners = new Set<
    (event: { sessionId: string; assistantText: string; userId?: string }) => void | Promise<void>
  >();
  const packageNotify = createPackageNotify({
    projection: (sessionId) => store.projection(sessionId),
    registerSessionRecipient: (sessionId, recipient) => notifications.registerSessionRecipient(sessionId, recipient),
    recipientForSession: (sessionId, account) => notifications.recipientForSession(sessionId, account),
    report: (sessionId, kind, statusText, key, title) => pushNotifier.report(sessionId, kind, statusText, key, title),
  });
  services.provide(SESSION_ATTENTION_SERVICE, {
    waitingForPerson: (sessionId) => {
      if (!turnNotificationClaims.attention({ sessionId, kind: "question" })) pushNotifier.waitingForPerson(sessionId);
    },
    claimTurnNotifications: turnNotificationClaims.claim,
    notify: (sessionId, input) => {
      void packageNotify(sessionId, input).catch((error: unknown) => {
        console.error(`[polyth] package notification for ${sessionId} failed`, error);
      });
    },
  });
  services.provide(SERVER_TURN_COMPLETION_BUS, {
    subscribe(listener) {
      turnCompletedListeners.add(listener);
      return { dispose: () => { turnCompletedListeners.delete(listener); } };
    },
  });
  const turnStoppedListeners = new Set<
    (event: { sessionId: string; reason: "completed" | "aborted" | "error" }) => void | Promise<void>
  >();
  const turnStartedListeners = new Set<(event: { sessionId: string; turnId: string }) => void | Promise<void>>();
  services.provide(SERVER_TURN_STARTED_BUS, {
    subscribe(listener) {
      turnStartedListeners.add(listener);
      return { dispose: () => { turnStartedListeners.delete(listener); } };
    },
  });
  const publishTurnStarted = (sessionId: string, turnId: string): void => {
    for (const listener of [...turnStartedListeners]) {
      void Promise.resolve()
        .then(() => listener({ sessionId, turnId }))
        .catch((error) => console.error("[polyth] package turn start listener failed", error));
    }
  };
  services.provide(SERVER_TURN_STOPPED_BUS, {
    subscribe(listener) {
      turnStoppedListeners.add(listener);
      return { dispose: () => { turnStoppedListeners.delete(listener); } };
    },
  });
  const publishTurnStopped = (sessionId: string, reason: "completed" | "aborted" | "error"): void => {
    for (const listener of [...turnStoppedListeners]) {
      void Promise.resolve()
        .then(() => listener({ sessionId, reason }))
        .catch((error) => console.error("[polyth] package turn stop listener failed", error));
    }
  };
  // A card waits for a person's decision; listeners learn whether the Space answers automatically at all.
  const permissionWaiting = createPermissionWaitingBus({
    projection: (sessionId) => store.projection(sessionId),
    guardedSpace: spaceHasGuardedMember,
  });
  services.provide(SERVER_PERMISSION_WAITING_BUS, permissionWaiting.service);
  // A call went quiet and nobody kept it: a package (a judge) may keep it
  // before the silence stop.
  const toolQuiet = createToolQuietBus({ projection: (sessionId) => store.projection(sessionId) });
  services.provide(SERVER_TOOL_QUIET_BUS, toolQuiet.service);
  services.provide(SERVER_SESSION_WAITS, {
    event: (sessionId, ms, signal) => eventWaiters.waitForEvent(sessionId, Math.min(ms, MAX_LONG_POLL_MS), signal),
    projection: (ms, signal) => eventWaiters.waitForProjection(Math.min(ms, MAX_LONG_POLL_MS), signal),
  });
  const accountLifecycle = createAccountLifecycle();
  services.provide(SERVER_ACCOUNT_ACCESS, accountLifecycle.access);
  services.provide(SERVER_ACCOUNT_REMOVAL_BUS, accountLifecycle.removal);
  services.provide(SERVER_PERSON_NAME, personPromptName);
  const personDataMeasures = new Set<(userId: string) => number | Promise<number>>();
  services.provide(SERVER_PERSON_DATA_VOLUME, {
    contribute(measure) {
      personDataMeasures.add(measure);
      return { dispose: () => { personDataMeasures.delete(measure); } };
    },
  });
  // A package may contribute how this kind of install updates itself (a
  // source checkout); the host's own driver (opts.selfUpdate) still wins.
  const selfUpdateDrivers = createSelfUpdateDrivers(restartingService({
    env: process.env,
    platform: process.platform,
    ...(process.platform === "linux" ? { cgroup: readProcCgroup() } : {}),
  }));
  services.provide(SERVER_SELF_UPDATE, selfUpdateDrivers);
  const purposeContexts = new Map<string, (session: SessionProjection) => string>();
  services.provide(SESSION_PURPOSES, {
    register(purpose, context, options) {
      if (purposeContexts.has(purpose)) {
        throw Object.assign(new Error(`session purpose already registered: ${purpose}`), { code: "conflict" });
      }
      purposeContexts.set(purpose, context);
      if (options?.holdsOutgoing) holdingPurposes.add(purpose);
      return {
        dispose: () => {
          if (purposeContexts.get(purpose) !== context) return;
          purposeContexts.delete(purpose);
          holdingPurposes.delete(purpose);
        },
      };
    },
  });
  // A package fault degrades to an ordinary turn instead of blocking the chat.
  const purposeContext = (session: SessionProjection): string | undefined => {
    const context = session.purpose ? purposeContexts.get(session.purpose) : undefined;
    if (!context) return undefined;
    try {
      return context(session) || undefined;
    } catch (error) {
      console.error(`[polyth] session purpose context failed: ${session.purpose}`, error);
      return undefined;
    }
  };
  // The account a session belongs to: the recipient registered for it in its
  // Space. Many chats have none (package, tool and isolation create paths
  // never recorded one), so this falls back to the person it acts for and then
  // to the Space's only member; both must still hold a role in that Space.
  // Absent for Space-less sessions. Settings reads only: deletion policies
  // keep their own every-member rule.
  const sessionAccountId = async (
    projection: Pick<SessionProjection, "id" | "spaceId" | "actor"> | null | undefined,
    purpose: string,
  ): Promise<string | undefined> => {
    const spaceId = projection?.spaceId;
    if (!projection || !spaceId) return undefined;
    try {
      return resolveSessionAccount({
        recipient: (await notifications.recipientForSession(projection.id, { spaceId }))?.userId,
        actor: projection.actor?.userId,
        members: () => sessionAccounts.members(spaceId),
        isMember: (userId) => notificationAccess({ userId, spaceId }),
      });
    } catch (error) {
      console.warn(`[polyth] ${purpose} account lookup failed`, error);
      return undefined;
    }
  };
  const publishTurnCompleted = async (sessionId: string, assistantText: string): Promise<void> => {
    if (turnCompletedListeners.size === 0) return;
    let userId: string | undefined;
    try {
      userId = await sessionAccountId(await store.projection(sessionId), "turn completion");
    } catch (error) {
      console.warn("[polyth] turn completion account lookup failed", error);
    }
    const event = { sessionId, assistantText, ...(userId ? { userId } : {}) };
    for (const listener of [...turnCompletedListeners]) {
      try {
        await listener(event);
      } catch (error) {
        console.error("[polyth] package turn completion listener failed", error);
      }
    }
  };

  const packageSpaces = () =>
    spaceGateway.store.allSpaces().map((space) => ({
      spaceId: space.id,
      storage: createSpaceStorage(spaceStorageDir(dataDir, space)),
    }));

  // Person-owned package data (§14.4). Each package gets a facade bound to
  // its own id, so it cannot reach another package's person storage/secrets.
  const people = createPeopleStore({
    dataDir,
    spaceRoot: (spaceId) => spaceGateway.resolveInternal(spaceId).storageDir,
    isMember: (userId, spaceId) => {
      try {
        spaceGateway.store.requireMembership(userId, spaceId);
        return true;
      } catch {
        return false;
      }
    },
    executionHome: (userId, spaceId) => peopleSeparation.homeFor(userId, spaceId),
    executionSandbox: (personHome) => peopleSeparation.sandboxFor(personHome),
  });
  personalMcpPeople = people.forPackage(PERSONAL_MCP_PACKAGE);

  // The one place package services are bound (built-in factories, discovered
  // packages and, through the manager, managed entries); loaders only check.
  const hostFor = (id: string): ServerPackageHost => ({
    ...packageHost,
    pluginId: id,
    services: bindPackageServices(services, id),
    ...(/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? { people: people.forPackage(id) } : {}),
    // The owner id is bound here, never taken from the package.
    projectTemplates: {
      register: (definition) => projects.projectTemplates.register(id, definition),
      projects: (templateId) => projects.projectsOfTemplate(templateId, id),
    },
    ...(id === "plugins" ? {
      packageSpaces,
      managedPackageServices: (packageId: string) => bindPackageServices(services, packageId),
    } : {}),
  });

  const packageHost: Omit<ServerPackageHost, "pluginId"> = {
    forSpace: spaceServices,
    runWithArchiveActor: (bySessionId, action) => runWithSessionArchiveActor(bySessionId, action),
    systemSpaceContext: (spaceId) => spaceGateway.resolveInternal(spaceId),
    // Only canonical installs have more than one person to tell apart.
    personSpaceContext: (userId, spaceId) => {
      if (!canonicalSecurity() || !userId || userId.startsWith("system:")) return undefined;
      try {
        return spaceGateway.resolver.forUser(userId, spaceId);
      } catch {
        return undefined;
      }
    },
    sessionPrivacy,
    markPersonalContext: async (sessionId) => { await lazySessions.markPersonalContext?.(sessionId); },
    storageDir: dataDir,
    deployment: spaceGateway.deployment,
    version,
    spaceStorage: (ctx) => createSpaceStorage(ctx.storageDir),
    routes: routeRegistry,
    root,
    projects,
    sessions: lazySessions,
    store,
    broadcast,
    runtimes,
    services,
    events: {
      append: async (sessionId, type, data, eventOpts) => {
        const ev = await store.append(sessionId, type, data, eventOpts);
        broadcast.event(ev);
        return ev;
      },
    },
    oneShot: (runtime, options) => oneShot(runtime, options, store),
    smallModelComplete: (runtime, options) => smallModels.complete(runtime, options),
    smallModelInputBudget: (runtime, model, maxOutputTokens) => smallModels.inputBudget(runtime, model, maxOutputTokens),
    smallModel: resolveSmallModel,
    resolveSessionRuntime,
    loadPlugin: (plugin) => loadPlugin(root, plugin, {}),
    onHttpServer,
    attachHttpChannels,
    startTunnelIngress,
    remotePolicies: () => routeRegistry.policies(),
    attachPairedDeviceResolver,
    attachCompanionResolver,
    closePairedDevice: (deviceId: string) => pairedSockets.closeDevice(deviceId),
    pairedSockets,
  };
  startTimeline.mark("services");
  const discoveredPackages = await (bundledServerPackages
    ? registerBundledPackages({
      packages: bundledServerPackages,
      hostFor,
      lifecycle: packageLifecycle,
      routes: routeRegistry,
      settings: settingsTree.areas,
      onError: (id, error) => console.error(`[polyth] server package "${id}" failed to load`, error),
    })
    : registerDiscoveredPackages({
      packagesDir,
      discovered: discoveredPackageManifests,
      host: packageHost,
      hostFor,
      lifecycle: packageLifecycle,
      routes: routeRegistry,
      settings: settingsTree.areas,
      onError: (id, error) => console.error(`[polyth] server package "${id}" failed to load`, error),
    }));
  startTimeline.mark("package code");
  if (discoveredPackages.length > 0) {
    console.log(`[polyth] discovered server packages: ${discoveredPackages.join(", ")}`);
  }
  const warmPolicySubscription = services.get(SERVER_OPENCODE_RUNTIME_POLICY)?.onChange((spaceId) => warmPolicy.refresh(spaceId));
  warmPolicy.refresh();

  // --- session service composition. Package-owned dependencies come from the
  // registry; optional seams degrade honestly when a package failed to load.
  const gitService = svc<{ worktrees: NonNullable<SessionDeps["worktrees"]> }>("git");
  const temporaryWorktreeBranches = svc<{
    renameForSessionTitle(sessionId: string, title: string): Promise<string | null>;
  }>("git.temporary-worktree-branches");
  const terminalService = svc<NonNullable<SessionDeps["shell"]>>("terminal");
  const commandService = svc<CommandExpandService>("commands");
  // Attachment preparation seam (stat + `_inbox/*` materialize). Optional: if
  // the files package failed to load it is absent and the session service
  // raises a typed error for any staged `_inbox/*` attachment.
  const attachmentGuard = svc<NonNullable<SessionDeps["attachments"]>>("files.attachments");
  // Memory is an optional package-owned runtime seam. Resolve it only after
  // package discovery; the adapter itself validates Space/project scope and
  // fences policy revisions before session delivery.
  const memoryService = svc<NonNullable<SessionDeps["memory"]>>("memory.runtime");
  const workspaceInstructions = svc<NonNullable<SessionDeps["workspaceInstructions"]>>(
    "files.workspace-instructions",
  );
  // Workspace policy is fail-closed when its opt-in setting is enabled:
  // without the files-owned reader Polyth cannot establish that AGENTS.md is
  // absent, so it must not admit a turn as though no repository instructions
  // existed.
  const requiredWorkspaceInstructions: NonNullable<SessionDeps["workspaceInstructions"]> =
    workspaceInstructions ?? {
      async read() {
        throw Object.assign(new Error("Workspace instructions are unavailable"), { code: "unavailable" });
      },
    };
  const autoAcceptStore = svc<NonNullable<SessionDeps["autoAccept"]>>("permissions.auto-accept");
  const approvalDefaults = svc<NonNullable<SessionDeps["approvalDefaults"]>>("permissions.approval-defaults");
  const toolSilence = svc<NonNullable<SessionDeps["toolSilence"]>>("permissions.tool-silence");
  // The browser package owns its captures; resolve its service per call so a
  // disabled or removed package simply means "no artifact".
  type BrowserArtifacts = NonNullable<SessionDeps["browserArtifacts"]>;
  const browserArtifacts: BrowserArtifacts = {
    resolve: async (id, projectId) => await svc<BrowserArtifacts>("browser.artifacts")?.resolve(id, projectId) ?? null,
    commit: async (ids, projectId) => { await svc<BrowserArtifacts>("browser.artifacts")?.commit?.(ids, projectId); },
  };

  const sessionCleanup = createSessionCleanup({
    checkpoints: () => svc<WorkspaceCheckpointService>("workspace.checkpoints"),
    isolation: () => svc<SessionIsolationCleanup>("isolation"),
    project: (projectId) => projects.get(projectId),
  });
  const sessions = createSessionService({
    store,
    ...(opts.modelTurnsDisabled ? { modelTurnsDisabled: true } : {}),
    redactToolInput: (toolName, input) => {
      const descriptor = capabilityContributions.list().map((item) => item.descriptor).find((item) =>
        item.kind === "tool" && (item.name === toolName || toolName.endsWith(`__${item.name}`) || toolName.endsWith(`_${item.name}`)));
      return descriptor?.kind === "tool" ? redactToolInput(input, descriptor.inputSchema) : input;
    },
    projects, runtimes, broadcast, queue: store, org: store, profiles: store, behavior, secureSafe,
    peopleRoomFolder: (spaceId) => projects.peopleRoomFolder(spaceId),
    // The agent Vault run: the session's own Space, entered as its acting
    // person (membership checked) or as system work with Space entries only.
    vaultSpace: ({ spaceId, actorUserId }) => {
      const space = spaceGateway.resolveInternal(spaceId);
      return actorUserId && !actorUserId.startsWith("system:")
        ? spaceGateway.resolver.forUser(actorUserId, space.spaceId)
        : space;
    },
    startSteps: sessionStartSteps,
    releaseWait: waitOwners.release,
    turnContext,
    harnesses: {
      staticFeatures: (harnessId) =>
        harnesses.providers().find((provider) => provider.descriptor.id === harnessId)?.staticFeatures,
      recoveryLimits: (harnessId) =>
        harnesses.providers().find((provider) => provider.descriptor.id === harnessId)?.recoveryLimits,
      displayName: (harnessId) =>
        harnesses.providers().find((provider) => provider.descriptor.id === harnessId)?.descriptor.name,
      relay: (harnessId) => {
        const provider = harnesses.providers().find((candidate) => candidate.descriptor.id === harnessId);
        return provider?.descriptor.relay ? provider.relay : undefined;
      },
      accountName: (harnessId) => {
        const descriptor = harnesses.providers().find((provider) => provider.descriptor.id === harnessId)?.descriptor;
        // The family's default login has no account label; Settings calls it "Default".
        return descriptor ? descriptor.accountLabel || (descriptor.accounts ? "Default" : descriptor.name) : undefined;
      },
    },
    admission: admissionBarrier,
    isShuttingDown,
    failedStartupCleanupAllowed,
    outputCache,
    modelCatalogStale: (signal) => { runtimeCatalog.modelsStale(signal); },
    // A model or harness switch keeps the conversation's used tokens but not
    // the window they were measured against: the shared catalog knows the new
    // route's capacity. Unknown stays unknown, never guessed from the old leg.
    modelContextLimit: async (model, harnessId) =>
      resolveModelContextLimit(model, await runtimeCatalog.models(), harnessId),
    // Polyth-owned compaction summarizes with the session's own model, as a
    // harness compaction would; the owning account's small model (else
    // POLYTH_SMALL_MODEL) is the fallback. The small model goes first when
    // the account chose it in Settings → Sessions → Compaction model, or when
    // the session's model is out of quota.
    compactionSummary: async ({ projection, runtime: sessionRuntime, model, systemPrompt, prompt, maxOutputTokens, smallModelFirst }) => {
      const project = await projects.get(projection.projectId);
      const userId = await sessionAccountId(projection, "compaction small model");
      const preferSmall = userId ? compactionModelPreference(clientSettings.get(userId).settings) === "small" : false;
      return summarizeSessionFirst({
        ...(smallModelFirst || preferSmall ? { smallModelFirst: true } : {}),
        ...(sessionRuntime ? { sessionRuntime } : {}),
        sessionRoute: { ...(model ? { model } : {}), ...(projection.resolvedHarnessId ? { harnessId: projection.resolvedHarnessId } : {}) },
        fallbackRoute: smallModelExecutionRoute(resolveSmallModel(userId), projection),
        projectRuntime: (harnessId) => runtimes.forProject(projection.projectId, project?.path, harnessId),
        // A failure names the model and harness the person picked, e.g. "opus on Claude Code".
        describe: (route) => {
          const harnessName = route.harnessId
            ? harnesses.providers().find((provider) => provider.descriptor.id === route.harnessId)?.descriptor.name ?? route.harnessId
            : undefined;
          return `${route.model?.modelID ?? "the default model"}${harnessName ? ` on ${harnessName}` : ""}`;
        },
        run: async (rt, routeModel, requireDirect) => {
          const budget = await smallModels.inputBudget(rt, routeModel, maxOutputTokens);
          const { text } = await smallModels.complete(rt, {
            cwd: projection.worktreePath ?? project?.path ?? process.cwd(),
            systemPrompt,
            prompt: prompt(budget),
            ...(routeModel ? { model: routeModel } : {}),
            maxOutputTokens,
            timeoutMs: 180_000,
            purpose: "compaction",
            ...(requireDirect ? { requireDirect } : {}),
          });
          return text;
        },
      });
    },
    permissions: guardedPermissions(requireSvc<SessionDeps["permissions"]>("permissions"), (projectId) => projects.spaceOfProject(projectId)),
    guardedSpace: spaceHasGuardedMember,
    packageAnswersHarness: async (toolName, session) => {
      const { spaceId, projectId } = session;
      if (!spaceId || !projectId) return false;
      return packageAnswersHarness(capabilityContributions, toolName, {
        spaceId, projectId, sessionId: session.id, cwd: session.worktreePath ?? (await projects.get(projectId))?.path ?? "",
      });
    },
    permissionScopeCheck: () => svc<NonNullable<ReturnType<NonNullable<SessionDeps["permissionScopeCheck"]>>>>("permissions.scope-check"),
    checkpoints: () => svc<NonNullable<ReturnType<NonNullable<SessionDeps["checkpoints"]>>>>("workspace.checkpoints"),
    instructionProvisioned: async (sessionId, harnessId) => {
      if (!capabilityController) return false;
      const proj = await store.projection(sessionId);
      if (!proj) return false;
      const project = await projects.get(proj.projectId);
      const space = spaceGateway.resolveInternal(project?.spaceId);
      return capabilityController.instructionState({
        space,
        spaceId: space.spaceId,
        projectId: proj.projectId,
        cwd: proj.worktreePath ?? project?.path ?? process.cwd(),
        sessionId,
        remote: Boolean(project?.remote),
      }, harnessId);
    },
    ownHistoryReachable: async (sessionId, harnessId) => {
      const proj = await store.projection(sessionId);
      const project = proj ? await projects.get(proj.projectId) : undefined;
      if (!capabilityController || !proj || !project) return false;
      const space = spaceGateway.resolveInternal(project.spaceId);
      // The refusals of the tool itself (sessionControlTool.ts) and of its
      // authorization; a call inside its own project asks nobody otherwise.
      const privacy = sessionPrivacy(space.spaceId, sessionId);
      if (project.people || (privacy && !privacy.privateTo && (project.personal || project.parentProjectId))) return false;
      const permissions = svc<{
        evaluate(permission: string, patterns: string[], projectId?: string, sessionId?: string): "allow" | "deny" | "ask";
      }>("permissions");
      if (permissions?.evaluate("package-tool", [POLYTH_SESSION_CONTROL_TOOL_ID], project.id, sessionId) === "deny") return false;
      return capabilityController.toolReachable({
        space,
        spaceId: space.spaceId,
        projectId: project.id,
        cwd: proj.worktreePath ?? project.path,
        sessionId,
        remote: Boolean(project.remote),
      }, harnessId, POLYTH_SESSION_CONTROL_TOOL_ID);
    },
    cleanupSessionResources: sessionCleanup.beforeDelete,
    releaseArchivedCheckouts: async ({ sessionId, releaseExecution, onlyEmpty }) => {
      const isolation = svc<{
        releaseArchivedCheckouts(
          sessionId: string,
          release: (sessionId: string, cwd: string, options?: { sharer?: boolean }) => Promise<void>,
          options?: { onlyEmpty?: boolean },
        ): Promise<void>;
      }>("isolation");
      if (!isolation) {
        throw Object.assign(new Error("git isolation cleanup is unavailable"), {
          code: "unsupported",
        });
      }
      await isolation.releaseArchivedCheckouts(sessionId, releaseExecution, onlyEmpty ? { onlyEmpty: true } : {});
    },
    updateIsolatedWorkspace: async (sessionId, selection) => {
      const isolation = svc<{ updateIsolatedWorkspace: NonNullable<SessionDeps["updateIsolatedWorkspace"]> }>("isolation");
      if (!isolation) throw Object.assign(new Error("git isolation membership service is unavailable"), { code: "unsupported" });
      return isolation.updateIsolatedWorkspace(sessionId, selection);
    },
    // A deleted chat can never notify again: its creator bindings would
    // otherwise stay in notifications.json for as long as the file lives.
    // Its native transcript skeletons go too (harness-runtime records them),
    // for every chat and only now: a refused deletion keeps them, and what a
    // crash leaves here the package removes at its next start.
    onSessionDeleted: async (sessionId, projection) => {
      await sessionCleanup.afterDelete(projection);
      await services.get(SERVER_NATIVE_SKELETONS)?.forget(projection).catch((error: unknown) => {
        console.warn(`[polyth] could not drop native skeletons of ${sessionId}`, error);
      });
      await notifications.forgetSession(sessionId);
    },
    onSessionReleased: async ({ sessionId, projectId, cwd }) => {
      const project = await projects.get(projectId);
      const space = spaceGateway.resolveInternal(project?.spaceId);
      // Session occupancy ended. Physical-runtime targets stay until eviction.
      capabilityController?.release({
        spaceId: space.spaceId,
        space,
        projectId,
        cwd,
        sessionId,
        remote: Boolean(project?.remote),
      });
    },
    onHarnessTargetReleased: async ({ sessionId, projectId, cwd, harnessId }) => {
      const project = await projects.get(projectId);
      const space = spaceGateway.resolveInternal(project?.spaceId);
      // Session released this harness's execution occupancy. Physical OpenCode
      // overlays remain while sibling sessions still occupy the runtime.
      capabilityController?.release({
        spaceId: space.spaceId,
        space,
        projectId,
        cwd,
        sessionId,
        remote: Boolean(project?.remote),
      }, harnessId);
    },
    // A worktree the repository merely claims is no workspace (see `confirmedWorktrees`).
    ...(gitService ? { worktrees: confirmedWorktrees(gitService.worktrees) } : {}),
    ...(terminalService ? { shell: terminalService } : {}),
    personHome: (userId, spaceId) => peopleSeparation.homeFor(userId, spaceId),
    // Legacy JSON is supplied only for one-way migration. New explicit
    // choices live with the canonical session projection.
    ...(autoAcceptStore ? { autoAccept: autoAcceptStore } : {}),
    ...(approvalDefaults ? { approvalDefaults } : {}),
    ...(toolSilence ? { toolSilence } : {}),
    toolActivity: { sample: sampleRuntimeActivity },
    notify: {
      attention: (sessionId, kind, requestId, questions) => {
        // A chat that asks a person holds nobody else's result back.
        void sessionWatches.kick(sessionId).catch((error) => {
          console.error("[polyth] session watch kick failed", error);
        });
        if (turnNotificationClaims.attention({ sessionId, kind, ...(requestId ? { requestId } : {}), ...(questions ? { questions } : {}) })) return;
        pushNotifier.attention(sessionId, kind, requestId, questions);
      },
      personMessage: (input) => {
        void deliverPersonMessage(input).catch((error) => {
          console.error("[polyth] person message delivery failed", error);
        });
      },
      permissionWaiting: (sessionId, requestId) => permissionWaiting.publish(sessionId, requestId),
      toolQuiet: (notice) => toolQuiet.publish(notice),
      turnStarted(sessionId, turnId) {
        publishTurnStarted(sessionId, turnId);
        void sessionWatches.turnStarted(sessionId);
      },
      turnStopped(sessionId, reason) {
        pushNotifier.turnStopped(sessionId, reason);
        publishTurnStopped(sessionId, reason);
        void sessionWatches.kick(sessionId).catch((error) => {
          console.error("[polyth] session watch kick failed", error);
        });
        void goalService()?.onSessionStopped(sessionId).catch((error) => {
          console.error("[polyth] goal dependency settlement failed", error);
        });
      },
      startFailed(sessionId) {
        // Its watchers hear the failed start as the end of the work.
        void sessionWatches.kick(sessionId).catch((error) => {
          console.error("[polyth] session watch kick failed", error);
        });
      },
      archived(sessionId) {
        // Watches on an archived chat end (or report it) at once.
        void sessionWatches.kick(sessionId).catch((error) => {
          console.error("[polyth] session watch kick failed", error);
        });
      },
      waitCancelled(sessionId) {
        // Results held for the chat it no longer waits for go out, and its own
        // watchers stop counting on what it had armed.
        void sessionWatches.kick(sessionId)
          .then(() => sessionWatches.kickTarget(sessionId))
          .catch((error) => {
            console.error("[polyth] session watch kick failed", error);
          });
      },
      pauseEnded(sessionId, outcome) {
        // Its watchers hear a Stop as the end; wakes held for it go out.
        void sessionWatches.kick(sessionId)
          .then(() => sessionWatches.kickTarget(sessionId))
          .catch((error) => {
            console.error("[polyth] session watch kick failed", error);
          });
        if (outcome === "stopped") {
          void goalService()?.onSessionStopped(sessionId).catch((error) => {
            console.error("[polyth] goal dependency settlement failed", error);
          });
        }
      },
    },
    ...(attachmentGuard ? { attachments: attachmentGuard } : {}),
    ...(memoryService ? { memory: memoryService } : {}),
    workspaceInstructions: requiredWorkspaceInstructions,
    purposeContext,
    holdsOutgoing: purposeHoldsOutgoing,
    workspaceInstructionsEnabled: async () => {
      try {
        return (await behavior.workspaceInstructionsPolicy()).enabled;
      } catch {
        // A missing or unreadable setting must not turn an opt-in feature on.
        return false;
      }
    },
    compactionDefault: (userId) => userId
      ? parseCompactionPreference((clientSettings.get(userId).settings as { product?: { compactionDefault?: unknown } } | null | undefined)?.product?.compactionDefault)
      : undefined,
    // Idempotent and never replaces a recorded owner; an account without a
    // role in the Space is refused by the store.
    personWrote: ({ sessionId, spaceId, userId }) => notifications.registerSessionRecipient(sessionId, { userId, spaceId }),
    // The hint points at agent.spawn, so it follows the subagent-routing policy.
    contextPressureEnabled: async () => {
      try {
        return (await behavior.subagentPolicy()).enabled;
      } catch {
        return false;
      }
    },
    browserArtifacts,
    sessionMedia: {
      preserve: async (input) => svc<NonNullable<SessionDeps["sessionMedia"]>>("files.session-media")?.preserve(input),
      ignored: async (root, paths) => await svc<{
        checkIgnored(root: string, paths: readonly string[]): Promise<readonly string[]>;
      }>("git")?.checkIgnored(root, paths) ?? [],
    },
    ...(commandService ? {
      expand: async (projectId: string, text: string, actorUserId?: string) => {
        const project = await projects.get(projectId);
        const r = await commandService.expand(
          project?.path ?? process.cwd(),
          text,
          project ? {
            space: spaceGateway.resolveInternal(project.spaceId),
            projectId,
            ...(actorUserId ? { actorUserId } : {}),
          } : undefined,
        );
        return {
          text: r.text, raw: r.raw,
          ...(r.agent ? { agent: r.agent } : {}),
          ...(parseModel(r.model) ? { model: parseModel(r.model)! } : {}),
        };
      },
    } : {}),
    titleGenerator: {
      policy: async (sessionId) =>
        await services.get(SERVER_SESSION_TITLE_GENERATOR)?.policy(sessionId),
      generate: async (input) =>
        await services.get(SERVER_SESSION_TITLE_GENERATOR)?.generate(input),
    },
    hooks: {
      beforeTurn: async (sessionId, events) => {
        const compactionSeq = unrestoredCompactionSeq(events);
        if (compactionSeq === null) return null;
        const goal = await ensureGoalState(sessionId);
        const objective = goal?.status === "active" ? goal.objective : undefined;
        const pinned = activePinnedMessages(events);
        if (!objective && pinned.length === 0) return null;
        return {
          recoveryContext: compactionRecoveryText({ compactionSeq, objective, pinned }),
          compactionSeq,
          goalRestored: objective !== undefined,
          pinnedSourceSeqs: pinned.map((item) => item.sourceEventSeq),
        };
      },
      runtimeEpochContext: async (sessionId, events) => {
        const goal = await ensureGoalState(sessionId);
        const objective = goal?.status === "active" ? goal.objective : undefined;
        return {
          ...(objective ? { objective } : {}),
          pinned: activePinnedMessages(events),
        };
      },
      onTurnCompleted: (sessionId, text) => {
        void (async () => {
          const goals = goalService();
          const state = await ensureGoalState(sessionId);
          if (state?.status === "active") {
            await goals?.onTurnCompleted(sessionId, text);
            if (goals?.get(sessionId)?.status === "completed") {
              await trackWorkflow()?.completeForSession(sessionId);
            }
          }
          // An idle child with its own active goal is still doing delegated
          // work until its auditor has decided or admitted a continuation.
          await goals?.onSessionStopped(sessionId);
        })().catch((err: unknown) => console.error("[polyth] goal/track completion failed", err));
        void publishTurnCompleted(sessionId, text);
        const isolation = svc<{ onTurnCompleted(sessionId: string, events: readonly import("@polyth/contracts").SessionEvent[]): Promise<unknown> }>("isolation");
        if (isolation) {
          void store.events(sessionId)
            .then((events) => isolation.onTurnCompleted(sessionId, events))
            .catch((err: unknown) => console.error("[polyth] isolation turn completion failed", err));
        }
      },
      onUsage: (sessionId, tokens) => goalService()?.recordUsage(sessionId, { ...tokens, cacheRead: 0, cacheWrite: 0 }),
      onSessionTitleChanged: async (sessionId, title) => {
        await temporaryWorktreeBranches?.renameForSessionTitle(sessionId, title);
      },
    },
  });
  requestAgentToolPermission = sessions.requestAgentToolPermission.bind(sessions);
  awaitsRewording = sessions.awaitsRewording.bind(sessions);
  requestAgentToolSecret = sessions.requestAgentToolSecret.bind(sessions);
  resolveAgentToolSession = sessions.resolveAgentToolSession.bind(sessions);
  // The agent Vault tool executes through the same canonical session service
  // (and the same bounded helper as the composer shell), never in-package.
  provideService(VAULT_RUN_SERVICE, {
    run: (input) => sessions.runVaultCommand(input),
  } satisfies VaultRunService);
  sessionsImpl = sessions;
  // A chat that stops being private drops its owner's personal MCP servers
  // from a live runtime (§14.6) through the safe idle-release path.
  personalMcpReprovision = createPersonalMcpReprovisioner({
    personalMcpLoaded: (spaceId, sessionId) => capabilityController?.personalMcpLoaded(spaceId, sessionId) ?? false,
    forgetPersonalMcp: (spaceId, sessionId) => capabilityController?.forgetPersonalMcp(spaceId, sessionId),
    releaseIfIdle: (sessionId) => sessions.releaseRuntimeIfIdle?.(sessionId) ?? Promise.resolve({ released: false }),
  });
  // Operator "restart runtime" for one harness. Shared workspace runtimes go
  // through the pending-config barrier (release proof, generation fence,
  // session reconcile); per-session runtimes restart each live lease through
  // the session restart transaction.
  provideService("harness.runtime.restart", async (
    space: import("@polyth/contracts").SpaceContext,
    harnessId: string,
  ): Promise<{ restarted: number; failed: number }> => {
    const provider = harnesses.get(harnessId);
    if (!provider) throw Object.assign(new Error("harness not found"), { code: "not-found" });
    if (provider.runtimeLifetime === "workspace") {
      // ponytail: restarts every shared runtime, not only this Space's; scope by pool key if hosted deployments need it.
      if (space.deployment !== "local-trusted") {
        throw Object.assign(new Error("shared runtime restart is local-only"), { code: "forbidden" });
      }
      return { restarted: (await pendingOpenCode.applyAndRestart({ force: true })).restarted, failed: 0 };
    }
    const results = await Promise.allSettled(
      harnessPool.liveSessionIds(space.spaceId, harnessId).map((id) => sessions.restartRuntime!(id)),
    );
    const failed = results.filter((result) => result.status === "rejected");
    for (const result of failed) console.warn("[polyth] harness runtime restart failed", (result as PromiseRejectedResult).reason);
    return { restarted: results.length - failed.length, failed: failed.length };
  });
  // Windows cannot replace an executable a running process has open, so a
  // harness update or reinstall first releases this harness's idle chats
  // through the safe idle-release gate (their next turn relaunches the new
  // build) and reports the chats it had to leave running. The lock is
  // machine-wide, so every Space's leases count; only the instance owner can
  // ask. A shared workspace runtime is not released here.
  // Automatic updates use the same gate with two options: `checkOnly` counts
  // the chats that are working and releases nothing (an update waits until
  // none is), and `createdBefore` restarts only the runtimes an update left on
  // the previous build. With `createdBefore`, a shared workspace runtime
  // (OpenCode) is restarted through the pending-config barrier, which defers
  // while any of its sessions is unsafe to interrupt: reported as one busy.
  provideService("harness.runtime.releaseIdle", async (
    harnessId: string,
    options: { checkOnly?: boolean; createdBefore?: number } = {},
  ): Promise<{ released: number; busy: number }> => {
    const provider = harnesses.get(harnessId);
    if (!provider) return { released: 0, busy: 0 };
    if (provider.runtimeLifetime === "workspace") {
      if (options.checkOnly || options.createdBefore === undefined) return { released: 0, busy: 0 };
      try {
        return { released: (await pendingOpenCode.applyAndRestart({ force: true })).restarted, busy: 0 };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "restart-deferred" || code === "conflict") return { released: 0, busy: 1 };
        throw error;
      }
    }
    const ids = harnessPool.liveSessionIdsForHarness(
      harnessId,
      options.createdBefore === undefined ? {} : { createdBefore: options.createdBefore },
    );
    if (options.checkOnly) {
      const idle = await Promise.allSettled(ids.map((id) => sessions.runtimeReleasable?.(id) ?? Promise.resolve(false)));
      return { released: 0, busy: idle.filter((result) => !(result.status === "fulfilled" && result.value)).length };
    }
    const results = await Promise.allSettled(
      ids.map((id) => sessions.releaseRuntimeIfIdle?.(id) ?? Promise.resolve({ released: false })),
    );
    const released = results.filter((result) => result.status === "fulfilled" && result.value.released).length;
    return { released, busy: results.length - released };
  });
  reconcileRuntimeForConfigRestart = (sessionId, runtime, expected) =>
    sessions.reconcileForRuntimeRestart(sessionId, runtime, expected);
  canEvictRuntime = (runtime, inspectionRuntime, expected, liveStreamSessionIds) =>
    sessions.canEvictRuntime(
      runtime,
      inspectionRuntime,
      expected,
      liveStreamSessionIds,
    );
  root.provide(CAP.sessions, sessions);

  // Shared utility-model helpers used by explicit note/task actions.
  // Prompt improvement, next action and idle recap belong to the optional recap package.
  const assistTranscript = async (sessionId: string): Promise<string> => {
    const msgs = deriveMessages(await store.events(sessionId));
    const lines: string[] = [];
    for (const m of msgs.slice(-40)) {
      if (m.role === "tool") continue;
      const text = m.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text).join("\n").trim();
      if (text) lines.push(`${m.role === "user" ? "User" : "Assistant"}: ${text}`);
    }
    return lines.join("\n\n").slice(-16_000);
  };
  const assistComplete = async (
    sessionId: string,
    prompt: string,
    maxOutputTokens = 1_024,
    userId?: string,
  ): Promise<string> => {
    const proj = await store.projection(sessionId);
    const project = proj ? await projects.get(proj.projectId) : null;
    // Prefer the requester's configured small model, then the session's own
    // known-good model. Direct provider transport is tried first with a session fallback.
    const route = smallModelExecutionRoute(resolveSmallModel(userId), proj);
    const rt = await runtimes.forProject(proj?.projectId ?? "__default__", project?.path, route.harnessId);
    const { text } = await smallModels.complete(rt, {
      cwd: project?.path ?? process.cwd(),
      prompt,
      ...(route.model ? { model: route.model } : {}),
      maxOutputTokens,
      timeoutMs: 90_000,
      purpose: "assist",
    });
    return text;
  };
  // --- spec-driven track orchestration lives in the knowledge package, which
  // publishes its workflow under the generic `tracks.workflow` key. The
  // goal-completion hook above resolves it lazily.

  // --- Access control: OFF unless a password is configured. When on,
  // every /api + /ws answer requires the polyth_auth session cookie; login is
  // rate-limited per client IP; sessions persist in data/auth.json so devices
  // stay remembered across restarts.
  const auth = createAuthService({
    file: `${dataDir}/auth.json`,
    envPassword: process.env.POLYTH_UI_PASSWORD,
    localhostOptional: localhostAuthOptional,
    cookieName: `polyth_auth_p${port}`,
  });
  uiAuthentication = auth;
  notificationAccountExists = (userId) => userId === "usr_owner" || auth.hasCredential(userId);
  attachLivePairedResolver = (resolver) => auth.attachPairedDeviceResolver(resolver);
  for (const resolver of queuedPairedResolvers) auth.attachPairedDeviceResolver(resolver);
  attachLiveCompanionResolver = (resolver) => auth.attachCompanionResolver(resolver);
  if (companionResolver) auth.attachCompanionResolver(companionResolver);

  const registerPackageRoute = (
    id: string,
    handler: RouteHandler,
    hooks: { onEnable?: () => void | Promise<void>; onDisable?: () => void | Promise<void> } = {},
  ): void => {
    let route: Disposable | null = null;
    packageLifecycle.register(id, {
      async onEnable() {
        await hooks.onEnable?.();
        route = routeRegistry.add(id, handler);
      },
      async onDisable() {
        await route?.dispose();
        route = null;
        try {
          await hooks.onDisable?.();
        } catch (error) {
          route = routeRegistry.add(id, handler);
          throw error;
        }
      },
    });
  };
  // "Clean up automatically" in Settings → Projects → Cleanup. Nothing here runs before
  // its first timer, well after boot recovery.
  const releaseArchivedCheckouts = (sessionId: string, options?: { onlyEmpty?: boolean }): Promise<void> => {
    if (!sessionsImpl?.releaseArchivedCheckouts) {
      throw Object.assign(new Error("isolated workspace cleanup is unavailable"), { code: "unsupported" });
    }
    return sessionsImpl.releaseArchivedCheckouts(sessionId, options);
  };
  // Automatic cleanup decides for a whole Space, so it never looks at one
  // member's view: a pin or a draft anyone left keeps a session whatever its
  // age, because that state lives outside the shared projection row.
  const keptByPeople = (spaceId: string, sessionIds: readonly string[]): ReadonlySet<string> =>
    new Set([
      ...sessionsKeptByPeople(sessionIds, sessionAccounts.members(spaceId), store.personStates),
      ...(store.pinnedSessionIds?.(sessionIds) ?? []),
    ]);
  const expiredSessionCleanup = startExpiredSessionCleanup({
    spaceIds: () => spaceGateway.store.allSpaces().map((space) => space.id),
    sessionsFor: (spaceId) => spaceServices(spaceGateway.resolveInternal(spaceId)).sessions,
    releaseCheckouts: releaseArchivedCheckouts,
    releaseEmptyCheckouts: (sessionId) => releaseArchivedCheckouts(sessionId, { onlyEmpty: true }),
    policy: createExpiredSessionPolicy({
      ...sessionAccounts,
      settingsProjectOf: (projectId) => projects.parentOfRoom(projectId) ?? projectId,
    }),
    keep: (spaceId, sessionIds) => keptByPeople(spaceId, sessionIds),
    stopped: isShuttingDown,
  });
  const settingsRoute = settingsRoutes({
    behavior, mcp,
    clientSettings,
    broadcastClientSettings: (userId, state) => {
      broadcast.clientSettingsChanged?.(userId, state);
      expiredSessionCleanup.settingsChanged(userId, state.settings);
    },
    saveRole: async (name, role) => {
      await configApplier.applyAgent(name, role);
      const current = (await runtimeCatalog.agents()).find((agent) =>
        agent.name === name && (!agent.harnessId || agent.harnessId === "opencode"));
      const saved = {
        harnessId: "opencode",
        name,
        ...(current?.description ? { description: current.description } : {}),
        mode: role.mode,
        ...(role.prompt ? { prompt: role.prompt } : {}),
        ...(role.model ? { model: role.model } : {}),
      };
      runtimeCatalog.patchAgent(saved);
      return saved;
    },
    systemInfo: (local) => ({
      version,
      applicationUrl: `http://${opts.hostname ?? "127.0.0.1"}:${port}`,
      tunnelUrl: process.env.POLYTH_TUNNEL_URL ?? null,
      dataDirLabel: local ? dataDir : "Polyth data directory",
      capabilities: allCapabilities(),
      peopleSeparation: peopleSeparation.containment().level,
    }),
  });

  sessionsRef = sessions;

  // Pristine sessions (never prompted, no draft/queue/child) are disposable
  // garbage left by abandoned or failed startups. Reclaim the accumulated ones
  // soon after boot and keep sweeping so a long-lived server never grows a
  // sidebar of empty `unknown` rows.
  let pristineSweepFlight: Promise<void> | undefined;
  const runPristineSweep = (): Promise<void> => {
    if (isShuttingDown()) return Promise.resolve();
    pristineSweepFlight ??= (async () => {
      try {
        for (const space of spaceGateway.store.allSpaces()) {
          if (isShuttingDown()) return;
          try {
            const result = await sweepPristineSessions({
              sessions: spaceServices(spaceGateway.resolveInternal(space.id)).sessions,
              allowDelete: failedStartupCleanupAllowed,
              keep: (sessionIds) => keptByPeople(space.id, sessionIds),
            });
            if (result.deleted.length > 0) {
              console.log(`[polyth] pristine session sweep removed ${result.deleted.length} empty session(s) in space ${space.id}`);
            }
            for (const failure of result.failed) {
              console.warn(`[polyth] pristine session sweep kept ${failure.id} (${failure.code})`);
            }
          } catch (error) {
            console.warn(`[polyth] pristine session sweep failed for space ${space.id}`, error);
          }
        }
      } catch (error) {
        // Garbage collection must never fail boot or shutdown.
        console.warn("[polyth] pristine session sweep failed", error);
      }
    })().finally(() => {
      pristineSweepFlight = undefined;
    });
    return pristineSweepFlight;
  };
  const firstPristineSweep = setTimeout(() => { void runPristineSweep(); }, PRISTINE_SESSION_FIRST_SWEEP_DELAY_MS);
  firstPristineSweep.unref();
  const pristineSweepTimer = setInterval(() => {
    void runPristineSweep();
  }, PRISTINE_SESSION_SWEEP_INTERVAL_MS);
  pristineSweepTimer.unref();

  // Server-internal packages (no packages/<dir> counterpart) stay hand-wired.
  registerPackageRoute("projects", projectRoutes(
    spaceServices,
    undefined,
    (spaceId, projectId, settings) => broadcast.projectPresentationChanged?.(spaceId, projectId, settings),
  ));
  registerPackageRoute("mcp", async (request) =>
    request.path.startsWith("/api/mcp/") ? settingsRoute(request) : false);

  /** Everything that was this one person's: nothing is handed to anyone, because
   *  nobody but them could ever open it (Spaces §14.5). Their private chats and
   *  rooms go first, while their ownership can still be read. */
  const erasePerson = (userId: string): Promise<{ failed: number }> => accountLifecycle.remove(userId, async () => {
    const { failed } = await erasePrivateChats(userId, {
      projects,
      deleteChat: async (session) => { await spaceServices(spaceGateway.resolveInternal(session.spaceId)).sessions.delete?.(session.id); },
      store,
      removeProject: (project) => spaceServices(spaceGateway.resolveInternal(project.spaceId)).projects.remove(project.id),
    });
    // Purge all durable delivery ownership before removing the credential;
    // recreating the same stable account id must never adopt stale routes.
    await notifications.removeAccount(userId);
    push.removeAccount(userId);
    await nativePush.removeAccount(userId);
    // The person's connected accounts, secrets and enablement go with them.
    people.removePerson(userId);
    // Package-granted access (paired phones…) and package-held personal data
    // such as memory notes end with the account: those packages hear next.
    return { failed };
  });
  // A restart interrupts a chat that is working or waiting on its person; a
  // question left unanswered for half a day does not hold updates forever.
  const STALE_WAIT_MS = 12 * 60 * 60_000;
  const serverAutoUpdate = createServerAutoUpdater({
    file: join(dataDir, "server-auto-update.json"),
    version,
    ...(opts.selfUpdate ? { updater: opts.selfUpdate } : {}),
    contributed: () => selfUpdateDrivers.current(),
    restartingService: selfUpdateDrivers.restartingService,
    ...(opts.selfUpdateUnavailable ? { unavailable: opts.selfUpdateUnavailable } : {}),
    busy: async () => {
      const at = Date.now();
      return (await store.projections()).filter((projection) =>
        projection.status === "working" || projection.status === "reconciling"
        || (projection.status === "waiting" && at - projection.updatedAt < STALE_WAIT_MS)).length;
    },
    restart: () => {
      void shutdown().then(
        () => process.exit(EXIT_FOR_UPDATE),
        (error: unknown) => {
          console.error("[polyth] shutdown before the update restart failed", error);
          process.exit(EXIT_FOR_UPDATE);
        },
      );
    },
  });
  const staticCoreRoutes: RouteHandler[] = [
    async (request) => agentTools.route(request),
    (request) => mcpRelay.route(request),
    mcpCallbackRoutes({ mcp, personName: personDisplayName }),
    authRoutes(auth, {
      onAccountRemoved: async (userId) => {
        const { failed } = await erasePerson(userId);
        // The account is already gone, so nobody can retry from the page; what
        // remains is unreadable through Polyth and this says it exists.
        if (failed > 0) console.error(`[polyth] ${failed} item(s) of a removed account's private data could not be erased`);
      },
    }),
    watchClaimRoutes(auth),
    settingsTreeRoute(settingsTree.tree),
    accountDeletionRoutes({ erase: erasePerson }),
    privateDataRoutes({
      erase: erasePerson,
      volume: (userId) => privateDataBytes(userId, {
        projects,
        sessions: lazySessions,
        store,
        measures: personDataMeasures,
      }),
    }),
    spaceRoutes({
      store: spaceGateway.store,
      resolver: spaceGateway.resolver,
      audit: spaceGateway.audit,
      joinedSpaces: () => services.get(SERVER_JOINED_SPACES),
      joinedSpaceCookie: (rc) => {
        const value = parseSpaceCookie(rc.req.headers.cookie, spaceGateway.cookieName);
        return isJoinedSpaceId(value) ? value : null;
      },
      setActiveSpaceCookie: (rc, spaceId) => rc.res.setHeader(
        "set-cookie",
        spaceCookieHeader({
          name: spaceGateway.cookieName,
          spaceId,
          secure: rc.ingress.kind === "public-http" ? rc.ingress.secure : true,
        }),
      ),
    }),
    opencodePendingRoutes(pendingOpenCode),
    packageRoutes(packageRegistry, createPackageResidue({
      // A person's own package data and secrets outlive a removed package too.
      roots: packageDataRoots,
      installedIds: () => {
        const ids = new Set<string>([
          ...packageRegistry.list().map((pkg) => pkg.id),
          ...discoveredPackageManifests.map((pkg) => pkg.id),
          ...(bundledServerPackages ?? []).map((pkg) => pkg.id),
          ...(svc<PluginRegistry>("plugins.managed")?.list().map((pkg) => pkg.id) ?? []),
        ]);
        // A managed install's home outlives a disabled plugins package; its
        // data is never residue while the install exists.
        try {
          for (const entry of readdirSync(join(dataDir, "plugins"), { withFileTypes: true })) {
            if (entry.isDirectory()) ids.add(entry.name);
          }
        } catch { /* no managed installs */ }
        return ids;
      },
    })),
    contextRoutes(spaceServices),
    orgRoutes({ spaces: spaceServices, store }),
    assistRoutes({
      projection: (sessionId) => store.projection(sessionId),
      distill: async (space, sessionId) => {
        const transcript = await assistTranscript(sessionId);
        if (!transcript.trim()) {
          throw Object.assign(new Error("nothing to distill — the session has no messages"), { code: "invalid-input" });
        }
        return parseNoteReply(await assistComplete(sessionId, buildNotePrompt(transcript), 1_024, space.userId));
      },
      taskBrief: async (space, sessionId: string) => {
        const messages = deriveMessages(await store.events(sessionId));
        const latest = [...messages].reverse().find((message) => message.role === "user");
        const prompt = latest?.parts
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text).join("\n").trim();
        if (!prompt) throw Object.assign(new Error("nothing to summarize — the session has no user prompt"), { code: "invalid-input" });
        const proj = await store.projection(sessionId);
        const project = proj ? await projects.get(proj.projectId) : null;
        const route = smallModelExecutionRoute(resolveSmallModel(space.userId), proj);
        const runtime = await runtimes.forProject(proj?.projectId ?? "__default__", project?.path, route.harnessId);
        const { text: brief } = await smallModels.complete(runtime, {
          cwd: project?.path ?? process.cwd(),
          ...(route.model ? { model: route.model } : {}),
          maxOutputTokens: 128,
          timeoutMs: 90_000,
          prompt: [
            "Summarize this user task in at most 20 words. Return only the summary, no label or punctuation flourish.",
            "<prompt>", prompt.slice(0, 12_000), "</prompt>",
          ].join("\n"),
        });
        return brief.trim().split(/\s+/).slice(0, 20).join(" ");
      },
    }),
    sessionRetentionRoutes(spaceServices, releaseArchivedCheckouts),
    promptHistoryRoutes({ spaces: spaceServices, store }),
    launchTimelineRoutes(),
    sharingRoutes(sessionSharing),
    agentSessionRoutes({
      spaces: spaceServices,
      store,
      capabilities: () => allCapabilities(),
      goals: () => svc<AgentGoalService>("goals"),
      version,
      onSessionCreated: async (sessionId, space, parentSessionId) => {
        if (parentSessionId) await notifications.inheritSessionRecipient(parentSessionId, sessionId, space);
        else await notifications.registerSessionRecipient(sessionId, space);
      },
      onSessionsImported: async (sessionIds, space) => {
        for (const sessionId of sessionIds) await notifications.registerSessionRecipient(sessionId, space);
      },
      onSessionForked: async (parentSessionId, sessionId, space) => {
        // A fork belongs to whoever forked it: someone forking another
        // person's shared chat gets its notifications, not the source's owner.
        if (!await notifications.inheritSessionRecipient(parentSessionId, sessionId, space)) {
          await notifications.registerSessionRecipient(sessionId, space);
        }
      },
    }),
    queueRoutes(spaceServices),
    runtimeEpochRoutes(spaceServices),
    runtimeDiagnosticsRoutes(runtimeDiagnostics),
    pushRoutes(push),
    nativePushRoutes(nativePush),
    notificationSoundRoutes(notificationSounds, (account) => live?.notificationSoundsChanged(account)),
    notificationRoutes(notifications, async (space) => {
      const listed = (await spaceServices(space).projects.list()).map((p) => p.id);
      return shownNotificationProjects([...listed, ...notificationRoomProjects(projects, space, listed)]);
    }, {
      handlers: noticeActionHandlers,
      member: notificationAccess,
      broadcast: (record, recipient) => broadcast.notification?.(record, recipient),
    }),
    browseRoutes(dataDir, async (space) => spaceServices(space).projects.confinedRoot?.()),
    iconifyRoutes(),
    releasesRoutes({ serverVersion: version, updateCommand: updateCommand(opts.updateCommand) }),
    serverAutoUpdateRoutes(serverAutoUpdate),
    async (request) => {
      if (request.path.startsWith("/api/mcp/") || request.path.startsWith("/api/plugins")) return false;
      return settingsRoute(request);
    },
  ];
  const routes: RouteHandler[] = [...staticCoreRoutes, routeRegistry.handler];

  const allCapabilities = () => [...SERVER_CAPABILITY_IDS];

  const httpHandler = createHttpHandler({
    harnessAccess,
    spaces: spaceGateway, runtimes, routes, visibility, auth, catalog: runtimeCatalog, eventWaiters,
    capabilities: allCapabilities,
    webDist: resolve(opts.webDist ?? resolve(__dirname, "../../../apps/web/dist")),
    packagesDir: resolve(opts.webPackagesDir ?? packagesDir),
    version,
    remotePolicies: () => routeRegistry.policies(),
    joinedSpaces: () => services.get(SERVER_JOINED_SPACES),
    listenerId: "public",
    admission: httpAdmission,
    sessionCreateAliases: createSessionCreateAliases(join(dataDir, "session-create-aliases.json")),
    notificationRecipients: {
      created: async (sessionId, account) => { await notifications.registerSessionRecipient(sessionId, account); },
      forked: async (parentSessionId, sessionId, account) => {
        if (!await notifications.inheritSessionRecipient(parentSessionId, sessionId, account)) {
          await notifications.registerSessionRecipient(sessionId, account);
        }
      },
    },
  });
  httpHandlerRef = httpHandler;
  const publicProxies = createProxyTrust();
  const server = createPublicHttpServer(httpHandler, "public", publicProxies);
  publicServerForSurface = server;
  const controlSocketPath = process.env.POLYTH_CONTROL_SOCKET
    ?? (process.platform === "win32"
      ? `\\\\.\\pipe\\polyth-control-${createHash("sha256").update(dataDir).digest("hex").slice(0, 12)}`
      : join(dataDir, "control.sock"));
  if (process.platform !== "win32") rmSync(controlSocketPath, { force: true });
  const controlServer = createInternalControlServer(httpHandler);
  live = createWsGateway(
    sessions,
    svc<BrowserForWs>("browser"),
    svc<DictationForWs>("dictation"),
    spaceGateway,
    { presence: devicePresence, joinedSpaces: () => services.get(SERVER_JOINED_SPACES) },
  );
  // WebSocket upgrades bypass the request handler, so they repeat the
  // listener's one trusted-proxy transport decision instead of inheriting it.
  const publicIngress = (req: import("node:http").IncomingMessage) => {
    const proxied = publicProxies.secure(req);
    return publicHttpIngress(req, { listenerId: "public", secure: proxied, proxied });
  };
  // Command-line tokens are HTTP-only (long-poll replaces live sockets). A
  // joined-server token (another Polyth server carrying one person's own UI)
  // needs the live stream; its socket re-checks the token before every
  // delivery, so it never outlives the token's revocation.
  const wsAuthorize = (req: import("node:http").IncomingMessage) => {
    return mayOpenWebSocket(auth.resolve(authRequestLike(req), publicIngress(req)));
  };
  const wsIdentity = (req: import("node:http").IncomingMessage) =>
    auth.resolve(authRequestLike(req), publicIngress(req));
  httpServerContext = {
    server,
    listenerId: "public",
    dispatch: httpHandler,
    resolve: (request, ingress) => auth.resolve(request, ingress),
    authorize: wsAuthorize,
    identity: wsIdentity,
    refreshPrincipal: (principal) => refreshWebSocketPrincipal(auth, principal),
    pairedSockets,
  };
  attachHttpChannels(httpServerContext);
  startTimeline.mark("routes");
  await packageLifecycle.startEnabled(packageRegistry, startTimeline.packageDone);
  startTimeline.mark("packages");
  // One startup owner resumes durable work; persisted GETs remain read-only.
  // Only once the packages have started: harnesses are packages, and a turn
  // the restart cut is recovered on its own harness's runtime. Run before
  // them, every such recovery failed ("Harness … is not registered") and the
  // turn waited for someone to open the chat or for the tool watchdog.
  setImmediate(() => { void sessions.recoverPendingWork().catch((error) => console.error("[polyth] session recovery failed", error)); });
  // A process kept ready by the server that ran before died with it (the
  // supervisor's owner pipe). Prove that and drop its record; an id that
  // became a chat is that chat's own.
  setImmediate(() => {
    void harnessPool.standby()?.reclaim(standbyLedger.list(), async (entry) => {
      if (await store.projection(entry.sessionId)) return { owned: true };
      const project = await projects.get(entry.projectId);
      if (!project) return undefined;
      // The record's Space must still be the project's: never another Space's storage.
      const space = spaceGateway.resolveInternal(project.spaceId);
      if (space.spaceId !== entry.spaceId) return undefined;
      return { owned: false, context: { space, spaceId: space.spaceId, projectId: entry.projectId, cwd: entry.cwd, sessionId: entry.sessionId, remote: false } };
    }).catch((error) => console.warn("[polyth] processes kept ready could not be reclaimed", error));
  });
  try {
    await refreshSafeBehavior();
  } catch (err) {
    console.warn("[polyth] initial capability reconcile skipped", err);
  }
  // User mutations from this point stage until the unified apply/restart
  // action. Boot reconciliation above wrote immediately so a no-op MCP apply
  // cannot enqueue a spurious pending restart.
  configApplier.enableStaging();
  startTimeline.mark("capabilities");
  // Providers register in package lifecycle hooks; warm only after discovery.
  void runtimeCatalog.models().catch(() => {});

  await new Promise<void>((res) => opts.hostname
    ? server.listen(port, opts.hostname, res)
    : server.listen(port, res));
  const publicAddress = server.address();
  const publicListeningPort = publicAddress && typeof publicAddress !== "string"
    ? publicAddress.port
    : port;
  await new Promise<void>((res, reject) => {
    controlServer.once("error", reject);
    controlServer.listen(controlSocketPath, () => {
      controlServer.off("error", reject);
      res();
    });
  });
  if (process.platform !== "win32") chmodSync(controlSocketPath, 0o600);
  console.log(`[polyth] server on http://${opts.hostname ?? "127.0.0.1"}:${publicListeningPort}  data=${dataDir}`);
  console.log(`[polyth] agent control on ${controlSocketPath}`);
  startTimeline.mark("port");
  console.log(`[polyth] ${startTimeline.summary()}`);
  packageLifecycle.serverStarted();
  const stopStallWatch = watchEventLoopStalls({
    report: (stall) => { defaultStallReport(stall); opts.onEventLoopStall?.(stall); },
    // An operator's switch: create the file and the next stall names its cause.
    record: () => existsSync(join(dataDir, "diagnostics", "record-stalls")),
  });
  void sessionWatches.recover().catch((error) => {
    console.error("[polyth] session watch recovery failed", error);
  });

  serverAutoUpdate.start();

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    beginShutdown();
    const stopTimeline = createStopTimeline();
    serverAutoUpdate.stop();
    // Long-poll readers return their (empty) page now instead of holding the
    // HTTP drain open for their full wait.
    eventWaiters.close();
    warmPolicySubscription?.dispose();
    warmPolicy.dispose();
    stopWatchingWindowsPath();
    clearTimeout(firstPristineSweep);
    clearInterval(pristineSweepTimer);
    // Revoke Browser's self-origin exception before the listener can release
    // its port to another local process. The service also checks
    // `server.listening`, covering callers that close the returned server
    // outside the normal shutdown path.
    publicServerForSurface = null;
    // Fence new turn admission first, then let every accepted runtime turn
    // finish before disposing its OpenCode process. This keeps watcher-driven
    // source reloads from truncating unrelated agent sessions.
    shutdownPromise = admissionBarrier.drain(async () => {
      stopTimeline.mark("turns");
      // Ingress owners first, then HTTP drain, then package/store disposal.
      // Destroying a TCP socket is not handler completion: admission tracks
      // request JS and fences leftovers before services go away.
      live?.close();
      liveActivityTouched = null;
      nativePush.close();
      recipientDelivery.close();
      devicePresence.close();
      await runtimeStorageMaintenance.dispose();
      await packageLifecycle.stopIngress();
      httpAdmission.stop();
      await Promise.all([
        drainAndCloseServer(controlServer, { timeoutMs: HTTP_DRAIN_MS }),
        drainAndCloseServer(server, {
          timeoutMs: HTTP_DRAIN_MS,
          untilIdle: (ms) => httpAdmission.waitIdle(ms),
        }),
      ]);
      httpAdmission.fence();
      stopTimeline.mark("requests");
      // Not before: until its last request a draining server still takes away
      // what a person revokes from a chat.
      packagesLeaving = true;
      // Leave the control socket path for the next boot to remove. An older
      // graceful shutdown can finish after a replacement server has already
      // claimed this path; unlinking here would silently disable the new
      // control socket.
      for (const descriptor of packageRegistry.list().toReversed()) {
        const at = performance.now();
        await packageLifecycle.disable(descriptor.id).catch((error: unknown) => {
          console.error(`[polyth] package "${descriptor.id}" failed to disable during shutdown`, error);
        });
        stopTimeline.packageDone(descriptor.id, performance.now() - at);
      }
      // Package services hold OS resources even while their routes are disabled
      // (a disabled package's onDisable never ran), so shutdown closes them
      // through the registry. Every call is idempotent.
      svc<{ stop(): void }>("agents")?.stop();
      svc<{ stop(): void }>("usage")?.stop();
      svc<{ close(): void }>("knowledge")?.close();
      await svc<{ closeAll(): Promise<void> }>("browser")?.closeAll().catch(() => {});
      await svc<{ closeAll(): Promise<void> }>("terminal")?.closeAll().catch(() => {});
      stopTimeline.mark("packages");
      await pristineSweepFlight;
      await expiredSessionCleanup.stop();
      await sessionWatches.close();
      await sessions.flushPendingStreams().catch((error) => console.error("[polyth] stream flush failed", error));
      sessions.dispose();
      stopTimeline.mark("chats");
      personalMcpReprovision?.dispose();
      await accountLifecycle.dispose();
      const physicalErrors = await openCodeRuntimes.disposeAll({ force: true }).then(
        () => undefined,
        (error: unknown) => error,
      );
      const harnessErrors = await harnessPool.dispose().then(
        () => undefined,
        (error: unknown) => error,
      );
      if (physicalErrors) {
        console.error("[polyth] runtime physical disposal failed during shutdown", physicalErrors);
      }
      if (harnessErrors) {
        console.error("[polyth] harness runtime disposal failed during shutdown", harnessErrors);
      }
      stopTimeline.mark("runtimes");
      capabilityController?.dispose();
      await svc<SshTransportService>("ssh")?.disconnectAll().catch(() => {});
      await root.dispose();
      await store.close();
      await writerLease.release();
      stopStallWatch();
      stopTimeline.mark("data");
      console.log(`[polyth] ${stopTimeline.summary()}`);
    });
    return shutdownPromise;
  };
  process.on("SIGINT", () => void shutdown().then(() => process.exit(0)));
  process.on("SIGTERM", () => void shutdown().then(() => process.exit(0)));
  runtimeStorageMaintenance.start();
  return { server, sessions, shutdown };
  } catch (error) {
    await writerLease.release();
    throw error;
  }
}

if (isSourceEntrypoint(import.meta.url, "indexCore.ts")) {
  void boot();
}
