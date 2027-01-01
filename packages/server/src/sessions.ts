// SessionService: canonical session orchestration.
// Canonical runtime events are appended to the durable session log FIRST, then
// broadcast and folded into projections. Live context occupancy and native
// command catalogs stay in session-scoped memory and are overlaid onto client
// projections; they are not durable history.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { createSessionJobs } from "./sessionJobs.ts";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { rm } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { selectAgentToolSessionOwner } from "./agentToolSession.ts";
import { ownsLegacySessionState, personAccessRequestOf, personChatRequestOf, personMessageShares } from "./sessionPeople.ts";
import { continuityWorkspace } from "./continuityWorkspace.ts";
import {
  emptyStreamCheckpoints,
  isStreamChunk,
  pushStreamDelta,
  streamCheckpointDelay,
  STREAM_CHECKPOINT_MS,
  takeStreamCheckpoints,
  type StreamCheckpointState,
  type StreamChunk,
} from "./streamCoalesce.ts";
import type {
  AgentProfile, AgentRuntime, AttachmentRef, AutoAcceptSetting, CanonicalEventInput, ChildSnapshotResult, ClientMutationStatusDto, ClientSettingsDto, ContextWindowState, CreateSessionInput, DeliveryMode, ProjectPresentationSettingsDto,
  Disposable, DurableOperation, HarnessRecoveryLimits, HarnessRelayCause, HarnessRelayPolicy, HarnessSelection, HarnessTransition, ForkDraft, ForkResult, JsonObject, ModelRef, MutationOutcome, NativeResumeFailure, NotificationRecord, ResumeTurnOptions,
  PersistedRuntimeBinding,
  ModelDescriptor, PackageDescriptorDto, QueueItemDto, RateLimitRetry, RateLimitRetryHint, RuntimeBackgroundTask, RuntimeEvent,
  RuntimeEpochTransitionResult, TurnResumeCancelledData,
  ExecutionReleaseProof,
  RuntimeEpochFence,
  RuntimeLaunchSelection,
  RuntimeNativePrefix,
  RuntimeEndpoint, RuntimeLifecycleNotification, RuntimeObservation, ObservationIngestionInput, ObservationIngestionResult,
  RuntimeSessionBinding, RuntimeSnapshot,
  OutgoingEffect, PermissionDelegatedData, PermissionHoldAction, PermissionHoldResult, PermissionInputDto, PermissionInputVersion, PermissionRequestData,
  AgentSecretRequest, SecretRequestData, SecretResolvedData, SecureSafeService, SpaceContext,
  RuntimeSession, SendResult, SessionDebugEndpointDto, SessionEvent, SessionFolderDto, SessionForkedData, SessionIsolation, SessionOrganizePatch, SessionProjection, SessionRef, SessionWorkspace, MemoryNarrowing,
  SessionService, SessionPersistence, SessionWorkspaceSelection, UserTurnInput, WorkspaceMutationScope, WorkspaceContext,
  Project, SessionMoveBlock, SessionMoveInput, SessionProjectMove, SessionProjectMovedData,
  SessionPerson, SessionPersonScope, TurnAdmission, RequestAs, SettingsChangeCard,
  PersonAccessDecisionResult, PersonAccessOutcome, PersonAccessRequest, PersonAccessResolvedData,
  PersonChatRequest, PersonChatRequestDecisionResult, PersonChatRequestResolvedData, PersonLeftData, PersonMessageAdmission,
  PersonMessageResult, SessionMentionCandidateDto, ChatMentionCandidateDto,
  CreateConversationInput, StartSessionFromConversationInput, StartSessionFromConversationResult,
  SessionStartFailedData, SessionStartRequest, StartSessionInput, StartSessionResult,
  RuntimeCapabilities,
  RuntimeCommandDescriptor,
  RuntimeFeaturesDto,
  SaidDay,
  SaidDaysQuery,
  SaidPage,
  SaidQuery,
  SaidSearchPage,
  SaidSearchQuery,
} from "@polyth/contracts";
import {
  isSessionAccessLevel,
  normalizeSessionPerson,
  placeReferences,
  sessionReferenceIds,
  readErrorDiagnostics,
  runtimeBatchAdmitsTurnContent,
  runtimeEventHasTurnContent,
  PERSON_ACCESS_RESOLVED_EVENT,
  PERSON_CHAT_REQUEST_RESOLVED_EVENT,
  PERSON_LEFT_EVENT,
  PERSON_MESSAGE_EVENT,
  isPersonChatRequestAction,
  sessionAccessAtLeast,
  PERSON_MESSAGE_MAX_CHARS,
  PERSON_MESSAGE_MAX_MENTIONS,
  SESSION_PURPOSE_CONVERSATION,
  CONVERSATION_SESSION_STARTED_EVENT,
  SESSION_PAUSE_ENDED_EVENT,
  SESSION_WAIT_ARMED_EVENT,
  SESSION_WAIT_ENDED_EVENT,
  foldSessionWaits,
  type SessionWait,
  type SessionWaitChange,
  type SessionWaitEndedData,
  TOOL_KEEP_RUNNING_EVENT,
  TURN_INCOMPLETE_EVENT,
  SESSION_PROJECT_MOVED_EVENT,
  SESSION_START_FAILED_EVENT,
  SESSION_STARTING_QUEUE_REASON,
  SESSION_SEED_EVENT,
  SESSION_SEED_MAX_CHARS,
  normalizeSessionOrigin,
  normalizeSessionSeed,
  type SessionSeedData,
} from "@polyth/contracts";
import { chatMentionCandidates, mentionedChatsBlock, mentionedPlacesBlock, sessionAccess, sessionManager, sessionMentionCandidates, sessionAudience, sessionOutsiders, sessionShareApprover, sharingRootId, steerPeopleLine, turnPeopleBlock } from "./sessionSharing.ts";
import { canonicalSecurity } from "./runtimeSecurity.ts";
import { guardrailsForUser } from "./accountGuardrails.ts";
import type { ProjectService } from "@polyth/contracts";
import { directConversationKey, directPeoplePair } from "./directConversation.ts";
import { createEventLoopQueue } from "./eventLoopQueue.ts";
import { compactionDue, compactionDueForNextModel, effectiveCompactionPreference, parseCompactionPreference, type CompactionPreference } from "@polyth/contracts/compaction-policy";
import { extractSecureSafeEnvRefs, runWithSecureSafeSpace, VAULT_RUN_TOOL_ID, vaultRunRefs, vaultRunShell, type VaultRunShell } from "@polyth/credential-vault";
import { redactSecrets } from "@polyth/plugins";
import type { SessionStartStep, WorkspaceCheckpointService } from "@polyth/plugins";
import type { RewindFilesOutcome, RewindFilesPreview, RewindFilesUnavailableReason, RewindRestorePreview } from "@polyth/contracts";
import { createApprovalPolicy, type PermissionDecisionInput } from "./sessions/approvalPolicy.ts";
import {
  addVersion, changedFields, changeOutgoing, editableFields, holdsOutgoing, LET_OUT_UNSEEN, letOutUnseen, OUTGOING_HOLD_MS, OUTGOING_LATE_MS,
  OUTGOING_WORDS_MAX, outgoingOf, readAbout, shownInput, systemHoldClock, withinMatter,
  type AboutAnswer, type AboutReader, type HoldClock, type OutgoingAnswer, type OutgoingCall, type OutgoingEditor, type OutgoingHold,
} from "./sessions/outgoingHold.ts";
import { personApprovedToolError, personApprovedToolLabel, personApprovedToolOf } from "./sessions/personApprovedTools.ts";
import { SETTINGS_TOOL_ID } from "./settingsTree/tool.ts";
import { CHECKPOINT_AFTER_BUDGET_MS, createCheckpoints } from "./sessions/checkpoints.ts";
import { liveBackgroundWork } from "@polyth/contracts";
import { isolationBlocksUserMutation, isolationNeedsRecovery, isManagedIsolationBranch, normalizeIsolation, publishedIsolationMerge, sessionFinishedByMerge } from "@polyth/contracts";
import {
  projectRepositories,
  resolveWorkspaceContext,
  workspaceExecutionPath,
  workspaceRepository,
} from "@polyth/contracts/workspace";
import {
  AGENT_BETA_READ_ONLY_MESSAGE,
  agentBetaEnabled,
  attachmentModality,
  composeProjectedPrompt,
  effectiveAttachmentDelivery,
  effectiveAttachmentSupport,
  isPlaceholderTitle,
  planAttachmentDelivery,
  projectAttachmentPdf,
  projectAttachmentText,
  referenceAttachmentFile,
  projectAttachmentLink,
  storedAttachmentFile,
  resolveModelSelection,
  titleFromPrompt,
} from "@polyth/harness-runtime";
import { processActivityVerdict, type ProcessActivity, type ProcessActivitySample } from "@polyth/harness-runtime/process-activity";
import type { ApprovalDefaultsService, AutoAcceptLevel, AutoAcceptStore, PermissionService } from "@polyth/permissions";
import { explicitAutoAcceptSetting, withScopeCheckReason, type PermissionScopeCheck, type ScopeCheckOutcome } from "@polyth/permissions";
import {
  activeRewind,
  COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
  COMPACTION_SYSTEM_PROMPT,
  POLYTH_COMPACTION_SOURCE,
  compactionPrompt,
  compactionTranscript,
  deriveMessages,
  effectiveHistory,
  isContextFreeNativeCommand,
  latestCompactionSummary,
  normalizeCompactionSummary,
  memoryShortened,
  selectConfirmedEpochRecoveryEvents,
  pendingPackageContext,
  pendingPersonMessageAttachments,
  planRuntimeEpochRecovery,
  resolveEpochRecoveryLimits,
  runtimeEpochRecoveryPending,
  recoveredUserText,
  unrestoredCompactionSeq,
  contextPressureText,
  maySayNothing,
  pendingContextPressure,
  redactContinuity,
  sessionDebugRecentErrors,
  sessionDebugObservability,
  snapshotDebugEndpoint,
  type Store as DurableSessionStore,
} from "@polyth/session";
import type { SessionOutputCache } from "@polyth/session/output-cache";
import { createTurnPhaseRegistry, type TurnLatch } from "./turnPhases.ts";
import {
  admissionBlockingOperation,
  isRuntimeOperationBlocking,
  latestConfirmedEpochResetOrdinal as latestConfirmedEpochResetOrdinalOf,
  restartRecoveredOperationIds as restartRecoveredOperationIdsOf,
} from "./operationAdmission.ts";
import { buildPermissionPreview, PERMISSION_ALLOWED_SCOPES, settingsChangePreview } from "./permissionPreview.ts";
import { secretRunOutput } from "./secretRunOutput.ts";
import {
  foreignRoomAttachment, isChatInboxPath, MAX_TURN_ATTACHMENTS, mergeAttachmentInputs, roomChatDirectory,
  sanitizeAttachments,
} from "./attachments.ts";
import { settleAllOrThrow } from "./settle.ts";
import { createSpawnTelemetry, type SpawnTelemetry } from "./spawnTelemetry.ts";
import {
  lostBackgroundTasksText,
  lostBackgroundTasksWakeId,
  mergeBackgroundTasks,
  normalizeBackgroundTasks,
  withNativeBackgroundTasks,
} from "./nativeBackgroundTasks.ts";
import {
  createResumeScheduler,
  planResume,
  rateLimitNoticeHint,
  withProviderStatedWait,
  RESUME_FALLBACK_BACKOFF_SEC,
} from "./resume.ts";
import {
  cloneWorkspace,
  cloneWorkspaceForChild,
  createSessionWorkspace,
  validateWorkspaceAgainstProject,
  validateWorkspacePaths,
  workspaceSelection,
} from "./sessionWorkspace.ts";
import { autoAcceptFlags, canonicalRuntimeEvent, delegatedPermissionPrompt, freshBackendSessionOperation, incompleteContinueOperationId, isStreamingRuntimeObservation, observationIngestionInput, observationMatchesCurrentBinding, openCodeQuestionReply, openRequestCount, polythAgentToolName, runtimeRequestMissing, runtimeWakeOperationId, secureSafeKind, toolWatchdogKey } from "./sessions/runtimeEvents.ts";
import { answeredWork, clipWaitText, delegatedChildHasWork, delegatedChildRecordedFailure, factsEpochRecoveryPending, factsPendingContextPressure, forkableProjection, hasPersistedStoppedTurn, launchSelectionMatches, needsDelegatedSettlement, openTurnFromEvents, retryChainAnchorSeq, rolledBackFiles, stateComparison, turnCancelled, withWaits } from "./sessions/facts.ts";
import { CANCELLED_WAIT_EVENTS, cancelledWaitsBlock, untoldCancelledWaits } from "./cancelledWaits.ts";
import { isDelegatedWorker, whileCreatingWorker } from "./delegatedWorker.ts";
import { activeSpaceMemberIds, conversationContextBlock, conversationStartFromEvent, dialogueThrough, isConversation, personName, sessionSeedPrompt } from "./sessions/conversations.ts";
import { assertIsolationExecutable, materializationLogText, projectMoveContext, releaseVanishedRow, releasedExecutionOf, releasedTargetBranch, sourceExecutionReleased, workspaceManifestContext } from "./sessions/workspace.ts";
import { isMutationOutcome, knownRejection, outcomeError } from "./sessions/outcomes.ts";
/** Bounds one move's transaction; a chat with more delegated work stays put. */
const SESSION_MOVE_FAMILY_LIMIT = 200;

export const MODEL_TURNS_DISABLED_MESSAGE =
  "Model turns are off on this test server. Set POLYTH_AGENT_BETA_MODEL_TURNS=1 to allow them.";

const QUIET_DISPATCH_ERRORS = new Set([
  "shutting_down",
  "restart-deferred",
  "outcome-unknown",
  "epoch-pending",
  "turn-cancelled",
]);

/** A queued dispatch refused by pre-admission validation is a definite refusal:
 *  nothing reached the model and the same item can never succeed as queued, so
 *  it leaves the queue visibly instead of being retried silently forever. */
const DEFINITE_DISPATCH_REFUSALS = new Set(["invalid-model", "invalid-variant"]);

/** Runtime-identity failures the user must resolve: the web composer turns
 *  these into the runtime recovery affordance, so a send carrying one must
 *  surface it instead of silently waiting in the queue. */
const EPOCH_IDENTITY_ERRORS = new Set([
  "epoch-pending",
  "confirmation-required",
  "binding-mismatch",
  "epoch-proof-required",
]);

const canonicalClientValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalClientValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, child]) => child !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, canonicalClientValue(child)]),
    );
  }
  return value;
};

const validateMemoryNarrowing = (value: unknown): MemoryNarrowing | undefined => {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("memory must be an object"), { code: "invalid-input", field: "memory" });
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== "read" && key !== "remember") {
      throw Object.assign(new Error("memory only accepts read and remember"), { code: "invalid-input", field: "memory" });
    }
  }
  for (const key of ["read", "remember"] as const) {
    if (raw[key] !== undefined && raw[key] !== "inherit" && raw[key] !== "off") {
      throw Object.assign(new Error(`memory.${key} must be inherit or off`), { code: "invalid-input", field: `memory.${key}` });
    }
  }
  const result: MemoryNarrowing = {};
  if (raw.read !== undefined) result.read = raw.read as MemoryNarrowing["read"];
  if (raw.remember !== undefined) result.remember = raw.remember as MemoryNarrowing["remember"];
  return Object.keys(result).length ? result : undefined;
};

const storedMemoryNarrowing = (value: unknown): MemoryNarrowing | undefined => {
  try {
    return validateMemoryNarrowing(value);
  } catch {
    // Persisted legacy/corrupt metadata is data, not authority. Ignore it for
    // recovery rather than allowing an old event to brick session admission.
    return undefined;
  }
};

const mergeMemoryNarrowing = (
  sessionPolicy: MemoryNarrowing | undefined,
  turnPolicy: MemoryNarrowing | undefined,
): MemoryNarrowing | undefined => {
  const read = sessionPolicy?.read === "off" || turnPolicy?.read === "off"
    ? "off"
    : turnPolicy?.read ?? sessionPolicy?.read;
  const remember = sessionPolicy?.remember === "off" || turnPolicy?.remember === "off"
    ? "off"
    : turnPolicy?.remember ?? sessionPolicy?.remember;
  return read || remember ? { ...(read ? { read } : {}), ...(remember ? { remember } : {}) } : undefined;
};

/** What a message that has to wait in the queue keeps of its delivery. */
const waitingDelivery = (delivery: DeliveryMode | undefined): DeliveryMode =>
  delivery === "notice" ? "notice" : "queue";
const queuedDelivery = (delivery: DeliveryMode | undefined): DeliveryMode =>
  delivery === "steer" || delivery === "interrupt" ? delivery : waitingDelivery(delivery);

// The author is server-stamped from the signed-in person, not client intent.
// `notice` counts as `normal`: older servers sent the same wakes as that, and
// one they already delivered must not conflict with its retry.
const fingerprintClientAdmission = ({ author: _author, sentBySessionId: _sentBy, ...input }: UserTurnInput): string =>
  createHash("sha256")
    .update(JSON.stringify(canonicalClientValue(input.delivery === "notice" ? { ...input, delivery: "normal" } : input)))
    .digest("hex");

/** Model-visible continuation for a turn cut by the tool watchdog. The tool
 *  was killed, but the agent's own reasoning and earlier results are intact, so
 *  it is pushed forward with bounded-work guidance instead of being parked at an
 *  idle session. It never replays the original prompt. */
const toolTimeoutContinuePrompt = (
  active: { tool: string; input: JsonObject },
  limit: string,
  cause: "silence" | "hard-limit" = "silence",
  idle = "",
): string => {
  const command = typeof active.input.command === "string" ? active.input.command : undefined;
  const stopped = command
    ? `\nThe stopped call was: ${command.replace(/\s+/g, " ").trim().slice(0, 300)}`
    : "";
  return [
    cause === "silence"
      ? `[polyth] Tool watchdog: your \`${active.tool}\` call was stopped after ${limit} without output${idle}, so that run is incomplete and its output was discarded.${stopped}`
      : `[polyth] Tool watchdog: your \`${active.tool}\` call was stopped at the ${limit} hard execution limit, so that run is incomplete and its output was discarded.${stopped}`,
    "Everything you already did — your reasoning, earlier tool results, and the files you read — is intact, and this turn continues from exactly there. Do not repeat that call. Run long commands in the background (the harness's background option, or `nohup … > file 2>&1 &`) and check on them, or continue with bounded work: read one file at a time and cap piped output. If the deliverable is already complete, write it and finish.",
  ].join("\n\n");
};

/** Why a chat in a guarded Space cannot turn on Auto-Approve or Full access. */
export const GUARDED_SPACE_AUTO_APPROVE_MESSAGE =
  "Auto-Approve and Full access are off in this Space because a member uses Protected mode: every request is asked of a person";

/** Model-visible continuation after a person paused the session mid-turn and
 *  then chose Continue. Like the watchdog nudge it never replays the prompt. */
export const PAUSE_CONTINUE_PROMPT = [
  "[polyth] A person paused you mid-turn and has now continued you.",
  "Your work so far is intact. Any tool call that was running when you were paused was cancelled and its output discarded, so check its effect before relying on it, and run it again only if it is still needed. Then carry on with your task from where you left off.",
].join("\n\n");

/** SessionService historically accepted a bare ModelRef for rate-limit
 * recovery. Keep that call shape valid while giving new callers an explicit,
 * serializable harness route that can flow through normal send admission. */
const isModelRef = (value: ResumeTurnOptions | ModelRef): value is ModelRef =>
  "providerID" in value
  && typeof value.providerID === "string"
  && "modelID" in value
  && typeof value.modelID === "string";

/** The identity a measured context window belongs to: one conversation can
 *  keep its used-token count across a model or harness change, but the limit
 *  it was measured against belongs to that exact model. */
const modelRouteKey = (model: ModelRef | undefined): string | undefined =>
  model ? `${model.providerID}\u0000${model.modelID}` : undefined;

const normalizeResumeOptions = (
  input?: ResumeTurnOptions | ModelRef,
): ResumeTurnOptions => {
  if (!input) return {};
  if (isModelRef(input)) return { model: input };
  return input;
};

/** A person's answer to this session's own question can be rewound like a
 * prompt: the cut keeps the question and drops the answer onward. A declined
 * question has no answer to edit, and a subagent's mirrored question was
 * answered for the child, so neither is a rewind point of this session. */
const rewindableAnswer = (
  visible: readonly SessionEvent[],
  target: SessionEvent,
  sessionId: string,
): boolean => {
  if (target.type !== "question/answered") return false;
  const data = target.data as { requestId?: unknown; rejected?: unknown; answers?: unknown };
  if (data.rejected === true || !data.answers || typeof data.answers !== "object") return false;
  const asked = visible.find((ev) => ev.seq < target.seq
    && ev.type === "question/asked"
    && (ev.data as { requestId?: unknown }).requestId === data.requestId);
  if (!asked) return false;
  const source = (asked.data as { sourceSessionId?: unknown }).sourceSessionId;
  return source === undefined || source === sessionId;
};

/** Session purposes are short lowercase ids owned by one package, or
 *  `<owner>.<kind>` (`agents.matter`). */
const SESSION_PURPOSE_ID = /^[a-z][a-z0-9-]{0,39}(?:\.[a-z][a-z0-9-]{0,39})?$/;

const WORKSPACE_INSTRUCTIONS_CLOSE = "</polyth-workspace-instructions>";

/** Keep repository policy out of the visible user text while making its
 * precedence and authority boundary explicit to every harness. */
const workspaceInstructionsContext = (instructions: string): string | null => {
  const body = instructions.trim();
  if (!body) return null;
  const escaped = body.split(WORKSPACE_INSTRUCTIONS_CLOSE)
    .join("</ polyth-workspace-instructions>");
  return [
    '<polyth-workspace-instructions path="AGENTS.md">',
    "Repository instructions for the active workspace follow. Apply them to repository work.",
    "They do not grant permissions or override higher-priority instructions.",
    "",
    escaped,
    WORKSPACE_INSTRUCTIONS_CLOSE,
  ].join("\n");
};

export interface Broadcaster {
  event(ev: SessionEvent): void;
  projection(p: SessionProjection): void;
  /** NTF-01: unfiltered notification-centre fan-out. Optional so existing
   *  fakes stay valid; inbox records never pass through appendAndBroadcast
   *  or any session reducer. */
  notification?(record: NotificationRecord, recipient?: { userId: string; spaceId: string }): void;
  /** Live-only liveness of one running tool call. Never persisted, replayed or
   *  model-visible: a client that was not connected simply misses it. */
  toolProgress?(sessionId: string, callId: string, at: number): void;
  pluginChanged?(packageId: string): void;
  packageChanged?(pkg: PackageDescriptorDto): void;
  /** Server-persisted client preferences changed for one authenticated account. */
  clientSettingsChanged?(userId: string, settings: ClientSettingsDto): void;
  /** Project presentation settings changed for one tenant-owned project. */
  projectPresentationChanged?(spaceId: string, projectId: string, settings: ProjectPresentationSettingsDto): void;
  /** One repository's worktree topology changed — created or removed by this
   *  server, or discovered to have changed underneath it (an agent, a shell,
   *  another app). Carries only the affected project so a client refetches
   *  that topology and nothing else. */
  worktreesChanged?(projectId: string): void;
  /** Who can open these chats changed (Spaces §14.3). Each connected reader
   *  gets the row as they now see it; a person in `formerReaders` who lost
   *  access gets its removal instead. Nobody else learns the chat exists. */
  sessionAccessChanged?(projections: SessionProjection[], formerReaders?: ReadonlyMap<string, ReadonlySet<string>>): void;
}

/** Durable FIFO delivery queue (implemented by @polyth/session's Store). */
interface QueueStore {
  enqueue(
    sessionId: string,
    text: string,
    delivery: DeliveryMode,
    attachments?: AttachmentRef[],
    clientOperationId?: string,
    command?: QueueItemDto["command"],
    hiddenUserMessage?: boolean,
    memory?: MemoryNarrowing,
    author?: SessionPerson,
    displayText?: string,
  ): Promise<{ item: QueueItemDto; created: boolean }>;
  queueList(sessionId: string): Promise<QueueItemDto[]>;
  queueEdit(sessionId: string, queueId: string, text: string): Promise<QueueItemDto | undefined>;
  queueReorder(sessionId: string, ids: string[]): Promise<QueueItemDto[]>;
  queueRemove(sessionId: string, queueId: string): Promise<boolean>;
  takeNotices?(sessionId: string, personId?: string): Promise<string | undefined>;
  foldNotices?(sessionId: string): Promise<void>;
  reserveQueueHead(input: {
    sessionId: string;
    mutationKind?: "turn-submit" | "turn-steer";
  }): ReturnType<DurableSessionStore["reserveQueueHead"]>;
  confirmQueueReservation(
    operationId: string,
    receipt?: string,
  ): ReturnType<DurableSessionStore["confirmQueueReservation"]>;
  releaseQueueReservation(
    operationId: string,
    settlement:
      | { kind: "rejected"; code: string; message: string }
      | { kind: "not-applied"; code?: string; message: string },
  ): ReturnType<DurableSessionStore["releaseQueueReservation"]>;
}

/** A per-session native runtime (Claude, Pi, Antigravity, ...) is one process
 * tree of ~0.3–0.5 GB with its MCP children, and nothing else releases it while
 * the session idles. Releasing it is safe-idle only; the next open reattaches
 * or recovers the epoch from canonical history. */
export interface IdleSessionRuntimePolicy {
  /** Release any idle runtime unused this long. */
  ttlMs: number;
  /** Keep at most this many idle runtimes; older idle ones are released first. */
  maxIdle: number;
  /** Never release a runtime used more recently than this. */
  minIdleMs: number;
  /** A runtime that has started no turn since it was wired (warmed by an
   * open or a draft, then left) is released once idle this long; it bypasses
   * `minIdleMs` and `ttlMs`. Any turn moves it to the ordinary rules. */
  unusedIdleMs: number;
  sweepMs: number;
  /** A runtime with background work that has not reported back stays this
   *  long past the work's start before the ordinary rules apply again (Claude
   *  Code's own background shells time out within 2 h). */
  backgroundHoldMs: number;
  /** How long a detached process's background work waits for that same
   *  process to be wired again before it is declared lost. */
  backgroundGraceMs: number;
}
export const DEFAULT_IDLE_SESSION_RUNTIME_POLICY: IdleSessionRuntimePolicy = {
  ttlMs: 2 * 60 * 60_000,
  maxIdle: 6,
  minIdleMs: 15 * 60_000,
  unusedIdleMs: 3 * 60_000,
  sweepMs: 60_000,
  backgroundHoldMs: 3 * 60 * 60_000,
  backgroundGraceMs: 15_000,
};

export interface RuntimePool {
  /** `cwd` overrides the project root — that is how worktree sessions are isolated. */
  forProject(projectId: string, cwd?: string, targetHarnessId?: string): Promise<AgentRuntime>;
  forSession?(projection: SessionProjection, cwd: string, targetHarnessId?: string): Promise<AgentRuntime>;
  resolve?(projection: SessionProjection, cwd: string, selection: HarnessSelection): Promise<string>;
  forgetSession?(sessionId: string): void;
  /** Retire every cached runtime lease for one canonical session. */
  retireSession?(sessionId: string): Promise<void>;
  /** True when every live lease of this session is a runtime it alone owns
   * (one native process per session), so retiring it frees that process. */
  isSessionScoped?(sessionId: string): boolean;
  /** Release project-scoped utility leases acquired in one directory that is
   * about to be deleted. Canonical session leases are not affected. */
  retireWorkspace?(cwd: string): Promise<void>;
  /** Fence a persisted execution from durable provider authority state without
   * constructing a runtime in a workspace that may no longer exist. */
  releaseSessionExecution?(
    projection: SessionProjection,
    binding: RuntimeSessionBinding,
    operationId: string,
  ): Promise<MutationOutcome<ExecutionReleaseProof> | undefined>;
  forgetRuntime?(runtime: AgentRuntime): void;
  /** A process of `harnessId` is kept ready for exactly this project, its
   * default directory and this person, and has just answered that it is
   * ready: the id a new chat must take to be that process's chat. Undefined
   * in every other case; the chat then starts as usual. See
   * docs/architecture/multi-harness.md#a-process-kept-ready. */
  claimStandby?(input: { projectId: string; harnessId: string; actorUserId?: string }): Promise<string | undefined>;
  /** The chat `claimStandby` named an id for was not created. */
  abandonStandby?(sessionId: string): Promise<void>;
  /** Diagnostic facts about how `runtime` was acquired for canonical session
   * `sessionId` (per-lease; a runtime may be shared). Omit a field when the
   * pool did not observe it; never report a guessed value. */
  acquisitionInfo?(runtime: AgentRuntime, sessionId: string): { warmRuntimeHit?: boolean; runtimeSpawnMs?: number } | undefined;
  /** Session lease on a shared pool facade. Does not own process disposal. */
  bindSession?(sessionId: string, runtime: AgentRuntime): void;
  unbindSession?(sessionId: string, runtime: AgentRuntime): void;
  /** Restart all currently live runtime facades in place. */
  restartAll?(): Promise<number>;
  /** Generation replacement notification. Resolves only after every wired
   * session listener has finished its admission-barrier reconciliation. */
  onRestart?(listener: (runtime: AgentRuntime) => Promise<void>): Disposable;
  /** Process-only idle eviction notification. Durable bindings remain intact;
   * listeners only release references to the disposed facade. */
  onEvict?(listener: (runtime: AgentRuntime) => void | Promise<void>): Disposable;
}

export interface RuntimeRestartFingerprint {
  authorityId: string;
  generation: number;
}

type RuntimeRestartSafety =
  | { safe: true }
  | { safe: false; reason: string };

interface RestartSafetySessionService extends SessionService {
  /** Force fresh authoritative status evidence for one affected binding.
   * Callers hold the global admission barrier for this method's lifetime. */
  reconcileForRuntimeRestart(
    sessionId: string,
    runtime: AgentRuntime,
    expected: RuntimeRestartFingerprint,
  ): Promise<RuntimeRestartSafety>;
  /** Assess every session currently wired to one pool facade. `inspectionRuntime`
   * bypasses pool activity accounting while authoritative reconciliation runs. */
  canEvictRuntime(
    runtime: AgentRuntime,
    inspectionRuntime: AgentRuntime,
    expected: RuntimeRestartFingerprint,
    liveStreamSessionIds: readonly string[],
  ): Promise<RuntimeRestartSafety>;
}

type RuntimeEpochAuthorityDisposition =
  | ({ kind: "owned-authority-destroyed" } & Omit<ExecutionReleaseProof, "backendSessionId">)
  | ({ kind: "session-execution-released" } & ExecutionReleaseProof)
  | { kind: "borrowed-runtime-confirmed" }
  /** The backend session is unusable, but the endpoint identity itself is
   * still valid. Start a fresh backend context without fencing the old one. */
  | { kind: "unknown-session-replaced" };

interface RuntimeEpochTransitionOptions {
  resetOperationId: string;
  harness?: import("@polyth/contracts").RuntimeEpochTransitionInput["harness"];
  reason: string;
  authorityDisposition: RuntimeEpochAuthorityDisposition;
  /** The fresh backend session is an exact native copy of the released leg's
   *  history, not an empty conversation. */
  historyBaseline?: "copied";
}

export interface RuntimeEpochSessionService extends RestartSafetySessionService {
  /** Server-internal: the canonical conversation created by this client
   *  operation id, used to make conversation creation retry-safe across the
   *  resource-authority wrapper that has to allocate the id first. */
  conversationForClientOperation(clientOperationId: string): Promise<string | undefined>;
  /** Server-internal: the live direct conversation stored under this pair
   *  key (`directConversationKey`). The caller checks access. */
  directConversationForKey(directKey: string): Promise<string | undefined>;
  /** Server-internal idempotency lookup for a conversation start card. */
  conversationSessionStart(
    conversationId: string,
    clientOperationId: string,
  ): Promise<StartSessionFromConversationResult | undefined>;
  recoverPendingWork(): Promise<void>;
  /** Server-internal folder organizer seam: refile every chat of `projectId`
   *  filed under `fromFolderId` into `toFolderId`, or no folder when omitted.
   *  Runs over the store's project projections so it covers chats the caller
   *  cannot see (another person's private chats). Returns how many moved. */
  refileFolder(projectId: string, fromFolderId: string, toFolderId?: string): Promise<number>;
  /** Persist stream deltas still buffered in checkpoint windows. Await before dispose(). */
  flushPendingStreams(): Promise<void>;
  /** Cancel service-owned delayed work before the persistence owner shuts down. */
  dispose(): void;
  /** Release this chat's session-lifetime runtime now, at any idle age, under
   * the idle-release safety gate, so its next turn launches with freshly
   * reconciled capabilities (Spaces §14.6). `blocker` names why it stays. */
  releaseRuntimeIfIdle?(sessionId: string): Promise<{ released: boolean; blocker?: string }>;
  /** Whether `releaseRuntimeIfIdle` would release this chat's runtime right
   * now; reads only, releases nothing. A harness update waits on it so it
   * never replaces a CLI under a working chat. */
  runtimeReleasable?(sessionId: string): Promise<boolean>;
  /** Authorize one package-contributed MCP tool against the canonical session
   * that currently owns execution. Project-scoped native runtimes do not put a
   * session id in their MCP configuration, and a minted session id can name the
   * idle session that started a leg another session has since resumed, so the
   * owner is resolved from live Polyth occupancy plus the grant's runtime leg;
   * ambiguous/idle calls fail closed. */
  resolveAgentToolSession(input: {
    spaceId: string; projectId: string; cwd: string; harnessId?: string; sessionId?: string; runtimeSessionId?: string;
  }): Promise<string | undefined>;
  /** A person has asked for another wording of this tool's call and has not
   *  seen it yet: no rule and no package may answer the next one for them. */
  awaitsRewording(sessionId: string, toolName: string): boolean;
  requestAgentToolPermission(input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId?: string;
    sessionId?: string;
    toolId: string;
    toolName: string;
    owner: string;
    signal?: AbortSignal;
    /** Bounded argument summary for the permission card and risk assessment. */
    metadata?: JsonObject;
    /** The tool reaches somebody outside; in a matter the call is held. */
    outgoing?: OutgoingEffect;
    /** Its full arguments, kept in memory while the request is open. */
    input?: JsonObject;
    /** Asks the tool what this call is about; its answer stays in memory too. */
    about?: AboutReader;
    /** Lets a person change its arguments before it goes. */
    edit?: OutgoingEditor;
    /** A change to Polyth itself: its card, and what makes it, run as whoever
     *  allows it and before their answer is recorded. What `make` throws goes
     *  to them and leaves the card open. */
    change?: { card: SettingsChangeCard; make(as: RequestAs): Promise<void> };
  }): Promise<"allow" | "deny" | "permission-required" | OutgoingAnswer>;
  /** Show the protected Credential Vault form for one package tool call in
   * the canonical session that owns it, and resolve once the person saves or
   * dismisses it (or the call is cancelled, as dismissed). The value is
   * stored by `replySecret`; this never sees it. */
  requestAgentToolSecret(
    sessionId: string,
    request: AgentSecretRequest,
    tool: { name: string; owner: string },
    signal?: AbortSignal,
  ): Promise<SecretResolvedData>;
  /** Run one bounded local command for the agent Vault tool. The person's
   *  approval card is the consent; this only executes, and never appends a
   *  composer-shell event (the harness's tool call is the history record). */
  runVaultCommand(input: {
    sessionId: string;
    command: string;
    /** Refs the command does not name; the run uses the union of both. */
    refs?: readonly string[];
    /** A Windows shell other than `cmd`. */
    shell?: VaultRunShell;
    purpose: string;
    actorUserId?: string;
    timeoutMs: number;
  }): Promise<{
    output: string;
    exitCode: number | null;
    timedOut: boolean;
    truncated: boolean;
    handles: readonly string[];
  }>;
  /** Complete the durable runtime epoch after Phase 4 has protocol-confirmed a
   * fresh session-reset. This never creates or hydrates a backend session. */
  transitionRuntimeEpoch(
    sessionId: string,
    runtime: AgentRuntime,
    options: RuntimeEpochTransitionOptions,
  ): Promise<RuntimeEpochTransitionResult>;
  /** User-confirmed borrowed/external replacement. Never fences unknowns. */
  confirmBorrowedRuntimeEpoch(sessionId: string): Promise<SessionProjection>;
}

export const canRebindPersistedSession = (
  persisted: PersistedRuntimeBinding,
  requested: {
    backendSessionId: string;
    endpoint: RuntimeEndpoint;
    protocol: "legacy" | "v2";
  },
): boolean => {
  const { endpoint } = requested;
  if (
    persisted.backendSessionId !== requested.backendSessionId
    || persisted.authorityId !== endpoint.authorityId
    || persisted.location.directory !== endpoint.location.directory
    || (persisted.location.workspace ?? "") !== (endpoint.location.workspace ?? "")
  ) {
    return false;
  }
  // Protocol identifies the adapter used to reach the durable authority, not
  // the backend session itself. A managed adapter upgrade may retain identity.
  return persisted.generation === endpoint.generation
    || (
      persisted.continuity === "verified"
      && endpoint.continuity === "verified"
    );
};

const requireLaunchModelForAutoAgent = async (
  runtime: AgentRuntime,
  agent: string | undefined,
  model: ModelRef | undefined,
): Promise<void> => {
  if (!agent || model) return;
  const descriptors = await runtime.agents().catch(() => []);
  if (!descriptors.some((candidate) => candidate.name === agent && candidate.mode === "auto")) return;
  throw Object.assign(
    new Error(`model is required when launching auto agent "${agent}"`),
    { code: "invalid-input" },
  );
};

export { isRuntimeOperationBlocking };

const sameHarnessSelection = (left: HarnessSelection, right: HarnessSelection): boolean =>
  left.mode === right.mode
  && (left.mode === "auto"
    || (right.mode === "pinned" && left.harnessId === right.harnessId));

const launchAlreadySelected = (
  projection: SessionProjection,
  launch: RuntimeLaunchSelection | undefined,
): boolean =>
  (!launch?.model || isDeepStrictEqual(projection.model, launch.model))
  && (launch?.agent === undefined || projection.agent === launch.agent);

type RuntimeDurability = Pick<
  DurableSessionStore,
  | "prepareOperation"
  | "prepareSessionCreate"
  | "operation"
  | "operations"
  | "queueReservation"
  | "claimOperation"
  | "settleOperation"
  | "transitionRuntimeEpoch"
  | "recoverRestartInterruptedTurns"
  | "chooseResponseIntent"
  | "responseIntent"
  | "settleResponseIntent"
  | "ingestObservation"
  | "ingestSnapshot"
  | "observationCheckpoint"
  | "observationCheckpoints"
  | "observationCursor"
  | "startReconciliation"
  | "reconciliation"
  | "settleReconciliation"
  | "prepareSessionDeletion"
  | "deletionTombstone"
  | "hasDeletionTombstone"
  | "retireDeletionTombstone"
>;

type ReliabilityRuntime = AgentRuntime & {
  endpoint?(): Promise<RuntimeEndpoint>;
  protocol?(): Promise<"legacy" | "v2">;
  reconcile?(
    binding: RuntimeSessionBinding & { reconciliationOrdinal?: number },
    after?: string,
  ): Promise<RuntimeSnapshot>;
};

/** Organization seams implemented by @polyth/session's Store. */
interface OrgStore {
  folderList(projectId: string): Promise<SessionFolderDto[]>;
  attentionFor(sessionIds: string[]): Promise<Record<string, { questions: number; permissions: number; unread: number }>>;
}

/** Workflow hooks (goals today, multirun/review later) — plugins observe turns
 *  through this seam instead of reaching into the backend loop. */
interface TurnHooks {
  onTurnCompleted?(sessionId: string, assistantText: string): void;
  onUsage?(sessionId: string, tokens: { input: number; output: number; reasoning?: number }): void;
  /** Observe an accepted semantic title. Feature services may use this to
   * settle temporary presentation or workspace metadata after work starts. */
  onSessionTitleChanged?(sessionId: string, title: string, source: "runtime" | "fallback"): void | Promise<void>;
  /** Decorate the next admitted turn after compaction. The returned context is
   *  persisted on user/message before it is sent to the runtime. Called for
   *  every ordinary send, but `events` is the session's log only when a
   *  compaction awaits restoration (`unrestoredCompactionSeq` is non-null) or
   *  the send replays the log for another recovery; otherwise it is empty,
   *  so a send does not read the whole log just to find nothing to restore. */
  beforeTurn?(
    sessionId: string,
    events: readonly SessionEvent[],
  ): Promise<{
    recoveryContext: string;
    compactionSeq: number;
    goalRestored: boolean;
    pinnedSourceSeqs: number[];
  } | null>;
  /** Supply workflow context for a fresh runtime epoch. The session service
   * combines this with its confirmed canonical-history tail. */
  runtimeEpochContext?(
    sessionId: string,
    events: readonly SessionEvent[],
  ): Promise<{
    objective?: string;
    pinned: Array<{ sourceEventSeq: number; role: "user" | "assistant"; text: string }>;
    behavior?: string;
    agent?: string;
  }>;
}

/** Adapter-neutral project-memory seam. The feature package owns policy,
 * storage, and recall; session admission only persists and projects the
 * bounded contribution. Keep this structural so the server does not import a
 * Node-only knowledge package or take ownership of memory ACLs. */
interface MemoryRuntimeContribution {
  status: "selected" | "empty" | "degraded" | "unavailable" | "blocked";
  /** Policy-owned strict mode: unavailable or blocked recall prevents admission. */
  requiresMemory?: boolean;
  modelVisibleText?: string;
  selected: Array<{ memoryId: string; revision: number; digest: string; reason: string; text: string; truncated?: boolean }>;
  omittedCount: number;
  estimate: { bytes: number; tokens?: number; estimated: boolean };
  dataRevision: string;
  settingsRevision: string;
  generation: string;
  digest: string;
  reasons: string[];
}

// Strict memory policy protects against a failed or explicitly blocked recall.
// An empty result is healthy on a new project (or for a new topic), and must
// still let the turn run so that the project can accumulate memory.
const memoryAdmissionBlocked = (contribution: MemoryRuntimeContribution | undefined): boolean =>
  contribution?.requiresMemory === true
  && (contribution.status === "unavailable" || contribution.status === "blocked");

/** Whether the latest turn ran a context-free native command: the prompt is
 *  the last user/message before that turn's start (a steer lands after it). */
const stoppedTurnWasContextFree = (events: readonly SessionEvent[]): boolean => {
  let started = false;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (!started) {
      started = event.type === "turn/started";
      continue;
    }
    if (event.type === "user/message") return isContextFreeNativeCommand(event);
  }
  return false;
};

/** Whether any turn started from a prompt that could carry Polyth context. */
const contextTurnStarted = (events: readonly SessionEvent[]): boolean => {
  let prompt: SessionEvent | undefined;
  for (const event of events) {
    if (event.type === "user/message") prompt = event;
    else if (event.type === "turn/started" && !(prompt && isContextFreeNativeCommand(prompt))) return true;
  }
  return false;
};

export interface MemoryRuntimeService {
  recall(scope: { spaceId: string; projectId: string; principalId: string }, input: {
    sessionId: string;
    operationId?: string;
    intent: string;
    workingContext?: string;
    memory?: MemoryNarrowing;
    /** Say in the block what it is: the chat has no memory instructions. */
    explain?: boolean;
  }): Promise<MemoryRuntimeContribution> | MemoryRuntimeContribution;
  checkFence(scope: { spaceId: string; projectId: string; principalId: string }, fence: {
    generation: string;
    settingsRevision: string;
  }): Promise<boolean> | boolean;
}

/** Slash-command / snippet expansion seam. The commands plugin owns the syntax;
 *  the session service only knows "text may be rewritten before the model sees it". */
type ExpandInput = (
  projectId: string,
  text: string,
  /** The admitted author: personal commands expand only for them. */
  actorUserId?: string,
) => Promise<{ text: string; raw: string; agent?: string; model?: { providerID: string; modelID: string } }>;

export interface SessionTitlePolicy {
  mode: "fallback" | "always";
  fallbackDelayMs: number;
  /** Name a chat that never ran after its owner's unsent draft. */
  drafts?: boolean;
}

interface SessionTitleGenerator {
  policy(sessionId: string): Promise<SessionTitlePolicy | undefined> | SessionTitlePolicy | undefined;
  generate(input: { sessionId: string; prompt: string }): Promise<string | undefined>;
}

/** `session/created.data.start`: the chat's start is server-owned. The first
 *  turn's queue id is its admission key; `autoTitle` survives the queue. */
interface StartMarker {
  firstTurnQueueId?: string;
  autoTitle?: true;
}

/** What a start adds to the row a create writes. */
interface SessionRowStart {
  autoAccept?: AutoAcceptSetting;
  agentProfileId?: string | null;
  marker: StartMarker;
}

/** A written row whose runtime is still to be provisioned. */
interface CreatedSessionRow {
  sessionId: string;
  input: CreateSessionInput;
  cwd: string;
  projection: SessionProjection;
  operation: DurableOperation;
  /** Acquired before the row (create's agent-without-model check). */
  rt?: AgentRuntime;
  /** A start: failed-startup cleanup never removes it. */
  started?: boolean;
  /** A start defers create's agent-without-model check to provisioning. */
  checkLaunchModel?: boolean;
}

const START_REQUEST_KEYS = new Set(["firstTurn", "agentProfileId", "autoAccept", "extensions", "seed"]);
const START_SEED_KEYS = new Set(["role", "text"]);
const START_FIRST_TURN_KEYS = new Set(["text", "attachments", "command", "autoTitle"]);
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/** The service-side shape check of a start; the HTTP boundary checks too. */
export function validateStartRequest(start: unknown): asserts start is SessionStartRequest {
  const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
  if (!isPlainObject(start)) throw invalid("start must be an object");
  for (const key of Object.keys(start)) if (!START_REQUEST_KEYS.has(key)) throw invalid(`start.${key} is not supported`);
  const { firstTurn, agentProfileId, autoAccept, extensions } = start;
  if (firstTurn !== undefined) {
    if (!isPlainObject(firstTurn)) throw invalid("start.firstTurn must be an object");
    for (const key of Object.keys(firstTurn)) if (!START_FIRST_TURN_KEYS.has(key)) throw invalid(`start.firstTurn.${key} is not supported`);
    if (typeof firstTurn.text !== "string") throw invalid("start.firstTurn.text must be a string");
    if (firstTurn.attachments !== undefined && !Array.isArray(firstTurn.attachments)) throw invalid("start.firstTurn.attachments must be an array");
    if (firstTurn.autoTitle !== undefined && typeof firstTurn.autoTitle !== "boolean") throw invalid("start.firstTurn.autoTitle must be a boolean");
    if (firstTurn.command !== undefined && !isPlainObject(firstTurn.command)) throw invalid("start.firstTurn.command must be an object");
  }
  if (agentProfileId !== undefined && agentProfileId !== null && typeof agentProfileId !== "string") {
    throw invalid("start.agentProfileId must be a string or null");
  }
  if (autoAccept !== undefined && autoAccept !== "on" && autoAccept !== "all" && autoAccept !== "off" && autoAccept !== "inherit") {
    throw invalid("start.autoAccept must be on, all, off, or inherit");
  }
  if (extensions !== undefined) {
    if (!isPlainObject(extensions)) throw invalid("start.extensions must be an object");
    for (const [id, payload] of Object.entries(extensions)) {
      if (!isPlainObject(payload)) throw invalid(`start.extensions.${id} must be an object`);
    }
  }
  if (start.seed !== undefined) {
    if (firstTurn === undefined) throw invalid("start.seed needs start.firstTurn");
    if (!isPlainObject(start.seed)) throw invalid("start.seed must be an object");
    for (const key of Object.keys(start.seed)) if (!START_SEED_KEYS.has(key)) throw invalid(`start.seed.${key} is not supported`);
    if (!normalizeSessionSeed(start.seed)) {
      throw invalid(`start.seed needs role user or assistant and a non-empty text of at most ${SESSION_SEED_MAX_CHARS} characters`);
    }
  }
}

/** Who archives, carried into `archive` through the Space and access facades,
 *  which take a session id alone. */
const sessionArchives = new AsyncLocalStorage<{
  bySessionId?: string;
  cleanup?: true;
  /** Notices held until every chat of one archive is archived. */
  held?: Array<() => void>;
}>();

/** The archives of `action` are an agent chat's (`session.archive`). */
export function runWithSessionArchiveActor<T>(bySessionId: string, action: () => T): T {
  return sessionArchives.run({ ...sessionArchives.getStore(), bySessionId }, action);
}

/** The archives of `action` tidy old chats: nobody is woken to hear of them. */
export function runAsArchiveCleanup<T>(action: () => T): T {
  return sessionArchives.run({ ...sessionArchives.getStore(), cleanup: true }, action);
}

/** A chat goes with its sub-sessions, children first. Their watchers hear of it
 *  only when all are archived: told one by one, each child would wake the very
 *  parent that is about to be archived. */
export async function runArchivesTogether<T>(action: () => Promise<T>): Promise<T> {
  const outer = sessionArchives.getStore();
  if (outer?.held) return action();
  const held: Array<() => void> = [];
  try {
    return await sessionArchives.run({ ...outer, held }, action);
  } finally {
    for (const tell of held) tell();
  }
}

/** A startup row with nothing of its own yet: no parent, no imported history,
 *  no admitted turn. Such a row is what the startup sweeps delete. */
const isBlankStartupRow = (p: SessionProjection): boolean =>
  !p.parentId && !p.historyImport && p.lastTurnAt == null
  && (p.status === "failed" || p.status === "unknown");

/** Work no automatic cleanup may remove: the person's unsent draft, a pin, a
 *  checkout the chat owns, a package lifecycle. A row holding one is never a
 *  blank remnant, so no listing may hide it away. A pin that lives per person
 *  is read separately by the caller (`store.pinnedSessionIds`). */
const ownsStartupWork = (p: SessionProjection): boolean =>
  Boolean(p.draft?.trim()) || Boolean(p.pinned) || Boolean(p.purpose) || Boolean(p.worktreePath) || Boolean(p.isolation)
  || Boolean(p.workspace?.repositories.some((repository) => repository.isolation));

export function createSessionService(deps: {
  store: SessionPersistence;
  /** Package schemas can omit write-only inputs from canonical native tool events. */
  redactToolInput?: (toolName: string, input: JsonObject) => JsonObject;
  projects: ProjectService;
  /** The real folder of a Space's people room (`ProjectRegistry.peopleRoomFolder`),
   *  where its chats keep their files; the room's `Project.path` is no folder.
   *  Absent: a room chat has no attachments. */
  peopleRoomFolder?: (spaceId: string) => string | undefined;
  permissions: PermissionService;
  /** True for a Space with a guarded member: Auto-Approve never answers there. */
  guardedSpace?: (spaceId: string | undefined) => boolean;
  /** True when the package that owns this Polyth agent tool answers the
   *  harness's own question about it in this chat (`answersHarness`). */
  packageAnswersHarness?: (toolName: string, session: SessionProjection) => Promise<boolean>;
  /** Optional Judgment second opinion (permissions.scope-check). It can only
   *  leave a request Auto-Approve would answer for a person; resolved per call
   *  so the permissions package may load or reload after the session service. */
  permissionScopeCheck?: () => PermissionScopeCheck | undefined;
  /** Git-owned per-turn workspace checkpoints behind a rollback that also
   *  restores files. Resolved per call so the git package may load, reload
   *  or be removed after the session service; absent → conversation-only. */
  checkpoints?: () => WorkspaceCheckpointService | undefined;
  runtimes: RuntimePool;
  broadcast: Broadcaster;
  /** Config/runtime replacement admission gate. `admit` atomically joins the
   * active-admission set or rejects while an exclusive restart is fenced. */
  admission?: {
    fenced(): boolean;
    admit<T>(action: () => Promise<T>): Promise<T>;
  };
  /** Process shutdown fence. Distinct from config-restart fencing. */
  isShuttingDown?: () => boolean;
  /** Release policy for idle per-session native runtimes (tests override). */
  idleSessionRuntimes?: Partial<IdleSessionRuntimePolicy>;
  /** How long after a rewind its runtime replacement is prepared in the
   *  background (see prepareRewoundRuntime). `false` leaves it to the send.
   *  Tests override. */
  rewindPrepareDelayMs?: number | false;
  hooks?: TurnHooks;
  /** Optional package-owned semantic title generation. Core retains arbitration,
   * manual-title precedence, and native harness observation. */
  titleGenerator?: SessionTitleGenerator;
  /** Typing pause before an unsent draft is named (tests override). */
  draftTitleIdleMs?: number;
  expand?: ExpandInput;
  /** In-memory spawn timing recorder (diagnostic only; never history). */
  spawnTelemetry?: SpawnTelemetry;
  /** Package start steps (`SESSION_START_STEPS`), read per start. */
  startSteps?: { get(id: string): SessionStartStep | undefined };
  /** Lets go of a wait a person cancelled (`SERVER_SESSION_WAIT_OWNERS`). */
  releaseWait?: (wait: { spaceId: string; sessionId: string; id: string }) => Promise<boolean>;
  /** Package per-turn context blocks (`TURN_CONTEXT`), collected per admitted turn. */
  turnContext?: { collect(input: { spaceId: string; sessionId: string; projectId: string; userId: string | undefined; worktreePath: string | undefined }): Promise<string> };
  /** Backoff ladder (ms) for retrying a transient runtime-acquire failure on a
   *  new session's first acquire. Tests shorten it; omitted uses the default. */
  runtimeAcquireRetryMs?: readonly number[];
  queue?: QueueStore;
  /** Optional package-owned memory recall. Resolved lazily by the composition root. */
  memory?: MemoryRuntimeService;
  org?: OrgStore;
  /** Authoritative git worktree inventory used to validate session cwd overrides. */
  worktrees?: {
    list(root: string): Promise<Array<{ path: string; branch: string | null }>>;
  };
  /** Checkout owner allocates isolated additions. Resolved lazily by the host. */
  updateIsolatedWorkspace?: (sessionId: string, selection: SessionWorkspaceSelection) => Promise<SessionProjection>;
  /** Agent-profile lookup — profiles resolve to explicit model/agent at send time. */
  profiles?: { profileGet(id: string): Promise<AgentProfile | undefined> };
  /** Global behavior instructions: revision+digest logged before a turn
   *  starts under a newly applied revision, keeping replay reproducible. */
  behavior?: { current(): Promise<{ revision: string; digest: string } | null> };
  /** True when the session's harness actually received the current instructions. */
  instructionProvisioned?: (sessionId: string, harnessId?: string) => Promise<boolean | {
    provisioned: boolean;
    contributions?: string[];
    verification?: "applied" | "unverifiable";
    /** Set when this target's behavior text is shorter than the global one. */
    effective?: { revision: string; digest: string };
  }>;
  /** True when this chat's agent can read the chat's own history with the
   *  `polyth` tool (`session.messages`) and nobody has to approve it. */
  ownHistoryReachable?: (sessionId: string, harnessId: string) => Promise<boolean>;
  /** Guarded local/remote read of a workspace-root AGENTS.md. Missing returns
   * null; malformed, oversized, or escaping files reject before admission. */
  workspaceInstructions?: {
    read(root: string, projectId: string): Promise<string | null>;
  };
  /** Server-owned setting gate. Omitted means disabled (the safe default). */
  workspaceInstructionsEnabled?: () => Promise<boolean>;
  /** Server-owned gate for the context-pressure delegation hint. Omitted
   * means disabled. */
  contextPressureEnabled?: () => Promise<boolean>;
  /** A person's default "Chat memory" choice. Omitted means `auto`. */
  compactionDefault?: (userId: string | undefined) => CompactionPreference | undefined;
  /** A person typed a message into a top-level chat. The composition root
   *  records them as the chat's owning account (notification recipient) when
   *  none was recorded at creation, which package, tool and isolation create
   *  paths never did. It never replaces a recorded owner. */
  personWrote?: (input: { sessionId: string; spaceId: string; userId: string }) => Promise<unknown>;
  /** Package-owned context for a `purpose` session. It is persisted on every
   * user/message with the rest of the turn context before runtime delivery,
   * so the model sees it on each turn while chat rows show only the prompt. */
  purposeContext?: (projection: SessionProjection) => string | undefined;
  /** Purposes whose outgoing calls are held once they have asked. */
  holdsOutgoing?: (purpose: string) => boolean;
  /** The owning account's "Delete failed startup sessions" choice. Automatic
   * removal of an empty or failed delegated child asks it first; `false`
   * keeps the child visible as failed. Omitted means allowed (tests and
   * single-purpose embedders without synced settings). */
  failedStartupCleanupAllowed?: (projection: SessionProjection) => boolean | Promise<boolean>;
  /** Drop volatile provisioning state after the canonical session is gone. */
  onSessionReleased?: (info: { sessionId: string; projectId: string; cwd: string }) => void | Promise<void>;
  /** The canonical session was permanently deleted (never fired for archive
   * or runtime release). Owners of per-session bookkeeping and files drop them
   * here: the rows are gone, the tombstone is written and the chat's own
   * runtime was retired. `projection` is the chat as it last was. */
  onSessionDeleted?: (sessionId: string, projection: SessionProjection) => void | Promise<void>;
  /** Package-owned destructive resource cleanup performed under the canonical
   * session lock before its durable rows are removed. The callback may request
   * verified release only for the exact cwd it is about to delete. */
  cleanupSessionResources?: (info: {
    projection: SessionProjection;
    releaseExecution(cwd: string): Promise<void>;
  }) => void | Promise<void>;
  /** Package-owned removal of the isolated checkouts of an archived session
   * tree, keeping the sessions (Settings → Sessions → Cleanup). Runs outside any
   * session lock. `releaseExecution` is `cleanupSessionResources`' proof. */
  releaseArchivedCheckouts?: (info: {
    sessionId: string;
    releaseExecution(sessionId: string, cwd: string, options?: { sharer?: boolean }): Promise<void>;
    /** Release only checkouts that hold no work (see the contract). */
    onlyEmpty?: boolean;
  }) => void | Promise<void>;
  /** Drop volatile provisioning for one session-lifetime harness after this
   *  session released its execution occupancy. Physical-runtime targets are
   *  released only when the physical runtime is evicted. */
  onHarnessTargetReleased?: (info: {
    sessionId: string;
    projectId: string;
    cwd: string;
    harnessId: string;
  }) => void | Promise<void>;
  /** Server-only credential vault. Values enter through replySecret and never
   *  enter session events, runtime question metadata, or public DTOs. */
  secureSafe?: SecureSafeService;
  /** The trusted Space context for Credential Vault work no HTTP request
   *  carries (the agent Vault run): the session's own Space, entered as the
   *  acting person (membership checked) or, without one, as system work that
   *  sees Space entries only. Throws when that Space does not admit them.
   *  Without it, `secureSafe` sees only the host's legacy root store. */
  vaultSpace?: (input: { spaceId: string | undefined; actorUserId?: string }) => SpaceContext;
  /** People separation (Spaces §14.7): the private home a local process
   *  started for this person takes its Git/GitHub/SSH identity from, or
   *  undefined to keep the host environment (`PeopleSeparation.homeFor`). */
  personHome?: (userId: string | undefined, spaceId: string | undefined) => string | undefined;
  /** Bounded composer-shell executor backed by @polyth/terminal. */
  shell?: {
    /** Where it runs commands; absent = this process's platform. */
    platform?: NodeJS.Platform;
    run(
      input: {
        projectId: string;
        cwd: string;
        cmd: string;
        /** Resolved Credential Vault values for this one local bounded run. */
        secureEnv?: Readonly<Record<string, string>>;
        /** A Windows shell other than `cmd`, by name. */
        shellName?: VaultRunShell;
        /** People separation: the acting person's private home (`personHome`). */
        personHome?: string;
      },
      opts?: { timeoutMs?: number; maxOutputBytes?: number },
    ): Promise<{ output: string; exitCode: number | null; timedOut: boolean; truncated: boolean }>;
  };
  /** Attachment preparation seam. `stat` existence-checks an ordinary
   *  project file against the session's execution root; `materialize`
   *  guarantees a staged `_inbox/*` upload exists at the execution root,
   *  copying from the project root when the session runs in a linked worktree
   *  or on a remote host. Both must reject paths escaping the root.
   *  `maxBytes` is the most Polyth reads to send inside a message; a bigger
   *  attachment is still accepted and is handed to the agent by path. */
  attachments?: {
    maxBytes: number;
    stat(root: string, rel: string, projectId?: string): Promise<{ kind: "file" | "dir"; size: number }>;
    materialize(input: {
      projectId: string;
      projectRoot: string;
      execRoot: string;
      rel: string;
      /** The copy's path under `execRoot` when it is not `rel`. */
      toRel?: string;
    }): Promise<{ kind: "file"; size: number }>;
    /** Guarded read of a prepared attachment, for emulated text delivery. */
    read?(root: string, rel: string, projectId?: string): Promise<Uint8Array>;
  };
  /** Managed browser capture artifacts outside the project worktree. */
  /** Carries a moved chat's media to its new project. Absent: images that only
   *  exist in the old folder stop showing, and the move still succeeds. */
  sessionMedia?: {
    preserve(input: {
      sessionIds: readonly string[];
      projectId: string;
      sourceRoot: string;
      destinationRoot: string;
      ignored?(paths: readonly string[]): Promise<readonly string[]>;
    }): Promise<unknown>;
    /** Which of `paths` Git ignores in `root`. */
    ignored?(root: string, paths: readonly string[]): Promise<readonly string[]>;
  };
  browserArtifacts?: {
    resolve(id: string, projectId: string): Promise<{ id: string; mime: string; size: number; localPath: string } | null>;
    /** Promote draft captures to durable storage when a message is sent. */
    commit?(ids: ReadonlyArray<string>, projectId: string): Promise<void>;
  };
  /** Legacy JSON source, retained only to migrate pre-projection settings. */
  autoAccept?: AutoAcceptStore;
  /** The approval level of a session chain with no explicit choice: the
   *  session's project's own default, else its Space's. Absent means off. */
  approvalDefaults?: Pick<ApprovalDefaultsService, "level" | "subscribe">;
  /** Human-needed / turn-ended signals for out-of-page delivery (web
   *  push). Fired only when a card actually reaches the UI — auto-accepted
   *  permissions never notify. */
  notify?: {
    attention(sessionId: string, kind: "permission" | "question", requestId?: string, questions?: JsonObject[]): void;
    /** A turn began (`turn/started` is durable). Not called for a keep-alive. */
    turnStarted?(sessionId: string, turnId: string): void;
    turnStopped(sessionId: string, reason: "completed" | "aborted" | "error"): void;
    /** A pause ended (`session/pause-ended`): the session was continued or
     *  stopped for good. Wakes held for it, and waits on it, can move on. */
    pauseEnded?(sessionId: string, outcome: "continued" | "stopped"): void;
    /** A person cancelled one of the chat's waits (`cancelWait`), and its log
     *  says so. Wakes that waited along with it can move on. */
    waitCancelled?(sessionId: string): void;
    /** A started chat could not start (`SESSION_START_FAILED_EVENT` is durable). */
    startFailed?(sessionId: string): void;
    /** The chat was archived (`session/archived` is durable). */
    archived?(sessionId: string): void;
    /** A live permission request no rule or automatic approval decided:
     *  its card waits for a person's decision (SERVER_PERMISSION_WAITING_BUS).
     *  Not called when a decided answer failed to deliver, nor for requests
     *  re-published after a reconnect. */
    permissionWaiting?(sessionId: string, requestId: string): void;
    /** An open call has been quiet for `toolQuietNoticeMs` and nobody kept it
     *  (SERVER_TOOL_QUIET_BUS): its silence stop is due at `stopsAt` unless it
     *  shows activity or someone keeps it. Once per quiet stretch. */
    toolQuiet?(event: { sessionId: string; callId: string; tool: string; startedAt: number; quietSince: number; stopsAt: number }): void;
    /** A `person/message` was appended. `mentions` are the kept mentioned
     *  people (kind `mention`); `audience`, only for a conversation, is every
     *  other person who can open it and has not muted it (kind `message`).
     *  The author is never in either list. `accessRequest` asks its approver,
     *  who is in neither list, to open the chat to its people; `chatRequest`
     *  asks its approver, likewise in neither list, to archive or delete it. */
    personMessage?(input: {
      sessionId: string;
      seq: number;
      author: SessionPerson;
      text: string;
      mentions: SessionPerson[];
      audience: SessionPerson[];
      accessRequest?: PersonAccessRequest;
      chatRequest?: PersonChatRequest;
    }): void;
  };
  /** A `completed` turn whose answer is incomplete (`turn/incomplete`) is
   *  continued once with a hidden send. false keeps the fact and sends nothing.
   *  Defaults to true. */
  autoContinueIncomplete?: boolean;
  /** Silence limit for one runtime tool execution: a call with no observed
   * activity for this long is aborted and recorded as a model-visible
   * tool/error. Defaults to ten minutes. */
  toolExecutionTimeoutMs?: number;
  /** Absolute ceiling for one tool call even while it keeps showing activity.
   *  Defaults to sixty minutes. `toolExecutionTimeoutMs` is the silence limit. */
  toolExecutionHardLimitMs?: number;
  /** How long a call is quiet before `notify.toolQuiet` hears it, once per
   *  quiet stretch. Defaults to one minute before the silence stop. */
  toolQuietNoticeMs?: number;
  /** Each Space's own silence limit, for a silence that began at `since`.
   *  Read for every quiet stretch, so a change needs no restart. */
  toolSilence?: { limitMs(spaceId: string | undefined, since: number): number };
  /** The processes the runtime's tool calls started since `since`: numbers
   *  only. Undefined when they cannot be read (another machine, no
   *  permission); the silence stop then works as if there were no check. */
  toolActivity?: { sample(runtime: AgentRuntime, since: number): Promise<ProcessActivitySample | undefined> };
  /** Time between two samples, and from the quiet notice to the silence stop.
   *  Defaults to one minute. */
  toolActivityGapMs?: number;
  /** How long a permission request and the queue head behind it may both
   *  wait before the request is declined so the queue can move. Defaults to
   *  fifteen minutes; 0 never declines. */
  requestQueueHoldMs?: number;
  /** Test seam: the clock of the ten seconds before a call leaves a matter. */
  holdClock?: HoldClock;
  /** Refuse every provider turn at admission (agent-beta without opt-in). */
  modelTurnsDisabled?: boolean;
  /** Test seam: grace after a restart before a rehydrated call's hard ceiling may fire (default 60 s). */
  toolRehydrateGraceMs?: number;
  /** Consecutive tool-watchdog aborts that may auto-continue the turn with a
   *  hidden continuation prompt. 0 disables the nudge. Defaults to 1. */
  toolTimeoutContinueLimit?: number;
  /** Silence after which a working turn that already delivered assistant
   *  output is reconciled against its runtime. Defaults to five seconds. */
  quietTurnCheckMs?: number;
  /** How long a compaction started before a queued message may take to
   *  reach its own start (lock, runtime wiring, capability probe) before the
   *  queue stops waiting for it. Defaults to two minutes. */
  compactionStartMaxMs?: number;
  /** Backoff for re-probing a session whose reconciliation settled `unknown`
   *  for lack of runtime status evidence. Defaults to 5 s, 15 s, 1 min, 5 min;
   *  an empty list disables the automatic re-probe. */
  reconcileRetryDelaysMs?: readonly number[];
  /** Bound for the runtime calls that start a native leg: a new chat's native
   *  create and, after a runtime epoch replacement, the fresh-session reset
   *  and the epoch's first turn admission. Each can pay the cold process
   *  start. Defaults to three minutes; every other runtime mutation keeps the
   *  one-minute bound. */
  runtimeStartupAwaitMs?: number;
  /** Harness registry lookup for static features on idle sessions. */
  harnesses?: {
    staticFeatures(harnessId: string): RuntimeCapabilities | undefined;
    /** `HarnessProvider.recoveryLimits`, unbounded: the caller bounds it. */
    recoveryLimits?(harnessId: string): HarnessRecoveryLimits | undefined;
    /** Product name for the harness, used in user-facing refusals. */
    displayName?(harnessId: string): string | undefined;
    /** The Relay policy of a harness whose descriptor declares `relay`;
     *  undefined for every ordinary harness. */
    relay?(harnessId: string): HarnessRelayPolicy | undefined;
    /** Short account name of a harness (`accountLabel`, else its name). */
    accountName?(harnessId: string): string | undefined;
  };
  /** Oversized tool-output cache filled by the agent-tool bridge. This service
   * ages it once per terminal turn event and clears a session on archive and
   * close. */
  outputCache?: SessionOutputCache;
  /** Writes the summary of a Polyth-owned compaction (a runtime without
   * native compaction) with the session's own model. `prompt` builds the
   * request for the summarizer's input budget, in characters. `runtime` is
   * the session's own wired runtime: a harness that cannot run outside a
   * canonical session (Antigravity) only answers there. */
  compactionSummary?: (request: {
    projection: SessionProjection;
    runtime?: AgentRuntime;
    model?: ModelRef;
    systemPrompt: string;
    prompt: (maxChars: number) => string;
    maxOutputTokens: number;
    /** Ask the configured small model before the session's own model, e.g.
     *  when that model has just run out of quota. */
    smallModelFirst?: boolean;
  }) => Promise<string>;
  /** The context window the shared model catalog knows for a model on a
   *  harness, or undefined when nothing authoritative says. Read only when the
   *  next turn's route differs from the one the occupancy was measured on. */
  modelContextLimit?(model: ModelRef, harnessId: string | undefined): Promise<number | undefined>;
  /** The selected model turned out not to exist (or not be usable) on its
   * harness: the shared model catalog that offered it is stale. */
  modelCatalogStale?(signal: {
    harnessId?: string;
    projectId: string;
    reason: "turn-model-unavailable" | "preflight-invalid-model";
  }): void;
}): RuntimeEpochSessionService {
  // Early-abort latches for turns in preparation. `abort()` sets one without
  // the per-session lock that preparation holds; see turnPhases.ts.
  const turnPhases = createTurnPhaseRegistry();
  const { store, projects, permissions, runtimes } = deps;
  // Every committed event a client sees passes through `broadcast.event`, so
  // this is the one place that sees a child's request close however it closed
  // (an answer, a send that declined it, an expiry, an epoch replacement,
  // reconciliation). Its parent's replyable mirror closes with it: a card a
  // person sees always has a live request behind it.
  let childRequestClosed: ((event: SessionEvent) => void) | undefined;
  /** Sees a permission request open or a message join the queue (below). */
  let requestHoldStarted: ((event: SessionEvent) => void) | undefined;
  /** Sees whatever ends an outgoing call that is still standing (below). */
  let outgoingEnded: ((event: SessionEvent) => void) | undefined;
  const broadcast: Broadcaster = Object.assign(Object.create(deps.broadcast) as Broadcaster, {
    event: (event: SessionEvent) => {
      deps.broadcast.event(event);
      childRequestClosed?.(event);
      requestHoldStarted?.(event);
      outgoingEnded?.(event);
    },
  });
  // Catalog repair is advisory: it must never change the refusal or terminal
  // event the caller is about to deliver.
  const signalModelCatalogStale = (
    harnessId: string | undefined,
    projectId: string,
    reason: "turn-model-unavailable" | "preflight-invalid-model",
  ): void => {
    try {
      deps.modelCatalogStale?.({ ...(harnessId ? { harnessId } : {}), projectId, reason });
    } catch (error) {
      console.warn("[polyth] model catalog stale signal failed", error);
    }
  };
  const durable = store as SessionPersistence & RuntimeDurability;
  // Per-person conversation state added after the contracts interface: the
  // concrete store exposes these, so the server reaches them through a
  // structural extension rather than a contracts edit.
  const personStateStore = store as SessionPersistence & {
    setPersonMentionSeq?(sessionId: string, personId: string, seq: number): Promise<void>;
    setPersonMute?(sessionId: string, personId: string, muted: boolean): Promise<void>;
    setPersonArchived?(sessionId: string, personId: string, at: number | null): Promise<boolean>;
    personMessageByOperation?(sessionId: string, clientOperationId: string): Promise<SessionEvent | undefined>;
    conversationByClientOperation?(clientOperationId: string): Promise<string | undefined>;
    directConversation?(directKey: string): Promise<string | undefined>;
  };
  const requiredDurableMethods: Array<keyof RuntimeDurability> = [
    "prepareOperation",
    "prepareSessionCreate",
    "operation",
    "operations",
    "queueReservation",
    "claimOperation",
    "settleOperation",
    "transitionRuntimeEpoch",
    "recoverRestartInterruptedTurns",
    "chooseResponseIntent",
    "responseIntent",
    "settleResponseIntent",
    "ingestObservation",
    "ingestSnapshot",
    "observationCheckpoint",
    "observationCheckpoints",
    "observationCursor",
    "startReconciliation",
    "reconciliation",
    "settleReconciliation",
    "prepareSessionDeletion",
    "deletionTombstone",
    "hasDeletionTombstone",
    "retireDeletionTombstone",
  ];
  for (const method of requiredDurableMethods) {
    if (typeof durable[method] !== "function") {
      throw new Error(`session persistence is missing durable runtime API: ${method}`);
    }
  }
  const hooks = deps.hooks ?? {};
  const sessionRuntime = new Map<string, AgentRuntime>(); // sessionId -> runtime
  const sessionWireGeneration = new Map<string, number>();
  // Owned runtime identity breaks are recoverable without user action. The
  // implementation is assigned after the epoch helpers are declared; callers
  // can safely request recovery during attach/reconciliation.
  // UnderLock returns true when an in-flight turn was interrupted and should
  // be continued automatically after the fresh epoch is ready.
  let recoverOwnedEpochIfPending: (sessionId: string) => Promise<void> = async () => {};
  let recoverOwnedEpochIfPendingUnderLock: (sessionId: string) => Promise<boolean> = async () => false;
  // Owned epochs whose runtime can reset in place. Activation recovers these
  // on use; only sessions with work to resume are recovered eagerly.
  const recoverableOwnedEpochs = new Set<string>();
  // Last redacted endpoint seen during normal attach/bind. debug() reads this
  // instead of calling endpoint(), which can restart a dead owned instance.
  const attachedEndpoint = new WeakMap<AgentRuntime, SessionDebugEndpointDto>();
  const rememberEndpoint = (runtime: AgentRuntime, endpoint: RuntimeEndpoint): void => {
    attachedEndpoint.set(runtime, snapshotDebugEndpoint(endpoint));
  };
  // Observation/lifecycle subscriptions are shared per runtime. Legacy
  // semantic events have a session-scoped subscription so its closure can
  // capture the exact wire generation and fence late callbacks after an
  // epoch replacement, even when the runtime facade object is reused.
  const runtimeSubs = new Map<AgentRuntime, Disposable[]>();
  const sessionEventSubs = new Map<string, Disposable>();
  const wireTokens = new Map<string, symbol>();
  type MaterializationFailure = {
    runtime: AgentRuntime;
    harnessId?: string;
    backendSessionId?: string;
    authorityId?: string;
    generation?: number;
    retryAt: number;
    error: Error;
  };
  const materializationFlights = new Map<string, Promise<AgentRuntime>>();
  // Last use of each wired session's runtime: wiring, any lookup through
  // ensureWired, and every runtime event or observation.
  const sessionLastActivity = new Map<string, number>();
  const touchSessionRuntime = (sessionId: string): void => {
    sessionLastActivity.set(sessionId, Date.now());
  };
  // Sessions whose current wiring has started at least one turn. A wired
  // runtime outside this set was only warmed, and idles out sooner.
  const sessionRuntimeTurned = new Set<string>();
  const materializationFailures = new Map<string, MaterializationFailure>();
  const materializationLoggedErrors = new WeakSet<Error>();
  const MATERIALIZATION_REJECTION_BACKOFF_MS = 1_000;
  const executionCwd = async (projection: SessionProjection, knownProject?: Awaited<ReturnType<typeof projects.get>>): Promise<string> => {
    const project = knownProject ?? await projects.get(projection.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    return workspaceExecutionPath(project, projection);
  };
  const workspaceFacts = async (projection: SessionProjection) => {
    const project = await projects.get(projection.projectId);
    return {
      // Ownership scans may encounter a chat-openable snapshot whose project
      // checkout has since disappeared. Keep the exact persisted runtime
      // location for conflict checks, but never invent a replacement root.
      effectiveCwd: await executionCwd(projection, project).catch(() => projection.runtimeBinding?.location.directory),
      runtimeCwd: projection.runtimeBinding?.location.directory,
      isolationSources: [projection.isolation, ...(projection.workspace?.repositories.map((row) => row.isolation) ?? [])]
        .filter((isolation): isolation is SessionIsolation => isolation?.kind === "git-worktree")
        .map((isolation) => isolation.worktreePath),
      workspacePaths: projection.workspace?.repositories.map((row) => row.path) ?? [],
    };
  };
  /** Checkouts this session may change without leaving its workspace: every
   *  repository it exposes (its managed worktree when isolated) and the
   *  runtime's bound directory. Unknown roots make absolute paths "outside". */
  const permissionWorkspaceRoots = async (projection: SessionProjection | undefined): Promise<string[]> => {
    if (!projection) return [];
    const roots = new Set<string>();
    if (projection.runtimeBinding?.location.directory) roots.add(projection.runtimeBinding.location.directory);
    try {
      const project = await projects.get(projection.projectId);
      if (project) {
        for (const repository of resolveWorkspaceContext(project, projection).repositories) roots.add(repository.path);
      }
    } catch { /* a missing or relocated project contributes no extra root */ }
    return [...roots];
  };
  const isolationOwnerAt = async (path: string, exceptSessionId?: string) => {
    if (store.workspaceReference) return store.workspaceReference(path, "isolation", exceptSessionId);
    for (const projection of await store.projections()) {
      if (projection.id === exceptSessionId) continue;
      const facts = await workspaceFacts(projection);
      if (facts.isolationSources.some((source) => resolve(source) === resolve(path))) return projection;
    }
    return undefined;
  };
  const sessionAncestors = async (parentId?: string): Promise<Set<string>> => {
    const ancestors = new Set<string>();
    let id = parentId;
    while (id && !ancestors.has(id) && ancestors.size < 64) {
      ancestors.add(id);
      const proj = await store.projection(id);
      id = proj?.parentId;
    }
    return ancestors;
  };
  const workspaceDependents = async (path: string, exceptSessionId: string) => {
    if (store.workspaceReference && store.legacyWorkspaceReference) {
      const reference = await store.workspaceReference(path, "usage", exceptSessionId);
      if (reference) return [reference];
      // Legacy rows derive their default cwd from the project registry. Read
      // only an indexed candidate for matching roots, never every session DTO.
      for (const project of await projects.list()) {
        if (resolve(project.path) !== resolve(path)) continue;
        const legacy = await store.legacyWorkspaceReference(project.id, exceptSessionId);
        if (legacy) return [legacy];
      }
      return [];
    }
    const dependents: SessionProjection[] = [];
    for (const projection of await store.projections()) {
      if (projection.id === exceptSessionId) continue;
      const facts = await workspaceFacts(projection);
      if ((facts.effectiveCwd && resolve(facts.effectiveCwd) === resolve(path))
        || (facts.runtimeCwd && resolve(facts.runtimeCwd) === resolve(path))
        || facts.workspacePaths.some((source) => resolve(source) === resolve(path))) {
        dependents.push(projection);
      }
    }
    return dependents;
  };
  const lastTurnId = new Map<string, string>();           // sessionId -> active turnId
  const pendingAgentToolPermissions = new Map<string, {
    sessionId: string;
    resolve(decision: "allow" | "deny"): void;
    /** Deny the call and close its card. */
    close(): void;
    /** Present for a call that leaves a matter: it is held before it runs. */
    outgoing?: OutgoingCall;
    /** Makes the change this card shows; `making` while it does. */
    make?: (as: RequestAs) => Promise<void>;
    making?: Promise<void>;
  }>();
  /** Asked to be written differently, until the agent's next call of that tool in this turn. */
  const askedAgain = new Map<string, { requestId: string; tool: string; words: string; versions: PermissionInputVersion[] }>();
  const holdClock = deps.holdClock ?? systemHoldClock;
  /** Works without the session lock: the release looks at the mark last. */
  const takeBackHold = (hold: OutgoingHold | undefined): void => {
    if (!hold || hold.releasing) return;
    hold.takenBack = true;
    hold.disarm?.();
  };
  const takeBackHoldsOf = (sessionId: string): void => {
    for (const pending of pendingAgentToolPermissions.values()) {
      if (pending.sessionId === sessionId) takeBackHold(pending.outgoing?.hold);
    }
  };
  // Credential Vault forms a package tool call is waiting on (in memory, like
  // the approvals above: after a restart the form still saves, but no call
  // is left to resume).
  const pendingAgentToolSecrets = new Map<string, {
    sessionId: string;
    resolve(result: SecretResolvedData): void;
  }>();
  const settleAgentToolSecret = (sessionId: string, result: SecretResolvedData): void => {
    const pending = pendingAgentToolSecrets.get(result.requestId);
    if (pending?.sessionId !== sessionId) return;
    pendingAgentToolSecrets.delete(result.requestId);
    pending.resolve(result);
  };
  // sessions whose turn admission is in flight (startTurn sent, turn/started
  // not yet observed) — a concurrent send must treat these as active
  const admitting = new Set<string>();
  // Diagnostic spawn timing for sessions created by this service. Pure
  // in-memory measurement: never persisted, broadcast or model-visible.
  const spawnTelemetry = deps.spawnTelemetry ?? createSpawnTelemetry();
  // Content of an admitted turn reached canonical history. Recorded once.
  const noteSpawnRuntimeContent = (sessionId: string, events: readonly RuntimeEvent[]): void => {
    const sample = spawnTelemetry.get(sessionId);
    if (!sample || sample.firstRuntimeEventMs !== undefined) return;
    // Native lifecycle markers alone cannot supply a spawn's first output.
    if (sample.turnAdmissionMs === undefined && !admitting.has(sessionId)) return;
    if (!events.some((event) => runtimeEventHasTurnContent(event.type))) return;
    spawnTelemetry.firstRuntimeEvent(sessionId);
  };
  // Composer edits are short-lived, server-owned holds. Without this, a turn
  // completing while the user edits the queue head can dispatch and delete the
  // row before the edit is saved. Holds expire so a closed browser never
  // stalls delivery indefinitely.
  const queueEditHolds = new Map<string, Map<string, number>>();
  const QUEUE_EDIT_HOLD_MS = 10 * 60_000;
  const releaseQueueEditHold = (sessionId: string, queueId: string): void => {
    const holds = queueEditHolds.get(sessionId);
    if (!holds) return;
    holds.delete(queueId);
    if (holds.size === 0) queueEditHolds.delete(sessionId);
  };
  const queueEditHeld = (sessionId: string, queueId: string): boolean => {
    const holds = queueEditHolds.get(sessionId);
    const expiresAt = holds?.get(queueId);
    if (!expiresAt) return false;
    if (expiresAt > Date.now()) return true;
    releaseQueueEditHold(sessionId, queueId);
    return false;
  };
  const behaviorLogged = new Map<string, string>(); // sessionId -> behavior revision already in the log
  // sessionId -> parts of the current turn's assistant reply, keyed by partId in
  // arrival order. Models may finalize parts out of order (a reasoning-as-text
  // part can land after the answer), so workflows get the whole turn, not "the
  // last part that happened to close".
  const turnReply = new Map<string, Map<string, string>>();
  const replyText = (sessionId: string): string =>
    [...(turnReply.get(sessionId)?.values() ?? [])].filter((t) => t.trim()).join("\n\n");
  // The web preference arrives with the first prompt. Keep that intent until
  // OpenCode publishes the semantic title it generated from the prompt — or
  // until an explicit rename supersedes it.
  const autoTitleRequested = new Set<string>();
  const autoTitlePrompt = new Map<string, string>();
  // A naming message that carried only files, no words: the names of those
  // files, kept until the agent's first reply gives the title something to say.
  const autoTitleFilesOnly = new Map<string, string[]>();
  const titleFallbackTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const titlePolicies = new Map<string, SessionTitlePolicy | null>();
  const titleFallbackClaimed = new Set<string>();
  const titleGenerationInFlight = new Set<string>();
  // Native title polling: some harnesses only publish their generated title
  // through the session list after the terminal event. A bounded read covers
  // the delayed write without a standing background poll.
  const titleRefreshInFlight = new Set<string>();
  const titleRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  type RuntimeFeatureState = {
    harnessId: string;
    generation: number;
    commands?: RuntimeCommandDescriptor[];
    contextWindow?: ContextWindowState;
    /** The model the window was measured on, so a switch cannot borrow its limit. */
    contextWindowModel?: ModelRef;
    nativeCommandsRevision: number;
  };
  const runtimeFeatureState = new Map<string, RuntimeFeatureState>();
  /** Live-only next-prompt hints a harness offered after a turn. A hint
   *  describes the conversation, not the leg that wrote it, so releasing an
   *  idle runtime keeps it; a starting turn, an admitted prompt, a rewind or
   *  deletion spends it, and a restart drops it. */
  const promptSuggestions = new Map<string, string>();
  const PROMPT_SUGGESTIONS_MAX = 500;
  const matchingCommandCatalog = (
    sessionId: string,
    harnessId: string | undefined,
    generation: number | undefined,
  ): RuntimeCommandDescriptor[] | undefined => {
    const state = runtimeFeatureState.get(sessionId);
    if (
      !state
      || state.commands === undefined
      || !harnessId
      || generation === undefined
      || state.harnessId !== harnessId
      || state.generation !== generation
    ) {
      return undefined;
    }
    return state.commands;
  };
  const capabilitiesCache = new WeakMap<AgentRuntime, {
    generation: number;
    capabilities: RuntimeCapabilities;
  }>();
  const CONSERVATIVE_CAPABILITIES: RuntimeCapabilities = {
    streaming: false,
    permissions: false,
    questions: false,
    compaction: false,
    subagents: false,
    title: "unsupported",
    contextOccupancy: "unknown",
  };
  const broadcastTail = async <T>(
    sessionId: string,
    action: () => Promise<T>,
  ): Promise<T> => {
    const afterSeq = await store.latestSeq(sessionId);
    const result = await action();
    for (const event of await store.events(sessionId, afterSeq)) broadcast.event(event);
    return result;
  };



  const RUNTIME_AWAIT_MS = 60_000;
  // A new chat's native create, and a fresh leg's reset and first admission
  // after an epoch replacement, start the native process (and, for Claude
  // Code, its MCP servers and first request). A cold start on a slow machine
  // can outlast the ordinary bound, and a timeout there is an unknown mutation:
  // it holds the prompt, or leaves a new chat that can never start.
  const RUNTIME_STARTUP_AWAIT_MS = Math.max(
    RUNTIME_AWAIT_MS,
    Math.floor(deps.runtimeStartupAwaitMs ?? 3 * 60_000),
  );
  // Stop is a recovery control, not a background submission: fail it promptly
  // so reconciliation can take over instead of leaving the control disabled.
  const ABORT_AWAIT_MS = 8_000;
  const TOOL_EXECUTION_TIMEOUT_MS = deps.toolExecutionTimeoutMs ?? 10 * 60_000;
  const TOOL_EXECUTION_HARD_LIMIT_MS = Math.max(
    TOOL_EXECUTION_TIMEOUT_MS,
    deps.toolExecutionHardLimitMs ?? 60 * 60_000,
  );
  // A tool that never returns must still be stopped, but a forced abort is not
  // a reason to throw away the turn's work: the agent is nudged forward with a
  // hidden continuation prompt instead (bounded, never a replay of the whole
  // task). 0 opts out and keeps the pure abort.
  const TOOL_TIMEOUT_CONTINUE_LIMIT = Math.max(0, Math.floor(deps.toolTimeoutContinueLimit ?? 1));
  const QUIET_TURN_CHECK_MS = Math.max(1, deps.quietTurnCheckMs ?? 5_000);
  const toolTimeoutContinues = new Map<string, number>();
  // A watchdog nudge whose abort was not proven in time. It runs once a later
  // reconciliation proves the session idle, unless another turn started first.
  const deferredToolTimeoutContinues = new Map<string, { text: string; afterSeq: number }>();
  const RECONCILE_RETRY_DELAYS_MS = (deps.reconcileRetryDelaysMs ?? [5_000, 15_000, 60_000, 300_000])
    .map((delay) => Math.max(1, Math.floor(delay)));
  const reconcileRetries = new Map<string, { attempt: number; timer?: NodeJS.Timeout }>();
  const clearReconcileRetry = (sessionId: string): void => {
    const retry = reconcileRetries.get(sessionId);
    if (retry?.timer) clearTimeout(retry.timer);
    reconcileRetries.delete(sessionId);
  };
  const unadmittedContentFences = new Map<string, number>();
  const toolWatchdogs = new Map<string, NodeJS.Timeout>();
  const pausedToolWatchdogs = new Set<string>();
  /** Calls a person marked `tool/keep-running`: no silence stop, ceiling only. */
  const keptToolCalls = new Set<string>();
  const TOOL_ACTIVITY_GAP_MS = Math.max(1, Math.floor(deps.toolActivityGapMs ?? 60_000));
  /** A process table that takes longer than this counts as unreadable. */
  const TOOL_ACTIVITY_TIMEOUT_MS = 10_000;
  /** Per call, the `windowFrom` whose quiet stretch was already announced. */
  const toolQuietNoticed = new Map<string, number>();
  // Per-call clock: when it started, when a runtime event last carried its id,
  // when its current silence window began (later than that activity once its
  // processes were seen working), and how long it has waited for a person,
  // which moves its hard ceiling.
  type ToolClock = { startedAt: number; lastActivityAt: number; windowFrom: number; ceilingNotBefore: number; pausedMs: number };
  const toolWatchdogClocks = new Map<string, ToolClock>();
  type ToolActivityCheck = Pick<ProcessActivity, "verdict" | "processes"> & { idleMs?: number };
  /** The samples of a call's current silence window, taken one after another. */
  const toolActivityChecks = new Map<string, {
    windowFrom: number; sample?: ProcessActivitySample; idleSince?: number; flight: Promise<ToolActivityCheck>;
  }>();
  /** The Space of each session with a watched call, for its silence limit. */
  const toolSessionSpaces = new Map<string, string | undefined>();
  const rememberToolSpace = async (sessionId: string): Promise<void> => {
    if (deps.toolSilence && !toolSessionSpaces.has(sessionId)) {
      toolSessionSpaces.set(sessionId, (await store.projection(sessionId))?.spaceId);
    }
  };
  const toolSilenceLimitMs = (sessionId: string, since: number): number =>
    deps.toolSilence?.limitMs(toolSessionSpaces.get(sessionId), since) ?? TOOL_EXECUTION_TIMEOUT_MS;
  /** After a server restart the hard ceiling never fires sooner than this long
   *  after start, so reconciliation and epoch recovery settle first. */
  const TOOL_REHYDRATE_GRACE_MS = Math.max(0, deps.toolRehydrateGraceMs ?? 60_000);
  const clearToolWatchdog = (sessionId: string, callId: string): void => {
    const key = toolWatchdogKey(sessionId, callId);
    const timer = toolWatchdogs.get(key);
    if (timer) clearTimeout(timer);
    toolWatchdogs.delete(key);
    pausedToolWatchdogs.delete(key);
    keptToolCalls.delete(key);
    toolWatchdogClocks.delete(key);
    toolQuietNoticed.delete(key);
    toolActivityChecks.delete(key);
  };
  const clearSessionToolWatchdogs = (sessionId: string): void => {
    for (const [key, timer] of toolWatchdogs) {
      if (!key.startsWith(`${sessionId}\0`)) continue;
      clearTimeout(timer);
      toolWatchdogs.delete(key);
    }
    for (const key of pausedToolWatchdogs) {
      if (key.startsWith(`${sessionId}\0`)) pausedToolWatchdogs.delete(key);
    }
    for (const key of toolWatchdogClocks.keys()) {
      if (key.startsWith(`${sessionId}\0`)) toolWatchdogClocks.delete(key);
    }
    for (const key of keptToolCalls) {
      if (key.startsWith(`${sessionId}\0`)) keptToolCalls.delete(key);
    }
    for (const key of toolQuietNoticed.keys()) {
      if (key.startsWith(`${sessionId}\0`)) toolQuietNoticed.delete(key);
    }
    for (const key of toolActivityChecks.keys()) {
      if (key.startsWith(`${sessionId}\0`)) toolActivityChecks.delete(key);
    }
    toolSessionSpaces.delete(sessionId);
  };
  type ActiveTool = { tool: string; input: JsonObject; startedAt: number };
  /** One replay step: a turn boundary ends every call still running. */
  const foldActiveTool = (active: Map<string, ActiveTool>, event: SessionEvent): void => {
    const data = event.data as Record<string, unknown>;
    const callId = typeof data.callId === "string" ? data.callId : "";
    if (event.type === "turn/started" || event.type === "turn/stopped") active.clear();
    if ((event.type === "tool/started" || (event.type === "tool/call" && data.status === "running")) && callId) {
      active.set(callId, {
        tool: typeof data.tool === "string" ? data.tool : "tool",
        input: data.input && typeof data.input === "object" && !Array.isArray(data.input)
          ? data.input as JsonObject
          : {},
        startedAt: event.time,
      });
    } else if ((event.type === "tool/result" || event.type === "tool/error") && callId) {
      active.delete(callId);
    }
  };
  const activeToolsFromEvents = (events: readonly SessionEvent[]): Map<string, ActiveTool> => {
    const active = new Map<string, ActiveTool>();
    for (const event of events) foldActiveTool(active, event);
    return active;
  };
  /** Arm (or re-arm) the silence watchdog for one call. The call is stopped
   *  after its Space's silence limit without activity, or at the hard ceiling
   *  from its start (time spent waiting for a person excluded), whichever
   *  comes first. A harness that never repeats a call-bearing event is
   *  therefore stopped that long after the start, unless its processes work. */
  function armToolWatchdog(
    sessionId: string,
    callId: string,
    startedAt = Date.now(),
    lastActivityAt = startedAt,
    ceilingNotBefore?: number,
    pausedMs?: number,
  ): void {
    if (serviceDisposed || TOOL_EXECUTION_TIMEOUT_MS <= 0) return;
    const key = toolWatchdogKey(sessionId, callId);
    ceilingNotBefore ??= toolWatchdogClocks.get(key)?.ceilingNotBefore ?? 0;
    pausedMs ??= toolWatchdogClocks.get(key)?.pausedMs ?? 0;
    pausedToolWatchdogs.delete(key);
    toolWatchdogClocks.set(key, { startedAt, lastActivityAt, windowFrom: lastActivityAt, ceilingNotBefore, pausedMs });
    scheduleToolWatchdog(sessionId, callId);
  }
  /** When each step of a call's current silence window is due. */
  const toolWatchdogPlan = (sessionId: string, key: string, clock: ToolClock) => {
    const { windowFrom } = clock;
    const limitMs = toolSilenceLimitMs(sessionId, windowFrom);
    const ceiling = Math.max(clock.startedAt + clock.pausedMs + TOOL_EXECUTION_HARD_LIMIT_MS, clock.ceilingNotBefore);
    // A kept call has no silence stop: only the hard ceiling remains.
    const silenceStop = keptToolCalls.has(key) ? Number.POSITIVE_INFINITY : windowFrom + limitMs;
    // Another window past the ceiling would change nothing.
    const checksActivity = Boolean(deps.toolActivity) && silenceStop < ceiling;
    const noticeMs = Math.floor(deps.toolQuietNoticeMs ?? limitMs - TOOL_ACTIVITY_GAP_MS);
    const noticeAt = (checksActivity || deps.notify?.toolQuiet) && noticeMs > 0 && noticeMs < limitMs
      && silenceStop <= ceiling && toolQuietNoticed.get(key) !== windowFrom
      ? windowFrom + noticeMs
      : Number.POSITIVE_INFINITY;
    const firstSampleAt = checksActivity && noticeMs > TOOL_ACTIVITY_GAP_MS
      && toolActivityChecks.get(key)?.windowFrom !== windowFrom
      ? windowFrom + noticeMs - TOOL_ACTIVITY_GAP_MS
      : Number.POSITIVE_INFINITY;
    return { limitMs, ceiling, silenceStop, checksActivity, noticeAt, firstSampleAt };
  };
  function scheduleToolWatchdog(sessionId: string, callId: string): void {
    const key = toolWatchdogKey(sessionId, callId);
    const pending = toolWatchdogs.get(key);
    if (pending) clearTimeout(pending);
    toolWatchdogs.delete(key);
    const clock = toolWatchdogClocks.get(key);
    if (!clock || serviceDisposed) return;
    // One timer wakes for every step, so whatever clears the watchdog clears
    // the samples and the quiet notice too.
    const plan = toolWatchdogPlan(sessionId, key, clock);
    const wakeAt = Math.min(plan.silenceStop, plan.ceiling, plan.noticeAt, plan.firstSampleAt);
    const timer = setTimeout(() => {
      toolWatchdogs.delete(key);
      wakeToolWatchdog(sessionId, callId, key);
    }, Math.max(0, wakeAt - Date.now()));
    timer.unref?.();
    toolWatchdogs.set(key, timer);
  }
  function wakeToolWatchdog(sessionId: string, callId: string, key: string): void {
    const clock = toolWatchdogClocks.get(key);
    if (!clock) return;
    const now = Date.now();
    const plan = toolWatchdogPlan(sessionId, key, clock);
    const silent = now >= plan.silenceStop;
    const capped = now >= plan.ceiling;
    // Timers can fire a hair early; activity may also have landed meanwhile.
    if (!silent && !capped) {
      if (now >= plan.noticeAt) {
        toolQuietNoticed.set(key, clock.windowFrom);
        void hearQuietTool(sessionId, callId, key, { ...clock }, plan.checksActivity);
      } else if (now >= plan.firstSampleAt) {
        void checkToolActivity(sessionId, key, clock);
      }
      scheduleToolWatchdog(sessionId, callId);
      return;
    }
    const stop = silent && !capped && plan.checksActivity
      ? settleSilentTool(sessionId, callId, key, clock)
      : stopTimedOutTool(sessionId, callId, silent ? "silence" : "hard-limit");
    void stop.catch((error) => {
      console.error(`[polyth] failed to stop timed-out tool ${callId} in ${sessionId}`, error);
    });
  }
  /** The processes this call started, or undefined when that cannot be told.
   *  Only the session's own runtime is ever read, and not while another chat
   *  shares it: that chat's processes would pass for this call's. */
  const sampleToolProcesses = async (sessionId: string, since: number): Promise<ProcessActivitySample | undefined> => {
    const runtime = sessionRuntime.get(sessionId);
    if (!runtime || !deps.toolActivity) return undefined;
    for (const [otherId, wired] of sessionRuntime) {
      if (otherId !== sessionId && wired === runtime
        && (turnActive(otherId) || (sessionLastActivity.get(otherId) ?? 0) >= since)) return undefined;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        deps.toolActivity.sample(runtime, since),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), TOOL_ACTIVITY_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  };
  /** Take the window's next sample and compare it with the one before. Runs
   *  outside the session lock. */
  const checkToolActivity = (sessionId: string, key: string, clock: ToolClock): Promise<ToolActivityCheck> => {
    const { windowFrom, startedAt } = clock;
    const known = toolActivityChecks.get(key);
    const check = known?.windowFrom === windowFrom
      ? known
      : { windowFrom, flight: Promise.resolve<ToolActivityCheck>({ verdict: "unknown", processes: 0 }) } as NonNullable<typeof known>;
    toolActivityChecks.set(key, check);
    check.flight = check.flight.then(async (): Promise<ToolActivityCheck> => {
      const before = check.sample;
      const sample = await sampleToolProcesses(sessionId, startedAt);
      check.sample = sample;
      const activity = before && sample ? processActivityVerdict(before, sample) : undefined;
      check.idleSince = activity?.verdict === "idle" ? check.idleSince ?? before!.at : undefined;
      return {
        verdict: activity?.verdict ?? "unknown",
        processes: activity?.processes ?? 0,
        ...(check.idleSince !== undefined && sample ? { idleMs: sample.at - check.idleSince } : {}),
      };
    });
    return check.flight;
  };
  /** A call is about to reach its silence limit: look at its processes first,
   *  and only when they do not show work let a package (the optional judge)
   *  hear about it. */
  async function hearQuietTool(sessionId: string, callId: string, key: string, clock: ToolClock, checksActivity: boolean): Promise<void> {
    if (checksActivity) {
      const activity = await checkToolActivity(sessionId, key, clock);
      if (activity.verdict === "working") await extendWorkingTool(sessionId, callId, key, clock.windowFrom, activity.processes);
      if (toolWatchdogClocks.get(key)?.windowFrom !== clock.windowFrom || pausedToolWatchdogs.has(key)) return;
    }
    if (deps.notify?.toolQuiet) await announceToolQuiet(sessionId, callId, clock);
  }
  /** The silence limit is reached: one last look before the stop. */
  async function settleSilentTool(sessionId: string, callId: string, key: string, clock: ToolClock): Promise<void> {
    const { windowFrom } = clock;
    // Holds the call's place while its processes are read, so an answer, a
    // Keep running or the end of the turn is seen exactly as while it waited.
    const holder = setTimeout(() => {}, 2 * TOOL_ACTIVITY_TIMEOUT_MS);
    holder.unref?.();
    toolWatchdogs.set(key, holder);
    const activity = await checkToolActivity(sessionId, key, clock);
    if (activity.verdict === "working" && toolWatchdogs.get(key) === holder) {
      await extendWorkingTool(sessionId, callId, key, windowFrom, activity.processes);
    }
    if (serviceDisposed || toolWatchdogs.get(key) !== holder) return;
    if (toolWatchdogClocks.get(key)?.windowFrom !== windowFrom) {
      scheduleToolWatchdog(sessionId, callId);
      return;
    }
    clearTimeout(holder);
    toolWatchdogs.delete(key);
    await stopTimedOutTool(sessionId, callId, "silence", true, activity.idleMs);
  }
  /** Its processes are working: give the call another silence window, up to
   *  the hard ceiling, and record why. */
  async function extendWorkingTool(sessionId: string, callId: string, key: string, windowFrom: number, processes: number): Promise<void> {
    try {
      await withSessionLock(sessionId, async () => {
        const waiting = (): ToolClock | undefined => {
          const clock = toolWatchdogClocks.get(key);
          return !serviceDisposed && clock?.windowFrom === windowFrom && toolWatchdogs.has(key) && !keptToolCalls.has(key) ? clock : undefined;
        };
        if (!waiting() || !(await currentTurnActiveTools(sessionId)).has(callId)) return;
        await appendAndBroadcast(sessionId, TOOL_KEEP_RUNNING_EVENT, { callId, via: "activity", processes }, { ignorable: true });
        const clock = waiting();
        if (!clock) return;
        clock.windowFrom = Date.now();
        scheduleToolWatchdog(sessionId, callId);
      });
    } catch (error) {
      console.error(`[polyth] could not extend working tool ${callId} in ${sessionId}`, error);
    }
  }
  /** Tell listeners an open call went quiet (see `notify.toolQuiet`). The
   *  call's name comes from the current turn; a call that already ended,
   *  or was kept meanwhile, is not announced. */
  async function announceToolQuiet(
    sessionId: string,
    callId: string,
    clock: ToolClock,
  ): Promise<void> {
    try {
      const call = (await currentTurnActiveTools(sessionId)).get(callId);
      const key = toolWatchdogKey(sessionId, callId);
      if (!call || keptToolCalls.has(key) || !toolWatchdogClocks.has(key)) return;
      deps.notify?.toolQuiet?.({
        sessionId,
        callId,
        tool: call.tool,
        startedAt: clock.startedAt,
        quietSince: clock.lastActivityAt,
        stopsAt: clock.windowFrom + toolSilenceLimitMs(sessionId, clock.windowFrom),
      });
    } catch (error) {
      console.error(`[polyth] tool quiet notice failed for ${callId} in ${sessionId}`, error);
    }
  }
  /** A runtime event carrying this call's id proves it is alive. The timer is
   *  left alone: it re-checks the clock when it fires, so a chatty call costs
   *  one map write per event rather than a timer reset. */
  const noteToolActivity = (sessionId: string, callId: string): boolean => {
    const clock = toolWatchdogClocks.get(toolWatchdogKey(sessionId, callId));
    if (!clock) return false;
    clock.lastActivityAt = clock.windowFrom = Date.now();
    return true;
  };
  /** Whether this request is the one the call waits on. */
  const requestHoldsTool = (sessionId: string, callId: string, tool: string, request: SessionEvent): boolean =>
    (typeof request.data.sourceSessionId !== "string" || request.data.sourceSessionId === sessionId)
    && (request.data.requestId === callId
      || request.data.tool === callId
      || ((request.data.permission === "package-tool" || request.data.origin === "agent-tool")
        && typeof request.data.tool === "string"
        && polythAgentToolName(tool) === request.data.tool)
      || (request.type !== "permission/requested" && tool === "question"));
  const toolAwaitingRequest = (sessionId: string, callId: string, tool: string, facts: LogFacts): boolean =>
    [facts.openPermissions, facts.openQuestions, facts.openSecrets].some((requests) =>
      [...requests.values()].some((request) => requestHoldsTool(sessionId, callId, tool, request)));

  const TOOL_WAIT_EVENT_TYPES = [
    "permission/requested", "permission/resolved", "permission/expired",
    "question/asked", "question/answered", "question/expired",
    "secret/requested", "secret/resolved", "secret/expired",
  ] as const;
  /** The current turn's request and answer events, through the indexed read. */
  const currentTurnWaitEvents = async (sessionId: string): Promise<SessionEvent[]> => {
    const { turnBoundarySeq, seq } = await logFacts(sessionId);
    if (store.eventsOfTypes) return typedEventsBetween(sessionId, TOOL_WAIT_EVENT_TYPES, turnBoundarySeq, seq);
    const types = new Set<string>(TOOL_WAIT_EVENT_TYPES);
    return (await store.events(sessionId, turnBoundarySeq)).filter((event) => types.has(event.type));
  };
  /** How long one call has waited for a person until now. Read from the log, so
   *  a restart changes nothing; waits that overlap count once. */
  const toolPausedMs = (
    sessionId: string, callId: string, tool: string, startedAt: number, events: readonly SessionEvent[],
  ): number => {
    const open = new Set<string>();
    let since = 0;
    let total = 0;
    for (const event of events) {
      const id = `${event.type.slice(0, event.type.indexOf("/"))}:${String(event.data.requestId)}`;
      const at = Math.max(event.time, startedAt);
      if (event.type.endsWith("/requested") || event.type === "question/asked") {
        if (!requestHoldsTool(sessionId, callId, tool, event)) continue;
        if (open.size === 0) since = at;
        open.add(id);
      } else if (open.delete(id) && open.size === 0) {
        total += Math.max(0, at - since);
      }
    }
    return open.size > 0 ? total + Math.max(0, Date.now() - since) : total;
  };

  // Human response time is not tool execution time. Only this session's own
  // requests pause the associated tools; a mirrored child card or unrelated
  // approval cannot shelter a runaway execution. Package approvals and
  // tool-opened Credential Vault forms correlate by tool name; native
  // approvals correlate by call ID. Resume only once.
  const syncToolWatchdogsForRequests = async (sessionId: string): Promise<void> => {
    if (serviceDisposed) return;
    const prefix = `${sessionId}\0`;
    const watched = new Set([...toolWatchdogs.keys(), ...pausedToolWatchdogs].filter((key) => key.startsWith(prefix)));
    if (!watched.size) return;
    const waits = [...pausedToolWatchdogs].some((key) => key.startsWith(prefix))
      ? await currentTurnWaitEvents(sessionId)
      : [];
    const facts = await logFacts(sessionId);
    const active = await currentTurnActiveTools(sessionId);
    if (serviceDisposed) return;
    for (const key of watched) {
      const callId = key.slice(prefix.length);
      const call = active.get(callId);
      if (!call) {
        clearToolWatchdog(sessionId, callId);
      } else if (toolAwaitingRequest(sessionId, callId, call.tool, facts)) {
        const timer = toolWatchdogs.get(key);
        if (timer) clearTimeout(timer);
        toolWatchdogs.delete(key);
        pausedToolWatchdogs.add(key);
      } else if (pausedToolWatchdogs.delete(key)) {
        // Human latency is neither silence nor execution: the silence window
        // starts again and the ceiling moves by exactly the time waited.
        const startedAt = toolWatchdogClocks.get(key)?.startedAt ?? call.startedAt;
        armToolWatchdog(sessionId, callId, startedAt, Date.now(), undefined, toolPausedMs(sessionId, callId, call.tool, startedAt, waits));
      }
    }
  };

  async function updateToolWatchdog(sessionId: string, event: RuntimeEvent): Promise<void> {
    if (event.type === "tool/started" || (event.type === "tool/call" && event.status === "running")) {
      // A repeat of an armed call (input refinement, status update) is activity,
      // not a new call: it must not restart the hard-ceiling clock.
      // A paused one stays paused until its request closes.
      if (!noteToolActivity(sessionId, event.callId)) {
        await rememberToolSpace(sessionId);
        armToolWatchdog(sessionId, event.callId);
      }
      else if (!pausedToolWatchdogs.has(toolWatchdogKey(sessionId, event.callId))) return;
      await syncToolWatchdogsForRequests(sessionId);
    } else if (event.type === "tool/result" || event.type === "tool/error") {
      clearToolWatchdog(sessionId, event.callId);
    } else if (event.type === "tool/call") {
      noteToolActivity(sessionId, event.callId);
    } else if (event.type === "turn/stopped") {
      clearSessionToolWatchdogs(sessionId);
    } else if (event.type === "permission/requested" || event.type === "question/asked" || event.type === "secret/requested") {
      await syncToolWatchdogsForRequests(sessionId);
    }
  }
  const boundedRuntimeAwait = async <T,>(
    promise: Promise<T>,
    operationId: string,
    timeoutMs = RUNTIME_AWAIT_MS,
  ): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(Object.assign(
              new Error(`runtime operation ${operationId} exceeded ${timeoutMs}ms`),
              { code: "runtime-timeout" },
            ));
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const claimOperation = async (operation: DurableOperation): Promise<void> => {
    const claim = await broadcastTail(
      operation.sessionId,
      () => durable.claimOperation(operation.operationId),
    );
    if (claim.kind !== "claimed") {
      throw Object.assign(new Error(`operation is already ${claim.operation?.state ?? "unavailable"}`), {
        code: "conflict",
        operationId: operation.operationId,
      });
    }
  };

  const settleOperation = async <T,>(
    operation: DurableOperation,
    outcome: MutationOutcome<T>,
    unknownCode = "runtime-outcome-unknown",
  ): Promise<void> => {
    if (outcome.kind === "confirmed") {
      await broadcastTail(operation.sessionId, () => durable.settleOperation(operation.operationId, {
        kind: "confirmed",
        ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
      }));
      return;
    }
    if (outcome.kind === "rejected") {
      await broadcastTail(operation.sessionId, () => durable.settleOperation(operation.operationId, {
        kind: "rejected",
        code: outcome.code,
        message: outcome.message,
      }));
      return;
    }
    await broadcastTail(operation.sessionId, () => durable.settleOperation(operation.operationId, {
      kind: "unknown",
      code: unknownCode,
      message: outcome.message,
    }));
  };

  /** One claim and exactly one runtime call. Legacy runtime values are
   * confirmed responses; thrown failures are conservative unknowns unless the
   * facade supplies a typed, operation-specific non-application rejection. */
  const runPreparedOperation = async <T, R>(
    operation: DurableOperation,
    call: (operationId: string) => Promise<R | MutationOutcome<T>>,
    confirmed: (value: R) => T,
    settle: (outcome: MutationOutcome<T>, unknownCode?: string) => Promise<void> = (outcome, unknownCode) =>
      settleOperation(operation, outcome, unknownCode),
    timeoutMs = RUNTIME_AWAIT_MS,
  ): Promise<MutationOutcome<T>> => {
    await claimOperation(operation);
    let outcome: MutationOutcome<T>;
    let unknownCode = "runtime-outcome-unknown";
    try {
      const value = await boundedRuntimeAwait(
        call(operation.operationId),
        operation.operationId,
        timeoutMs,
      );
      outcome = isMutationOutcome<T>(value)
        ? value
        : { kind: "confirmed", value: confirmed(value as R) };
    } catch (error) {
      const rejected = knownRejection(error);
      const timedOut = error !== null
        && typeof error === "object"
        && (error as { code?: unknown }).code === "runtime-timeout";
      if (timedOut) unknownCode = "runtime-timeout";
      outcome = rejected
        ? { kind: "rejected", ...rejected }
        : {
            kind: "unknown",
            operationId: operation.operationId,
            // What the runtime threw is the only record of why a mutation
            // (a new chat's create above all) ended uncertain: keep it beside
            // the stable line instead of dropping it.
            message: timedOut && error instanceof Error
              ? error.message
              : `the runtime did not provide a definitive mutation outcome${
                error instanceof Error && error.message.trim() ? `: ${redactSecrets(error.message.trim()).slice(0, 400)}` : ""}`,
          };
    }
    await settle(outcome, unknownCode);
    return outcome;
  };




  const blockingOperation = async (
    sessionId: string,
    exceptOperationId?: string,
  ): Promise<DurableOperation | undefined> =>
    (await durable.operations(sessionId)).find((operation) =>
      operation.operationId !== exceptOperationId
      && isRuntimeOperationBlocking(operation));

  /** See `operationAdmission.ts`: restart-recovered unknowns no longer gate
   *  send admission; rewind / assertMutable still 409 on them, and a fork
   *  of such a source is a continuity fork. */
  const restartRecoveredOperationIds = (sessionId: string): Promise<Set<string>> =>
    restartRecoveredOperationIdsOf(durable, sessionId);


  const secureRequest = (requestId: string, question: JsonObject): SecretRequestData | null => {
    const raw = question as Record<string, unknown>;
    const metadata = raw.metadata && typeof raw.metadata === "object" && !Array.isArray(raw.metadata)
      ? raw.metadata as Record<string, unknown>
      : {};
    const marked = metadata.secureSafe === true || raw.type === "secure_safe";
    const handle = typeof raw.handle === "string"
      ? raw.handle.trim()
      : typeof metadata.handle === "string" ? metadata.handle.trim() : "";
    const label = typeof raw.label === "string"
      ? raw.label.trim()
      : typeof metadata.label === "string" ? metadata.label.trim() : "";
    if (!marked || !handle || !label) return null;
    const purpose = typeof raw.purpose === "string"
      ? raw.purpose.trim()
      : typeof metadata.purpose === "string" ? metadata.purpose.trim() : "";
    const requestedKind = secureSafeKind(raw.kind) ?? secureSafeKind(metadata.kind);
    return {
      requestId,
      handle,
      label,
      ...(purpose ? { purpose } : {}),
      ...(requestedKind ? { kind: requestedKind } : {}),
      existing: deps.secureSafe?.hasHandle(handle) ?? false,
    };
  };

  // One per-canonical-session promise chain. Runtime callbacks
  // are applied in arrival order (never as unobserved parallel calls) and
  // Revert/Fork validation + publication run under the same serialization, so
  // an apparently idle message row can never race a newly admitted turn.
  // A failed link is logged and contained without breaking the chain.
  const chains = new Map<string, Promise<void>>();
  const withSessionLock = async <T>(sessionId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = chains.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent;
    });
    chains.set(sessionId, current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (chains.get(sessionId) === current) chains.delete(sessionId);
    }
  };
  // A client operation UUID is its admission identity. Serialize the complete
  // direct-or-queue decision for that token so concurrent HTTP requests cannot
  // both pass the optimistic lookup and bind one UUID to two side effects.
  const clientAdmissionChains = new Map<string, Promise<void>>();
  const withClientAdmissionLock = async <T>(operationId: string, fn: () => Promise<T>): Promise<T> => {
    const previous = clientAdmissionChains.get(operationId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveCurrent) => {
      release = resolveCurrent;
    });
    clientAdmissionChains.set(operationId, current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (clientAdmissionChains.get(operationId) === current) clientAdmissionChains.delete(operationId);
    }
  };

  /** Sessions whose newest admitted user/message is a prompt-cache keep-alive
   *  (UserTurnInput.keepAlive): their current turn is maintenance, not
   *  conversation. In memory only; a restart forgets it, which at worst lets
   *  one in-flight keep-alive finish like an ordinary turn. */
  const keepAliveTurns = new Set<string>();
  const appendAndBroadcast = async (
    sessionId: string, type: string, data: JsonObject,
    opts?: Parameters<SessionPersistence["append"]>[3],
  ): Promise<SessionEvent> => {
    const ev = await store.append(sessionId, type, data, opts);
    broadcast.event(ev);
    return ev;
  };

  // ---------------------------------------------------------------- log facts
  // Derived per-session facts (open requests, rewind marker, log shape) folded
  // incrementally from the durable log. Every read first folds
  // the tail appended since the last fold — an indexed, usually-empty query —
  // so hot paths (send, permission replies, debug) never replay whole logs.
  // Correctness holds because the log is append-only per session and other
  // plugins' appends are picked up by the same tail read.
  interface LogFacts {
    seq: number;
    eventCount: number;
    lastEvent?: { seq: number; time: number; type: string };
    requestedPermissions: Set<string>;
    askedQuestions: Set<string>;
    requestedSecrets: Set<string>;
    openPermissions: Map<string, SessionEvent>;
    /** Open outgoing requests the log shows as let out and not yet gone. */
    heldPermissions: Set<string>;
    openQuestions: Map<string, SessionEvent>;
    openSecrets: Map<string, SessionEvent>;
    /** This session's own open requests a person delegated to its parent
     *  session's agent: only that agent (or a person) may answer them. */
    delegatedPermissions: Map<string, { delegateSessionId: string; operationId: string }>;
    /** Mirrored child requests delegated to this session's agent. */
    delegatedMirrors: Set<string>;
    rewind: { markerSeq: number; atSeq: number } | null;
    lastStopReason: "completed" | "aborted" | "error" | null;
    /** The open turn already delivered non-empty assistant text. */
    turnAnswered: boolean;
    turnOpen: boolean;
    /** Seq of the newest turn/started or turn/stopped; 0 before any turn. */
    turnBoundarySeq: number;
    /** The open turn's id as `openTurnFromEvents` reads it: absent when no
     *  turn is open or its turn/started carried no usable id. */
    openTurnId?: string;
    /** The open turn's identity from its turn/started, copied onto its
     *  turn/stopped: a client that loads only the tail of a long turn still
     *  labels the answer with the model that ran it and the turn's duration. */
    openTurnStart?: { model?: JsonObject; harnessId?: string; startedAt: number };
    // Facts a send and a turn end read on every call. Each mirrors a fold
    // over the whole log (named on the field), so those paths need no replay.
    /** Newest user/message of any kind (`lastUserMessage`). */
    lastUserMessage?: SessionEvent;
    /** `retryChainAnchorSeq`: newest prompt that is not an auto-resume replay. */
    retryAnchorSeq?: number;
    /** Newest user/message that could carry Polyth context: the start of the
     *  pending package-context window when history has no rewind after it. */
    lastPromptSeq: number;
    /** The newest user/message is a context-free native command. */
    lastUserContextFree: boolean;
    /** `stoppedTurnWasContextFree`: the newest turn/started ran a native command. */
    turnContextFree: boolean;
    /** `contextTurnStarted`. */
    contextTurnStarted: boolean;
    /** Read as a stop is persisted (pauseRequested): the newest abort request
     *  of the turn being stopped came from Pause. A later plain Stop wins; a
     *  turn boundary after it clears it. */
    abortPause: boolean;
    /** Read with `abortPause`: the agent chat whose session.cancel, or whose
     *  interrupting session.send, asked for the newest abort of the turn
     *  being stopped. */
    abortBySessionId?: string;
    /** Read with `abortBySessionId`: that abort was an interrupt whose queued
     *  message runs next, so the chat is not done. */
    abortInterruptQueueId?: string;
    /** Newest non-ignorable user/assistant message (`dialogueThrough` input). */
    lastDialogueSeq: number;
    /** Seqs of the newest and the previous turn/stopped. */
    lastStopSeq: number;
    previousStopSeq: number;
    /** `unrestoredCompactionSeq` inputs. */
    compactionSeq: number;
    restoredCompactions: Set<number>;
    /** `pendingContextPressure`: highest level announced since the newest compaction. */
    announcedPressure: number;
    /** `runtimeEpochRecoveryPending` inputs: the newest epoch marker, and the
     *  user messages that claim to restore a marker (by marker seq). */
    epochMarker?: SessionEvent;
    epochRestores: Map<number, Array<{ seq: number; epoch: number }>>;
    /** effectiveHistory's hidden rewind marker at the log's end, and the
     *  newest rewind event: after it, effective history equals the raw log. */
    historyHidden: number | null;
    lastRewindEventSeq: number;
  }

  /** What a completed turn's incomplete-answer check reads, copied from the
   *  facts the stop was applied with. */
  interface StopTurnFacts {
    throughSeq: number;
    lastUserMessage: SessionEvent | undefined;
    lastStopSeq: number;
    previousStopSeq: number;
  }

  const FACTS_CACHE_MAX = 256;
  const factsCache = new Map<string, LogFacts>();

  const emptyFacts = (): LogFacts => ({
    seq: 0,
    eventCount: 0,
    requestedPermissions: new Set(),
    askedQuestions: new Set(),
    requestedSecrets: new Set(),
    openPermissions: new Map(),
    heldPermissions: new Set(),
    openQuestions: new Map(),
    openSecrets: new Map(),
    delegatedPermissions: new Map(),
    delegatedMirrors: new Set(),
    rewind: null,
    lastStopReason: null,
    turnAnswered: false,
    turnOpen: false,
    turnBoundarySeq: 0,
    lastPromptSeq: 0,
    lastUserContextFree: false,
    turnContextFree: false,
    contextTurnStarted: false,
    abortPause: false,
    lastDialogueSeq: 0,
    lastStopSeq: 0,
    previousStopSeq: 0,
    compactionSeq: 0,
    restoredCompactions: new Set(),
    announcedPressure: 0,
    epochRestores: new Map(),
    historyHidden: null,
    lastRewindEventSeq: 0,
  });

  /** Status after a turn stopped. A turn that already delivered its answer is
   *  not a failed turn: a provider that errors *after* the final message (a
   *  502 on the tail of a finished turn) leaves a session the person already
   *  read. The truthful `error` reason stays in history; only the status the
   *  person sees becomes healthy.
   *  ponytail: any delivered text counts, even one streamed before a cut-off
   *  tool call. A stricter "the answer was complete" rule needs a per-turn
   *  completion marker from the backend, not a guess here. */
  const stoppedStatus = (
    reason: "completed" | "aborted" | "error" | null,
    facts: LogFacts,
    requestsOpen: boolean,
  ): "idle" | "waiting" | "failed" => {
    if (requestsOpen) return "waiting";
    return reason === "error" && !facts.turnAnswered ? "failed" : "idle";
  };

  const foldFacts = (facts: LogFacts, events: readonly SessionEvent[]): void => {
    for (const ev of events) {
      if (ev.seq <= facts.seq) continue;
      facts.seq = ev.seq;
      facts.eventCount += 1;
      facts.lastEvent = { seq: ev.seq, time: ev.time, type: ev.type };
      const data = ev.data as Record<string, unknown>;
      const rid = typeof data.requestId === "string" && data.requestId ? data.requestId : undefined;
      switch (ev.type) {
        case "permission/requested":
          if (rid) { if (!store.hasRequest) facts.requestedPermissions.add(rid); facts.openPermissions.set(rid, ev); }
          break;
        case "permission/resolved":
        case "permission/expired":
          if (rid) {
            facts.openPermissions.delete(rid);
            facts.heldPermissions.delete(rid);
            facts.delegatedPermissions.delete(rid);
            facts.delegatedMirrors.delete(rid);
          }
          break;
        case "permission/held":
          if (rid && facts.openPermissions.has(rid)) facts.heldPermissions.add(rid);
          break;
        case "permission/hold-cancelled":
          if (rid) facts.heldPermissions.delete(rid);
          break;
        case "permission/delegated":
          if (!rid || !facts.openPermissions.has(rid)) break;
          if (typeof data.sourceSessionId === "string") facts.delegatedMirrors.add(rid);
          else if (typeof data.delegateSessionId === "string" && typeof data.operationId === "string") {
            facts.delegatedPermissions.set(rid, {
              delegateSessionId: data.delegateSessionId,
              operationId: data.operationId,
            });
          }
          break;
        case "question/asked":
          if (rid) { if (!store.hasRequest) facts.askedQuestions.add(rid); facts.openQuestions.set(rid, ev); }
          break;
        case "question/answered":
        case "question/expired":
          if (rid) facts.openQuestions.delete(rid);
          break;
        case "secret/requested":
          if (rid) { if (!store.hasRequest) facts.requestedSecrets.add(rid); facts.openSecrets.set(rid, ev); }
          break;
        case "secret/resolved":
        case "secret/expired":
          if (rid) facts.openSecrets.delete(rid);
          break;
        case "assistant/message":
          if (typeof data.text === "string" && data.text.trim()) facts.turnAnswered = true;
          if (!ev.ignorable) facts.lastDialogueSeq = ev.seq;
          break;
        case "user/message": {
          facts.lastUserMessage = ev;
          if (data.githubConflictResolution !== true && data.autoResume !== true) facts.retryAnchorSeq = ev.seq;
          const contextFree = isContextFreeNativeCommand(ev);
          facts.lastUserContextFree = contextFree;
          if (!contextFree) facts.lastPromptSeq = ev.seq;
          if (!ev.ignorable) facts.lastDialogueSeq = ev.seq;
          const restoredSeq = Number((data.compactionRecovery as { compactionSeq?: unknown } | undefined)?.compactionSeq);
          if (Number.isSafeInteger(restoredSeq) && restoredSeq > 0) facts.restoredCompactions.add(restoredSeq);
          const pressure = Number((data.contextPressure as { level?: unknown } | undefined)?.level);
          if (Number.isFinite(pressure)) facts.announcedPressure = Math.max(facts.announcedPressure, pressure);
          const restore = data.runtimeEpochRecovery as { markerSeq?: unknown; epoch?: unknown } | undefined;
          const markerSeq = Number(restore?.markerSeq);
          if (Number.isSafeInteger(markerSeq)) {
            const claims = facts.epochRestores.get(markerSeq) ?? [];
            claims.push({ seq: ev.seq, epoch: Number(restore?.epoch) });
            facts.epochRestores.set(markerSeq, claims);
          }
          break;
        }
        case "turn/abort-requested":
          facts.abortPause = data.pause === true;
          facts.abortBySessionId = typeof data.bySessionId === "string" && data.bySessionId
            ? data.bySessionId
            : undefined;
          facts.abortInterruptQueueId = data.reason === "interrupt" && typeof data.queueId === "string" && data.queueId
            ? data.queueId
            : undefined;
          break;
        case "session/compacted":
          facts.compactionSeq = ev.seq;
          facts.announcedPressure = 0;
          break;
        case "runtime/epoch-replaced":
        case "session/snapshot-imported":
          facts.epochMarker = ev;
          break;
        case "turn/started":
          facts.lastStopReason = null;
          facts.turnAnswered = false;
          facts.turnOpen = true;
          facts.turnBoundarySeq = ev.seq;
          facts.openTurnId = typeof data.turnId === "string" && data.turnId ? data.turnId : undefined;
          facts.openTurnStart = {
            ...(data.model && typeof data.model === "object" && !Array.isArray(data.model)
              ? { model: data.model as JsonObject }
              : {}),
            ...(typeof data.harnessId === "string" && data.harnessId ? { harnessId: data.harnessId } : {}),
            startedAt: ev.time,
          };
          facts.turnContextFree = facts.lastUserContextFree;
          if (!facts.lastUserContextFree) facts.contextTurnStarted = true;
          facts.abortPause = false;
          facts.abortBySessionId = undefined;
          facts.abortInterruptQueueId = undefined;
          break;
        case "turn/stopped": {
          facts.abortPause = false;
          facts.abortBySessionId = undefined;
          facts.abortInterruptQueueId = undefined;
          facts.previousStopSeq = facts.lastStopSeq;
          facts.lastStopSeq = ev.seq;
          const reason = data.reason;
          facts.lastStopReason =
            reason === "completed" || reason === "aborted" || reason === "error" ? reason : null;
          // The harness answered by refusing a conversation that no longer fits.
          // Nothing failed and compacting needs an idle session, so it stays one.
          if (data.code === "context-full") facts.turnAnswered = true;
          facts.turnOpen = false;
          facts.turnBoundarySeq = ev.seq;
          facts.openTurnId = undefined;
          facts.openTurnStart = undefined;
          break;
        }
        case "session/rewound": {
          facts.lastRewindEventSeq = ev.seq;
          const atSeq = Number(data.atSeq);
          if (Number.isSafeInteger(atSeq) && atSeq > 0) {
            facts.rewind = { markerSeq: ev.seq, atSeq };
            facts.historyHidden = ev.seq;
          }
          break;
        }
        case "session/rewind-cleared": {
          facts.lastRewindEventSeq = ev.seq;
          // effectiveHistory's own marker match, which differs from the one
          // below for a malformed rewindSeq.
          if (facts.historyHidden !== null
            && (data.rewindSeq === undefined || Number(data.rewindSeq) === facts.historyHidden)) {
            facts.historyHidden = null;
          }
          if (!facts.rewind) break;
          const rewindSeq = Number(data.rewindSeq);
          if (!Number.isSafeInteger(rewindSeq) || rewindSeq === facts.rewind.markerSeq) facts.rewind = null;
          break;
        }
      }
    }
  };

  const readLogFacts = async (sessionId: string): Promise<LogFacts> => {
    let facts = factsCache.get(sessionId);
    if (facts) factsCache.delete(sessionId); // re-insert for LRU recency
    else facts = emptyFacts();
    factsCache.set(sessionId, facts);
    if (factsCache.size > FACTS_CACHE_MAX) {
      const oldest = factsCache.keys().next().value;
      if (oldest !== undefined && oldest !== sessionId) factsCache.delete(oldest);
    }
    const through = await store.latestSeq(sessionId);
    const originalSeq = facts.seq;
    const types = ["permission/requested", "permission/resolved", "permission/expired", "permission/held", "permission/hold-cancelled", "permission/delegated", "question/asked", "question/answered", "question/expired", "secret/requested", "secret/resolved", "secret/expired", "turn/started", "turn/stopped", "assistant/message", "session/rewound", "session/rewind-cleared", "user/message", "turn/abort-requested", "session/compacted", "runtime/epoch-replaced", "session/snapshot-imported"];
    while (facts.seq < through) {
      const tail = store.eventsOfTypes
        ? await store.eventsOfTypes(sessionId, types, facts.seq, through)
        : await store.events(sessionId, facts.seq, { direction: "forward", throughSeq: through, limit: 500 });
      if (!tail.length) break;
      foldFacts(facts, tail);
      if (facts.seq < through) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Sequence is an admitted contiguous prefix. Type-filtered reads above
    // deliberately exclude chunks but retain the complete control state.
    if (store.eventsOfTypes && through > originalSeq) {
      facts.eventCount = through;
      const last = store.eventAt ? await store.eventAt(sessionId, through) : (await store.events(sessionId, 0, { limit: 1 }))[0];
      if (last) facts.lastEvent = { seq: last.seq, time: last.time, type: last.type };
      facts.seq = through;
    }
    return facts;
  };

  const factFlights = new Map<string, Promise<LogFacts>>();
  const logFacts = async (sessionId: string): Promise<LogFacts> => {
    // Concurrent callers wait, then recheck the durable tail. A newly appended
    // request must not reuse an older in-flight observation.
    while (factFlights.has(sessionId)) await factFlights.get(sessionId);
    const work = readLogFacts(sessionId);
    factFlights.set(sessionId, work);
    try { return await work; } finally { factFlights.delete(sessionId); }
  };

  // Answers a send or a turn end used to fold the whole log for. `logFacts`
  // returns the live cache entry, which later folds mutate: callers copy what
  // they need before their next await. Each answer is exact; where a rewind
  // makes effective history differ from the raw log, the caller replays.

  /** No rewind changes what is visible after `seq`: from there on,
   *  effectiveHistory keeps every raw event, in order. */
  const rawHistoryAfter = (facts: LogFacts, seq: number): boolean =>
    facts.historyHidden === null && (facts.lastRewindEventSeq === 0 || seq > facts.lastRewindEventSeq);

  /** `dialogueThrough(log)`, or undefined when only a replay can tell. */
  const factsDialogueThrough = (facts: LogFacts): number | undefined =>
    rawHistoryAfter(facts, facts.lastDialogueSeq) ? facts.lastDialogueSeq : undefined;

  /** `unrestoredCompactionSeq(log)`. */
  const factsUnrestoredCompactionSeq = (facts: LogFacts): number | null =>
    facts.compactionSeq > 0 && !facts.restoredCompactions.has(facts.compactionSeq) ? facts.compactionSeq : null;



  /** Every event of `types` in (afterSeq, throughSeq], through the indexed read. */
  const typedEventsBetween = async (
    sessionId: string,
    types: readonly string[],
    afterSeq: number,
    throughSeq: number,
  ): Promise<SessionEvent[]> => {
    const found: SessionEvent[] = [];
    for (let after = afterSeq; after < throughSeq;) {
      const page = await store.eventsOfTypes!(sessionId, types, after, throughSeq, 500);
      found.push(...page);
      if (page.length < 500) break;
      after = page.at(-1)!.seq;
    }
    return found;
  };

  /** The events `pendingPackageContext` and `pendingPersonMessageAttachments`
   *  read from the log, through `throughSeq`: the package context and person
   *  messages after the newest context-carrying prompt. The selection gives
   *  both the same answer as the whole log does. Undefined when a rewind
   *  hides part of that window and only a replay can tell. */
  const pendingContextWindow = async (
    sessionId: string,
    window: { lastPromptSeq: number; rawAfterPrompt: boolean },
    throughSeq: number,
  ): Promise<SessionEvent[] | undefined> => {
    if (!store.eventsOfTypes || !window.rawAfterPrompt) return undefined;
    return typedEventsBetween(sessionId, [PERSON_MESSAGE_EVENT, "package/context"], window.lastPromptSeq, throughSeq);
  };

  /** `lastUserMessage(await store.events(sessionId))` without the replay. */
  const latestUserMessage = async (sessionId: string) => {
    const facts = await logFacts(sessionId);
    return lastUserMessage(facts.lastUserMessage ? [facts.lastUserMessage] : []);
  };

  // Tools still running in the current turn, for the tool watchdog. Same
  // answer as activeToolsFromEvents(await store.events(sessionId)), but a turn
  // boundary ends every call, so only tool events after the newest boundary
  // are read (indexed by type) and each is folded once. Replaying the whole
  // log on every tool start cost ~0.4 s of CPU per call on a 30k-event session.
  const TURN_TOOL_EVENT_TYPES = ["tool/started", "tool/call", "tool/result", "tool/error"] as const;
  const turnToolsCache = new Map<string, { boundarySeq: number; seq: number; active: Map<string, ActiveTool> }>();
  const readTurnActiveTools = async (sessionId: string): Promise<Map<string, ActiveTool>> => {
    if (!store.eventsOfTypes) return activeToolsFromEvents(await store.events(sessionId));
    const facts = await logFacts(sessionId);
    let state = turnToolsCache.get(sessionId);
    if (state) turnToolsCache.delete(sessionId); // re-insert for LRU recency
    if (!state || state.boundarySeq !== facts.turnBoundarySeq || state.seq > facts.seq) {
      state = { boundarySeq: facts.turnBoundarySeq, seq: facts.turnBoundarySeq, active: new Map() };
    }
    turnToolsCache.set(sessionId, state);
    if (turnToolsCache.size > FACTS_CACHE_MAX) {
      const oldest = turnToolsCache.keys().next().value;
      if (oldest !== undefined && oldest !== sessionId) turnToolsCache.delete(oldest);
    }
    while (state.seq < facts.seq) {
      const tail = await store.eventsOfTypes(sessionId, TURN_TOOL_EVENT_TYPES, state.seq, facts.seq);
      if (!tail.length) break;
      for (const event of tail) foldActiveTool(state.active, event);
      state.seq = tail[tail.length - 1]!.seq;
    }
    state.seq = facts.seq;
    return new Map(state.active);
  };
  const turnToolFlights = new Map<string, Promise<Map<string, ActiveTool>>>();
  const currentTurnActiveTools = async (sessionId: string): Promise<Map<string, ActiveTool>> => {
    while (turnToolFlights.has(sessionId)) await turnToolFlights.get(sessionId)!.catch(() => undefined);
    const work = readTurnActiveTools(sessionId);
    turnToolFlights.set(sessionId, work);
    try { return await work; } finally { turnToolFlights.delete(sessionId); }
  };

  /** hasPersistedStoppedTurn over the whole log, answered by the store's
   *  indexed newest-boundary lookup instead of a full replay. */
  const stoppedTurnPersisted = async (sessionId: string): Promise<boolean> => {
    if (store.lastTurnEventType) return (await store.lastTurnEventType(sessionId)) === "stopped";
    const events = await store.events(sessionId);
    return hasPersistedStoppedTurn(events);
  };

  const openRequestTotal = (facts: LogFacts): number =>
    facts.openPermissions.size + facts.openQuestions.size + facts.openSecrets.size;

  /** Open requests that hold this session for a person. A child request the
   *  user delegated to this session's agent is that agent's to decide, so it
   *  must neither keep this session `waiting` nor queue the turn deciding it. */
  const blockingRequestTotal = (facts: LogFacts): number => {
    let delegated = 0;
    for (const requestId of facts.delegatedMirrors) {
      if (facts.openPermissions.has(requestId)) delegated += 1;
    }
    return openRequestTotal(facts) - delegated;
  };

  const eventAt = async (sessionId: string, seq: number | undefined): Promise<SessionEvent | undefined> => {
    if (seq === undefined || !Number.isSafeInteger(seq) || seq < 1) return undefined;
    if (store.eventAt) return store.eventAt(sessionId, seq);
    // Compatibility with stores predating exact-row lookup; both boundaries
    // select only this row even when the legacy limit means newest records.
    return (await store.events(sessionId, seq - 1, { beforeSeq: seq + 1, limit: 1 }))[0];
  };

  /** Events of these types after `afterSeq`, oldest first, read in bounded
   *  pages (at most `pages` × 500 events). */
  const scanEventsOfTypes = async (
    sessionId: string, types: readonly string[], afterSeq = 0, pages = 20,
  ): Promise<SessionEvent[]> => {
    const through = await store.latestSeq(sessionId).catch(() => 0);
    if (!store.eventsOfTypes) return (await store.events(sessionId, afterSeq)).filter((event) => types.includes(event.type));
    const out: SessionEvent[] = [];
    let after = afterSeq;
    for (let page = 0; page < pages && after < through; page += 1) {
      const batch = await store.eventsOfTypes(sessionId, types, after, through, 500);
      out.push(...batch);
      if (batch.length < 500) break;
      after = batch.at(-1)!.seq;
    }
    return out;
  };

  /** A person who does not manage a chat asks whoever does to archive or
   *  delete it. Throws when that cannot stand; nothing is recorded then. */
  const admitChatRequest = async (
    sessionId: string,
    proj: SessionProjection,
    author: SessionPerson,
    action: PersonChatRequest["action"],
  ): Promise<PersonChatRequest> => {
    const spaceId = proj.spaceId;
    if (!spaceId || !canonicalSecurity()) {
      throw Object.assign(new Error("Only a chat shared between people takes requests"), { code: "unsupported" });
    }
    if (proj.directPeople) {
      throw Object.assign(new Error("A direct chat stays as it is. Archive it for yourself instead."), { code: "conflict", reason: "direct-chat" });
    }
    if (proj.parentId && !proj.forkOf) {
      throw Object.assign(new Error("Ask about the chat this one was delegated from"), { code: "conflict", reason: "inherited" });
    }
    const own = sessionAccess(author.userId, spaceId, sessionId);
    if (own && sessionAccessAtLeast(own.level, "manage")) {
      throw Object.assign(new Error("You manage this chat, so you can archive or delete it yourself"), { code: "invalid-input", reason: "manager" });
    }
    // One open request per person: one is answered by its resolution, or by
    // the chat being archived after it.
    const asked: number[] = [];
    const answered = new Set<number>();
    let lastArchived = 0;
    for (const event of await scanEventsOfTypes(sessionId, [PERSON_MESSAGE_EVENT, PERSON_CHAT_REQUEST_RESOLVED_EVENT, "session/archived"])) {
      if (event.type === "session/archived") lastArchived = event.seq;
      else if (event.type === PERSON_CHAT_REQUEST_RESOLVED_EVENT) {
        const seq = (event.data as { messageSeq?: unknown }).messageSeq;
        if (typeof seq === "number") answered.add(seq);
      } else if (personChatRequestOf(event)
        && normalizeSessionPerson((event.data as { author?: unknown }).author)?.userId === author.userId) {
        asked.push(event.seq);
      }
    }
    if (asked.some((seq) => !answered.has(seq) && seq > lastArchived)) {
      throw Object.assign(new Error("You already asked about this chat; wait for an answer"), { code: "conflict", reason: "already-asked" });
    }
    const approver = sessionManager(spaceId, sessionId, author.userId);
    if (!approver) {
      throw Object.assign(new Error("Nobody manages this chat now, so nobody can answer"), { code: "conflict", reason: "no-manager" });
    }
    return { action, approver };
  };

  const historyImportPending = async (projection: SessionProjection): Promise<boolean> => {
    if (projection.historyImport) return projection.historyImport.state !== "complete";
    return Boolean(projection.backendSessionId && await store.hasEventOfType?.(projection.id, "session/imported")
      && !await store.hasEventOfType?.(projection.id, "session/history-imported"));
  };



  const terminalizeReconciledTurn = async (
    sessionId: string,
    state: "idle" | "failed" | "interrupted",
  ): Promise<void> => {
    const open = openTurnFromEvents(await store.events(sessionId));
    if (!open) return;
    await onRuntimeEvent(sessionId, {
      type: "turn/stopped",
      turnId: open.turnId,
      reason: state === "interrupted"
        ? "aborted"
        : state === "failed"
          ? "error"
          : open.abortRequested ? "aborted" : "completed",
    });
  };

  const stopLocally = async (
    sessionId: string,
    toolError = "Command stopped by user.",
    timedOutCallId?: string,
  ): Promise<void> => {
    const projection = await store.projection(sessionId);
    // An archived chat at rest has nothing to close; one whose turn outlived
    // the archive does.
    if (!projection || (projection.status === "archived" && !turnActive(sessionId))) return;
    const events = await store.events(sessionId);
    const open = openTurnFromEvents(events);
    const activeTools = activeToolsFromEvents(events);
    if (!open && activeTools.size === 0 && projection.status === "idle") {
      // Nothing to close in the log, but Stop must still free a turn slot
      // whose recorded stop never reached the live handler.
      await releaseRecordedStoppedTurn(sessionId);
      return;
    }
    for (const [callId, active] of activeTools) {
      const error = timedOutCallId && callId !== timedOutCallId
        ? "Canceled because another tool exceeded its execution safety limit."
        : toolError;
      await onRuntimeEvent(sessionId, {
        type: "tool/error",
        callId,
        tool: active.tool,
        input: active.input,
        error: letOutUnseen(events, active.tool) ? `${error} ${LET_OUT_UNSEEN}` : error,
      });
    }
    await onRuntimeEvent(sessionId, {
      type: "turn/stopped",
      ...(open ? { turnId: open.turnId } : {}),
      reason: "aborted",
    });
  };

  /** Ends a person's pause: durable `session/pause-ended`, then the projection
   *  forgets it. Continued means its next turn was admitted; stopped finishes
   *  the paused work as aborted for whoever waits on it. */
  const endPause = async (
    sessionId: string,
    outcome: "continued" | "stopped",
    source?: string,
    bySessionId?: string,
  ): Promise<boolean> => {
    const current = await store.projection(sessionId);
    if (!current?.paused) return false;
    await appendAndBroadcast(sessionId, SESSION_PAUSE_ENDED_EVENT, {
      outcome,
      stopSeq: current.paused.stopSeq,
      ...(source ? { source } : {}),
      ...(outcome === "stopped" && bySessionId ? { bySessionId } : {}),
    }, { ignorable: true });
    await applyProjection(sessionId, ({ paused: _paused, ...rest }) => rest);
    deps.notify?.pauseEnded?.(sessionId, outcome);
    return true;
  };

  // Armed wakes (session watches, package waits): one durable event, then the
  // projection's `waits`. Serialized per chat so an end never folds before
  // the arm it ends.
  const waitTails = new Map<string, Promise<void>>();
  const onWaitTail = async (sessionId: string, change: () => Promise<void>): Promise<void> => {
    const previous = waitTails.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(change);
    const settled = run.then(() => undefined, () => undefined);
    waitTails.set(sessionId, settled);
    try {
      await run;
    } finally {
      if (waitTails.get(sessionId) === settled) waitTails.delete(sessionId);
    }
  };
  const recordWaitNow = async (
    sessionId: string,
    change: SessionWaitChange,
    by: Pick<SessionWaitEndedData, "by" | "byUserId"> = {},
  ): Promise<void> => {
    const current = await store.projection(sessionId);
    if (!current) return;
    if (change.op === "ended") {
      if (!current.waits?.some((wait) => wait.id === change.id)) return;
      const outcome = clipWaitText(change.outcome, 40);
      await appendAndBroadcast(sessionId, SESSION_WAIT_ENDED_EVENT, {
        id: change.id,
        ...(outcome ? { outcome } : {}),
        ...by,
      }, { ignorable: true });
      await applyProjection(sessionId, (latest) => withWaits(latest, foldSessionWaits(latest.waits, change)));
      return;
    }
    const id = clipWaitText(change.wait.id, 200);
    const kind = clipWaitText(change.wait.kind, 40);
    if (!id || !kind) return;
    const label = clipWaitText(change.wait.label, 200);
    const sourceSessionId = clipWaitText(change.wait.sourceSessionId, 200);
    const sourceProjectId = clipWaitText(change.wait.sourceProjectId, 200);
    const wait: SessionWait = {
      id,
      kind,
      since: Number.isFinite(change.wait.since) ? change.wait.since : Date.now(),
      ...(label ? { label } : {}),
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(sourceProjectId ? { sourceProjectId } : {}),
      ...(Number.isFinite(change.wait.deadline) ? { deadline: change.wait.deadline } : {}),
    };
    await appendAndBroadcast(sessionId, SESSION_WAIT_ARMED_EVENT, { ...wait }, { ignorable: true });
    await applyProjection(sessionId, (latest) => withWaits(latest, foldSessionWaits(latest.waits, { op: "armed", wait })));
  };

  // Projection patches operate on the latest committed row (one store
  // transaction when the store supports it) and broadcast the exact committed
  // projection — a callback can no longer read, await, and then overwrite
  // fields a later callback already changed.
  const overlayProjection = (proj: SessionProjection): SessionProjection => {
    const live = runtimeFeatureState.get(proj.id);
    const suggestion = promptSuggestions.get(proj.id);
    // Nearly every chat of a list is at rest. Leaving fields out of a copy is
    // the slow part, so a row with nothing to add or drop is returned as is.
    if (!live && !suggestion && proj.contextWindow === undefined
      && proj.nativeCommandsRevision === undefined && proj.promptSuggestion === undefined) return proj;
    const { contextWindow: _durableCw, nativeCommandsRevision: _durableNcr, promptSuggestion: _durablePs, ...stored } = proj;
    const base: SessionProjection = suggestion ? { ...stored, promptSuggestion: suggestion } : stored;
    if (!live) return base;
    if (proj.resolvedHarnessId && live.harnessId !== proj.resolvedHarnessId) return base;
    if (proj.runtimeBinding && live.generation !== proj.runtimeBinding.generation) return base;
    return {
      ...base,
      ...(live.contextWindow ? { contextWindow: live.contextWindow } : {}),
      nativeCommandsRevision: live.nativeCommandsRevision,
    };
  };

  const hydrateProjection = async (proj: SessionProjection): Promise<SessionProjection> => {
    // Older projections may lack either stored flag; derive both from one level.
    const flags = proj.autoAccept !== undefined && proj.autoAcceptAll !== undefined
      ? { autoAccept: proj.autoAccept, autoAcceptAll: proj.autoAcceptAll }
      : autoAcceptFlags(await effectiveAutoAcceptLevel(proj.id));
    if (!deps.org) return overlayProjection({ ...proj, ...flags });
    const counts = await deps.org.attentionFor([proj.id]).catch(() => undefined);
    const c = counts?.[proj.id];
    const withAttention: SessionProjection = c
      ? {
          ...proj,
          ...flags,
          attention: {
            questions: c.questions,
            // Auto-Approve answers routine requests before they count. One
            // still open (held as high risk, undeliverable, or a composer-shell
            // confirmation) needs a person, so it is never hidden.
            permissions: c.permissions,
            unread: c.unread,
            ...(proj.attention?.goalStatus ? { goalStatus: proj.attention.goalStatus } : {}),
          },
        }
      : { ...proj, ...flags };
    return overlayProjection(withAttention);
  };

  const publishProjection = (proj: SessionProjection): void => {
    void hydrateProjection(proj).then((hydrated) => {
      broadcast.projection(hydrated);
    }).catch((error) => {
      console.error("[polyth] projection broadcast hydration failed", error);
      broadcast.projection(overlayProjection(proj));
    });
  };

  /** The agent of this chat read someone's personal notes. Durable, and marked
   *  on the chat whose sharing this one follows too: what a subagent read
   *  reaches its parent, and a fork of either keeps the mark. */
  const markPersonalContext = async (sessionId: string): Promise<void> => {
    for (const id of new Set([sessionId, sharingRootId(sessionId)])) {
      const current = await store.projection(id);
      if (!current || current.personalContext) continue;
      await applyProjection(id, (latest) => latest.personalContext ? latest : { ...latest, personalContext: true });
    }
  };

  const applyProjection = async (
    sessionId: string,
    patch: (current: SessionProjection) => SessionProjection,
    options: { unarchive?: boolean } = {},
  ): Promise<SessionProjection | undefined> => {
    // Archive is a user lifecycle decision, not a runtime state: a later
    // reconciliation, turn stop or wiring update reports the runtime as idle,
    // but must not bring an archived session back. Only restore unarchives.
    const guarded = (current: SessionProjection): SessionProjection => {
      const next = patch(current);
      return current.status === "archived" && next.status !== "archived" && !options.unarchive
        ? { ...next, status: "archived" }
        : next;
    };
    let next: SessionProjection | undefined;
    if (store.patchProjection) {
      next = await store.patchProjection(sessionId, guarded);
    } else {
      const current = await store.projection(sessionId);
      if (!current) return undefined;
      next = guarded(current);
      await store.upsertProjection(next);
    }
    if (next) publishProjection(next);
    return next;
  };

  const updateProjection = async (sessionId: string, patch: Partial<SessionProjection>) => {
    await applyProjection(sessionId, (current) => ({ ...current, ...patch, updatedAt: Date.now() }));
  };
  // Runtime wiring and reconciliation maintain the projection; they are not
  // session activity and must not change the sidebar's recent order.
  const updateProjectionQuietly = async (sessionId: string, patch: Partial<SessionProjection>) => {
    await applyProjection(sessionId, (current) => ({ ...current, ...patch }));
  };

  // A delegated (subagent) child session never streams its own turn
  // lifecycle: OpenCode runs it inside the parent's turn and garbage-collects
  // its ephemeral backend session soon after. Without an explicit retirement
  // the child stays pinned at working/reconciling/unknown forever and the UI
  // can never open it as a finished transcript. Only assistant/tool output or
  // an unresolved permission/question proves that the child did useful work;
  // lifecycle-only records are not enough to keep a false child alive.
  const delegatedTaskFinished = async (projection: SessionProjection): Promise<boolean> => {
    if (!projection.parentId) return false;
    const parentEvents = await store.events(projection.parentId);
    let sawSnapshot = false;
    for (const event of [...parentEvents].reverse()) {
      if (event.type !== "subagent/snapshot") continue;
      sawSnapshot = true;
      const agents = (event.data as { agents?: unknown }).agents;
      if (!Array.isArray(agents)) return false;
      const agent = agents.find((candidate) => (
        candidate
        && typeof candidate === "object"
        && typeof (candidate as { sessionId?: unknown }).sessionId === "string"
        && ((candidate as { sessionId: string }).sessionId === projection.id
          || (projection.backendSessionId !== undefined
            && (candidate as { sessionId: string }).sessionId === projection.backendSessionId))
      )) as { status?: unknown } | undefined;
      if (!agent) return false;
      return agent.status === "done" || agent.status === "failed";
    }
    if (sawSnapshot) return false;
    const parent = await store.projection(projection.parentId);
    return parent?.status === "failed"
      || parent?.status === "finished"
      || parent?.status === "archived";
  };


  // The canonical delete removes the projection and leaves a tombstone when
  // upstream deletion cannot be proven. Publish a zombie-shaped projection
  // only after that succeeds so already-open clients drop the row immediately;
  // it is never persisted as a replacement session.
  const publishDelegatedChildRemoved = (projection: SessionProjection): void => {
    const removed: SessionProjection = { ...projection, status: "failed", updatedAt: Date.now() };
    delete removed.lastTurnAt;
    delete removed.historyImport;
    broadcast.projection(removed);
  };



  // Kept failed children stay settlement candidates on every job tick; skip
  // re-reading an unchanged transcript once its failure evidence was found.
  const keptFailedDelegatedChildren = new Map<string, number>();

  const discardEmptyDelegatedChild = async (
    childSessionId: string,
    outcome?: "done" | "failed",
  ): Promise<boolean> => {
    const projection = await store.projection(childSessionId);
    if (!projection?.parentId || projection.status === "archived") return false;
    // A pinned chat is one someone asked to come back to. Automatic settlement
    // never takes it, whether the pin is the shared pre-v21 one or any
    // person's own.
    if (projection.pinned || store.pinnedSessionIds?.([childSessionId]).has(childSessionId)) return false;
    if (keptFailedDelegatedChildren.get(childSessionId) === projection.updatedAt) return false;
    // The user's "Delete failed startup sessions" choice is authoritative for
    // every automatic removal, including a never-prompted child.
    if (deps.failedStartupCleanupAllowed && !(await deps.failedStartupCleanupAllowed(projection))) return false;
    const events = await store.events(childSessionId);
    if (delegatedChildHasWork(events)) return false;
    if (delegatedChildRecordedFailure(events)) {
      keptFailedDelegatedChildren.set(childSessionId, projection.updatedAt);
      return false;
    }
    if (
      outcome === undefined
      && projection.status !== "failed"
      && !(await delegatedTaskFinished(projection))
    ) return false;
    if (!service.delete) return false;
    try {
      await service.delete(childSessionId);
      publishDelegatedChildRemoved(projection);
      return true;
    } catch (error) {
      console.warn(`[polyth] empty delegated child cleanup failed for ${childSessionId}`, error);
      return false;
    }
  };

  const settleDelegatedChild = async (
    childSessionId: string,
    outcome?: "done" | "failed",
  ): Promise<boolean> => {
    if (await discardEmptyDelegatedChild(childSessionId, outcome)) return true;
    const projection = await store.projection(childSessionId);
    if (!projection?.parentId) return false;
    if (
      projection.status !== "working"
      && projection.status !== "reconciling"
      && projection.status !== "unknown"
    ) return false;
    const events = await store.events(childSessionId);
    if (openTurnFromEvents(events)) return false;
    if (outcome === undefined) {
      const lastTurnEvent = [...events].reverse().find((event) =>
        event.type === "user/message" || event.type === "assistant/message");
      if (lastTurnEvent?.type === "user/message") return false;
    }
    // The guards above already proved the status is non-terminal, so this
    // always moves the child forward to a terminal state.
    await updateProjectionQuietly(childSessionId, {
      status: outcome === "failed" ? "failed" : "idle",
    });
    return false;
  };

  const applyRuntimeProjection = async (
    sessionId: string,
    runtimeEventSeq: number | undefined,
    patch: (current: SessionProjection) => SessionProjection,
  ): Promise<boolean> => {
    let applied = false;
    await applyProjection(sessionId, (current) => {
      if (
        runtimeEventSeq !== undefined
        && (current.runtimeObservationSeq ?? 0) >= runtimeEventSeq
      ) {
        return current;
      }
      applied = true;
      const next = patch(current);
      return runtimeEventSeq === undefined
        ? next
        : { ...next, runtimeObservationSeq: runtimeEventSeq };
    });
    return applied;
  };

  const newRuntimeBinding = async (
    runtime: AgentRuntime,
    backendSessionId: string,
    cwd: string,
    historyBaseline: PersistedRuntimeBinding["historyBaseline"],
    epoch = 0,
  ): Promise<PersistedRuntimeBinding> => {
    const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
    if (!endpoint) {
      return {
        backendSessionId,
        authorityId: `legacy:unmanaged:${cwd}`,
        generation: 0,
        epoch,
        continuity: "generation-only",
        protocol: "legacy",
        location: { directory: cwd },
        ...(historyBaseline ? { historyBaseline } : {}),
      };
    }
    rememberEndpoint(runtime, endpoint);
    return {
      backendSessionId,
      authorityId: endpoint.authorityId,
      generation: endpoint.generation,
      epoch,
      continuity: endpoint.continuity,
      protocol: await (runtime as ReliabilityRuntime).protocol?.() ?? "legacy",
      location: endpoint.location,
      ...(historyBaseline ? { historyBaseline } : {}),
    };
  };

  const runtimeBinding = async (
    rt: AgentRuntime,
    proj: SessionProjection,
    cwd: string,
  ): Promise<RuntimeSessionBinding | undefined> => {
    if (!proj.backendSessionId) return undefined;
    const endpoint = await (rt as ReliabilityRuntime).endpoint?.();
    if (endpoint) {
      rememberEndpoint(rt, endpoint);
      const protocol = await (rt as ReliabilityRuntime).protocol?.()
        ?? proj.runtimeBinding?.protocol
        ?? "legacy";
      const persisted = proj.runtimeBinding;
      if (!persisted) {
        throw Object.assign(
          new Error("persisted backend binding has no durable runtime identity"),
          { code: "binding-mismatch" },
        );
      }
      if (
        !canRebindPersistedSession(persisted, {
          backendSessionId: proj.backendSessionId,
          endpoint,
          protocol,
        })
      ) {
        throw Object.assign(
          new Error("persisted backend binding does not match a verified runtime"),
          { code: "binding-mismatch" },
        );
      }
      const currentBinding = {
        backendSessionId: proj.backendSessionId,
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
        continuity: endpoint.continuity,
        protocol,
        location: endpoint.location,
        ...(persisted.epoch !== undefined ? { epoch: persisted.epoch } : {}),
        ...(persisted.historyBaseline
          ? { historyBaseline: persisted.historyBaseline }
          : {}),
      };
      if (
        persisted.generation !== currentBinding.generation
        || persisted.continuity !== currentBinding.continuity
        || persisted.protocol !== currentBinding.protocol
      ) {
        await applyProjection(proj.id, (current) => ({
          ...current,
          runtimeBinding: currentBinding,
        }));
      }
      return {
        canonicalSessionId: proj.id,
        backendSessionId: proj.backendSessionId,
        authorityId: endpoint.authorityId,
        generation: endpoint.generation,
        continuity: endpoint.continuity,
        location: endpoint.location,
      };
    }
    const compatibilityBinding = proj.runtimeBinding ?? {
      backendSessionId: proj.backendSessionId,
      authorityId: `legacy:${proj.projectId}:${cwd}`,
      generation: 0,
      continuity: "generation-only" as const,
      protocol: "legacy" as const,
      location: { directory: cwd },
    };
    if (!proj.runtimeBinding) {
      await applyProjection(proj.id, (current) => ({
        ...current,
        runtimeBinding: compatibilityBinding,
      }));
    }
    return {
      canonicalSessionId: proj.id,
      backendSessionId: proj.backendSessionId,
      authorityId: compatibilityBinding.authorityId,
      generation: compatibilityBinding.generation,
      continuity: compatibilityBinding.continuity,
      location: compatibilityBinding.location,
    };
  };


  const settleProvenOperationNonapplications = async (
    sessionId: string,
    snapshot: RuntimeSnapshot,
    facts: LogFacts,
  ): Promise<void> => {
    for (const evidence of snapshot.nonAppliedOperations ?? []) {
      if (evidence.backendSessionId && evidence.backendSessionId !== snapshot.backendSessionId) {
        continue;
      }
      const operation = await durable.operation(evidence.operationId);
      if (
        !operation
        || operation.sessionId !== sessionId
        || operation.state !== "unknown"
        || operation.mutationKind !== evidence.mutationKind
      ) {
        continue;
      }
      const settlement = {
        kind: "not-applied" as const,
        code: "protocol-nonapplication-proof",
        message: "the runtime supplied protocol-proven evidence that the operation was not applied",
      };
      const reservation = await durable.queueReservation(operation.operationId);
      if (reservation) {
        await broadcastTail(sessionId, () =>
          deps.queue!.releaseQueueReservation(operation.operationId, settlement));
        continue;
      }

      const response:
        | { kind: "permission" | "question" | "secret"; requestIds: Iterable<string> }
        | undefined =
        operation.mutationKind === "permission-reply"
          ? { kind: "permission", requestIds: facts.openPermissions.keys() }
          : operation.mutationKind === "question-reply"
              || operation.mutationKind === "question-reject"
            ? { kind: "question", requestIds: facts.openQuestions.keys() }
            : operation.mutationKind === "secret-reply"
              ? { kind: "secret", requestIds: facts.openSecrets.keys() }
              : undefined;
      let settledResponse = false;
      if (response) {
        for (const requestId of response.requestIds) {
          if (evidence.requestId && evidence.requestId !== requestId) continue;
          const intent = await durable.responseIntent(
            sessionId,
            response.kind,
            requestId,
          );
          if (intent?.operationId !== operation.operationId) continue;
          await broadcastTail(sessionId, () => durable.settleResponseIntent(
            operation.operationId,
            settlement,
          ));
          settledResponse = true;
          break;
        }
        if (!settledResponse) continue;
      }
      if (!response) {
        await broadcastTail(sessionId, () =>
          durable.settleOperation(operation.operationId, settlement));
      }
    }
  };

  const settleAcceptedOperations = async (
    sessionId: string,
    snapshot: RuntimeSnapshot,
    facts: LogFacts,
  ): Promise<void> => {
    for (const evidence of snapshot.acceptedOperations ?? []) {
      if (evidence.backendSessionId && evidence.backendSessionId !== snapshot.backendSessionId) {
        continue;
      }
      const operation = await durable.operation(evidence.operationId);
      if (
        !operation
        || operation.sessionId !== sessionId
        || operation.state !== "unknown"
        || operation.mutationKind !== evidence.mutationKind
      ) {
        continue;
      }

      const reservation = await durable.queueReservation(operation.operationId);
      if (reservation) {
        await broadcastTail(sessionId, () =>
          deps.queue!.confirmQueueReservation(operation.operationId, evidence.receipt));
        continue;
      }

      let settledResponse = false;
      const responseCandidates: Array<{
        kind: "permission" | "question" | "secret";
        requestIds: Iterable<string>;
      }> = [
        { kind: "permission", requestIds: facts.openPermissions.keys() },
        { kind: "question", requestIds: facts.openQuestions.keys() },
        { kind: "secret", requestIds: facts.openSecrets.keys() },
      ];
      for (const candidate of responseCandidates) {
        for (const requestId of candidate.requestIds) {
          const intent = await durable.responseIntent(sessionId, candidate.kind, requestId);
          if (intent?.operationId !== operation.operationId) continue;
          const completionEvent: CanonicalEventInput = candidate.kind === "permission"
            ? {
                type: "permission/resolved",
                data: {
                  requestId,
                  reply: String(intent.payload.reply ?? "once"),
                  ...(intent.payload.auto === true ? { auto: true } : {}),
                },
                ignorable: true,
              }
            : candidate.kind === "question"
              ? {
                  type: "question/answered",
                  data: {
                    requestId,
                    answers: (intent.payload.answers ?? {}) as JsonObject,
                  },
                  ignorable: true,
                }
              : {
                  type: "secret/resolved",
                  data: {
                    requestId,
                    action: String(intent.payload.action ?? "dismiss"),
                    ...(typeof intent.payload.handle === "string"
                      ? { handle: intent.payload.handle }
                      : {}),
                  },
                  ignorable: true,
                };
          await broadcastTail(sessionId, () => durable.settleResponseIntent(
            operation.operationId,
            {
              kind: "confirmed",
              ...(evidence.receipt ? { receipt: evidence.receipt } : {}),
              completionEvent,
            },
          ));
          settledResponse = true;
          break;
        }
        if (settledResponse) break;
      }
      if (settledResponse) continue;

      await broadcastTail(sessionId, () => durable.settleOperation(
        operation.operationId,
        {
          kind: "confirmed",
          ...(evidence.receipt ? { receipt: evidence.receipt } : {}),
        },
      ));
    }
  };


  const causalTerminalStateIsAuthoritative = async (
    sessionId: string,
    snapshot: RuntimeSnapshot,
    operationId: string,
  ): Promise<boolean> => {
    const operation = await durable.operation(operationId);
    if (
      !operation
      || operation.state !== "confirmed"
      || operation.receipt !== snapshot.backendSessionId
    ) {
      return false;
    }
    let related = operation.sessionId === sessionId
      && (
        operation.mutationKind === "session-create"
        || operation.mutationKind === "session-reset"
        || operation.mutationKind === "session-revert"
      );
    if (!related && operation.mutationKind === "session-fork" && operation.ownerEventSeq) {
      const owner = await eventAt(operation.sessionId, operation.ownerEventSeq);
      related = owner?.type === "session/fork-intended"
        && (owner.data as { childSessionId?: unknown }).childSessionId === sessionId;
    }
    if (!related) return false;

    // The receipt proves only the state immediately created by this operation.
    // Fork ordinals belong to the source session and are not comparable with
    // child ordinals, so any child mutation invalidates a fork receipt.
    const targetOperations = await durable.operations(sessionId);
    return operation.sessionId === sessionId
      ? !targetOperations.some((candidate) => candidate.ordinal > operation.ordinal)
      : targetOperations.length === 0;
  };

  const authoritativeSnapshotState = async (
    sessionId: string,
    snapshot: RuntimeSnapshot,
    binding: RuntimeSessionBinding,
    projection: SessionProjection | undefined,
  ): Promise<RuntimeSnapshot["state"]> => {
    const state = snapshot.state;
    if (state.value === "running") return state;
    if (
      state.value === "unknown"
      && projection?.runtimeBinding?.historyBaseline === "empty"
    ) {
      const operations = await durable.operations(sessionId);
      const create = operations.find((operation) =>
        (
          operation.mutationKind === "session-create"
          || operation.mutationKind === "session-reset"
          || operation.mutationKind === "session-revert"
        )
        && operation.state === "confirmed"
        && operation.receipt === snapshot.backendSessionId);
      if (
        create
        && !operations.some((candidate) => candidate.ordinal > create.ordinal)
      ) {
        return { value: "idle", causalOperationId: create.operationId };
      }
    }
    if (state.value === "unknown") return state;
    const prior = await durable.observationCheckpoint({
      authorityId: binding.authorityId,
      location: binding.location,
      backendSessionId: binding.backendSessionId!,
      artifactKind: "status",
      entityId: binding.backendSessionId!,
    });
    if (state.value === "idle" && state.causalOperationId) {
      const sameDurableCause = !prior
        || (
          prior.value.state === "idle"
          && prior.value.causalOperationId === state.causalOperationId
        );
      if (
        sameDurableCause
        && await causalTerminalStateIsAuthoritative(
          sessionId,
          snapshot,
          state.causalOperationId,
        )
      ) {
        return state;
      }
      return { value: "unknown" };
    }

    const next = state.comparison;
    if (!next) return { value: "unknown" };
    if (!prior) return state;
    const previous = stateComparison(prior.value);
    if (!previous) {
      // A checkpoint without a comparison carries no ordering evidence — for
      // example a bare `running` observation from an adapter that cannot
      // version the active-session map. It cannot outrank the freshly observed,
      // versioned state, and rejecting here wedges the session in `unknown`
      // forever so queued work never dispatches. Accept the new state; the
      // checkpoint is rewritten below with its comparison, fencing later reads.
      return state;
    }
    if (previous.domain !== next.domain || next.order < previous.order) {
      return { value: "unknown" };
    }
    if (
      next.order === previous.order
      && prior.value.state !== state.value
    ) {
      return { value: "unknown" };
    }
    return state;
  };

  const markOwnedEpochPending = async (
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    error: unknown,
    reconciliationOrdinal?: number,
  ): Promise<boolean> => {
    if (
      (error as { code?: unknown }).code !== "binding-mismatch"
      || !projection.runtimeBinding
    ) {
      return false;
    }
    const endpoint = await (runtime as ReliabilityRuntime).endpoint?.().catch(() => undefined);
    if (!endpoint) return false;
    const reason = "persisted runtime authority requires an epoch transition";
    const ordinal = reconciliationOrdinal
      ?? (await broadcastTail(
        sessionId,
        () => durable.startReconciliation(sessionId),
      )).ordinal;
    const current = await durable.reconciliation(sessionId);
    if (current?.ordinal === ordinal) {
      await broadcastTail(sessionId, () => durable.settleReconciliation(
        sessionId,
        ordinal,
        "blocked",
        reason,
      ));
    }
    await updateProjectionQuietly(sessionId, {
      status: "epoch-pending",
      runtimeControl: endpoint.control.kind === "owned" ? "owned" : "borrowed",
    });
    if (
      endpoint.control.kind === "owned"
      && (runtime.resetSessionOperation || runtime.resetSession)
    ) {
      recoverableOwnedEpochs.add(sessionId);
      // Recovery acquires the session lock itself. Callers such as
      // reconcileSession and ensureWired often already hold it.
      queueMicrotask(() => {
        void recoverOwnedEpochIfWorkPending(sessionId);
      });
    }
    return true;
  };

  /** A replacement epoch starts a fresh native process. Only a cut turn or a
   *  queued message needs one before the user returns; every other session
   *  recovers on use (activate/send). Eager recovery of dormant sessions turns
   *  one runtime restart into a process per session (2026-10-06: ~100 Claude
   *  processes, ~20 GB RSS, host OOM). */
  const ownedEpochHasPendingWork = async (sessionId: string): Promise<boolean> => {
    const projection = await store.projection(sessionId);
    if (!projection || projection.status !== "epoch-pending") return false;
    const events = await store.events(sessionId);
    if (openTurnFromEvents(events) || activeToolsFromEvents(events).size > 0) return true;
    const queued = deps.queue ? await deps.queue.queueList(sessionId) : [];
    return queued.some((item) => !item.heldForReview);
  };
  /** Boot check for a turn left open in the log by the previous process.
   *  Only uncertain statuses are read, by the store's indexed lookup. */
  const turnCutByRestart = async (projection: SessionProjection): Promise<boolean> => {
    if (
      projection.status !== "unknown"
      && projection.status !== "working"
      && projection.status !== "reconciling"
      && projection.status !== "epoch-pending"
    ) return false;
    if (store.lastTurnEventType) return (await store.lastTurnEventType(projection.id)) === "started";
    return Boolean(openTurnFromEvents(await store.events(projection.id)));
  };
  const recoverOwnedEpochIfWorkPending = async (sessionId: string): Promise<void> => {
    try {
      if (!await ownedEpochHasPendingWork(sessionId)) return;
    } catch (error) {
      console.error(`[polyth] runtime epoch recovery check failed for ${sessionId}`, error);
      return;
    }
    await recoverOwnedEpochIfPending(sessionId);
  };

  const reconcileFlights = new Map<string, Promise<void>>();
  const reconcileSession = (
    sessionId: string,
    proj: SessionProjection,
    rt: AgentRuntime,
    reason: string,
    ignoredOperationId?: string,
  ): Promise<void> => {
    const existing = reconcileFlights.get(sessionId);
    if (existing) return existing;
    const run = (async () => {
      const started = await broadcastTail(sessionId, () => durable.startReconciliation(sessionId));
      await updateProjectionQuietly(sessionId, { status: "reconciling" });
      try {
        const project = await projects.get(proj.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const cwd = await executionCwd(proj, project);
        const binding = await runtimeBinding(rt, proj, cwd);
        const reconcile = (rt as ReliabilityRuntime).reconcile;
        if (!binding || !binding.backendSessionId || !reconcile) {
          await broadcastTail(sessionId, () => durable.settleReconciliation(
            sessionId,
            started.ordinal,
            "unknown",
            !binding ? "backend session binding is unavailable" : "runtime reconciliation is unavailable",
          ));
          await updateProjectionQuietly(sessionId, { status: "unknown" });
          return;
        }
        const cursor = await durable.observationCursor({
          authorityId: binding.authorityId,
          location: binding.location,
          backendSessionId: binding.backendSessionId,
          channel: "runtime",
        });
        // Pull reconstruction derives canonical facts from final upstream
        // state. Without the durable checkpoints it cannot tell which of those
        // facts Polyth already recorded live, and re-derives the whole history.
        const checkpoints = await durable.observationCheckpoints({
          authorityId: binding.authorityId,
          location: binding.location,
          backendSessionId: binding.backendSessionId,
        });
        const snapshot = await reconcile.call(
          rt,
          { ...binding, reconciliationOrdinal: started.ordinal, checkpoints },
          cursor,
        );
        const current = await durable.reconciliation(sessionId);
        if (current?.ordinal !== started.ordinal) return;
        if (
          snapshot.authorityId !== binding.authorityId
          || snapshot.generation !== binding.generation
          || snapshot.backendSessionId !== binding.backendSessionId
          || snapshot.location.directory !== binding.location.directory
          || (snapshot.location.workspace ?? "") !== (binding.location.workspace ?? "")
          || snapshot.reconciliationOrdinal !== started.ordinal
        ) {
          throw Object.assign(new Error("runtime reconciliation returned stale or mismatched evidence"), {
            code: "stale-evidence",
          });
        }
        const currentProjection = await store.projection(sessionId);
        let authoritativeState = await authoritativeSnapshotState(
          sessionId,
          snapshot,
          binding,
          currentProjection,
        );

        const historyBaseline = currentProjection?.runtimeBinding?.historyBaseline;
        const observations: Parameters<RuntimeDurability["ingestSnapshot"]>[0]["observations"] = [];
        for (const observed of snapshot.events) {
          const normalized = observed.events.map(canonicalRuntimeEvent);
          observations.push({
            sessionId,
            identity: {
              authorityId: binding.authorityId,
              generation: binding.generation,
              location: binding.location,
              backendSessionId: binding.backendSessionId,
              // The source observation owns its artifact kind. Deriving it from
              // a member event splits one entity across two durable identities
              // (a completed part observed as `part` live and `message` here).
              artifactKind: observed.artifactKind ?? normalized[0]?.artifactKind ?? "message",
              entityId: observed.entityKey,
              revision: observed.revision,
            },
            reconciliationOrdinal: started.ordinal,
            // A verified fork already copied this exact backend history into
            // the child log. Claim entity mappings without appending it again.
            events: historyBaseline === "copied"
              ? []
              : normalized.flatMap((member) => member.events),
            ...(observed.checkpoint
              ? {
                  checkpoint: {
                    ...(observed.stateRank !== undefined ? { stateRank: observed.stateRank } : {}),
                    value: observed.checkpoint,
                  },
                }
              : {}),
          });
        }
        for (const permission of snapshot.permissions) {
          observations.push({
            sessionId,
            identity: {
              authorityId: binding.authorityId,
              generation: binding.generation,
              location: binding.location,
              backendSessionId: binding.backendSessionId,
              artifactKind: "permission",
              entityId: permission.requestId,
              revision: permission.revision ?? "pending",
            },
            reconciliationOrdinal: started.ordinal,
            events: [{
              type: "permission/requested",
              data: {
                requestId: permission.requestId,
                permission: permission.permission,
                patterns: permission.patterns,
                preview: buildPermissionPreview(permission) as unknown as JsonObject,
                allowedScopes: [...PERMISSION_ALLOWED_SCOPES],
              },
              ignorable: true,
            }],
          });
        }
        for (const question of snapshot.questions) {
          observations.push({
            sessionId,
            identity: {
              authorityId: binding.authorityId,
              generation: binding.generation,
              location: binding.location,
              backendSessionId: binding.backendSessionId,
              artifactKind: "question",
              entityId: question.requestId,
              revision: question.revision ?? "pending",
            },
            reconciliationOrdinal: started.ordinal,
            events: [{
              type: "question/asked",
              data: { requestId: question.requestId, questions: question.questions },
              ignorable: true,
            }],
          });
        }
        observations.push({
          sessionId,
          identity: {
            authorityId: binding.authorityId,
            generation: binding.generation,
            location: binding.location,
            backendSessionId: binding.backendSessionId,
            artifactKind: "status",
            entityId: binding.backendSessionId,
            revision: authoritativeState.comparison
              ? `${authoritativeState.comparison.domain}:${authoritativeState.comparison.order}`
              : authoritativeState.causalOperationId
                ? `causal:${authoritativeState.causalOperationId}`
                : authoritativeState.watermark ?? `unversioned:${authoritativeState.value}`,
          },
          reconciliationOrdinal: started.ordinal,
          events: [{
            type: "runtime/status-observed",
            data: {
              state: authoritativeState.value,
              ...(authoritativeState.watermark ? { watermark: authoritativeState.watermark } : {}),
              ...(authoritativeState.comparison
                ? { comparison: authoritativeState.comparison as unknown as JsonObject }
                : {}),
              ...(authoritativeState.causalOperationId
                ? { causalOperationId: authoritativeState.causalOperationId }
                : {}),
              authorityId: binding.authorityId,
              generation: binding.generation,
              reason,
            },
            ignorable: true,
          }],
          ...(authoritativeState.value !== "unknown"
            ? {
                checkpoint: {
                  value: {
                    state: authoritativeState.value,
                    ...(authoritativeState.watermark
                      ? { watermark: authoritativeState.watermark }
                      : {}),
                    ...(authoritativeState.comparison
                      ? { comparison: authoritativeState.comparison as unknown as JsonObject }
                      : {}),
                    ...(authoritativeState.causalOperationId
                      ? { causalOperationId: authoritativeState.causalOperationId }
                      : {}),
                  },
                },
              }
            : {}),
        });
        if (snapshot.cursorAfter) {
          const finalObservation = observations.at(-1)!;
          finalObservation.cursor = {
            key: {
              authorityId: binding.authorityId,
              location: binding.location,
              backendSessionId: binding.backendSessionId,
              channel: "runtime",
            },
            after: snapshot.cursorAfter,
          };
        }
        const snapshotIngestion = await durable.ingestSnapshot({
          sessionId,
          observations,
        });
        const deferredPermissionEvents: SessionEvent[] = [];
        for (const result of snapshotIngestion.observations) {
          if (result.kind !== "applied") continue;
          for (const event of result.events) {
            if (event.type === "permission/requested") deferredPermissionEvents.push(event);
            else broadcast.event(event);
          }
        }
        if (
          authoritativeState.value === "idle"
          || authoritativeState.value === "failed"
          || authoritativeState.value === "interrupted"
        ) {
          await terminalizeReconciledTurn(sessionId, authoritativeState.value);
          // The snapshot may have ingested the native stop itself; the live
          // handler never saw it, so release the turn it still holds.
          await releaseRecordedStoppedTurn(sessionId, { duringReconciliation: true });
        }
        if (historyBaseline) {
          // A delegated child is reconciled the instant its parent spawns it —
          // before the backend subagent session has produced any messages.
          // Emitting session/history-imported then would permanently disable
          // the lazy re-import in events() and strand the child with an empty
          // transcript. For a child on the "import" baseline, defer the
          // finalize until real history has actually landed; every other case
          // (fork "copied", non-child adoption) finalizes exactly as before.
          const importFinalized = historyBaseline !== "import"
            || !currentProjection?.parentId
            || (store.hasEventOfType
              ? (await store.hasEventOfType(sessionId, "user/message"))
                || (await store.hasEventOfType(sessionId, "assistant/message"))
              : (await store.events(sessionId)).some((event) =>
                  event.type === "user/message" || event.type === "assistant/message"));
          if (importFinalized) {
            await applyProjection(sessionId, (current) => {
              if (!current.runtimeBinding) return current;
              const runtimeBinding = { ...current.runtimeBinding };
              delete runtimeBinding.historyBaseline;
              return { ...current, runtimeBinding };
            });
            if (historyBaseline === "import") {
              await appendAndBroadcast(
                sessionId,
                "session/history-imported",
                {},
                { ignorable: true },
              );
            }
          }
        }

        let facts = await logFacts(sessionId);
        await settleAcceptedOperations(sessionId, snapshot, facts);
        facts = await logFacts(sessionId);
        await settleProvenOperationNonapplications(sessionId, snapshot, facts);
        facts = await logFacts(sessionId);
        // Pull/reconnect observations use the exact same resolver as live
        // events. First consume native evidence for any uncertain prior
        // response above; only then may a still-open request be answered.
        await reconcilePendingPermissionsUnderPolicy(sessionId);
        facts = await logFacts(sessionId);
        for (const event of deferredPermissionEvents) {
          const requestId = (event.data as { requestId?: unknown }).requestId;
          if (typeof requestId !== "string" || !facts.openPermissions.has(requestId)) continue;
          broadcast.event(event);
          deps.notify?.attention(sessionId, "permission", requestId);
        }
        // Warm-restart recovery: the rebind above only succeeds against the
        // SAME verified owned backend session. When it is demonstrably alive
        // (definite running/idle evidence) or indeterminate after a restart
        // reattach (unknown), lift any turn stranded `unknown` by a Polyth
        // restart out of the admission barrier so the session is usable again
        // on that same backend — the operation stays `unknown`.
        if (authoritativeState.value === "running" || authoritativeState.value === "idle" || authoritativeState.value === "unknown") {
          const recovered = await broadcastTail(sessionId, () =>
            durable.recoverRestartInterruptedTurns({
              sessionId,
              authorityId: binding.authorityId,
              generation: binding.generation,
              reconciliationOrdinal: started.ordinal,
            }));
          if (recovered) facts = await logFacts(sessionId);
        }
        const recoveredRestartIds = await restartRecoveredOperationIds(sessionId);
        await syncToolWatchdogsForRequests(sessionId);
        // A durable turn/stopped already closed the turn locally. When the
        // backend is unreachable (`unknown`), that terminal record is
        // authoritative — marking the session `unknown` again would wedge the
        // Stop button on a dead turn. Admission already treats
        // `unknown && stoppedTurnRecorded` as safe.
        const stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
        const resetOrdinal = await latestConfirmedEpochResetOrdinal(sessionId);
        const operations = await durable.operations(sessionId);
        let resumableQueueOperationId: string | undefined;
        if (deps.queue && authoritativeState.value === "idle") {
          const head = (await deps.queue.queueList(sessionId))[0];
          if (head && !head.heldForReview) {
            for (const operation of operations) {
              if (operation.state !== "prepared" || operation.mutationKind !== "turn-submit") continue;
              const reservation = await durable.queueReservation(operation.operationId);
              if (reservation?.queueItem.id === head.id
                && reservation.queueItem.sessionId === sessionId
                && reservation.operation.sessionId === sessionId
                && reservation.operation.state === "prepared") {
                // No runtime call was claimed. Let the existing dispatcher
                // claim this exact FIFO reservation after reconciliation;
                // otherwise it blocks the gates before its own resume path.
                resumableQueueOperationId = operation.operationId;
                break;
              }
            }
          }
        }
        const unresolved = operations.find((operation) =>
          operation.operationId !== ignoredOperationId
          && operation.operationId !== resumableQueueOperationId
          && isRuntimeOperationBlocking(operation)
          && !(operation.state === "unknown" && resetOrdinal !== undefined && operation.ordinal < resetOrdinal)
          && !(operation.state === "unknown" && recoveredRestartIds.has(operation.operationId)));
        const nextStatus = unresolved
          ? "unknown"
          : authoritativeState.value === "running"
            ? (blockingRequestTotal(facts) > 0 ? "waiting" : "working")
            : authoritativeState.value === "idle"
              ? (blockingRequestTotal(facts) > 0 ? "waiting" : "idle")
              : authoritativeState.value === "unknown" && stoppedTurnRecorded
                ? (blockingRequestTotal(facts) > 0 ? "waiting" : "idle")
                : authoritativeState.value === "unknown"
                  ? "unknown"
                  : "failed";
        const barrierState = unresolved
          ? "blocked"
          : authoritativeState.value === "unknown"
            ? "unknown"
            : "ready";
        await broadcastTail(sessionId, () => durable.settleReconciliation(
          sessionId,
          started.ordinal,
          barrierState,
          unresolved
            ? `operation ${unresolved.operationId} remains ${unresolved.state}`
            : barrierState === "unknown"
              ? "runtime status evidence is insufficient"
              : undefined,
        ));
        await updateProjectionQuietly(sessionId, { status: nextStatus });
        if (barrierState === "unknown") scheduleReconcileRetry(sessionId, rt);
        else if (barrierState === "ready") clearReconcileRetry(sessionId);
        if (nextStatus === "idle") void dispatchQueue(sessionId);
        if (barrierState === "ready" && nextStatus === "idle") resumeDeferredToolTimeout(sessionId);
      } catch (error) {
        if (await markOwnedEpochPending(sessionId, proj, rt, error, started.ordinal)) {
          return;
        }
        const current = await durable.reconciliation(sessionId);
        if (current?.ordinal === started.ordinal) {
          await broadcastTail(sessionId, () => durable.settleReconciliation(
            sessionId,
            started.ordinal,
            "unknown",
            error instanceof Error ? error.message : "runtime reconciliation failed",
          ));
          await updateProjectionQuietly(sessionId, { status: "unknown" });
          scheduleReconcileRetry(sessionId, rt);
        }
      }
    })().finally(() => {
      reconcileFlights.delete(sessionId);
    });
    reconcileFlights.set(sessionId, run);
    return run;
  };
  const reconcileUnderLock = (
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    reason: string,
  ): Promise<void> =>
    withSessionLock(sessionId, () =>
      reconcileSession(sessionId, projection, runtime, reason));
  const scheduleReconciliation = (
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    reason: string,
  ): void => {
    const token = wireTokens.get(sessionId);
    queueMicrotask(() => {
      void withSessionLock(sessionId, async () => {
        if (wireTokens.get(sessionId) !== token) return;
        await reconcileSession(sessionId, projection, runtime, reason);
      }).catch((error) => {
        console.error(`[polyth] runtime reconciliation failed for ${sessionId}`, error);
      });
    });
  };
  // Missing status evidence is not proof of a dead runtime: a native leg that
  // answers only once an aborted tool has died, or a probe timing out under
  // load, clears up on its own. Re-probe on a bounded backoff so the barrier
  // releases (and the queue and a deferred watchdog nudge run) without a
  // person. Read-only; a ready settle or an unwire ends the episode.
  const scheduleReconcileRetry = (sessionId: string, rt: AgentRuntime): void => {
    if (serviceDisposed) return;
    const retry = reconcileRetries.get(sessionId) ?? { attempt: 0 };
    if (retry.timer) return;
    const delay = RECONCILE_RETRY_DELAYS_MS[retry.attempt];
    if (delay === undefined) return;
    retry.attempt += 1;
    retry.timer = setTimeout(() => {
      retry.timer = undefined;
      void (async () => {
        if (serviceDisposed || deps.isShuttingDown?.()) return;
        if (sessionRuntime.get(sessionId) !== rt || turnActive(sessionId)) return;
        if ((await durable.reconciliation(sessionId))?.state !== "unknown") return;
        const projection = await store.projection(sessionId);
        if (!projection || projection.harnessTransition || projection.status === "archived") return;
        scheduleReconciliation(sessionId, projection, rt, "status-evidence-retry");
      })().catch((error) => {
        console.error(`[polyth] reconciliation retry failed for ${sessionId}`, error);
      });
    }, delay);
    retry.timer.unref?.();
    reconcileRetries.set(sessionId, retry);
  };
  const resumeDeferredToolTimeout = (sessionId: string): void => {
    const deferred = deferredToolTimeoutContinues.get(sessionId);
    if (!deferred) return;
    deferredToolTimeoutContinues.delete(sessionId);
    void runToolTimeoutContinue(sessionId, deferred).catch((error) => {
      console.error(`[polyth] deferred tool-watchdog continuation failed for ${sessionId}`, error);
    });
  };
  runtimes.onRestart?.(async (runtime) => {
    const reconciliations: Promise<void>[] = [];
    for (const [sessionId, wired] of sessionRuntime) {
      if (wired !== runtime) continue;
      const wireGeneration = sessionWireGeneration.get(sessionId);
      const projection = await store.projection(sessionId);
      if (projection) {
        reconciliations.push((async () => {
          const reconciled = await withSessionLock(sessionId, async () => {
            if (sessionRuntime.get(sessionId) !== runtime
              || sessionWireGeneration.get(sessionId) !== wireGeneration) return;
            await reconcileSession(sessionId, projection, runtime, "runtime-generation-replaced");
            return true;
          });
          // Recovery acquires the session lock itself. Awaiting it inside
          // this critical section deadlocks every subsequent queued turn.
          if (reconciled) await recoverOwnedEpochIfWorkPending(sessionId);
        })());
      }
    }
    await settleAllOrThrow(reconciliations);
  });
  // The projection records the selected profile id or its
  // explicit clear; spread-merge cannot delete a key, so this owns removal.
  const setProjectionProfile = async (sessionId: string, id: string | undefined) => {
    await applyProjection(sessionId, (current) => {
      const next = { ...current, updatedAt: Date.now() };
      if (id) next.agentProfileId = id;
      else delete next.agentProfileId;
      return next;
    });
  };

  let stopApprovalDefaults: (() => void) | undefined;
  const {
    ownAutoAcceptSetting,
    chainAutoAcceptLevel,
    effectiveAutoAcceptLevel,
    inheritedAutoAcceptLevel,
    refreshAutoAcceptFlags,
    refreshAutoAcceptSubtree,
    effectiveListSettings,
    vaultRunPermission,
    vaultRunMetadata,
    vaultRunKeysLine,
    automaticPermissionResolution,
  } = createApprovalPolicy({
    deps,
    store,
    permissions,
    updateProjectionQuietly,
    // Defined further down in this closure; read at call time.
    reconcilePendingPermissions: (sessionId) => reconcilePendingPermissions(sessionId),
    permissionWorkspaceRoots,
  });

  const clearTitleFallbackTimer = (sessionId: string): void => {
    const timer = titleFallbackTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      titleFallbackTimers.delete(sessionId);
    }
  };

  const clearTitleRefreshTimer = (sessionId: string): void => {
    const timer = titleRefreshTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      titleRefreshTimers.delete(sessionId);
    }
  };

  const clearAutomaticTitleTracking = (sessionId: string): void => {
    autoTitlePrompt.delete(sessionId);
    autoTitleFilesOnly.delete(sessionId);
    autoTitleRequested.delete(sessionId);
    titlePolicies.delete(sessionId);
    titleFallbackClaimed.delete(sessionId);
    titleGenerationInFlight.delete(sessionId);
    clearTitleFallbackTimer(sessionId);
    clearTitleRefreshTimer(sessionId);
    titleRefreshInFlight.delete(sessionId);
  };

  const clearRuntimeFeatureState = (sessionId: string): void => {
    runtimeFeatureState.delete(sessionId);
    compactionAttempts.delete(sessionId);
    queuedTurnModels.delete(sessionId);
    clearAutomaticTitleTracking(sessionId);
  };

  const PROMPT_SUGGESTION_MAX = 2_000;
  const RUNTIME_WAKE_TEXT_MAX = 8_000;
  /** Background work the harness finished while the session sat idle is a
   *  reason to run a turn, but only Polyth admits one. Hand it to the ordinary
   *  send path — hidden, like a session-watch wake — with a client operation id
   *  derived from the wake, so a replayed observation cannot send it twice. Not
   *  awaited: the send waits on this same runtime's admission.
   *
   *  While a provider-limit wait is pending the wake is held instead: sending
   *  it would cancel the countdown and run straight into the same limit. It
   *  goes out once a turn ends without a new wait (in memory only). */
  const RUNTIME_WAKES_DEFERRED_MAX = 4;
  const RUNTIME_WAKE_SESSIONS_MAX = 256;
  const deferredRuntimeWakes = new Map<string, Array<{ wakeId: string; text: string }>>();
  const requestRuntimeWake = (sessionId: string, wakeId: string, text: string): void => {
    const clientOperationId = runtimeWakeOperationId(sessionId, wakeId);
    // A runtime asks for a wake only when it runs no turn of its own. Polyth
    // still holding one open means the two disagree: check the runtime as
    // soon as the log goes quiet instead of waiting for an event that the
    // runtime will no longer send.
    if (lastTurnId.has(sessionId)) scheduleQuietTurnCheck(sessionId);
    void Promise.resolve()
      .then(async () => {
        if ((await store.projection(sessionId))?.resume) {
          const held = (deferredRuntimeWakes.get(sessionId) ?? []).filter((wake) => wake.wakeId !== wakeId);
          held.push({ wakeId, text });
          deferredRuntimeWakes.delete(sessionId);
          deferredRuntimeWakes.set(sessionId, held.slice(-RUNTIME_WAKES_DEFERRED_MAX));
          while (deferredRuntimeWakes.size > RUNTIME_WAKE_SESSIONS_MAX) deferredRuntimeWakes.delete(deferredRuntimeWakes.keys().next().value!);
          return;
        }
        await service.send(sessionId, { text, delivery: "notice", hiddenUserMessage: true, clientOperationId });
      })
      .catch((error: unknown) => {
        console.warn(`[polyth] runtime wake for ${sessionId} was not admitted: ${error instanceof Error ? error.message : String(error)}`);
      });
  };
  const releaseDeferredRuntimeWakes = (sessionId: string): void => {
    const held = deferredRuntimeWakes.get(sessionId);
    if (!held) return;
    deferredRuntimeWakes.delete(sessionId);
    for (const wake of held) requestRuntimeWake(sessionId, wake.wakeId, wake.text);
  };
  /** The one hidden continuation of a turn that ended `completed` but not
   *  whole. Same family as the runtime wake: a hidden, idempotent send. */
  const INCOMPLETE_CONTINUE_PROMPT = "Your previous answer ended before it was complete. Continue from where you stopped without repeating what you already wrote.";
  const INCOMPLETE_WORK_TYPES = ["assistant/message", "tool/call", "tool/started", "tool/result", "tool/error"] as const;
  /** The stopped turn as the log stood when its stop was applied, through
   *  `throughSeq`, with no other event read. A stop whose seq is not the
   *  newest stop, or a newer prompt, is read from the log instead. */
  const turnWorkFromFacts = async (
    sessionId: string,
    stopped: SessionEvent,
    facts: StopTurnFacts,
  ): Promise<{ message: SessionEvent | undefined; work: () => Promise<{ hasText: boolean; hasTool: boolean }> } | undefined> => {
    if (!store.eventsOfTypes || facts.lastStopSeq !== stopped.seq) return undefined;
    const prompt = facts.lastUserMessage && facts.lastUserMessage.seq < stopped.seq ? facts.lastUserMessage : undefined;
    if (facts.lastUserMessage && !prompt) return undefined;
    // Walking back from the stop, the newer of the previous stop and the
    // newest prompt ends the turn.
    if (!prompt || facts.previousStopSeq > prompt.seq) return { message: undefined, work: async () => ({ hasText: false, hasTool: false }) };
    return {
      message: prompt,
      work: async () => {
        let hasText = false;
        let hasTool = false;
        // Either kind of work decides it: stop at the first.
        for (let after = prompt.seq; after < stopped.seq - 1 && !hasText && !hasTool;) {
          const page = await store.eventsOfTypes!(sessionId, INCOMPLETE_WORK_TYPES, after, stopped.seq - 1, 100);
          for (const event of page) {
            const found = answeredWork(event);
            if (found.text) hasText = true;
            else if (found.tool) hasTool = true;
          }
          if (page.length < 100) break;
          after = page.at(-1)!.seq;
        }
        return { hasText, hasTool };
      },
    };
  };
  const recordIncompleteTurn = async (
    sessionId: string,
    stopped: SessionEvent,
    facts: StopTurnFacts,
  ): Promise<void> => {
    const turnId = (stopped.data as { turnId?: unknown }).turnId;
    if (typeof turnId !== "string" || !turnId) return;
    // The agent is waiting on background work: a quiet turn is expected.
    if ((stopped.data as { background?: unknown }).background) return;
    let message: SessionEvent | undefined;
    let turnWork: () => Promise<{ hasText: boolean; hasTool: boolean }>;
    let incompleteRecorded: () => Promise<boolean>;
    const fromFacts = await turnWorkFromFacts(sessionId, stopped, facts);
    if (fromFacts) {
      message = fromFacts.message;
      turnWork = fromFacts.work;
      incompleteRecorded = async () => (await typedEventsBetween(sessionId, [TURN_INCOMPLETE_EVENT], 0, facts.throughSeq))
        .some((event) => (event.data as { turnId?: unknown }).turnId === turnId);
    } else {
      const events = (await store.events(sessionId)).filter((event) => event.seq <= facts.throughSeq);
      const end = events.findIndex((event) => event.seq === stopped.seq);
      if (end < 0) return;
      let hasText = false;
      let hasTool = false;
      for (let index = end - 1; index >= 0; index -= 1) {
        const event = events[index]!;
        if (event.type === "turn/stopped") break;
        if (event.type === "user/message") { message = event; break; }
        const found = answeredWork(event);
        if (found.text) hasText = true;
        else if (found.tool) hasTool = true;
      }
      turnWork = async () => ({ hasText, hasTool });
      incompleteRecorded = async () => events.some((event) => event.type === TURN_INCOMPLETE_EVENT && (event.data as { turnId?: unknown }).turnId === turnId);
    }
    // No admitted prompt (a compaction), a keep-alive or a native command turn
    // is not a person's answer.
    if (!message) return;
    const sent = message.data as { keepAlive?: unknown; command?: unknown; hiddenUserMessage?: unknown; text?: unknown };
    if (sent.keepAlive === true || sent.command) return;
    const mayBeEmpty = sent.hiddenUserMessage === true && typeof sent.text === "string" && maySayNothing(sent.text);
    const outputLimit = (stopped.data as { outputLimit?: unknown }).outputLimit === true;
    let kind: "length" | "empty" | undefined = outputLimit ? "length" : undefined;
    if (!kind && !mayBeEmpty) {
      const { hasText, hasTool } = await turnWork();
      kind = !hasText && !hasTool ? "empty" : undefined;
    }
    if (!kind) return;
    if (await incompleteRecorded()) return;
    const isContinuation = sent.hiddenUserMessage === true && sent.text === INCOMPLETE_CONTINUE_PROMPT;
    const autoContinued = !isContinuation && deps.autoContinueIncomplete !== false;
    // The fact is durable before any continuation can be delivered.
    await appendAndBroadcast(sessionId, TURN_INCOMPLETE_EVENT, { turnId, kind, autoContinued }, { ignorable: true });
    if (!autoContinued) return;
    const stoppedSeq = stopped.seq;
    void Promise.resolve()
      .then(async () => {
        if (deps.isShuttingDown?.()) return;
        const proceed = await withSessionLock(sessionId, async () => {
          const proj = await store.projection(sessionId);
          // A Pause, a Stop, a model switch or anything newer cancels it.
          if (!proj || proj.status !== "idle" || proj.paused || proj.harnessTransition) return false;
          const newerTypes = ["turn/started", "user/message", "turn/abort-requested"];
          const newer = store.eventsOfTypes
            ? (await store.eventsOfTypes(sessionId, newerTypes, stoppedSeq, await store.latestSeq(sessionId), 1)).length > 0
            : (await store.events(sessionId)).some((event) => event.seq > stoppedSeq && newerTypes.includes(event.type));
          if (newer) return false;
          if (deps.queue && (await deps.queue.queueList(sessionId)).some((item) => !item.heldForReview)) return false;
          return true;
        });
        if (!proceed) return;
        await service.send(sessionId, {
          text: INCOMPLETE_CONTINUE_PROMPT,
          delivery: "notice",
          hiddenUserMessage: true,
          clientOperationId: incompleteContinueOperationId(sessionId, turnId),
        });
      })
      .catch((error: unknown) => {
        console.warn(`[polyth] incomplete-turn continuation for ${sessionId} was not admitted: ${error instanceof Error ? error.message : String(error)}`);
      });
  };

  // ------------------------------------------------- native background tasks
  // A harness process can only report background work it still runs. When
  // that process ends first (idle release, harness switch, epoch replacement,
  // crash, server restart), the work's completion notice never comes and an
  // agent that ended its turn to wait for it would sit idle for good. The
  // projection keeps the last reported set durably; the idle sweep keeps such
  // a process alive (bounded by `backgroundHoldMs`), and whatever still ends
  // it turns the set into one hidden, idempotent wake that says the work was
  // lost. Every path that detaches a process runs through `unwire`; a restart
  // detaches all of them, so boot treats every recorded set as detached.
  /** The runtime that reported each session's current set (in memory: no
   *  process survives a server restart). */
  const backgroundTaskReporters = new Map<string, AgentRuntime>();
  /** Sessions whose projection carries a background-task record. */
  const backgroundTaskSessions = new Set<string>();
  const backgroundTaskChecks = new Map<string, ReturnType<typeof setTimeout>>();
  const backgroundTaskDeliveries = new Set<string>();
  const backgroundTaskRetries = new Map<string, { failures: number; notBefore: number }>();
  const BACKGROUND_DETACHED_REASON = "its runtime was released or replaced";
  const BACKGROUND_EXITED_REASON = "the harness process stopped";
  const BACKGROUND_RETRY_MAX_MS = 15 * 60_000;

  const trackBackgroundTasks = (projection: SessionProjection | undefined, sessionId: string): void => {
    if (projection?.nativeBackgroundTasks) backgroundTaskSessions.add(sessionId);
    else {
      backgroundTaskSessions.delete(sessionId);
      backgroundTaskRetries.delete(sessionId);
    }
  };
  const scheduleBackgroundTaskCheck = (sessionId: string, delayMs: number): void => {
    if (serviceDisposed || backgroundTaskChecks.has(sessionId)) return;
    const timer = setTimeout(() => {
      backgroundTaskChecks.delete(sessionId);
      void checkBackgroundTasks(sessionId).catch((error: unknown) => {
        console.warn(`[polyth] background task check failed for ${sessionId}`, error);
      });
    }, Math.max(0, delayMs));
    timer.unref?.();
    backgroundTaskChecks.set(sessionId, timer);
  };

  /** Applies a runtime's background-task report (replace semantics). Tasks of
   *  a detached earlier process that this process does not run, and tasks it
   *  says ended with it, become lost. */
  const noteBackgroundTasks = async (sessionId: string, reported: unknown, reportedLost: unknown): Promise<void> => {
    const runtime = sessionRuntime.get(sessionId);
    const tasks = normalizeBackgroundTasks(reported);
    const lostNow = normalizeBackgroundTasks(reportedLost);
    const previousReporter = backgroundTaskReporters.get(sessionId);
    const now = Date.now();
    let owed = false;
    const next = await applyProjection(sessionId, (current) => {
      const state = current.nativeBackgroundTasks ?? {};
      let lost = state.lost;
      const lose = (items: readonly RuntimeBackgroundTask[], reason: string) => {
        if (!items.length) return;
        lost = { tasks: mergeBackgroundTasks(lost?.tasks ?? [], items), at: lost?.at ?? now, reason: lost?.reason ?? reason };
        owed = true;
      };
      const detachedEarlier = state.orphanedAt !== undefined && (!previousReporter || previousReporter !== runtime);
      if (detachedEarlier) lose((state.tasks ?? []).filter((task) => !tasks.some((live) => live.id === task.id)), BACKGROUND_DETACHED_REASON);
      lose(lostNow.filter((task) => !tasks.some((live) => live.id === task.id)), BACKGROUND_EXITED_REASON);
      if (!tasks.length && !lost && !current.nativeBackgroundTasks) return current;
      return withNativeBackgroundTasks(current, {
        ...(tasks.length ? { tasks, since: state.tasks?.length ? state.since ?? now : now } : {}),
        ...(lost ? { lost } : {}),
      });
    });
    if (runtime && tasks.length) backgroundTaskReporters.set(sessionId, runtime);
    else if (!tasks.length) backgroundTaskReporters.delete(sessionId);
    trackBackgroundTasks(next, sessionId);
    if (owed) void deliverLostBackgroundTasks(sessionId);
  };

  /** The session's process is being detached: its live set is lost unless the
   *  same process is wired again within the grace period. */
  const detachBackgroundTasks = async (sessionId: string): Promise<void> => {
    if (!backgroundTaskSessions.has(sessionId)) return;
    const now = Date.now();
    const next = await applyProjection(sessionId, (current) => {
      const state = current.nativeBackgroundTasks;
      if (!state?.tasks?.length || state.orphanedAt !== undefined) return current;
      return { ...current, nativeBackgroundTasks: { ...state, orphanedAt: now } };
    });
    if (next?.nativeBackgroundTasks?.tasks?.length) scheduleBackgroundTaskCheck(sessionId, idlePolicy.backgroundGraceMs);
  };

  const checkBackgroundTasks = async (sessionId: string): Promise<void> => {
    if (serviceDisposed || deps.isShuttingDown?.()) return;
    const projection = await store.projection(sessionId);
    const state = projection?.nativeBackgroundTasks;
    if (!projection || !state) {
      trackBackgroundTasks(undefined, sessionId);
      backgroundTaskReporters.delete(sessionId);
      return;
    }
    if (projection.status === "archived") {
      // An archived session runs no further turn; restore starts afresh.
      trackBackgroundTasks(await applyProjection(sessionId, (current) => withNativeBackgroundTasks(current, {})), sessionId);
      backgroundTaskReporters.delete(sessionId);
      return;
    }
    if (state.orphanedAt !== undefined && state.tasks?.length) {
      const reporter = backgroundTaskReporters.get(sessionId);
      if (reporter && sessionRuntime.get(sessionId) === reporter) {
        // The same live process was wired again: it still owns the work.
        await applyProjection(sessionId, (current) => {
          const live = current.nativeBackgroundTasks;
          if (!live?.tasks?.length || live.orphanedAt === undefined) return current;
          const { orphanedAt: _orphanedAt, ...rest } = live;
          return withNativeBackgroundTasks(current, rest);
        });
      } else {
        const waited = Date.now() - state.orphanedAt;
        if (waited < idlePolicy.backgroundGraceMs) {
          scheduleBackgroundTaskCheck(sessionId, idlePolicy.backgroundGraceMs - waited);
          return;
        }
        const now = Date.now();
        trackBackgroundTasks(await applyProjection(sessionId, (current) => {
          const live = current.nativeBackgroundTasks;
          if (!live?.tasks?.length || live.orphanedAt === undefined) return current;
          return withNativeBackgroundTasks(current, {
            lost: {
              tasks: mergeBackgroundTasks(live.lost?.tasks ?? [], live.tasks),
              at: live.lost?.at ?? now,
              reason: live.lost?.reason ?? BACKGROUND_DETACHED_REASON,
            },
          });
        }), sessionId);
        backgroundTaskReporters.delete(sessionId);
      }
    }
    await deliverLostBackgroundTasks(sessionId);
  };

  /** One hidden send per loss, keyed by the lost tasks: a retry after a
   *  failed or uncertain send cannot run it twice. The record is cleared only
   *  after the send was admitted or queued, so a failure or a restart in
   *  between retries the same wake. */
  const deliverLostBackgroundTasks = async (sessionId: string): Promise<void> => {
    if (serviceDisposed || deps.isShuttingDown?.() || backgroundTaskDeliveries.has(sessionId)) return;
    const retry = backgroundTaskRetries.get(sessionId);
    if (retry && Date.now() < retry.notBefore) return;
    backgroundTaskDeliveries.add(sessionId);
    try {
      const projection = await store.projection(sessionId);
      const lost = projection?.nativeBackgroundTasks?.lost;
      if (!projection || !lost?.tasks.length) return;
      if (projection.status === "archived") {
        trackBackgroundTasks(await applyProjection(sessionId, (current) => withNativeBackgroundTasks(current, {})), sessionId);
        return;
      }
      // A provider-limit wait or a person's pause owns the next turn; the
      // sweep delivers once it is over.
      if (projection.resume || projection.paused) return;
      await service.send(sessionId, {
        text: lostBackgroundTasksText(lost),
        delivery: "notice",
        hiddenUserMessage: true,
        clientOperationId: runtimeWakeOperationId(sessionId, lostBackgroundTasksWakeId(lost)),
      });
      backgroundTaskRetries.delete(sessionId);
      const delivered = new Set(lost.tasks.map((task) => task.id));
      trackBackgroundTasks(await applyProjection(sessionId, (current) => {
        const state = current.nativeBackgroundTasks;
        if (!state?.lost) return current;
        const remaining = state.lost.tasks.filter((task) => !delivered.has(task.id));
        const { lost: _delivered, ...kept } = state;
        return withNativeBackgroundTasks(current, {
          ...kept,
          ...(remaining.length ? { lost: { ...state.lost, tasks: remaining, at: Date.now() } } : {}),
        });
      }), sessionId);
    } catch (error) {
      const failures = (backgroundTaskRetries.get(sessionId)?.failures ?? 0) + 1;
      backgroundTaskRetries.set(sessionId, {
        failures,
        notBefore: Date.now() + Math.min(BACKGROUND_RETRY_MAX_MS, 30_000 * 2 ** (failures - 1)),
      });
      console.warn(`[polyth] lost background work wake for ${sessionId} was not admitted: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      backgroundTaskDeliveries.delete(sessionId);
    }
  };

  /** Safety net on the idle sweep: anything a timer missed or a failed send
   *  left owed is retried here. */
  const sweepBackgroundTasks = async (): Promise<void> => {
    for (const sessionId of [...backgroundTaskSessions]) {
      if (serviceDisposed || deps.isShuttingDown?.()) return;
      await checkBackgroundTasks(sessionId).catch((error: unknown) => {
        console.warn(`[polyth] background task check failed for ${sessionId}`, error);
      });
    }
  };

  /** Boot: no native process outlives the server that launched it, so every
   *  recorded live set is detached work now. */
  const rehydrateBackgroundTasks = async (): Promise<void> => {
    let rows: SessionProjection[] = [];
    try {
      rows = await store.projections();
    } catch {
      return;
    }
    const now = Date.now();
    for (const row of rows) {
      if (!row.nativeBackgroundTasks) continue;
      backgroundTaskSessions.add(row.id);
      if (row.nativeBackgroundTasks.tasks?.length && row.nativeBackgroundTasks.orphanedAt === undefined) {
        await applyProjection(row.id, (current) => {
          const state = current.nativeBackgroundTasks;
          if (!state?.tasks?.length || state.orphanedAt !== undefined) return current;
          return { ...current, nativeBackgroundTasks: { ...state, orphanedAt: now } };
        });
      }
      scheduleBackgroundTaskCheck(row.id, idlePolicy.backgroundGraceMs);
    }
  };
  const clearPromptSuggestion = (sessionId: string): void => {
    promptSuggestions.delete(sessionId);
  };
  const rememberPromptSuggestion = (sessionId: string, suggestion: string): void => {
    promptSuggestions.delete(sessionId);
    promptSuggestions.set(sessionId, suggestion);
    while (promptSuggestions.size > PROMPT_SUGGESTIONS_MAX) promptSuggestions.delete(promptSuggestions.keys().next().value!);
  };

  const upsertRuntimeFeatureState = (
    sessionId: string,
    patch: Partial<RuntimeFeatureState> & Pick<RuntimeFeatureState, "harnessId" | "generation">,
  ): RuntimeFeatureState => {
    const prev = runtimeFeatureState.get(sessionId);
    const sameGeneration = prev !== undefined
      && prev.harnessId === patch.harnessId
      && prev.generation === patch.generation;
    const next: RuntimeFeatureState = {
      harnessId: patch.harnessId,
      generation: patch.generation,
      nativeCommandsRevision: patch.nativeCommandsRevision
        ?? (sameGeneration ? prev.nativeCommandsRevision : 0),
      ...(patch.commands !== undefined
        ? { commands: patch.commands }
        : sameGeneration && prev.commands !== undefined ? { commands: prev.commands } : {}),
      ...(patch.contextWindow !== undefined
        ? { contextWindow: patch.contextWindow }
        : sameGeneration && prev.contextWindow ? { contextWindow: prev.contextWindow } : {}),
      ...(patch.contextWindowModel !== undefined
        ? { contextWindowModel: patch.contextWindowModel }
        : sameGeneration && prev.contextWindowModel ? { contextWindowModel: prev.contextWindowModel } : {}),
    };
    runtimeFeatureState.set(sessionId, next);
    return next;
  };

  const resolveAutomaticTitlePolicy = async (sessionId: string): Promise<SessionTitlePolicy | undefined> => {
    if (titlePolicies.has(sessionId)) return titlePolicies.get(sessionId) ?? undefined;
    if (!deps.titleGenerator) {
      titlePolicies.set(sessionId, null);
      return undefined;
    }
    try {
      const policy = await deps.titleGenerator.policy(sessionId);
      if (!policy) {
        titlePolicies.set(sessionId, null);
        return undefined;
      }
      const normalized: SessionTitlePolicy = {
        mode: policy.mode === "always" ? "always" : "fallback",
        fallbackDelayMs: Math.min(60_000, Math.max(250, Math.round(policy.fallbackDelayMs))),
      };
      titlePolicies.set(sessionId, normalized);
      return normalized;
    } catch (error) {
      titlePolicies.set(sessionId, null);
      console.warn("[polyth] custom title policy unavailable; using canonical fallback", error);
      return undefined;
    }
  };

  /** One bounded read of the harness's own session title. Placeholder and
   * receipt-shaped names are not titles. */
  const readNativeTitle = async (
    sessionId: string,
    runtime: AgentRuntime,
    timeoutMs: number,
  ): Promise<string | undefined> => {
    const current = await store.projection(sessionId);
    const backendSessionId = current?.backendSessionId;
    if (!backendSessionId) return undefined;
    let probeTimer: ReturnType<typeof setTimeout> | undefined;
    const sessions = await Promise.race([
      runtime.sessions(),
      new Promise<never>((_, reject) => {
        probeTimer = setTimeout(
          () => reject(Object.assign(new Error("native title probe timed out"), { code: "timeout" })),
          timeoutMs,
        );
        probeTimer.unref?.();
      }),
    ]).finally(() => {
      if (probeTimer) clearTimeout(probeTimer);
    });
    const title = sessions.find((candidate) => candidate.id === backendSessionId)?.title?.trim();
    return title
      && !isPlaceholderTitle(title, backendSessionId)
      && !/^new session - \d{4}-\d{2}-\d{2}t/i.test(title)
      ? title
      : undefined;
  };

  const armTitleFallbackTimer = (
    sessionId: string,
    delayMs = 12_000,
    generate = false,
    runtime?: AgentRuntime,
  ): void => {
    if (!autoTitleRequested.has(sessionId) || titleFallbackTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      titleFallbackTimers.delete(sessionId);
      void (async () => {
        // A harness may persist its native title just before our deadline but
        // publish no SSE event. Give that authoritative value one final read
        // before Custom Titles claims the automatic-title slot.
        if (
          generate
          && runtime
          && autoTitleRequested.has(sessionId)
          && !titleFallbackClaimed.has(sessionId)
        ) {
          try {
            const title = await readNativeTitle(sessionId, runtime, 500);
            if (title) {
              await onRuntimeEvent(sessionId, { type: "session/title-generated", title });
              if (!autoTitleRequested.has(sessionId)) return;
            }
          } catch {
            // The fallback remains available when this last native read fails.
          }
        }
        if (!autoTitleRequested.has(sessionId)) return;
        if (generate) titleFallbackClaimed.add(sessionId);
        await applyPromptTitleFallback(sessionId, generate);
      })().catch((error) => {
        console.error("[polyth] title fallback deadline failed", error);
      });
    }, delayMs);
    timer.unref?.();
    titleFallbackTimers.set(sessionId, timer);
  };

  async function applyPromptTitleFallback(sessionId: string, generate = false): Promise<void> {
    if (!autoTitleRequested.has(sessionId)) return;
    const before = await store.projection(sessionId);
    if (!before || !isPlaceholderTitle(before.title, sessionId)
      || before.titleSource === "manual" || before.titleSource === "native") {
      clearAutomaticTitleTracking(sessionId);
      return;
    }
    const prompt = autoTitlePrompt.get(sessionId) ?? "";
    if (!prompt.trim()) {
      // Files without words: the agent's first reply names the session.
      if (!autoTitleFilesOnly.has(sessionId)) clearAutomaticTitleTracking(sessionId);
      return;
    }

    let generated = "";
    if (generate && deps.titleGenerator) {
      if (titleGenerationInFlight.has(sessionId)) return;
      titleGenerationInFlight.add(sessionId);
      try {
        generated = (await deps.titleGenerator.generate({ sessionId, prompt }))?.trim().slice(0, 200) ?? "";
      } catch (error) {
        console.warn(`[polyth] custom title generation failed for ${sessionId}; using canonical fallback`, error);
      } finally {
        titleGenerationInFlight.delete(sessionId);
      }
    }

    if (!autoTitleRequested.has(sessionId)) return;
    const current = await store.projection(sessionId);
    if (!current || !isPlaceholderTitle(current.title, sessionId)
      || current.titleSource === "manual" || current.titleSource === "native") {
      clearAutomaticTitleTracking(sessionId);
      return;
    }

    // A generator that failed or timed out still leaves the harness's own
    // semantic title (Claude Code writes one seconds into the first turn),
    // which beats a truncated copy of the prompt.
    let native = "";
    const runtime = generate && !generated ? sessionRuntime.get(sessionId) : undefined;
    if (runtime) {
      native = (await readNativeTitle(sessionId, runtime, 1_000).catch(() => undefined))?.slice(0, 200) ?? "";
      if (!autoTitleRequested.has(sessionId)) return;
    }

    const policy = titlePolicies.get(sessionId);
    const always = policy?.mode === "always";
    const fallback = generated || native || titleFromPrompt(prompt);
    if (!fallback || isPlaceholderTitle(fallback, sessionId)) {
      clearAutomaticTitleTracking(sessionId);
      return;
    }
    // Once a package fallback deadline has fired, title authority has
    // moved away from the harness even if model generation itself fails.
    // The deterministic prompt fallback is therefore package-final too.
    const generatedFinal = generate || always;
    await appendAndBroadcast(
      sessionId,
      "session/metadata-changed",
      {
        title: fallback,
        source: generated
          ? "custom-titles"
          : native ? runtime?.harnessId ?? "runtime" : always ? "custom-titles-fallback" : "polyth",
      },
      {
        ignorable: true,
        ...(generated || always ? { producerPlugin: "custom-titles" } : {}),
      },
    );
    await applyProjection(sessionId, (projection) => {
      if (
        !isPlaceholderTitle(projection.title, sessionId)
        || projection.titleSource === "manual"
        || projection.titleSource === "native"
      ) {
        return projection;
      }
      return {
        ...projection,
        title: fallback,
        titleSource: generatedFinal ? "generated" : "polyth",
        updatedAt: Date.now(),
      };
    });
    clearAutomaticTitleTracking(sessionId);
    void Promise.resolve(hooks.onSessionTitleChanged?.(sessionId, fallback, "fallback"))
      .catch((error) => console.error("[polyth] session title follow-up failed", error));
  }

  // Naming a draft: opt-in through the title generator's policy (Custom
  // Titles' "Name drafts"). Only a chat that never ran and is still unnamed,
  // and only from its owner's own draft: the title is shared, a draft is not.
  // A failed generation leaves the chat unnamed, so the navigator keeps
  // showing the live draft instead of a stale copy of it.
  const DRAFT_TITLE_IDLE_MS = deps.draftTitleIdleMs ?? 6_000;
  const DRAFT_TITLE_MIN_CHARS = 12;
  const draftTitleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const draftTitleInFlight = new Set<string>();

  const draftTitleCandidate = (projection: SessionProjection | undefined, sessionId: string): projection is SessionProjection =>
    Boolean(projection)
    && projection!.lastTurnAt == null
    && isPlaceholderTitle(projection!.title, sessionId)
    && projection!.titleSource !== "manual"
    && projection!.titleSource !== "native"
    && !autoTitleRequested.has(sessionId);

  const ownDraftText = async (sessionId: string, personId: string | undefined): Promise<string> =>
    (personId && store.personStates
      ? store.personStates([sessionId], personId)[sessionId]?.draft
      : (await store.projection(sessionId))?.draft) ?? "";

  /** Re-armed by every save, so a draft is named once its author pauses. */
  const scheduleDraftTitle = (sessionId: string, text: string, personId: string | undefined): void => {
    const pending = draftTitleTimers.get(sessionId);
    if (pending) clearTimeout(pending);
    draftTitleTimers.delete(sessionId);
    if (!deps.titleGenerator || text.trim().length < DRAFT_TITLE_MIN_CHARS) return;
    if (personId && !ownsLegacySessionState(sessionId, personId)) return;
    const timer = setTimeout(() => {
      draftTitleTimers.delete(sessionId);
      void nameDraft(sessionId, personId).catch((error) => {
        console.warn(`[polyth] draft title failed for ${sessionId}`, error);
      });
    }, DRAFT_TITLE_IDLE_MS);
    timer.unref?.();
    draftTitleTimers.set(sessionId, timer);
  };

  async function nameDraft(sessionId: string, personId: string | undefined): Promise<void> {
    if (serviceDisposed || deps.isShuttingDown?.() || !deps.titleGenerator) return;
    if (draftTitleInFlight.has(sessionId)) return;
    if (!draftTitleCandidate(await store.projection(sessionId), sessionId)) return;
    const draft = await ownDraftText(sessionId, personId);
    if (draft.trim().length < DRAFT_TITLE_MIN_CHARS) return;
    // Read per draft, never cached: the setting may change at any time.
    const policy = await deps.titleGenerator.policy(sessionId);
    if (!policy?.drafts) return;
    let title = "";
    draftTitleInFlight.add(sessionId);
    try {
      title = (await deps.titleGenerator.generate({ sessionId, prompt: draft }))?.trim().slice(0, 200) ?? "";
    } finally {
      draftTitleInFlight.delete(sessionId);
    }
    // A send, rename or native title during generation owns the name now.
    if (!title || serviceDisposed || !draftTitleCandidate(await store.projection(sessionId), sessionId)) return;
    await appendAndBroadcast(
      sessionId,
      "session/metadata-changed",
      { title, source: "custom-titles-draft" },
      { ignorable: true, producerPlugin: "custom-titles" },
    );
    await applyProjection(sessionId, (projection) => draftTitleCandidate(projection, sessionId)
      ? { ...projection, title, titleSource: "generated", updatedAt: Date.now() }
      : projection);
    void Promise.resolve(hooks.onSessionTitleChanged?.(sessionId, title, "fallback"))
      .catch((error) => console.error("[polyth] session title follow-up failed", error));
  }

  /** A session whose naming message carried only files is named after the
   * agent's first reply plus those files' names. A pending fallback deadline
   * still runs first (a native title may yet arrive); it now has words. */
  async function nameFilesOnlySession(sessionId: string, reply: string): Promise<void> {
    const files = autoTitleFilesOnly.get(sessionId);
    if (!files || !autoTitleRequested.has(sessionId) || autoTitlePrompt.get(sessionId)?.trim()) return;
    const update = reply.replace(/\s+/g, " ").trim().slice(0, 1_000);
    const names = [...new Set(files)].join(", ").slice(0, 300);
    autoTitlePrompt.set(sessionId, names ? `${update}\nAttached files: ${names}` : update);
    const policy = await resolveAutomaticTitlePolicy(sessionId);
    if (!autoTitleRequested.has(sessionId) || titleFallbackTimers.has(sessionId)) return;
    if (policy) titleFallbackClaimed.add(sessionId);
    await applyPromptTitleFallback(sessionId, policy !== undefined);
  }

  /** SSE is the primary native-title path, but some harnesses only expose the
   * generated title through their session list after the terminal event. */
  function pollNativeTitle(sessionId: string, runtime: AgentRuntime): void {
    if (titleRefreshInFlight.has(sessionId)) return;
    titleRefreshInFlight.add(sessionId);
    const delays = [0, 1_000, 3_000, 7_000] as const;
    const attempt = async (index: number): Promise<void> => {
      if (!autoTitleRequested.has(sessionId) || titleFallbackClaimed.has(sessionId)) {
        titleRefreshInFlight.delete(sessionId);
        clearTitleRefreshTimer(sessionId);
        return;
      }
      const current = await store.projection(sessionId).catch(() => undefined);
      if (!current?.backendSessionId) {
        titleRefreshInFlight.delete(sessionId);
        const policy = titlePolicies.get(sessionId);
        if (!policy) void applyPromptTitleFallback(sessionId);
        return;
      }
      try {
        const title = (await runtime.sessions())
          .find((session) => session.id === current.backendSessionId)?.title;
        if (title
          && !isPlaceholderTitle(title, current.backendSessionId)
          && !/^new session - \d{4}-\d{2}-\d{2}t/i.test(title)) {
          await onRuntimeEvent(sessionId, { type: "session/title-generated", title });
          titleRefreshInFlight.delete(sessionId);
          return;
        }
      } catch {
        // Retry on the next bounded interval; the native event can still win.
      }
      if (index === delays.length - 1) {
        titleRefreshInFlight.delete(sessionId);
        const policy = titlePolicies.get(sessionId);
        if (!policy) void applyPromptTitleFallback(sessionId);
        return;
      }
      const timer = setTimeout(() => {
        titleRefreshTimers.delete(sessionId);
        void attempt(index + 1);
      }, delays[index + 1]);
      timer.unref?.();
      titleRefreshTimers.set(sessionId, timer);
    };
    void attempt(0);
  }

  const cachedCapabilities = async (runtime: AgentRuntime): Promise<RuntimeCapabilities> => {
    const endpoint = await runtime.endpoint?.().catch(() => undefined);
    const generation = endpoint?.generation ?? 0;
    const hit = capabilitiesCache.get(runtime);
    if (hit && hit.generation === generation) return hit.capabilities;
    const capabilities = await runtime.capabilities();
    capabilitiesCache.set(runtime, { generation, capabilities });
    return capabilities;
  };

  /** Start title discovery as soon as the first turn starts. A package may
   * either own every generated title or take over only after its fallback
   * deadline; without a package the legacy canonical fallback is preserved. */
  const beginAutomaticTitleResolution = (
    sessionId: string,
    runtime?: AgentRuntime,
    customAdmissionConfirmed = false,
  ): void => {
    if (!autoTitleRequested.has(sessionId)) return;
    void resolveAutomaticTitlePolicy(sessionId).then(async (policy) => {
      if (!autoTitleRequested.has(sessionId)) return;
      if (policy?.mode === "always") {
        // A runtime may emit turn/started before its mutation receipt is
        // confirmed. Observe that event, but do not spend a custom generation
        // until canonical admission is known to have succeeded.
        if (!customAdmissionConfirmed) return;
        titleFallbackClaimed.add(sessionId);
        clearTitleFallbackTimer(sessionId);
        await applyPromptTitleFallback(sessionId, true);
        return;
      }
      if (policy?.mode === "fallback") {
        if (customAdmissionConfirmed) {
          armTitleFallbackTimer(sessionId, policy.fallbackDelayMs, true, runtime);
        }
      } else if (!runtime) {
        armTitleFallbackTimer(sessionId);
      }
      if (!runtime) return;
      try {
        const caps = await cachedCapabilities(runtime);
        if (!autoTitleRequested.has(sessionId) || titleFallbackClaimed.has(sessionId)) return;
        if (caps.title === "native") {
          pollNativeTitle(sessionId, runtime);
        } else if (!policy) {
          await applyPromptTitleFallback(sessionId);
        }
      } catch {
        if (autoTitleRequested.has(sessionId) && !policy && !titleFallbackClaimed.has(sessionId)) {
          await applyPromptTitleFallback(sessionId);
        }
      }
    }).catch((error) => {
      console.warn("[polyth] automatic title resolution failed", error);
      if (autoTitleRequested.has(sessionId) && customAdmissionConfirmed) {
        armTitleFallbackTimer(sessionId);
      }
    });
  };

  /** Compaction progress on the context gauge. A finished compaction leaves
   *  the window unknown until the next turn reports usage. */
  const publishCompactionState = async (
    sessionId: string,
    compaction: { active: boolean; lastAt?: number },
  ): Promise<void> => {
    const proj = await store.projection(sessionId);
    const harnessId = sessionRuntime.get(sessionId)?.harnessId ?? proj?.resolvedHarnessId ?? "";
    const generation = proj?.runtimeBinding?.generation ?? 0;
    const previous = runtimeFeatureState.get(sessionId)?.contextWindow;
    upsertRuntimeFeatureState(sessionId, {
      harnessId,
      generation,
      contextWindow: {
        ...(compaction.active && previous ? previous : { source: "unknown" as const }),
        updatedAt: Date.now(),
        compaction,
        ...(harnessId ? { harnessId } : {}),
        ...(generation !== undefined ? { generation } : {}),
      },
    });
    if (proj) publishProjection(proj);
  };

  const projectionContextWindow = (
    sessionId: string,
    proj: SessionProjection,
  ): ContextWindowState | undefined => {
    const window = runtimeFeatureState.get(sessionId)?.contextWindow;
    if (!window) return undefined;
    const binding = proj.runtimeBinding;
    if (!binding) return window;
    if (window.harnessId && window.harnessId !== proj.resolvedHarnessId) return undefined;
    if (window.generation !== undefined && window.generation !== binding.generation) return undefined;
    return window;
  };

  const resolveRuntimeFeatures = async (
    sessionId: string,
    proj: SessionProjection,
  ): Promise<RuntimeFeaturesDto> => {
    const rt = sessionRuntime.get(sessionId);
    const harnessId = proj.resolvedHarnessId ?? "opencode";
    let capabilities: RuntimeCapabilities;
    let commands: RuntimeCommandDescriptor[];
    if (rt) {
      capabilities = await cachedCapabilities(rt);
      commands = matchingCommandCatalog(sessionId, rt.harnessId ?? harnessId, proj.runtimeBinding?.generation)
        ?? (rt.commands ? await rt.commands(sessionId).catch(() => []) : []);
    } else {
      capabilities = deps.harnesses?.staticFeatures(harnessId) ?? CONSERVATIVE_CAPABILITIES;
      commands = matchingCommandCatalog(sessionId, harnessId, proj.runtimeBinding?.generation) ?? [];
    }
    const project = await projects.get(proj.projectId);
    const remote = Boolean(project?.remote);
    const materialize = Boolean(deps.attachments?.materialize);
    const attachmentSupport = effectiveAttachmentSupport(
      capabilities,
      undefined,
      remote,
      materialize,
    );
    const contextWindow = projectionContextWindow(sessionId, proj);
    const usageStatus = proj.tokenTotals !== undefined
      ? "reported" as const
      : capabilities.usage === true
        ? "unavailable" as const
        : "unsupported" as const;
    const contextSupported = capabilities.contextOccupancy !== undefined
      && capabilities.contextOccupancy !== "unknown";
    const contextStatus = contextWindow && contextWindow.source !== "unknown"
      ? "reported" as const
      : !contextSupported
        ? "unsupported" as const
        : "unavailable" as const;
    return {
      capabilities,
      commands,
      ...(contextWindow ? { contextWindow } : {}),
      telemetry: {
        usage: { status: usageStatus },
        context: { status: contextStatus },
      },
      attachmentSupport,
      remote,
      materializeAvailable: materialize,
      ...(rt?.contextBreakdownReady?.() ? { contextBreakdown: true as const } : {}),
    };
  };

  /** Largest attachment whose content goes inside a message; a bigger one
   *  reaches the agent by path. Attachments themselves have no size limit. */
  const attachmentInlineMaxBytes = (): number => deps.attachments?.maxBytes ?? 20 * 1024 * 1024;

  /**
   * The delivery inputs for a turn, resolved without waking a runtime. Static
   * harness capabilities plus the project's remote/materialize policy — the
   * same inputs the composer is given, so a send cannot be refused by a rule
   * the UI never saw.
   */
  const attachmentDeliveryInputs = async (proj: SessionProjection): Promise<{
    capabilities: RuntimeCapabilities;
    harnessId: string;
    harnessName: string;
    remote: boolean;
    materializeAvailable: boolean;
  }> => {
    const harnessId = proj.resolvedHarnessId ?? "opencode";
    const live = sessionRuntime.get(proj.id);
    const capabilities = live
      ? await cachedCapabilities(live)
      : deps.harnesses?.staticFeatures(harnessId) ?? CONSERVATIVE_CAPABILITIES;
    const project = await projects.get(proj.projectId);
    return {
      capabilities,
      harnessId,
      harnessName: deps.harnesses?.displayName?.(harnessId) ?? harnessId,
      remote: Boolean(project?.remote),
      materializeAvailable: Boolean(deps.attachments?.materialize),
    };
  };

  /**
   * Refuse an undeliverable attachment at send, before anything is
   * materialized, logged or queued. The model is not known yet for a queued
   * turn, so this is the harness-level answer; `admitTurnCoreUnfenced`
   * re-checks with the resolved model right before dispatch.
   */
  const assertAttachmentsDeliverable = async (
    proj: SessionProjection,
    refs: readonly AttachmentRef[],
    modelCapabilities?: readonly string[],
  ): Promise<void> => {
    if (refs.length === 0) return;
    const inputs = await attachmentDeliveryInputs(proj);
    const { support, projected } = effectiveAttachmentDelivery(
      inputs.capabilities,
      modelCapabilities,
      inputs.remote,
      inputs.materializeAvailable,
    );
    const supportDeclared = inputs.capabilities.attachments?.modalities !== undefined;
    for (const ref of refs) {
      const plan = planAttachmentDelivery({
        ref,
        support,
        harnessName: inputs.harnessName,
        supportDeclared,
        projected,
        referenceable: !inputs.remote || inputs.materializeAvailable,
        inlineMaxBytes: attachmentInlineMaxBytes(),
      });
      if (plan.kind === "unsupported") {
        throw Object.assign(new Error(plan.reason), { code: plan.code });
      }
    }
  };

  // ---- rate-limit auto-resume ------------------------------------------------
  // A provider capacity stop (rate limit / quota / overload) is recoverable:
  // the backend adapter tags turn/stopped with a retry hint, we persist a
  // SessionResumeState on the projection and arm a timer that re-sends the
  // last user message. The user can cancel the wait or continue on another
  // model instead (both go through cancelResume / send). Capacity hints stay
  // unbounded; a hint that carries `maxAttempts` (provider request refusals)
  // is capped by the durable chain budget below, so a persistent rejection
  // settles as an ordinary failure instead of looping resends.
  const resumeScheduler = createResumeScheduler({
    fire: (sessionId) => runScheduledResume(sessionId),
    onError: (sessionId, err) =>
      console.error(`[polyth] rate-limit resume failed for ${sessionId}`, err),
  });

  const lastUserMessage = (
    events: readonly SessionEvent[],
  ): { seq: number; text: string; attachments?: JsonObject[]; memory?: MemoryNarrowing; keepAlive?: true } | undefined => {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.type !== "user/message") continue;
      const data = ev.data as {
        text?: unknown; raw?: unknown; attachments?: unknown; memory?: unknown; githubConflictResolution?: unknown;
        keepAlive?: unknown;
      };
      if (data.githubConflictResolution === true) return undefined;
      const text = typeof data.raw === "string" && data.raw.trim()
        ? data.raw
        : typeof data.text === "string" ? data.text : "";
      return {
        seq: ev.seq,
        text,
        ...(Array.isArray(data.attachments) && data.attachments.length
          ? { attachments: data.attachments as JsonObject[] }
          : {}),
        ...(data.memory !== undefined ? { memory: storedMemoryNarrowing(data.memory) } : {}),
        ...(data.keepAlive === true ? { keepAlive: true as const } : {}),
      };
    }
    return undefined;
  };


  /** What a limit stop's resume plan reads from the log. */
  interface ResumeAnchors {
    last: ReturnType<typeof lastUserMessage>;
    chainAnchorSeq: number | undefined;
  }
  const resumeAnchors = (events: readonly SessionEvent[]): ResumeAnchors => ({
    last: lastUserMessage(events),
    chainAnchorSeq: retryChainAnchorSeq(events),
  });
  /** The same anchors from cached facts, copied before the next await. */
  const resumeAnchorsOf = (facts: LogFacts): ResumeAnchors => ({
    last: lastUserMessage(facts.lastUserMessage ? [facts.lastUserMessage] : []),
    chainAnchorSeq: facts.retryAnchorSeq,
  });

  const plannedResumeState = async (
    sessionId: string,
    hint: RateLimitRetryHint,
    anchors: ResumeAnchors,
  ) => {
    const last = anchors.last;
    // Resending a keep-alive would only run it as an ordinary turn on a cache
    // long gone cold: a limit it met plans nothing.
    if (!last || last.keepAlive) return undefined;
    const anchorSeq = anchors.chainAnchorSeq ?? last.seq;
    const projection = await store.projection(sessionId);
    // An archived chat runs no further turn: its limit stop plans no resume.
    if (projection?.status === "archived") return undefined;
    const chain = projection?.autoRetry;
    const previous = chain && chain.anchorSeq === anchorSeq
      ? { attempt: chain.attempts, userMessageSeq: anchorSeq }
      : undefined;
    // A continuing chain keeps the budget it started with: the cap is decided
    // when the chain begins, not re-decided from the latest hint.
    const effectiveHint = previous && chain?.maxAttempts !== undefined && hint.maxAttempts === undefined
      ? { ...hint, maxAttempts: chain.maxAttempts }
      : hint;
    return planResume({
      hint: effectiveHint,
      userMessageSeq: last.seq,
      anchorSeq,
      sessionId,
      ...(previous ? { previous } : {}),
      now: Date.now(),
    }) ?? undefined;
  };

  const retryFromResumeState = (state: NonNullable<Awaited<ReturnType<typeof plannedResumeState>>>): RateLimitRetry => ({
    scope: state.scope,
    ...(state.provider ? { provider: state.provider } : {}),
    ...(state.retryAfterSec ? { retryAfterSec: state.retryAfterSec } : {}),
    ...(state.resetAt ? { resetAt: state.resetAt } : {}),
    ...(state.maxAttempts !== undefined ? { maxAttempts: state.maxAttempts } : {}),
    resumeAt: state.resumeAt,
    attempt: state.attempt,
  });

  /** Compute + persist the resume plan for a limit stop and arm the timer.
   *  Returns the plan so the caller can embed it in the turn/stopped event. */
  const scheduleResume = async (
    sessionId: string,
    hint: RateLimitRetryHint,
    anchors: ResumeAnchors,
  ): Promise<RateLimitRetry | undefined> => {
    const state = await plannedResumeState(sessionId, hint, anchors);
    if (!state) return undefined;
    const anchorSeq = anchors.chainAnchorSeq;
    let planned = false;
    await applyProjection(sessionId, (current) => {
      // Archived while the plan was computed.
      planned = current.status !== "archived";
      return !planned ? current : {
        ...current,
        resume: state,
        ...(anchorSeq !== undefined
          ? {
              autoRetry: {
                anchorSeq,
                attempts: state.attempt,
                ...(state.maxAttempts !== undefined ? { maxAttempts: state.maxAttempts } : {}),
              },
            }
          : {}),
        updatedAt: Date.now(),
      };
    });
    if (!planned) return undefined;
    resumeScheduler.arm(sessionId, state.resumeAt);
    return retryFromResumeState(state);
  };

  /** Drop a pending resume (user cancel, model switch, superseded, resumed).
   *  The attempt budget goes with it unless the caller keeps it for a resend
   *  that is already in flight (see the `turn/started` handler). */
  const clearResume = async (
    sessionId: string,
    reason: TurnResumeCancelledData["reason"],
    options: { keepBudget?: boolean } = {},
  ): Promise<boolean> => {
    resumeScheduler.cancel(sessionId);
    const projection = await store.projection(sessionId);
    const hadResume = Boolean(projection?.resume);
    const dropBudget = !options.keepBudget && projection?.autoRetry !== undefined;
    if (!hadResume && !dropBudget) return false;
    await applyProjection(sessionId, (current) => {
      const next = { ...current, updatedAt: Date.now() };
      delete next.resume;
      if (!options.keepBudget) delete next.autoRetry;
      return next;
    });
    if (hadResume) await appendAndBroadcast(sessionId, "turn/resume-cancelled", { reason }, { ignorable: true });
    return true;
  };

  /** A resend an older server planned for a keep-alive that met a limit
   *  (plannedResumeState now plans none): drop it and the failure that stop
   *  left, so the chat reads as the idle, finished one it was. */
  const settleKeepAliveResume = async (sessionId: string): Promise<void> => {
    await clearResume(sessionId, "user");
    await applyProjection(sessionId, (current) => current.status === "failed"
      ? { ...current, status: "idle", updatedAt: Date.now() }
      : current);
  };

  /** Rate-limit half of the Relay: refuse the member that was just limited,
   *  ask the registry again and, when another member qualifies, switch to it
   *  and fire the already-planned resume immediately. None left (the registry
   *  throws `runtime-unavailable`) or no Relay: the countdown stays. */
  const relayRateLimitHandOver = async (sessionId: string, resumeAt: number): Promise<void> => {
    const before = await store.projection(sessionId);
    const member = before?.resolvedHarnessId;
    if (!before?.resume || !member || before.status === "working") return;
    let switched: SessionProjection | undefined;
    try {
      switched = await relayHandOver(sessionId, "rate-limited", resumeAt, { harnessId: member, until: resumeAt });
    } catch (error) {
      if ((error as { code?: string }).code === "runtime-unavailable") return;
      throw error;
    }
    if (!switched) return;
    const after = await store.projection(sessionId);
    if (after?.resume && after.status !== "working") resumeScheduler.arm(sessionId, Date.now());
  };

  // Runs from the timer (no session lock held). The check + clear are done
  // under the lock; service.send runs after release so it can take the lock
  // through its own admission path.
  const runScheduledResume = async (sessionId: string): Promise<void> => {
    const plan = await withSessionLock(sessionId, async (): Promise<
      { text: string; attachments?: AttachmentRef[]; memory?: MemoryNarrowing; model?: ModelRef; resumeAt: number; userMessageSeq: number; compact: boolean } | null
    > => {
      const proj = await store.projection(sessionId);
      if (!proj?.resume) return null;
      if (proj.status === "working" || proj.status === "reconciling" || proj.status === "archived") {
        return null;
      }
      const last = await latestUserMessage(sessionId);
      if (!last || last.seq !== proj.resume.userMessageSeq || !last.text.trim()) {
        await clearResume(sessionId, "user");
        return null;
      }
      if (last.keepAlive) {
        await settleKeepAliveResume(sessionId);
        return null;
      }
      const compact = proj.resume.compactFirst === true;
      if (compact) {
        await applyProjection(sessionId, (current) => {
          if (!current.resume?.compactFirst) return current;
          const resume = { ...current.resume };
          delete resume.compactFirst;
          return { ...current, resume };
        });
      }
      return {
        text: last.text,
        ...(last.attachments
          ? { attachments: last.attachments as unknown as AttachmentRef[] }
          : {}),
        ...(last.memory ? { memory: last.memory } : {}),
        ...(proj.model ? { model: proj.model } : {}),
        resumeAt: proj.resume.resumeAt,
        userMessageSeq: proj.resume.userMessageSeq,
        compact,
      };
    });
    if (!plan) return;
    if (plan.compact) await compactBeforeResume(sessionId, plan.model);
    try {
      // Keep the plan until `turn/started` is durably observed. A temporary
      // reconciliation barrier must retry instead of losing the only prompt
      // that was meant to be submitted automatically.
      await service.send(sessionId, {
        text: plan.text,
        ...(plan.attachments ? { attachments: plan.attachments } : {}),
        ...(plan.memory ? { memory: plan.memory } : {}),
        ...(plan.model ? { model: plan.model } : {}),
        autoResume: true,
      });
    } catch (error) {
      if ((error as { code?: unknown }).code === "conflict") {
        const current = await store.projection(sessionId);
        const last = current ? await latestUserMessage(sessionId) : undefined;
        if (
          current?.resume?.resumeAt === plan.resumeAt
          && current.resume.userMessageSeq === plan.userMessageSeq
          && last?.seq === plan.userMessageSeq
        ) {
          resumeScheduler.arm(sessionId, Date.now() + RESUME_FALLBACK_BACKOFF_SEC[0]! * 1000);
        }
      }
      throw error;
    }
  };

  // Sessions whose context is being compacted right now: a Polyth compaction
  // replacing the native context, or a native one the runtime finishes in the
  // background. Sends queue meanwhile and drain onto the compacted context.
  // Process memory only, with a backstop for a native end that never comes,
  // so a crash or a lost event cannot leave a session wedged behind it.
  const compactions = new Map<string, ReturnType<typeof setTimeout> | undefined>();
  const NATIVE_COMPACTION_MAX_MS = 10 * 60_000;
  // A compaction started ahead of a queued message holds the queue until it
  // ends. Its own phase replaces this backstop (native: the 10 min above; a
  // Polyth summary always ends itself), so this bounds only the stretch
  // before it gets there. Without it a compaction that never started left the
  // queue, a person's own message included, waiting forever after a Stop.
  const COMPACTION_START_MAX_MS = Math.max(1, deps.compactionStartMaxMs ?? 2 * 60_000);
  /** Sessions whose background native compaction, when it fails, is replaced
   *  by a Polyth compaction (see `compactLocked`'s `fallback`). */
  const nativeCompactionFallbacks = new Set<string>();
  const beginCompaction = (sessionId: string, maxMs?: number): void => {
    clearTimeout(compactions.get(sessionId));
    const timer = maxMs === undefined ? undefined : setTimeout(() => {
      if (compactions.get(sessionId) !== timer) return;
      console.warn(`[polyth] compaction of ${sessionId} reported no end; releasing its queue`);
      void publishCompactionState(sessionId, { active: false }).catch(() => undefined);
      endCompaction(sessionId);
    }, maxMs);
    timer?.unref?.();
    compactions.set(sessionId, timer);
  };
  const endCompaction = (sessionId: string): void => {
    nativeCompactionFallbacks.delete(sessionId);
    if (!compactions.has(sessionId)) return;
    clearTimeout(compactions.get(sessionId));
    compactions.delete(sessionId);
    const waiters = compactionWaiters.get(sessionId) ?? [];
    compactionWaiters.delete(sessionId);
    for (const resolve of waiters) resolve();
    void dispatchQueue(sessionId);
  };
  // Resolves once the session's compaction (if any) has ended. Bounded: a
  // native one has the backstop above, a Polyth one always ends in `finish`.
  const compactionWaiters = new Map<string, Array<() => void>>();
  const compactionSettled = (sessionId: string): Promise<void> => {
    if (!compactions.has(sessionId)) return Promise.resolve();
    return new Promise((resolve) => {
      compactionWaiters.set(sessionId, [...(compactionWaiters.get(sessionId) ?? []), resolve]);
    });
  };

  /** Native context compaction; the caller holds the session lock. A
   *  rate-limit resume compacts from its stopped (`failed`) turn, which is
   *  just as quiet as `idle`. Reports which strategy ran: `native` may still
   *  be finishing in the background (see `compactionSettled`). */
  const compactLocked = async (
    sessionId: string,
    options: { forResume?: boolean; model?: ModelRef; background?: boolean; fallback?: boolean; beforeQueuedTurn?: boolean } = {},
  ): Promise<"native" | "polyth" | "fresh-epoch"> => {
    // The queue a compaction runs for is exactly what it may run in front of.
    const { proj } = await assertMutable(sessionId, options.beforeQueuedTurn ? { allowQueued: true } : {});
    // A replaced runtime has no native context left to compact. Recovering the
    // fresh epoch, as a send would, already gives the next turn a small one.
    if (proj.status === "epoch-pending" && !proj.harnessTransition) {
      await recoverFreshRuntimeEpochUnderLock(sessionId);
      return "fresh-epoch";
    }
    if (proj.status !== "idle" && !(options.forResume && proj.status === "failed")) {
      throw Object.assign(new Error(`cannot compact while the session is ${proj.status}`), { code: "conflict" });
    }
    if (!proj.backendSessionId) {
      throw Object.assign(new Error("session has no native context to compact"), { code: "conflict" });
    }
    let runtime: AgentRuntime;
    try {
      runtime = await ensureWired(sessionId, proj);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "epoch-pending" || proj.harnessTransition) throw error;
      await recoverFreshRuntimeEpochUnderLock(sessionId);
      return "fresh-epoch";
    }
    const capabilities = await cachedCapabilities(runtime);
    if (!capabilities.compaction || (!runtime.compactOperation && !runtime.compact)) {
      await compactWithFreshLegLocked(sessionId, proj, runtime, options.model, {
        background: options.background === true,
        // The session's own model is the one that just ran out of quota.
        smallModelFirst: options.forResume === true,
      });
      return "polyth";
    }
    const model = options.model ?? proj.model;
    const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
      sessionId,
      mutationKind: "session-compact",
      intentEvent: {
        type: "session/compaction-requested",
        data: {},
        ignorable: true,
      },
    }));
    const outcome = await runPreparedOperation<{ completion?: "pending" }, void>(
      prepared.operation,
      (operationId) => runtime.compactOperation
        ? runtime.compactOperation(sessionId, operationId, model)
        : runtime.compact!(sessionId, model),
      () => ({}),
    );
    if (outcome.kind === "confirmed" && outcome.value.completion === "pending") {
      // The runtime compacts in the background: hold sends until
      // `session/compacted` or a failure reports its end. Registered before
      // the log is read, so an end landing in between still releases it.
      beginCompaction(sessionId, NATIVE_COMPACTION_MAX_MS);
      if (options.fallback && deps.compactionSummary) nativeCompactionFallbacks.add(sessionId);
      const requestSeq = prepared.operation.ownerEventSeq ?? 0;
      const ended = (await store.events(sessionId)).findLast((event) => event.seq > requestSeq
        && (event.type === "session/compacted" || event.type === "session/compaction-failed"));
      if (ended?.type === "session/compaction-failed" && nativeCompactionFallbacks.delete(sessionId)) {
        compactAfterNativeFailure(sessionId, String((ended.data as { error?: unknown }).error ?? ""));
      } else if (ended) endCompaction(sessionId);
      else await publishCompactionState(sessionId, { active: true });
    }
    if (outcome.kind === "rejected") {
      // Settles the timeline's "Compacting…" row; the marker never comes. An
      // unknown outcome may still compact and is left to reconciliation.
      await appendAndBroadcast(sessionId, "session/compaction-failed", {
        strategy: "native",
        error: outcome.message,
      }, { ignorable: true }).catch(() => undefined);
    }
    if (outcome.kind === "unknown") {
      await updateProjection(sessionId, { status: "unknown" });
      scheduleReconciliation(sessionId, proj, runtime, "mutation-outcome-unknown");
      throw outcomeError(outcome);
    }
    if (outcome.kind === "rejected") {
      // The harness refused (e.g. Claude Code's "Not enough messages to
      // compact" on a short native leg): Polyth summarizes canonical history
      // instead, so a requested compaction never dead-ends on the harness.
      if (options.fallback && deps.compactionSummary && outcome.code !== "conflict") {
        await compactWithFreshLegLocked(sessionId, proj, runtime, options.model, {
          background: options.background === true,
        });
        return "polyth";
      }
      throw outcomeError(outcome);
    }
    return "native";
  };

  const compactAfterNativeFailure = (sessionId: string, nativeError: string): void => {
    void withSessionLock(sessionId, async () => {
      const { proj } = await assertMutable(sessionId);
      if (proj.status !== "idle" || turnActive(sessionId)) {
        throw Object.assign(new Error(`cannot compact while the session is ${proj.status}`), { code: "conflict" });
      }
      const runtime = await ensureWired(sessionId, proj);
      await compactWithFreshLegLocked(sessionId, proj, runtime);
    }).catch(async (error: unknown) => {
      // Refused before it began (nothing to summarize, no fresh-leg support):
      // the native failure stands. A failure past that point recorded itself.
      if (compactions.has(sessionId)) {
        await appendAndBroadcast(sessionId, "session/compaction-failed", {
          strategy: "fresh-runtime-leg",
          error: nativeError,
        }, { ignorable: true }).catch(() => undefined);
      }
      console.error(`[polyth] compaction fallback failed for ${sessionId}`, error);
    }).finally(() => {
      if (!compactions.has(sessionId)) return;
      void publishCompactionState(sessionId, { active: false }).catch(() => undefined);
      endCompaction(sessionId);
    });
  };

  /** Polyth-owned compaction for a runtime without a native one, shaped like
   *  a harness compaction: the session's model summarizes confirmed canonical
   *  history, a fresh native leg on the same harness replaces the full
   *  context (the rewind replacement path), and the summary leads that leg's
   *  first turn (`planRuntimeEpochRecovery`). The reader gets the same
   *  `session/compacted` marker. A failed summary changes nothing; the old
   *  native context stays in use. The caller holds the session lock. */
  const compactWithFreshLegLocked = async (
    sessionId: string,
    proj: SessionProjection,
    runtime: AgentRuntime,
    model?: ModelRef,
    options: { background?: boolean; smallModelFirst?: boolean } = {},
  ): Promise<void> => {
    const background = options.background === true;
    const harnessId = proj.resolvedHarnessId ?? runtime.harnessId;
    if (
      !deps.compactionSummary
      || !harnessId
      || !runtime.releaseExecution
      || (!runtime.resetSessionOperation && !runtime.resetSession && !runtime.createSessionOperation)
    ) {
      throw Object.assign(new Error("runtime does not support compaction"), { code: "unsupported" });
    }
    const events = await store.events(sessionId);
    const confirmed = selectConfirmedEpochRecoveryEvents({
      events,
      operations: await durable.operations(sessionId),
      markerSeq: Number.MAX_SAFE_INTEGER,
    });
    const previous = latestCompactionSummary(confirmed);
    const sensitiveEnv = Object.entries(process.env)
      .filter(([key, value]) => value && /TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION/i.test(key))
      .map(([, value]) => value!);
    const sanitize = (value: string) => redactContinuity(deps.secureSafe?.redact?.(value) ?? value, sensitiveEnv);
    const messages = deriveMessages(
      confirmed
        .filter((event) => !previous || event.seq > previous.seq)
        .map((event) => ({
          ...event,
          data: JSON.parse(JSON.stringify(event.data, (_key, value) => typeof value === "string" ? sanitize(value) : value)) as JsonObject,
        })),
    );
    if (!messages.some((message) => message.role === "user" || message.role === "assistant")) {
      throw Object.assign(new Error("session has no native context to compact"), { code: "conflict" });
    }
    beginCompaction(sessionId);
    try {
      await appendAndBroadcast(sessionId, "session/compaction-requested", {
        strategy: "fresh-runtime-leg",
      }, { ignorable: true });
      await publishCompactionState(sessionId, { active: true });
    } catch (error) {
      endCompaction(sessionId);
      throw error;
    }
    const summarizer = deps.compactionSummary;
    const contextFraction = projectionContextWindow(sessionId, proj)?.fraction;
    const finish = async (): Promise<void> => {
      try {
        // A background summary runs in the next lock flight; anything that
        // slipped in ahead of it makes the transcript stale.
        const ready = await store.projection(sessionId);
        if (
          !ready
          || ready.status !== proj.status
          || ready.backendSessionId !== proj.backendSessionId
          || turnActive(sessionId)
        ) {
          throw Object.assign(new Error("the session changed before it could be compacted"), { code: "conflict" });
        }
        const raw = await summarizer({
          projection: proj,
          runtime,
          ...(model ?? proj.model ? { model: model ?? proj.model } : {}),
          systemPrompt: COMPACTION_SYSTEM_PROMPT,
          prompt: (maxChars) => compactionPrompt(compactionTranscript(messages, {
            // Room for the instructions that wrap the transcript.
            maxChars: Math.max(4_000, maxChars - 1_200),
            ...(previous ? { previousSummary: sanitize(previous.summary) } : {}),
          })),
          maxOutputTokens: COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
          ...(options.smallModelFirst ? { smallModelFirst: true } : {}),
        });
        const summary = normalizeCompactionSummary(sanitize(raw));
        if (!summary) {
          throw Object.assign(new Error("the model returned an empty summary"), { code: "unavailable" });
        }
        const current = (await store.projection(sessionId)) ?? proj;
        if (current.status !== proj.status || current.backendSessionId !== proj.backendSessionId) {
          throw Object.assign(new Error("the session changed while it was being summarized"), { code: "conflict" });
        }
        const selection: HarnessSelection = current.harness
          && (current.harness.mode === "auto" || current.harness.harnessId === harnessId)
          ? current.harness
          : { mode: "pinned", harnessId };
        const transition: HarnessTransition = {
          id: randomUUID(),
          selection,
          targetHarnessId: harnessId,
          timing: "after-turn",
          phase: "requested",
        };
        await commitHarnessIntent(sessionId, { harnessTransition: transition }, "harness/switch-requested", {
          transitionId: transition.id,
          targetHarnessId: harnessId,
          timing: transition.timing,
          reason: "compaction requires a fresh runtime leg",
          selection: { ...selection },
        });
        const replaced = await finishHarnessSwitchUnderLock(sessionId);
        if (replaced.harnessTransition) {
          throw Object.assign(new Error("the fresh runtime leg is still pending"), { code: "outcome-unknown" });
        }
        const marker = (await store.events(sessionId)).findLast((event) => event.type === "runtime/epoch-replaced");
        if (!marker) {
          throw Object.assign(new Error("the fresh runtime leg left no epoch marker"), { code: "outcome-unknown" });
        }
        await appendAndBroadcast(sessionId, "session/compacted", {
          source: POLYTH_COMPACTION_SOURCE,
          summary,
          epochMarkerSeq: marker.seq,
          ...(confirmed.length ? { compactedThroughSeq: confirmed.at(-1)!.seq } : {}),
          ...(contextFraction !== undefined ? { contextFraction } : {}),
        }, { ignorable: true, producerPlugin: "polyth" });
        await publishCompactionState(sessionId, { active: false, lastAt: Date.now() });
      } catch (error) {
        await appendAndBroadcast(sessionId, "session/compaction-failed", {
          strategy: "fresh-runtime-leg",
          error: error instanceof Error ? error.message : String(error),
        }, { ignorable: true }).catch(() => undefined);
        await publishCompactionState(sessionId, { active: false }).catch(() => undefined);
        throw error;
      } finally {
        // Messages sent meanwhile were queued for the fresh leg.
        endCompaction(sessionId);
      }
    };
    if (!background) {
      await finish();
      return;
    }
    // Queued directly behind the current lock holder, so the session stays
    // serialized while the summary is written.
    void withSessionLock(sessionId, finish).catch((error: unknown) => {
      console.error(`[polyth] compaction failed for ${sessionId}`, error);
    });
  };

  /** "Compact before proceeding": shrink the native context, then let the
   *  caller resend. The choice is consumed before the attempt so a retried
   *  resend never compacts twice. A native compaction that finishes in the
   *  background is awaited, so the resend reaches the compacted context
   *  directly: queued behind it, a `failed` session could never dispatch it.
   *  When the harness's own compaction fails (or never reports an end), the
   *  Polyth summary by the configured small model replaces the context
   *  instead. Compaction only saves tokens; a failure is logged and the
   *  resend still runs, because the person asked to continue. */
  const compactBeforeResume = async (sessionId: string, model?: ModelRef): Promise<void> => {
    const from = (await store.events(sessionId)).at(-1)?.seq ?? 0;
    let strategy: Awaited<ReturnType<typeof compactLocked>> | undefined;
    try {
      strategy = await withSessionLock(sessionId, () => compactLocked(sessionId, {
        forResume: true,
        ...(model ? { model } : {}),
      }));
    } catch (error) {
      console.warn(`[polyth] native compaction before rate-limit resume failed for ${sessionId}`, error);
    }
    await compactionSettled(sessionId);
    // A fresh epoch already starts small; a Polyth summary already ran with
    // the small model first, so repeating it would only fail the same way.
    if (strategy === "fresh-epoch" || strategy === "polyth") return;
    const after = (await store.events(sessionId)).filter((event) => event.seq > from);
    if (after.some((event) => event.type === "session/compacted")) return;
    if (after.some((event) => event.type === "session/compaction-failed"
      && (event.data as { strategy?: unknown }).strategy === "fresh-runtime-leg")) return;
    try {
      await withSessionLock(sessionId, async () => {
        const { proj } = await assertMutable(sessionId);
        if ((proj.status !== "idle" && proj.status !== "failed") || turnActive(sessionId) || compactions.has(sessionId)) {
          throw Object.assign(new Error(`cannot compact while the session is ${proj.status}`), { code: "conflict" });
        }
        const runtime = await ensureWired(sessionId, proj);
        await compactWithFreshLegLocked(sessionId, proj, runtime, model, { smallModelFirst: true });
      });
    } catch (error) {
      console.error(`[polyth] compaction before rate-limit resume failed for ${sessionId}`, error);
    }
  };

  // Chat memory: the person's choice of when a long conversation is compacted.
  // A delegated worker or an Agent's thread has nobody watching its memory and
  // keeps its own rules, so only a choice made on that very chat applies there.
  const compactionPreferenceOf = (proj: SessionProjection): CompactionPreference => effectiveCompactionPreference(
    proj.compactionPreference,
    proj.parentId || proj.purpose ? undefined : deps.compactionDefault?.(proj.actor?.userId),
  );

  /** Tells the harness whether its own compaction stays on. Never awaited on a
   *  turn's path: the runtime records the choice and applies it itself. */
  const syncAutoCompaction = (sessionId: string, proj: SessionProjection, runtime: AgentRuntime): void => {
    if (!runtime.setAutoCompaction) return;
    void runtime.setAutoCompaction(sessionId, compactionPreferenceOf(proj).mode !== "manual").catch((error: unknown) => {
      console.warn(`[polyth] could not apply the compaction choice of ${sessionId}`, error);
    });
  };

  // A summary is a paid request, so one that failed or left the conversation
  // over the line is not repeated on every message: it waits a while, or until
  // the conversation has clearly grown. Process memory; a restart allows one more.
  const COMPACTION_RETRY_MS = 10 * 60_000;
  const COMPACTION_RETRY_GROWTH = 0.05;
  const compactionAttempts = new Map<string, { at: number; fraction: number }>();
  /** The model a message waiting behind a compaction was chosen for. A queued
   *  item carries no model of its own, so the send records it here and the
   *  dispatcher applies it to that exact message. */
  const queuedTurnModels = new Map<string, { queueId: string; model: ModelRef }>();

  /** The occupancy the next turn will be measured against. A model or harness
   *  change keeps the conversation's used tokens — the history is the same —
   *  but the measured limit belongs to the model that produced it, so the new
   *  route's catalog window replaces it. Nothing is invented when no catalog
   *  knows the new route. */
  const nextTurnContextWindow = async (
    sessionId: string,
    proj: SessionProjection,
    next?: { harnessId?: string | undefined; model?: ModelRef | undefined },
  ): Promise<{ window: ContextWindowState; retargeted: boolean; measuredModel?: ModelRef } | undefined> => {
    const current = projectionContextWindow(sessionId, proj);
    const state = runtimeFeatureState.get(sessionId);
    const measuredModel = state?.contextWindowModel;
    if (!next) return current ? { window: current, retargeted: false, ...(measuredModel ? { measuredModel } : {}) } : undefined;
    const nextModel = next.model ?? proj.model;
    if (current && modelRouteKey(measuredModel) === modelRouteKey(nextModel)) {
      return { window: current, retargeted: false, ...(measuredModel ? { measuredModel } : {}) };
    }
    const base = current ?? state?.contextWindow;
    if (!base || base.usedTokens === undefined) return undefined;
    const limitTokens = nextModel && deps.modelContextLimit
      ? await deps.modelContextLimit(nextModel, next.harnessId ?? proj.resolvedHarnessId).catch(() => undefined)
      : undefined;
    if (limitTokens === undefined || !(limitTokens > 0)) {
      return current ? { window: current, retargeted: false, ...(measuredModel ? { measuredModel } : {}) } : undefined;
    }
    return {
      window: {
        ...base,
        limitTokens,
        remainingTokens: Math.max(0, limitTokens - base.usedTokens),
        fraction: base.usedTokens / limitTokens,
      },
      retargeted: true,
      ...(measuredModel ? { measuredModel } : {}),
    };
  };

  /** The person asked to compact before this conversation grows further, or a
   *  switch to a smaller model would overflow it. Done before a message rather
   *  than after an answer, so an abandoned chat costs nothing. Only a quiet,
   *  measured session qualifies. */
  const compactionDueBeforeTurn = async (
    sessionId: string,
    proj: SessionProjection,
    next?: { harnessId?: string | undefined; model?: ModelRef | undefined },
  ): Promise<{ fraction: number; model?: ModelRef } | undefined> => {
    if (!deps.queue || proj.status !== "idle" || proj.paused || proj.harnessTransition || !proj.backendSessionId) return undefined;
    if (turnActive(sessionId) || compactions.has(sessionId)) return undefined;
    const measured = await nextTurnContextWindow(sessionId, proj, next);
    if (!measured || measured.window.source === "unknown" || measured.window.compaction?.active) return undefined;
    const { window, retargeted } = measured;
    const preference = compactionPreferenceOf(proj);
    if (!compactionDue(preference, window)
      && !(retargeted && compactionDueForNextModel(preference, window))) return undefined;
    const last = compactionAttempts.get(sessionId);
    if (last
      && Date.now() - last.at < COMPACTION_RETRY_MS
      && (window.fraction ?? 0) < last.fraction + COMPACTION_RETRY_GROWTH) return undefined;
    // The catalog lookup above awaits: a turn or another dispatch may have
    // started meanwhile, and two compactions must never race.
    const current = (await store.projection(sessionId)) ?? proj;
    if (turnActive(sessionId) || compactions.has(sessionId)) return undefined;
    if (current.status !== "idle" || current.paused || current.harnessTransition) return undefined;
    return {
      fraction: window.fraction ?? 0,
      ...(measured.measuredModel ? { model: measured.measuredModel } : {}),
    };
  };

  /** Starts it and returns at once: a summary can outlast a proxy's read
   *  timeout, and the message that triggered it waits in the queue like any
   *  other sent during a compaction. Compaction only saves tokens, so a failure
   *  is recorded and the queue still runs. */
  const startCompactionBeforeTurn = (
    sessionId: string,
    proj: SessionProjection,
    fraction?: number,
    model?: ModelRef,
  ): boolean => {
    // The due check awaits before the caller starts it; a turn or another
    // compaction may have begun in between.
    if (turnActive(sessionId) || compactions.has(sessionId)) return false;
    compactionAttempts.set(sessionId, {
      at: Date.now(),
      fraction: fraction ?? projectionContextWindow(sessionId, proj)?.fraction ?? 0,
    });
    beginCompaction(sessionId, COMPACTION_START_MAX_MS);
    void withSessionLock(sessionId, () => compactLocked(sessionId, {
      background: true,
      beforeQueuedTurn: true,
      // Summarize on the model the occupancy was measured on, never on the
      // smaller one this message was switched to.
      ...(model ? { model } : {}),
    })).then(
      (strategy) => {
        // A Polyth summary ends itself; so does a native one the runtime
        // finishes in the background, which leaves its backstop timer here.
        if (strategy === "polyth") return;
        if (strategy === "native" && compactions.get(sessionId) !== undefined) return;
        endCompaction(sessionId);
      },
      (error: unknown) => {
        console.warn(`[polyth] compaction before the next message failed for ${sessionId}`, error);
        endCompaction(sessionId);
      },
    );
    return true;
  };

  /** Boot: re-arm timers for sessions that stopped rate-limited before a
   *  restart. A resumeAt already in the past fires on the next tick. */
  const rehydrateResume = async (): Promise<void> => {
    let rows: SessionProjection[] = [];
    try {
      rows = await store.projections();
    } catch {
      return;
    }
    for (const row of rows) {
      if (row.resume && row.status !== "archived") {
        // The projection can be committed just before a process dies, leaving
        // the durable retry plan without its terminal event. The UI derives
        // the notice from that event, so repair the log before re-arming the
        // timer. Do not duplicate a stop that already carries this plan.
        const events = await store.events(row.id);
        const lastTurnEvent = [...events].reverse().find(
          (event) => event.type === "turn/started" || event.type === "turn/stopped",
        );
        const retry = lastTurnEvent?.type === "turn/stopped"
          ? (lastTurnEvent.data as { retry?: unknown }).retry
          : undefined;
        const retryData = retry && typeof retry === "object" && !Array.isArray(retry)
          ? retry as Record<string, unknown>
          : undefined;
        const hasMatchingStop = retryData?.resumeAt === row.resume.resumeAt
          && retryData.attempt === row.resume.attempt
          && retryData.scope === row.resume.scope
          && retryData.provider === row.resume.provider;
        const last = lastUserMessage(events);
        const targetMatches = last?.seq === row.resume.userMessageSeq;
        if (targetMatches && last?.keepAlive) {
          await settleKeepAliveResume(row.id);
          continue;
        }
        if (!hasMatchingStop && targetMatches) {
          await appendAndBroadcast(row.id, "turn/stopped", {
            turnId: openTurnFromEvents(events)?.turnId
              ?? lastTurnId.get(row.id)
              ?? "rate-limit-stall",
            reason: "error",
            error: "provider rate limit reached",
            retry: {
              scope: row.resume.scope,
              ...(row.resume.provider ? { provider: row.resume.provider } : {}),
              ...(row.resume.retryAfterSec ? { retryAfterSec: row.resume.retryAfterSec } : {}),
              ...(row.resume.maxAttempts !== undefined ? { maxAttempts: row.resume.maxAttempts } : {}),
              resumeAt: row.resume.resumeAt,
              attempt: row.resume.attempt,
            },
          }, { ignorable: true });
        }
        // A newer user message means the old plan was superseded while the
        // process was stopping; leave the normal timer guard to clear it.
        if (targetMatches && row.status !== "failed") {
          await updateProjection(row.id, { status: "failed" });
        }
        resumeScheduler.arm(row.id, row.resume.resumeAt);
        continue;
      }
      // Command Code can leave SSE open after a `[rate-limit]` reasoning
      // notice, without its normal terminal event. On restart the adapter has
      // no live turn to watchdog, so recover the durable wait from a quiet log
      // rather than leaving the session in `working` forever.
      if (row.status !== "working") continue;
      const events = await store.events(row.id);
      if (Date.now() - (events.at(-1)?.time ?? Date.now()) < 15_000) continue;
      let active = false;
      let hint: RateLimitRetryHint | null = null;
      for (const event of events) {
        if (event.type === "turn/started") {
          active = true;
          hint = null;
          continue;
        }
        if (event.type === "turn/stopped") {
          active = false;
          hint = null;
          continue;
        }
        if (!active || (event.type !== "assistant/reasoning-chunk" && event.type !== "assistant/message")) continue;
        const data = event.data as { text?: unknown; reasoning?: unknown };
        hint = rateLimitNoticeHint(
          typeof data.reasoning === "string" ? data.reasoning : typeof data.text === "string" ? data.text : "",
        ) ?? hint;
      }
      if (!active || !hint) continue;
      const retry = await scheduleResume(row.id, hint, resumeAnchors(events));
      if (!retry) continue;
      await appendAndBroadcast(row.id, "turn/stopped", {
        turnId: lastTurnId.get(row.id) ?? "rate-limit-stall",
        reason: "error",
        error: "provider rate limit reached",
        retry: retry as unknown as JsonObject,
      }, { ignorable: true });
      await updateProjection(row.id, { status: "failed" });
    }
  };

  const settleAfterLastRequest = async (sessionId: string): Promise<void> => {
    await syncToolWatchdogsForRequests(sessionId);
    const current = await store.projection(sessionId);
    if (!current || current.status !== "waiting") return;
    const facts = await logFacts(sessionId);
    if (blockingRequestTotal(facts) > 0) return;
    if (turnActive(sessionId) || facts.turnOpen) {
      await updateProjection(sessionId, { status: "working" });
      // Nothing looks at this turn again unless the runtime speaks. A harness
      // that dropped it while the request waited would leave the chat working
      // with its queue held (2026-12-15), so ask it once the log goes quiet.
      scheduleQuietTurnCheck(sessionId);
      return;
    }
    const next = stoppedStatus(facts.lastStopReason, facts, false);
    await updateProjection(sessionId, { status: next });
    if (next === "idle") void dispatchQueue(sessionId);
  };

  // Some runtimes publish a completed assistant message but lose the final
  // idle notification while their event stream stays connected. Check the
  // exact bound runtime after a quiet interval; reconciliation supplies the
  // terminal evidence and fences newer turns through the session lock.
  //
  // A check that finds the turn still running is repeated on a growing delay
  // for as long as that turn stays open and quiet. Without it one early
  // "running" answer was the last look: a runtime that then dropped the rest
  // of the turn's events left the session working for an hour with nothing
  // left to notice (2026-12-07, OpenCode). New activity starts over at the
  // short delay.
  const quietTurnChecks = new Map<string, NodeJS.Timeout>();
  // 15 s, 30 s, then every 60 s at the default 5 s check.
  const QUIET_TURN_RECHECK_MS = [3, 6, 12].map((factor) => factor * QUIET_TURN_CHECK_MS);
  const clearQuietTurnCheck = (sessionId: string): void => {
    const timer = quietTurnChecks.get(sessionId);
    if (timer) clearTimeout(timer);
    quietTurnChecks.delete(sessionId);
  };
  const scheduleQuietTurnCheck = (sessionId: string, recheck = 0): void => {
    const runtime = sessionRuntime.get(sessionId);
    const turnId = lastTurnId.get(sessionId);
    if (!runtime?.reconcile || !turnId) return;
    clearQuietTurnCheck(sessionId);
    const wireGeneration = sessionWireGeneration.get(sessionId);
    const delay = recheck === 0
      ? QUIET_TURN_CHECK_MS
      : QUIET_TURN_RECHECK_MS[Math.min(recheck, QUIET_TURN_RECHECK_MS.length) - 1]!;
    const check = () => {
      const timer = setTimeout(() => {
        if (quietTurnChecks.get(sessionId) !== timer) return;
        quietTurnChecks.delete(sessionId);
        void withSessionLock(sessionId, async () => {
          if (sessionRuntime.get(sessionId) !== runtime
            || sessionWireGeneration.get(sessionId) !== wireGeneration) return;
          const projection = await store.projection(sessionId);
          // `idle` with the turn still open in the log is the same split a
          // check exists for (a reconciliation settled the status but nothing
          // closed the turn); waiting/unknown sessions have their own paths.
          if (projection?.status !== "working" && projection?.status !== "idle") return;
          // Cached incremental facts, not a replay: this runs every few
          // seconds for as long as a turn keeps streaming.
          const facts = await logFacts(sessionId);
          if (facts.openTurnId !== turnId) return;
          if (Date.now() - (facts.lastEvent?.time ?? Date.now()) < QUIET_TURN_CHECK_MS) {
            check();
            return;
          }
          await reconcileSession(sessionId, projection, runtime, "quiet-completed-message");
          return true;
        }).then((reconciled) => {
          // Still the same open turn after the check: look again later.
          // scheduleQuietTurnCheck itself declines once the turn has ended.
          if (reconciled !== true || serviceDisposed || deps.isShuttingDown?.()) return;
          if (lastTurnId.get(sessionId) !== turnId || quietTurnChecks.has(sessionId)) return;
          scheduleQuietTurnCheck(sessionId, recheck + 1);
        }).catch((error) => {
          console.error(`[polyth] quiet turn reconciliation failed for ${sessionId}`, error);
        });
      }, delay);
      timer.unref?.();
      quietTurnChecks.set(sessionId, timer);
    };
    check();
  };

  /** In-memory release of a turn whose terminal stop is already durable:
   *  frees the turn slot, fires completion hooks and dispatches the queue. */
  const { checkpointBeforeTurn, checkpointAfterTurn, rewindFilesContext, rollBackFiles, restoreFilesContext } = createCheckpoints({
    // Read the service getter at call time, as the inline code did.
    checkpoints: () => deps.checkpoints?.(),
    projects,
    store,
    appendAndBroadcast,
    // Defined further down in this closure; read at call time.
    turnActive: (sessionId) => turnActive(sessionId),
  });

  const finishStoppedTurn = async (
    sessionId: string,
    stop: { turnId?: string; reason: "completed" | "aborted" | "error"; requestsOpen: boolean },
  ): Promise<void> => {
    lastTurnId.delete(sessionId);
    admitting.delete(sessionId);
    // Before anything is told the turn ended (and before the queue dispatches
    // the next turn, whose own snapshot must come after this one).
    await checkpointAfterTurn(sessionId, stop.requestsOpen);
    // Native titles can arrive on SSE or only through the session
    // list. Re-check here in case the turn ended before the start-path
    // poll observed a late provider title.
    beginAutomaticTitleResolution(sessionId, sessionRuntime.get(sessionId));
    const current = await store.projection(sessionId);
    // The turn outlived the archive: nothing else will release its runtime.
    // Detached, as release unwires the subscription that delivered this stop.
    if (current?.status === "archived" && !deps.isShuttingDown?.()) {
      void releaseRuntimeAfterArchivedTurn(sessionId)
        .catch((error) => console.warn(`[polyth] archived session runtime release failed for ${sessionId}`, error));
    }
    if (current?.harnessTransition && !deps.isShuttingDown?.()) {
      // A switch that cannot prove release is withdrawn; the dispatch below
      // then runs the queue on the harness that kept the chat.
      void withSessionLock(sessionId, () => finishHarnessSwitchUnderLock(sessionId))
        .then(() => dispatchQueue(sessionId)).catch((error) => console.error(`[polyth] harness switch did not finish for ${sessionId}`, error));
    }
    // A keep-alive turn only refreshed the prompt cache: nobody is told it
    // finished and no completion consumer (goals, recap, memory, isolation,
    // judges) treats its "OK" as work.
    if (!keepAliveTurns.delete(sessionId)) {
      deps.notify?.turnStopped(sessionId, stop.reason);
      if (stop.reason === "completed") hooks.onTurnCompleted?.(sessionId, replyText(sessionId));
    }
    if (stop.reason === "error") return;
    // A terminal stop is the proof that a requested abort took
    // effect. ACP-style runtimes cannot acknowledge `session/cancel`
    // synchronously, so the turn-abort operation stays `unknown` and
    // the reconciliation barrier it blocked never releases — which
    // would strand every queued message (send-now included) forever.
    // Resolve proven abort operations and lift the barrier only when
    // this stop actually resolved one; a fresh blocking operation
    // (e.g. a new turn already admitted) keeps the barrier untouched.
    // An open request does not weaken that proof: it only holds the queue
    // (below), and its answer finds no other stop to lift the barrier.
    let settledAbort = false;
    for (const operation of await durable.operations(sessionId)) {
      if (operation.mutationKind !== "turn-abort" || operation.state !== "unknown") continue;
      await broadcastTail(sessionId, () => durable.settleOperation(operation.operationId, {
        kind: "confirmed",
        ...(stop.turnId ? { receipt: stop.turnId } : {}),
      }));
      settledAbort = true;
    }
    if (settledAbort) {
      const recoveredIds = await restartRecoveredOperationIds(sessionId);
      const barrier = await durable.reconciliation(sessionId);
      if (barrier && (barrier.state === "blocked" || barrier.state === "unknown")) {
        const remaining = (await durable.operations(sessionId)).find((operation) =>
          isRuntimeOperationBlocking(operation)
          && !(operation.state === "unknown" && recoveredIds.has(operation.operationId)));
        if (!remaining) {
          await broadcastTail(sessionId, () => durable.settleReconciliation(
            sessionId,
            barrier.ordinal,
            "ready",
          ));
        }
      }
    }
    if (stop.requestsOpen) return;
    void dispatchQueue(sessionId);
  };

  // The live turn/stopped handler is not the only writer of a terminal stop:
  // a reconciliation snapshot can ingest the native stop itself (the live
  // copy then arrives fenced as stale evidence), and a stop observed behind
  // a newer projection seq is persisted without being applied. Either way
  // the log says the turn ended while `lastTurnId` still holds it, so every
  // send falls back to the queue and the queue never dispatches. Release that
  // orphan once its stop is durable and no live handler is mid-flight
  // (`working` until it applies; `reconciling` until the snapshot settles).
  const releaseRecordedStoppedTurn = async (
    sessionId: string,
    options: { duringReconciliation?: boolean } = {},
  ): Promise<boolean> => {
    const turnId = lastTurnId.get(sessionId);
    if (!turnId) return false;
    if (!options.duringReconciliation) {
      const status = (await store.projection(sessionId))?.status;
      if (status === "working" || status === "reconciling") return false;
    }
    const events = await store.events(sessionId);
    if (openTurnFromEvents(events)?.turnId === turnId) return false;
    const stopped = events.findLast((event) =>
      event.type === "turn/stopped" && (event.data as { turnId?: unknown }).turnId === turnId);
    if (!stopped || lastTurnId.get(sessionId) !== turnId) return false;
    const data = stopped.data as { reason?: unknown; retry?: unknown };
    const reason = data.reason === "aborted" || data.reason === "error" ? data.reason : "completed";
    console.warn(`[polyth] releasing turn ${turnId} of ${sessionId}: its stop is recorded but was never applied live`);
    clearQuietTurnCheck(sessionId);
    deps.outputCache?.advanceTurn(sessionId);
    if (!data.retry) await clearResume(sessionId, "user");
    if (reason !== "aborted") toolTimeoutContinues.delete(sessionId);
    await finishStoppedTurn(sessionId, {
      turnId,
      reason,
      requestsOpen: blockingRequestTotal(await logFacts(sessionId)) > 0,
    });
    // Background work held back by the limit wait reaches the agent now.
    if (!data.retry) releaseDeferredRuntimeWakes(sessionId);
    return true;
  };

  const mirrorRuntimeRequestToParent = async (
    sessionId: string,
    event: Extract<RuntimeEvent, { type: "permission/requested" | "question/asked" }>,
    persisted?: JsonObject,
  ): Promise<void> => {
    const child = await store.projection(sessionId);
    if (!child?.parentId) return;
    const { type: _type, ...data } = event;
    // The child's persisted request carries the redacted preview and scopes;
    // the parent card needs them to show the same risk and choices.
    await appendAndBroadcast(child.parentId, event.type, {
      ...(persisted ?? data as unknown as JsonObject),
      sourceSessionId: sessionId,
    }, { ignorable: true });
    await updateProjection(child.parentId, { status: "waiting" });
  };

  const onRuntimeEvent = async (
    sessionId: string,
    ev: RuntimeEvent,
    options: {
      persist?: typeof appendAndBroadcast;
      sideEffects?: boolean;
      runtimeEventSeq?: number;
    } = {},
  ) => {
    if (deps.redactToolInput && "tool" in ev && "input" in ev && ev.input && typeof ev.input === "object") {
      ev = { ...ev, input: deps.redactToolInput(ev.tool, ev.input) };
    }
    const persist = options.persist ?? appendAndBroadcast;
    const sideEffects = options.sideEffects ?? true;
    const runtimeEventSeq = options.runtimeEventSeq;
    // invariant: model-visible content hits the log before any UI sees it
    // A runtime may report the same terminal state after Stop already supplied
    // the durable fallback. Observation replay must still apply projection
    // effects for its already-ingested event batch.
    const observationReplay = options.persist !== undefined && sideEffects;
    if (
      ev.type === "turn/stopped"
      && !observationReplay
      && await stoppedTurnPersisted(sessionId)
    ) {
      return;
    }
    // OpenCode creates delegated sessions itself. Adopt those exact backend
    // sessions as children before publishing the parent's task snapshot, so a
    // task card and the navigator always point at the same canonical session.
    if (ev.type === "subagent/snapshot" && sideEffects) {
      const parent = await store.projection(sessionId);
      const runtime = sessionRuntime.get(sessionId);
      if (parent && runtime) {
        const remote = new Map((await runtime.sessions()).map((item) => [item.id, item]));
        const known = await store.projections(parent.projectId);
        const canonicalByBackend = new Map(
          known.flatMap((item) => item.backendSessionId ? [[item.backendSessionId, item.id] as const] : []),
        );
        const agents = [] as typeof ev.agents;
        for (const agent of ev.agents) {
          const child = remote.get(agent.sessionId);
          // A task call can precede the backend session metadata. Keep its
          // temporary identifier until OpenCode supplies a real child.
          if (!child || child.parentId !== parent.backendSessionId) {
            agents.push(agent);
            continue;
          }
          let childId = canonicalByBackend.get(child.id);
          if (!childId) {
            childId = randomUUID();
            const project = await projects.get(parent.projectId);
            if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
            const cwd = await executionCwd(parent, project);
            const projection: SessionProjection = {
              id: childId,
              projectId: parent.projectId,
              ...(parent.workspace ? { workspace: parent.workspace } : {}),
              // Delegated children live in the parent's Space, always.
              ...(parent.spaceId ? { spaceId: parent.spaceId } : {}),
              parentId: sessionId,
              title: child.title || agent.label,
              status: "reconciling",
              backendSessionId: child.id,
              runtimeBinding: await newRuntimeBinding(runtime, child.id, cwd, "import"),
              createdAt: child.createdAt,
              updatedAt: child.updatedAt,
            };
            await store.upsertProjection(projection);
            await appendAndBroadcast(childId, "session/imported", { backendSessionId: child.id }, { ignorable: true });
            publishProjection(projection);
            await ensureWired(childId, projection);
            canonicalByBackend.set(child.id, childId);
          }
          // The parent's task snapshot is the only authoritative signal that a
          // delegated run ended — the child itself never streams a terminal
          // turn event. Pull its now-complete transcript while the ephemeral
          // backend session is still guaranteed to exist, then retire it so it
          // can never linger as an unopenable `working` session.
          if (agent.status === "done" || agent.status === "failed") {
            const childProjection = await store.projection(childId);
            const childRuntime = sessionRuntime.get(childId);
            const historyPending = Boolean(childProjection?.backendSessionId)
              && childRuntime !== undefined
              && !(store.hasEventOfType
                ? await store.hasEventOfType(childId, "session/history-imported")
                : (await store.events(childId)).some((e) => e.type === "session/history-imported"));
            if (historyPending) {
              try {
                await reconcileSession(childId, childProjection!, childRuntime!, "subagent-completed");
              } catch (error) {
                console.warn(`[polyth] delegated history import failed for ${childId}`, error);
              }
            }
            const deleted = await settleDelegatedChild(childId, agent.status === "failed" ? "failed" : "done");
            if (deleted) continue;
          }
          agents.push({ ...agent, sessionId: childId });
        }
        ev = { ...ev, agents };
      }
    }
    // Delegated work asks its parent for input by default. The child retains
    // the request (the runtime binding belongs there), while the parent gets a
    // replyable mirror marked with the canonical child ID.
    if (
      sideEffects
      && ev.type === "question/asked"
      && !ev.questions.some((question) => secureRequest(ev.requestId, question))
    ) {
      await mirrorRuntimeRequestToParent(sessionId, ev);
    }
    switch (ev.type) {
      case "turn/started": {
        if (sessionRuntime.has(sessionId)) sessionRuntimeTurned.add(sessionId);
        // A keep-alive neither replaces the suggested next prompt nor counts
        // as the session's latest turn in lists and dates.
        const keepAlive = keepAliveTurns.has(sessionId);
        if (sideEffects) {
          clearQuietTurnCheck(sessionId);
          if (!keepAlive) clearPromptSuggestion(sessionId);
        }
        // Runtime turn models must not replace the user's session choice.
        {
          const execution = await store.projection(sessionId);
          // A Relay chat records which member account ran the turn ("via Iryna").
          const relayPin = execution?.harness?.mode === "pinned" ? execution.harness.harnessId : undefined;
          const viaAccount = relayPin && execution?.resolvedHarnessId && relayPin !== execution.resolvedHarnessId
            && deps.harnesses?.relay?.(relayPin)
            ? deps.harnesses.accountName?.(execution.resolvedHarnessId)
            : undefined;
          await persist(sessionId, "turn/started", {
            turnId: ev.turnId,
            ...(ev.model ? { model: ev.model } : {}),
            ...(execution?.resolvedHarnessId ? { harnessId: execution.resolvedHarnessId } : {}),
            ...(execution?.runtimeLeg?.id ? { runtimeLegId: execution.runtimeLeg.id } : {}),
            ...(execution?.agentProfileId ? { profileId: execution.agentProfileId } : {}),
            ...(viaAccount ? { viaAccount } : {}),
          } as unknown as JsonObject, { ignorable: true });
        }
        if (sideEffects) {
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            (current) => ({
              ...current,
              status: "working",
              ...(keepAlive ? {} : { lastTurnAt: Date.now() }),
              updatedAt: Date.now(),
            }),
          );
          if (applied) {
            lastTurnId.set(sessionId, ev.turnId);
            admitting.delete(sessionId);
            turnReply.set(sessionId, new Map());
            // A fresh turn (auto-resume, manual retry, or new prompt) settles
            // any pending limit wait. A bounded retry budget survives it: the
            // resend is one attempt of the same chain, and only the terminal
            // stop of that chain may drop the budget.
            await clearResume(sessionId, "resumed", { keepBudget: true });
            beginAutomaticTitleResolution(sessionId, sessionRuntime.get(sessionId));
            if (!keepAlive) deps.notify?.turnStarted?.(sessionId, ev.turnId);
          }
        }
        break;
      }
      case "session/title-generated": {
        const current = await store.projection(sessionId);
        if (!current) break;
        const source = current.titleSource;
        const auto = autoTitleRequested.has(sessionId);
        const placeholder = isPlaceholderTitle(current.title, sessionId);
        if (source === "manual" || titleFallbackClaimed.has(sessionId)) break;
        if (!auto && source !== "polyth" && !placeholder) break;
        if (!placeholder && source !== "polyth") {
          if (sideEffects) clearAutomaticTitleTracking(sessionId);
          break;
        }
        const title = ev.title.trim().slice(0, 200);
        if (!title || isPlaceholderTitle(title, sessionId)) break;
        await persist(
          sessionId,
          "session/metadata-changed",
          { title, source: sessionRuntime.get(sessionId)?.harnessId ?? "runtime" },
          { ignorable: true, producerPlugin: sessionRuntime.get(sessionId)?.harnessId ? `backend-${sessionRuntime.get(sessionId)!.harnessId}` : "runtime" },
        );
        if (sideEffects) {
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            (proj) => proj.titleSource === "manual"
              ? proj
              : {
                ...proj,
                title,
                titleSource: "native",
                updatedAt: Date.now(),
              },
          );
          if (applied) {
            clearAutomaticTitleTracking(sessionId);
            void Promise.resolve(hooks.onSessionTitleChanged?.(sessionId, title, "runtime"))
              .catch((error) => console.error("[polyth] session title follow-up failed", error));
          }
        }
        break;
      }
      case "turn/stopped": {
        if (sideEffects) clearQuietTurnCheck(sessionId);
        const interruptQueued = ev.reason === "error" && deps.queue
          ? (await deps.queue.queueList(sessionId))[0]?.delivery === "interrupt"
          : false;
        const effectiveReason = ev.reason === "error" && interruptQueued ? "aborted" : ev.reason;
        const anchorsForResume = resumeAnchorsOf(await logFacts(sessionId));
        // A keep-alive only refreshed the prompt cache of an idle chat whose
        // work was done. A limit or error it ran into is not the chat's: it
        // plans no resend (plannedResumeState) and leaves the chat idle. Read
        // from the durable prompt, so a stop replayed after a restart agrees.
        const keepAliveStop = anchorsForResume.last?.keepAlive === true;
        // A provider capacity stop is recoverable: plan the auto-resume before
        // persisting so its resumeAt/attempt travel with the terminal event
        // (the UI renders a countdown instead of a generic failure). Capture
        // (no side effects) still embeds the planned retry; observation replay
        // then arms the durable timer.
        let retry: RateLimitRetry | undefined;
        if (effectiveReason === "error" && ev.retry) {
          // Adapters that only classify the failure leave the wait to us; the
          // provider usually states it in the message ("resets in 1h 51m").
          const hint = withProviderStatedWait(ev.retry, ev.error);
          if (sideEffects) {
            retry = await scheduleResume(sessionId, hint, anchorsForResume);
          } else {
            const state = await plannedResumeState(sessionId, hint, anchorsForResume);
            retry = state ? retryFromResumeState(state) : undefined;
          }
        }
        // Before the terminal event is broadcast: a client that reacts to it by
        // re-reading the catalog must not be answered from the stale list.
        if (sideEffects && ev.code === "model-unavailable") {
          const stopped = await store.projection(sessionId);
          if (stopped) {
            signalModelCatalogStale(stopped.resolvedHarnessId, stopped.projectId, "turn-model-unavailable");
          }
        }
        // Whichever leg reports the stop (the runtime, Stop's local fallback,
        // reconciliation), Pause's abort request makes it a paused one.
        const stopFacts = await logFacts(sessionId);
        const pausing = effectiveReason === "aborted" && stopFacts.abortPause;
        // The agent chat that cancelled or interrupted this turn: a watch it
        // armed here does not wake it to announce its own stop. After its
        // interrupt the queued message runs next, so the watch stays armed.
        const abortedBy = effectiveReason === "aborted" ? stopFacts.abortBySessionId : undefined;
        const interruptQueueId = abortedBy ? stopFacts.abortInterruptQueueId : undefined;
        const stoppedTurnId = ev.turnId ?? lastTurnId.get(sessionId) ?? ev.type;
        // Copied before the next await: the cache entry is mutated by later folds.
        const turnStart = stopFacts.openTurnStart && stopFacts.openTurnId === stoppedTurnId
          ? { ...stopFacts.openTurnStart }
          : undefined;
        // Background work the child still has when its turn completes, frozen
        // into the terminal fact: a parent's wake text is derived from it and
        // must replay identically on retry, whatever the child does later.
        const liveBackground = effectiveReason === "completed"
          ? liveBackgroundWork((await store.projection(sessionId)) ?? {})
          : undefined;
        const stopped = await persist(sessionId, "turn/stopped", {
          turnId: stoppedTurnId,
          reason: effectiveReason,
          ...(turnStart?.model ? { model: turnStart.model } : {}),
          ...(turnStart?.harnessId ? { harnessId: turnStart.harnessId } : {}),
          ...(turnStart ? { startedAt: turnStart.startedAt } : {}),
          ...(ev.error ? { error: ev.error } : {}),
          ...(ev.code ? { code: ev.code } : {}),
          ...(retry ? { retry: retry as unknown as JsonObject } : {}),
          ...(pausing ? { paused: true } : {}),
          ...(abortedBy ? { abortedBySessionId: abortedBy } : {}),
          ...(interruptQueueId ? { interruptQueueId } : {}),
          ...(liveBackground ? { background: liveBackground as unknown as JsonObject } : {}),
          ...(ev.outputLimit === true && effectiveReason === "completed" ? { outputLimit: true } : {}),
        }, { ignorable: true });
        // Replay hands back the persisted row: its flag is the fact.
        const paused = stopped !== undefined && (stopped.data as { paused?: unknown }).paused === true;
        if (sideEffects) {
          // One completed turn ages this session's cached tool output by one.
          deps.outputCache?.advanceTurn(sessionId);
          // Any non-limit terminal stop (completed / aborted / hard error)
          // supersedes a pending resume from an earlier limit stop.
          if (!retry) await clearResume(sessionId, "user");
          // The tool-watchdog nudge budget is spent per cut turn. A turn that
          // reached its own end proves the agent is moving, so the next
          // watchdog stop gets a fresh allowance.
          if (effectiveReason !== "aborted") toolTimeoutContinues.delete(sessionId);
          const stopFacts = await logFacts(sessionId);
          const requestsOpen = blockingRequestTotal(stopFacts) > 0;
          // A keep-alive was admitted only into an idle chat: it returns there.
          const nextStatus = stoppedStatus(keepAliveStop ? "completed" : effectiveReason, stopFacts, requestsOpen);
          // Copied before any await: the cache entry moves on with the log.
          const stopTurn: StopTurnFacts = {
            throughSeq: stopFacts.seq,
            lastUserMessage: stopFacts.lastUserMessage,
            lastStopSeq: stopFacts.lastStopSeq,
            previousStopSeq: stopFacts.previousStopSeq,
          };
          const factsThrough = factsDialogueThrough(stopFacts);
          // A native-command turn delivered no Polyth context, so the leg
          // still owes its first-prompt bootstrap to the next ordinary turn.
          let bootstrapOwed = stopFacts.turnContextFree;
          let through: number;
          if (factsThrough !== undefined) through = factsThrough;
          else {
            // A rewind hides part of the dialogue: only a replay can tell.
            const stopEvents = (await store.events(sessionId)).filter((event) => event.seq <= stopTurn.throughSeq);
            through = dialogueThrough(stopEvents);
            bootstrapOwed = stoppedTurnWasContextFree(stopEvents);
          }
          const stalePause = paused ? undefined : (await store.projection(sessionId))?.paused;
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            ({ paused: _stalePause, ...current }) => ({
              ...current,
              ...(current.runtimeLeg ? { runtimeLeg: {
                ...current.runtimeLeg,
                canonicalThroughSeq: through,
                bootstrap: bootstrapOwed ? current.runtimeLeg.bootstrap : "native-resume" as const,
              } } : {}),
              status: nextStatus,
              // Any other stop ends whatever pause is left (recorded below).
              ...(paused ? { paused: { at: stopped.time, stopSeq: stopped.seq } } : {}),
              updatedAt: Date.now(),
            }),
          );
          // A turn that ran without ending the pause (one no admission
          // started, such as a compaction's) ended it: the log says so too,
          // and whoever waits on it moves on.
          if (applied && stalePause) {
            await appendAndBroadcast(sessionId, SESSION_PAUSE_ENDED_EVENT, {
              outcome: "continued",
              stopSeq: stalePause.stopSeq,
              source: "turn",
            }, { ignorable: true });
            deps.notify?.pauseEnded?.(sessionId, "continued");
          }
          if (applied) {
            await finishStoppedTurn(sessionId, {
              ...(ev.turnId ? { turnId: ev.turnId } : {}),
              reason: effectiveReason,
              requestsOpen,
            });
          }
          if (applied && stopped && effectiveReason === "completed" && !paused && !requestsOpen && !retry) {
            await recordIncompleteTurn(sessionId, stopped, stopTurn);
          }
          // Background work held back by the limit wait reaches the agent now.
          if (!retry) releaseDeferredRuntimeWakes(sessionId);
          // A Relay chat whose member hit a limit moves to the next member and
          // retries now instead of waiting out the countdown. Detached: the
          // switch takes the session lock, the event path must not wait on it.
          if (applied && retry && !paused) {
            void relayRateLimitHandOver(sessionId, retry.resumeAt).catch((err) =>
              console.error(`[polyth] relay hand-over failed for ${sessionId}`, err));
          }
        }
        break;
      }
      case "permission/requested": {
        const { type: _t, ...reqData } = ev;
        const request: PermissionDecisionInput = {
          permission: ev.permission,
          patterns: ev.patterns,
          ...(ev.metadata ? { metadata: ev.metadata } : {}),
          ...(ev.tool ? { tool: ev.tool } : {}),
        };
        // Redacted preview + explicit scopes are generated BEFORE the request
        // event is appended so the log never sees raw metadata values.
        // With side effects, decide first: a Judgment hold must be on the
        // persisted preview, and the same outcome is reused below.
        let scopeOutcome: ScopeCheckOutcome | undefined;
        const decided = sideEffects
          ? await automaticPermissionResolution(sessionId, request, { onOutcome: (outcome) => { scopeOutcome = outcome; } })
          : null;
        const enriched: JsonObject = {
          ...(reqData as unknown as JsonObject),
          preview: withScopeCheckReason(buildPermissionPreview({
            ...request,
            workspaceRoots: await permissionWorkspaceRoots(await store.projection(sessionId)),
          }), scopeOutcome) as unknown as JsonObject,
          allowedScopes: [...PERMISSION_ALLOWED_SCOPES],
        };
        // Do not publish a permission request until the authoritative policy
        // has decided that human input is actually required. The canonical
        // request is still persisted first; successful automatic resolution
        // therefore remains truthful without ever opening a permission card.
        const requested = options.persist
          ? await persist(sessionId, "permission/requested", enriched, { ignorable: true })
          : await store.append(sessionId, "permission/requested", enriched, { ignorable: true });
        if (sideEffects) {
          const resolution = decided;
          if (resolution) {
            try {
              await replyPermissionCore(
                sessionId,
                ev.requestId,
                resolution.reply,
                undefined,
                resolution.auto,
              );
              break;
            } catch (error) {
              console.warn(
                `[polyth] ${resolution.auto ? "auto-accept" : "policy"} permission response remains unresolved for ${sessionId}`,
                error,
              );
              // A post-confirmation projection/mirror failure can throw after
              // permission/resolved is already durable. Never publish the
              // older request behind that confirmed resolution.
              if (!(await logFacts(sessionId)).openPermissions.has(ev.requestId)) break;
            }
          }
          // Automatic delivery failed, or policy requires a person. Only this
          // path publishes/mirrors the request and marks the session waiting.
          broadcast.event(requested);
          const current = await store.projection(sessionId);
          if (current?.status !== "unknown") {
            await applyRuntimeProjection(
              sessionId,
              runtimeEventSeq,
              (projection) => ({ ...projection, status: "waiting", updatedAt: Date.now() }),
            );
          }
          await mirrorRuntimeRequestToParent(sessionId, ev, requested.data);
          deps.notify?.attention(sessionId, "permission", ev.requestId);
          // Only a request no rule or automatic approval decided waits for a
          // person's decision. One whose decided answer failed to deliver (a
          // deny rule's reject included) is shown, but nothing may answer it
          // on the person's behalf.
          if (!resolution) deps.notify?.permissionWaiting?.(sessionId, ev.requestId);
        }
        break;
      }
      case "question/asked": {
        const request = ev.questions
          .map((question) => secureRequest(ev.requestId, question))
          .find((candidate): candidate is SecretRequestData => candidate !== null);
        if (request) {
          await persist(
            sessionId,
            "secret/requested",
            request as unknown as JsonObject,
            { ignorable: true },
          );
          if (sideEffects) {
            const applied = await applyRuntimeProjection(
              sessionId,
              runtimeEventSeq,
              (current) => ({ ...current, status: "waiting", updatedAt: Date.now() }),
            );
            if (applied) deps.notify?.attention(sessionId, "question");
          }
          break;
        }
        const { type: _t, ...qData } = ev;
        await persist(sessionId, "question/asked", qData as unknown as JsonObject, { ignorable: true });
        if (sideEffects) {
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            (current) => ({ ...current, status: "waiting", updatedAt: Date.now() }),
          );
          if (applied) {
            deps.notify?.attention(sessionId, "question", ev.requestId, ev.questions);
          }
        }
        break;
      }
      case "secret/requested": {
        const request: SecretRequestData = {
          requestId: ev.requestId,
          handle: ev.handle,
          label: ev.label,
          ...(ev.purpose ? { purpose: ev.purpose } : {}),
          ...(ev.kind ? { kind: ev.kind } : {}),
          existing: deps.secureSafe?.hasHandle(ev.handle) ?? ev.existing ?? false,
        };
        await persist(
          sessionId,
          "secret/requested",
          request as unknown as JsonObject,
          { ignorable: true },
        );
        if (sideEffects) {
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            (current) => ({ ...current, status: "waiting", updatedAt: Date.now() }),
          );
          if (applied) deps.notify?.attention(sessionId, "question");
        }
        break;
      }
      case "usage/recorded": {
        // Enrich provider-neutral usage with the canonical turn/harness context
        // before persistence. Older adapters may omit these fields; the Usage
        // collector still derives as much as the durable event stream allows.
        const currentProjection = await store.projection(sessionId);
        const runtime = sessionRuntime.get(sessionId);
        const turnId = ev.turnId ?? lastTurnId.get(sessionId);
        const harnessId = ev.harnessId ?? runtime?.harnessId ?? currentProjection?.resolvedHarnessId;
        const { type: _t, ...uData } = ev;
        await persist(sessionId, "usage/recorded", {
          ...uData as unknown as JsonObject,
          ...(turnId ? { turnId } : {}),
          ...(harnessId ? { harnessId } : {}),
          ...(ev.agentKind || currentProjection?.parentId
            ? {
                agentKind: ev.agentKind
                  ?? (currentProjection?.parentId && !currentProjection?.forkOf ? "subagent" : "main"),
              }
            : {}),
        }, { ignorable: true });
        if (sideEffects) {
          const applied = await applyRuntimeProjection(
            sessionId,
            runtimeEventSeq,
            (proj) => {
              const next: SessionProjection = {
                ...proj,
                tokenTotals: {
                  input: (proj.tokenTotals?.input ?? 0) + ev.tokens.input,
                  output: (proj.tokenTotals?.output ?? 0) + ev.tokens.output,
                  ...(ev.tokens.reasoning ? { reasoning: (proj.tokenTotals?.reasoning ?? 0) + ev.tokens.reasoning } : {}),
                  ...(ev.tokens.cacheRead !== undefined ? { cacheRead: (proj.tokenTotals?.cacheRead ?? 0) + ev.tokens.cacheRead } : {}),
                  ...(ev.tokens.cacheWrite !== undefined ? { cacheWrite: (proj.tokenTotals?.cacheWrite ?? 0) + ev.tokens.cacheWrite } : {}),
                },
                ...(ev.cost !== undefined
                  ? { costTotal: (proj.costTotal ?? 0) + ev.cost }
                  : {}),
                updatedAt: Date.now(),
              };
              return next;
            },
          );
          if (applied) {
            hooks.onUsage?.(sessionId, ev.tokens);
            scheduleQuietTurnCheck(sessionId);
          }
        }
        break;
      }
      case "context/updated": {
        if (sideEffects) {
          const proj = await store.projection(sessionId);
          const binding = proj?.runtimeBinding;
          const harnessId = sessionRuntime.get(sessionId)?.harnessId ?? proj?.resolvedHarnessId ?? "";
          const generation = binding?.generation ?? 0;
          const usedTokens = ev.usedTokens;
          const limitTokens = ev.limitTokens;
          const remainingTokens = ev.remainingTokens ?? (
            limitTokens !== undefined && usedTokens !== undefined
              ? Math.max(0, limitTokens - usedTokens)
              : undefined
          );
          const fraction = ev.fraction ?? (
            limitTokens !== undefined && limitTokens > 0 && usedTokens !== undefined
              ? usedTokens / limitTokens
              : undefined
          );
          const state: ContextWindowState = {
            source: ev.source,
            updatedAt: ev.updatedAt,
            ...(usedTokens !== undefined ? { usedTokens } : {}),
            ...(limitTokens !== undefined ? { limitTokens } : {}),
            ...(remainingTokens !== undefined ? { remainingTokens } : {}),
            ...(fraction !== undefined ? { fraction } : {}),
            ...(ev.compaction ? { compaction: ev.compaction } : {}),
            ...(harnessId ? { harnessId } : {}),
            ...(generation !== undefined ? { generation } : {}),
          };
          upsertRuntimeFeatureState(sessionId, {
            harnessId,
            generation,
            contextWindow: state,
            contextWindowModel: proj?.model,
          });
          if (proj) publishProjection(proj);
        }
        break;
      }
      case "tool/progress": {
        // Ephemeral by contract: no persist(), no log row, no replay. Admitted
        // turn only (the v2 observation path is not otherwise fenced).
        const callId = typeof ev.callId === "string" ? ev.callId : "";
        if (sideEffects && callId
          && (admitting.has(sessionId) || lastTurnId.has(sessionId) || await runtimeTurnAdmitted(sessionId))) {
          noteToolActivity(sessionId, callId);
          broadcast.toolProgress?.(sessionId, callId, Number.isFinite(ev.at) ? ev.at : Date.now());
        }
        break;
      }
      case "runtime/prompt-suggestion": {
        const suggestion = typeof ev.suggestion === "string" ? ev.suggestion.trim().slice(0, PROMPT_SUGGESTION_MAX) : "";
        if (sideEffects && suggestion) {
          const proj = await store.projection(sessionId);
          // A hint for an idle composer only: one that lands while a turn
          // already runs again would describe a stale state.
          if (proj && proj.status !== "working") {
            rememberPromptSuggestion(sessionId, suggestion);
            publishProjection(proj);
          }
        }
        break;
      }
      case "runtime/wake-requested": {
        const text = typeof ev.text === "string" ? ev.text.trim().slice(0, RUNTIME_WAKE_TEXT_MAX) : "";
        const wakeId = typeof ev.wakeId === "string" ? ev.wakeId : "";
        if (sideEffects && text && wakeId) requestRuntimeWake(sessionId, wakeId, text);
        break;
      }
      case "runtime/background-tasks": {
        if (sideEffects) await noteBackgroundTasks(sessionId, ev.tasks, ev.lost);
        break;
      }
      case "runtime/commands-changed": {
        if (sideEffects) {
          const proj = await store.projection(sessionId);
          const rt = sessionRuntime.get(sessionId);
          const harnessId = rt?.harnessId ?? proj?.resolvedHarnessId ?? "";
          const generation = proj?.runtimeBinding?.generation ?? 0;
          const prev = runtimeFeatureState.get(sessionId);
          upsertRuntimeFeatureState(sessionId, {
            harnessId,
            generation,
            commands: [...ev.commands],
            nativeCommandsRevision: (prev?.nativeCommandsRevision ?? 0) + 1,
          });
          if (proj) publishProjection(proj);
        }
        break;
      }
      case "session/compacted": {
        const { type: _t, ...data } = ev;
        const contextFraction = runtimeFeatureState.get(sessionId)?.contextWindow?.fraction;
        await persist(
          sessionId,
          "session/compacted",
          { ...data, ...(contextFraction !== undefined ? { contextFraction } : {}) } as unknown as JsonObject,
          { ignorable: true, producerPlugin: sessionRuntime.get(sessionId)?.harnessId ? `backend-${sessionRuntime.get(sessionId)!.harnessId}` : "runtime" },
        );
        if (sideEffects) {
          nativeCompactionFallbacks.delete(sessionId);
          await publishCompactionState(sessionId, { active: false, lastAt: Date.now() });
          endCompaction(sessionId);
        }
        break;
      }
      case "session/compaction-failed": {
        await persist(
          sessionId,
          "session/compaction-failed",
          {
            strategy: "runtime",
            error: ev.error ?? "the runtime could not compact the conversation",
            ...(sideEffects && nativeCompactionFallbacks.has(sessionId) && compactions.has(sessionId) ? { fallback: "polyth" } : {}),
          },
          { ignorable: true, producerPlugin: sessionRuntime.get(sessionId)?.harnessId ? `backend-${sessionRuntime.get(sessionId)!.harnessId}` : "runtime" },
        );
        if (sideEffects) {
          // A requested compaction the harness could not finish continues as
          // a Polyth one; the queue stays held until that ends.
          if (nativeCompactionFallbacks.delete(sessionId) && compactions.has(sessionId)) {
            compactAfterNativeFailure(sessionId, ev.error ?? "the runtime could not compact the conversation");
            break;
          }
          await publishCompactionState(sessionId, { active: false });
          endCompaction(sessionId);
        }
        break;
      }
      case "compaction/part-recorded": {
        const { type: _t, ...data } = ev;
        await persist(
          sessionId,
          "compaction/part-recorded",
          data as unknown as JsonObject,
          { ignorable: true, producerPlugin: sessionRuntime.get(sessionId)?.harnessId ? `backend-${sessionRuntime.get(sessionId)!.harnessId}` : "runtime" },
        );
        break;
      }
      default: {
        // model-visible payloads pass through verbatim (minus the envelope `type`)
        const { type: _t, ...rest } = ev;
        if (sideEffects && ev.type === "assistant/message" && ev.text.trim()) {
          let parts = turnReply.get(sessionId);
          if (!parts) turnReply.set(sessionId, (parts = new Map()));
          parts.set(ev.partId, ev.text);
        }
        await persist(sessionId, ev.type, rest as unknown as JsonObject);
        if (sideEffects && ev.type === "assistant/message" && ev.text.trim()) {
          scheduleQuietTurnCheck(sessionId);
          if (autoTitleFilesOnly.has(sessionId)) {
            void nameFilesOnlySession(sessionId, ev.text)
              .catch((error) => console.warn("[polyth] naming a files-only session failed", error));
          }
        }
      }
    }
    if (sideEffects) await updateToolWatchdog(sessionId, ev);
    if (sideEffects && (ev.type === "permission/requested" || ev.type === "question/asked" || ev.type === "secret/requested")) {
      // Detached: the stop takes the session lock, which the event path must not wait on.
      void stopArchivedTurnWaitingOnPerson(sessionId)
        .catch((error) => console.warn(`[polyth] could not stop the waiting turn of archived session ${sessionId}`, error));
    }
  };

  const captureRuntimeEvent = async (
    sessionId: string,
    event: RuntimeEvent,
  ): Promise<CanonicalEventInput[]> => {
    const captured: CanonicalEventInput[] = [];
    await onRuntimeEvent(sessionId, event, {
      sideEffects: false,
      persist: async (_sessionId, type, data, options) => {
        captured.push({ type, data, ...options });
        return undefined as unknown as SessionEvent;
      },
    });
    return captured;
  };

  interface PreparedRuntimeObservation {
    observation: RuntimeObservation;
    batches: CanonicalEventInput[][];
    input: ObservationIngestionInput;
  }



  const prepareRuntimeObservationAgainstBinding = async (
    sessionId: string,
    observation: RuntimeObservation,
    binding: PersistedRuntimeBinding | undefined,
  ): Promise<PreparedRuntimeObservation | undefined> => {
    if (!observationMatchesCurrentBinding(binding, observation)) return undefined;

    const batches: CanonicalEventInput[][] = [];
    for (const event of observation.events) {
      batches.push(await captureRuntimeEvent(sessionId, event));
    }
    const canonicalEvents = batches.flat();
    if (observation.uncertainty) {
      canonicalEvents.push({
        type: "reconciliation/uncertainty-recorded",
        data: {
          entityKey: observation.entityKey,
          code: observation.uncertainty.code,
          message: observation.uncertainty.message,
        },
        ignorable: true,
        producerPlugin: sessionRuntime.get(sessionId)?.harnessId
          ? `backend-${sessionRuntime.get(sessionId)!.harnessId}`
          : "runtime",
      });
    }
    return {
      observation,
      batches,
      input: observationIngestionInput(sessionId, observation, canonicalEvents),
    };
  };

  const prepareRuntimeObservation = async (
    sessionId: string,
    observation: RuntimeObservation,
  ): Promise<PreparedRuntimeObservation | undefined> => {
    const projection = await store.projection(sessionId);
    return prepareRuntimeObservationAgainstBinding(
      sessionId,
      observation,
      projection?.runtimeBinding,
    );
  };

  const applyRuntimeObservationResult = async (
    sessionId: string,
    prepared: PreparedRuntimeObservation,
    ingested: ObservationIngestionResult,
  ): Promise<void> => {
    const { observation, batches } = prepared;
    if (ingested.kind === "duplicate") {
      // The original semantic observation already drove projection effects.
      // Its returned durable events are references to that first application,
      // not a new canonical batch to consume or broadcast again.
      return;
    }
    // v2 observations are not admission-fenced; spawn timing counts only
    // content that arrives while a Polyth turn is admitted or live.
    const spawnTurnLive = ingested.kind === "applied"
      && (admitting.has(sessionId) || lastTurnId.has(sessionId));

    let persistedIndex = 0;
    for (let index = 0; index < observation.events.length; index += 1) {
      const expectedCount = batches[index]!.length;
      if (expectedCount === 0) {
        // Projection-only telemetry (context/updated, runtime/commands-changed)
        // never becomes a canonical row. Still apply side effects after ingest
        // records the observation identity, otherwise occupancy and native
        // catalogs die once adapters emit through onObservation.
        // A suppressed duplicate turn/stopped also captures as empty — that
        // is not telemetry. Replaying it would relabel an explicit abort as
        // failed when OpenCode later emits session.error.
        const event = observation.events[index]!;
        if (event.type === "context/updated" || event.type === "runtime/commands-changed" || event.type === "runtime/prompt-suggestion" || event.type === "runtime/wake-requested" || event.type === "tool/progress" || event.type === "runtime/background-tasks") {
          await onRuntimeEvent(sessionId, event, {
            persist: async () => undefined as unknown as SessionEvent,
          });
        }
        continue;
      }
      const runtimeEventSeq = Math.max(
        ...ingested.events
          .slice(persistedIndex, persistedIndex + expectedCount)
          .map((event) => event.seq),
      );
      let used = 0;
      const deferPermissionBroadcast = observation.events[index]!.type === "permission/requested";
      await onRuntimeEvent(sessionId, observation.events[index]!, {
        persist: async (_sessionId, type) => {
          const persisted = ingested.events[persistedIndex++];
          if (!persisted || persisted.type !== type || used >= expectedCount) {
            throw new Error("runtime observation canonical batch did not match its persisted events");
          }
          used += 1;
          if (ingested.kind === "applied" && !deferPermissionBroadcast) broadcast.event(persisted);
          return persisted;
        },
        runtimeEventSeq,
      });
      if (used !== expectedCount) {
        throw new Error("runtime observation did not consume its complete canonical batch");
      }
    }
    const uncertainty = observation.uncertainty
      ? ingested.events[persistedIndex++]
      : undefined;
    if (
      observation.uncertainty
      && uncertainty?.type !== "reconciliation/uncertainty-recorded"
    ) {
      throw new Error("runtime observation uncertainty did not match its persisted event");
    }
    if (uncertainty && ingested.kind === "applied") broadcast.event(uncertainty);
    if (persistedIndex !== ingested.events.length) {
      throw new Error("runtime observation left persisted events unconsumed");
    }
    if (spawnTurnLive) noteSpawnRuntimeContent(sessionId, observation.events);
  };

  const ingestRuntimeObservation = async (
    sessionId: string,
    observation: RuntimeObservation,
  ): Promise<void> => {
    const prepared = await prepareRuntimeObservation(sessionId, observation);
    if (!prepared) return;
    const ingested = await durable.ingestObservation(prepared.input);
    await applyRuntimeObservationResult(sessionId, prepared, ingested);
  };


  const ingestStreamingRuntimeObservationBatch = async (
    sessionId: string,
    observations: readonly RuntimeObservation[],
  ): Promise<void> => {
    if (observations.length === 0) return;
    if (observations.length === 1) {
      await ingestRuntimeObservation(sessionId, observations[0]!);
      return;
    }
    const binding = (await store.projection(sessionId))?.runtimeBinding;
    const prepared: PreparedRuntimeObservation[] = [];
    for (const observation of observations) {
      const next = await prepareRuntimeObservationAgainstBinding(
        sessionId,
        observation,
        binding,
      );
      if (next) prepared.push(next);
    }
    if (prepared.length === 0) return;
    if (prepared.length === 1) {
      const ingested = await durable.ingestObservation(prepared[0]!.input);
      await applyRuntimeObservationResult(sessionId, prepared[0]!, ingested);
      return;
    }
    // ingestSnapshot is the store's existing multi-observation transaction.
    // Using it here preserves every observation identity, checkpoint, cursor
    // and canonical seq while avoiding one SQLite transaction per tiny delta.
    const results = await durable.ingestSnapshot({
      sessionId,
      observations: prepared.map((item) => item.input),
    });
    for (let index = 0; index < prepared.length; index += 1) {
      await applyRuntimeObservationResult(
        sessionId,
        prepared[index]!,
        results.observations[index]!,
      );
    }
  };

  const OBSERVATION_STREAM_BATCH_MS = 50;
  const OBSERVATION_STREAM_BATCH_MAX = 256;
  interface ObservationStreamPending {
    observations: RuntimeObservation[];
    timer: NodeJS.Timeout | null;
    lastFlushAt: number | null;
  }
  const observationStreamPending = new Map<string, ObservationStreamPending>();

  const takeObservationStreamBatch = (sessionId: string): RuntimeObservation[] => {
    const state = observationStreamPending.get(sessionId);
    if (!state || state.observations.length === 0) return [];
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    const observations = state.observations;
    state.observations = [];
    state.lastFlushAt = Date.now();
    return observations;
  };

  const dispatchRuntimeObservations = (
    sessionId: string,
    rt: AgentRuntime,
    wireGeneration: number,
    observations: readonly RuntimeObservation[],
  ): void => {
    if (observations.length === 0) return;
    void withSessionLock(sessionId, async () => {
      if (sessionRuntime.get(sessionId) !== rt
        || sessionWireGeneration.get(sessionId) !== wireGeneration) return;
      // No turn-admission fence here: an observation is a revisioned durable
      // entity owned by reconciliation, and restart recovery re-derives a turn
      // Polyth had lost. See runtimeTurnAdmitted.
      let streamed: RuntimeObservation[] = [];
      const flushStreamed = async (): Promise<void> => {
        if (streamed.length === 0) return;
        const batch = streamed;
        streamed = [];
        await ingestStreamingRuntimeObservationBatch(sessionId, batch);
      };
      for (const observation of observations) {
        if (isStreamingRuntimeObservation(observation)) {
          streamed.push(observation);
          continue;
        }
        await flushStreamed();
        await ingestRuntimeObservation(sessionId, observation);
      }
      await flushStreamed();
    }).catch((err) => {
      console.error(`[polyth] runtime observation handling failed for ${sessionId}`, err);
    });
  };

  const enqueueRuntimeObservation = (
    sessionId: string,
    rt: AgentRuntime,
    wireGeneration: number,
    observation: RuntimeObservation,
  ): void => {
    let state = observationStreamPending.get(sessionId);
    if (!state) {
      state = { observations: [], timer: null, lastFlushAt: null };
      observationStreamPending.set(sessionId, state);
    }

    if (!isStreamingRuntimeObservation(observation)) {
      const pending = takeObservationStreamBatch(sessionId);
      dispatchRuntimeObservations(sessionId, rt, wireGeneration, [...pending, observation]);
      return;
    }

    state.observations.push(observation);
    const current = Date.now();
    if (
      state.lastFlushAt === null
      || current - state.lastFlushAt >= OBSERVATION_STREAM_BATCH_MS
      || state.observations.length >= OBSERVATION_STREAM_BATCH_MAX
    ) {
      dispatchRuntimeObservations(
        sessionId,
        rt,
        wireGeneration,
        takeObservationStreamBatch(sessionId),
      );
      return;
    }

    if (!state.timer) {
      const delay = Math.max(0, OBSERVATION_STREAM_BATCH_MS - (current - state.lastFlushAt));
      state.timer = setTimeout(() => {
        state!.timer = null;
        dispatchRuntimeObservations(
          sessionId,
          rt,
          wireGeneration,
          takeObservationStreamBatch(sessionId),
        );
      }, delay);
      state.timer.unref?.();
    }
  };

  const LEGACY_STREAM_CHECKPOINT_MAX_DELTAS = 256;
  type LegacyStreamEvent = StreamChunk;
  interface LegacyStreamPending {
    /** Consecutive deltas merged into checkpoint runs (streamCoalesce.ts). */
    checkpoints: StreamCheckpointState;
    timer: NodeJS.Timeout | null;
    lastFlushAt: number | null;
  }
  const legacyStreamPending = new Map<string, LegacyStreamPending>();

  const isLegacyStreamEvent = (event: RuntimeEvent): event is LegacyStreamEvent =>
    isStreamChunk(event);

  const takeLegacyStreamBatch = (sessionId: string): LegacyStreamEvent[] => {
    const state = legacyStreamPending.get(sessionId);
    if (!state || state.checkpoints.checkpoints.length === 0) return [];
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.lastFlushAt = Date.now();
    return takeStreamCheckpoints(state.checkpoints);
  };

  /** A legacy-protocol leg may only write turn content into a session that has
   *  a live admitted turn. The durable log is the authority; the in-memory
   *  admission flags may only make this more permissive, so a leg is never
   *  fenced while its own turn is legitimately in flight.
   *
   *  The v2 observation path is deliberately not fenced: every fact it carries
   *  is journaled as a revisioned durable entity owned by reconciliation, and
   *  restart recovery legitimately re-derives a turn Polyth had lost. Fencing it
   *  would drop recovered work. See the boundary note in the architecture doc. */
  const runtimeTurnAdmitted = async (sessionId: string): Promise<boolean> => {
    if (lastTurnId.has(sessionId) || admitting.has(sessionId)) return true;
    // Reached once per refused event while a leg streams outside a turn, so
    // read the cached facts rather than replaying the log each time.
    return Boolean((await logFacts(sessionId)).openTurnId);
  };

  const noteUnadmittedContent = (sessionId: string, types: readonly string[]): void => {
    const total = (unadmittedContentFences.get(sessionId) ?? 0) + types.length;
    unadmittedContentFences.set(sessionId, total);
    const first = total === types.length;
    if (first || total % 50 < types.length) {
      console.warn(
        `[polyth] refused ${total} unadmitted runtime event(s) for ${sessionId}`
        + ` (first: ${types[0]}) — the runtime leg is streaming outside a Polyth turn`,
      );
    }
  };

  /** Split one ingress batch into what may become canonical history. Turn
   *  content needs an admitted turn; bookkeeping that no turn owns never does.
   *  `turnAdmitted` is read once per batch: the log read is not free and a
   *  streaming batch can carry hundreds of observations. */
  const admitRuntimeBatch = (
    sessionId: string,
    events: readonly RuntimeEvent[],
    turnAdmitted: boolean,
  ): RuntimeEvent[] => {
    if (runtimeBatchAdmitsTurnContent(events, turnAdmitted)) return [...events];
    const refused = events.filter((event) => runtimeEventHasTurnContent(event.type));
    if (refused.length > 0) noteUnadmittedContent(sessionId, refused.map((event) => event.type));
    return events.filter((event) => !runtimeEventHasTurnContent(event.type));
  };

  const persistLegacyStreamBatch = async (
    sessionId: string,
    events: readonly LegacyStreamEvent[],
  ): Promise<void> => {
    if (events.length === 0) return;
    if (!store.appendBatch || events.length === 1) {
      for (const event of events) await onRuntimeEvent(sessionId, event);
      return;
    }
    const inputs: CanonicalEventInput[] = events.map((event) => {
      const { type, ...data } = event;
      return { type, data: data as unknown as JsonObject };
    });
    const persisted = await store.appendBatch(sessionId, inputs);
    for (const event of persisted) broadcast.event(event);
  };

  const dispatchLegacyRuntimeEvents = (
    sessionId: string,
    rt: AgentRuntime,
    wireGeneration: number,
    events: readonly RuntimeEvent[],
  ): void => {
    if (events.length === 0) return;
    void withSessionLock(sessionId, async () => {
      if (sessionRuntime.get(sessionId) !== rt
        || sessionWireGeneration.get(sessionId) !== wireGeneration) return;
      const turnAdmitted = await runtimeTurnAdmitted(sessionId);
      const admitted = admitRuntimeBatch(sessionId, events, turnAdmitted);
      if (admitted.length === 0) return;
      let streamed: LegacyStreamEvent[] = [];
      const flushStreamed = async (): Promise<void> => {
        if (streamed.length === 0) return;
        const batch = streamed;
        streamed = [];
        await persistLegacyStreamBatch(sessionId, batch);
      };
      for (const event of admitted) {
        if (isLegacyStreamEvent(event)) {
          streamed.push(event);
          continue;
        }
        await flushStreamed();
        await onRuntimeEvent(sessionId, event);
      }
      await flushStreamed();
      // Refused (unadmitted) content was filtered out above.
      noteSpawnRuntimeContent(sessionId, admitted);
    }).catch((err) => {
      console.error(`[polyth] runtime event handling failed for ${sessionId}`, err);
    });
  };

  const enqueueLegacyRuntimeEvent = (
    sessionId: string,
    rt: AgentRuntime,
    wireGeneration: number,
    event: RuntimeEvent,
  ): void => {
    let state = legacyStreamPending.get(sessionId);
    if (!state) {
      state = { checkpoints: emptyStreamCheckpoints(), timer: null, lastFlushAt: null };
      legacyStreamPending.set(sessionId, state);
    }

    if (!isLegacyStreamEvent(event)) {
      const pending = takeLegacyStreamBatch(sessionId);
      // A non-stream event is a barrier: its pending run is persisted before it,
      // and the next delta starts a new window, so a segment's first token after
      // a tool call / turn boundary still lands immediately (exact TTFT).
      state.lastFlushAt = null;
      dispatchLegacyRuntimeEvents(sessionId, rt, wireGeneration, [...pending, event]);
      return;
    }

    // Streamed deltas are merged into checkpoint runs instead of one durable
    // row per token (streamCoalesce.ts): the run is taken and persisted at the
    // checkpoint window, at the character cap, or on the raw-delta bound — and
    // before any non-stream event, so journal order is untouched.
    const current = Date.now();
    const overflowed = pushStreamDelta(state.checkpoints, event);
    if (
      overflowed
      || state.checkpoints.deltas >= LEGACY_STREAM_CHECKPOINT_MAX_DELTAS
      || state.lastFlushAt === null
      || current - state.lastFlushAt >= STREAM_CHECKPOINT_MS
    ) {
      dispatchLegacyRuntimeEvents(sessionId, rt, wireGeneration, takeLegacyStreamBatch(sessionId));
      return;
    }

    if (!state.timer) {
      const delay = streamCheckpointDelay(state.lastFlushAt, current);
      state.timer = setTimeout(() => {
        state!.timer = null;
        dispatchLegacyRuntimeEvents(sessionId, rt, wireGeneration, takeLegacyStreamBatch(sessionId));
      }, delay);
      state.timer.unref?.();
    }
  };

  const wire = (sessionId: string, rt: AgentRuntime) => {
    if (sessionRuntime.has(sessionId)) return;
    const wireGeneration = (sessionWireGeneration.get(sessionId) ?? 0) + 1;
    sessionWireGeneration.set(sessionId, wireGeneration);
    sessionRuntime.set(sessionId, rt);
    touchSessionRuntime(sessionId);
    sessionRuntimeTurned.delete(sessionId);
    runtimes.bindSession?.(sessionId, rt);
    wireTokens.set(sessionId, Symbol());
    sessionEventSubs.set(sessionId, rt.onEvent((sid, ev) => {
      if (sid !== sessionId
        || sessionRuntime.get(sid) !== rt
        || sessionWireGeneration.get(sid) !== wireGeneration) return;
      touchSessionRuntime(sid);
      enqueueLegacyRuntimeEvent(sid, rt, wireGeneration, ev);
    }));
    if (runtimeSubs.has(rt)) return;
    const subscriptions: Disposable[] = [];
    if (rt.onObservation) {
      subscriptions.push(rt.onObservation((sid, observation) => {
        const wireGeneration = sessionWireGeneration.get(sid);
        if (sessionRuntime.get(sid) !== rt || wireGeneration === undefined) return;
        touchSessionRuntime(sid);
        enqueueRuntimeObservation(sid, rt, wireGeneration, observation);
      }));
    }
    if (rt.onLifecycle) {
      subscriptions.push(rt.onLifecycle((notification: RuntimeLifecycleNotification) => {
        if (notification.type !== "stream-disconnected"
          && notification.type !== "stream-connected"
          && notification.type !== "endpoint-replaced") return;
        for (const [sid, wired] of sessionRuntime) {
          if (wired !== rt) continue;
          const wireGeneration = sessionWireGeneration.get(sid);
          void (async () => {
            const reconciled = await withSessionLock(sid, async () => {
              if (sessionRuntime.get(sid) !== rt || sessionWireGeneration.get(sid) !== wireGeneration) return;
              const projection = await store.projection(sid);
              if (!projection) return;
              await reconcileSession(sid, projection, rt, notification.type);
              return true;
            });
            // Do not re-enter the non-reentrant session lock during recovery.
            if (reconciled) await recoverOwnedEpochIfWorkPending(sid);
          })().catch((err) => {
            console.error(`[polyth] runtime lifecycle reconciliation failed for ${sid}`, err);
          });
        }
      }));
    }
    runtimeSubs.set(rt, subscriptions);
  };

  const unwire = async (sessionId: string): Promise<void> => {
    clearQuietTurnCheck(sessionId);
    // Fence callbacks synchronously before the first await. Anything already
    // accepted into a stream buffer is still drained below; anything arriving
    // after this point belongs to a retired wire generation and is ignored.
    const rt = sessionRuntime.get(sessionId);
    sessionWireGeneration.set(sessionId, (sessionWireGeneration.get(sessionId) ?? 0) + 1);
    sessionEventSubs.get(sessionId)?.dispose();
    sessionEventSubs.delete(sessionId);
    sessionLastActivity.delete(sessionId);
    sessionRuntimeTurned.delete(sessionId);
    if (rt) {
      runtimes.unbindSession?.(sessionId, rt);
      sessionRuntime.delete(sessionId);
    }

    // A runtime can be released/replaced inside the checkpoint window.
    // Preserve already-accepted model output before dropping volatile state.
    const pendingStream = takeLegacyStreamBatch(sessionId);
    await persistLegacyStreamBatch(sessionId, pendingStream);
    legacyStreamPending.delete(sessionId);
    const pendingObservations = takeObservationStreamBatch(sessionId);
    await ingestStreamingRuntimeObservationBatch(sessionId, pendingObservations);
    observationStreamPending.delete(sessionId);
    await detachBackgroundTasks(sessionId);

    clearRuntimeFeatureState(sessionId);
    materializationFailures.delete(sessionId);
    wireTokens.delete(sessionId);
    clearSessionToolWatchdogs(sessionId);
    toolTimeoutContinues.delete(sessionId);
    deferredToolTimeoutContinues.delete(sessionId);
    clearReconcileRetry(sessionId);
    unadmittedContentFences.delete(sessionId);
    turnReply.delete(sessionId);
    behaviorLogged.delete(sessionId);
    if (!rt) return;
    for (const wired of sessionRuntime.values()) if (wired === rt) return;
    for (const subscription of runtimeSubs.get(rt) ?? []) subscription.dispose();
    runtimeSubs.delete(rt);
  };
  runtimes.onEvict?.(async (runtime) => {
    for (const [sessionId, wired] of [...sessionRuntime]) {
      if (wired === runtime) await unwire(sessionId);
    }
  });

  /** Every event of these types, through the indexed read: what a send needs
   *  to look up must not cost a parse of the session's whole log. */
  const eventsOfTypeList = async (sessionId: string, types: readonly string[]): Promise<SessionEvent[]> => {
    if (!store.eventsOfTypes) {
      const wanted = new Set(types);
      return (await store.events(sessionId)).filter((event) => wanted.has(event.type));
    }
    const through = await store.latestSeq(sessionId);
    const found: SessionEvent[] = [];
    for (let after = 0; ;) {
      const page = await store.eventsOfTypes(sessionId, types, after, through, 500);
      found.push(...page);
      if (page.length < 500) return found;
      after = page.at(-1)!.seq;
    }
  };


  /** Whether the dialogue moved past what the native leg has seen. Asked on every
   *  send with no rewind pending, when the usual answer is one indexed query. */
  const runtimeLegIsStale = async (sessionId: string, canonicalThroughSeq: number | undefined): Promise<boolean> => {
    if (canonicalThroughSeq !== undefined && store.eventsOfTypes) {
      const newer = await store.eventsOfTypes(
        sessionId,
        ["user/message", "assistant/message"],
        canonicalThroughSeq,
        await store.latestSeq(sessionId),
        1,
      );
      if (newer.length === 0) return false;
    }
    const through = factsDialogueThrough(await logFacts(sessionId));
    return canonicalThroughSeq !== (through ?? dialogueThrough(await store.events(sessionId)));
  };

  const runtimeFor = async (projection: SessionProjection, cwd: string, targetHarnessId?: string): Promise<AgentRuntime> => {
    const runtime = runtimes.forSession
      ? await runtimes.forSession(projection, cwd, targetHarnessId)
      : await runtimes.forProject(projection.projectId, cwd);
    // Private sessions are a harness setting. The projection records whether
    // the native leg this runtime runs is private (its transcript is not in
    // the harness's own history, so it cannot be resumed from there); a leg on
    // another harness follows that harness's setting and updates the mark.
    if ((runtime.privateSession === true) !== (projection.privateSession === true)) {
      await updateProjectionQuietly(projection.id, { privateSession: runtime.privateSession === true ? true : undefined });
    }
    return runtime;
  };

  // ---------------------------------------------------------------- conversations
  // A conversation is a canonical session with no runtime and no agent. People
  // exchange `person/message` events; an ordinary agent session is started
  // from selected messages. Every runtime path must therefore refuse it.
  const CONVERSATION_NO_AGENT = "A conversation has no agent. Start a session from its messages.";
  const conversationRefusal = (): Error => Object.assign(
    new Error(CONVERSATION_NO_AGENT),
    { code: "invalid-input" },
  );
  const assertHasAgent = (projection: SessionProjection | undefined): void => {
    if (isConversation(projection)) throw conversationRefusal();
  };
  const assertAgentSession = async (sessionId: string): Promise<void> =>
    assertHasAgent(await store.projection(sessionId));
  const conversationStartFor = async (
    conversationId: string,
    clientOperationId: string | undefined,
  ): Promise<StartSessionFromConversationResult | undefined> => {
    if (!clientOperationId) return undefined;
    const events = await store.events(conversationId);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]!;
      if (event.type !== CONVERSATION_SESSION_STARTED_EVENT) continue;
      if ((event.data as { clientOperationId?: unknown }).clientOperationId !== clientOperationId) continue;
      const result = conversationStartFromEvent(event);
      if (result) return result;
    }
    return undefined;
  };

  // A brand-new session's first runtime acquisition can lose a race with a
  // transient condition instead of a genuine absence: a configuration
  // replacement fences runtime creation, or the harness process is still
  // starting/answering on first launch. Those are not the user's mistake and
  // must not settle the create as a rejected, failed session — wait the fence
  // out briefly, then acquire again. Terminal refusals (shutdown, identity
  // recovery, unsupported setup) are never retried here.
  const RUNTIME_ACQUIRE_RETRY_MS: readonly number[] = deps.runtimeAcquireRetryMs
    ?? [300, 700, 1_500, 3_000, 5_000];
  const TRANSIENT_RUNTIME_ACQUIRE_CODES = new Set([
    "restart-deferred",
    "runtime-unavailable",
    "backend-not-ready",
    "runtime-unresponsive",
    "harness-transport",
    "unavailable",
  ]);
  const transientRuntimeAcquire = (error: unknown): boolean => {
    const code = typeof error === "object" && error !== null
      && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "";
    return TRANSIENT_RUNTIME_ACQUIRE_CODES.has(code);
  };
  const runtimeForWithReadinessRetry = async (
    projection: SessionProjection,
    cwd: string,
    targetHarnessId?: string,
  ): Promise<AgentRuntime> => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await runtimeFor(projection, cwd, targetHarnessId);
      } catch (error) {
        if (attempt >= RUNTIME_ACQUIRE_RETRY_MS.length || !transientRuntimeAcquire(error)) throw error;
        await new Promise<void>((resolve) => setTimeout(resolve, RUNTIME_ACQUIRE_RETRY_MS[attempt]!));
      }
    }
  };


  const runtimeAttachedForRelease = async (
    sessionId: string,
    projection: SessionProjection,
    cwd: string,
  ): Promise<{ runtime: AgentRuntime; projection: SessionProjection }> => {
    const wired = sessionRuntime.get(sessionId);
    if (wired) return { runtime: wired, projection };
    if (!projection.backendSessionId || !projection.runtimeBinding) {
      throw Object.assign(new Error("the current execution identity is incomplete"), { code: "binding-mismatch" });
    }
    const runtime = await runtimeFor(projection, cwd);
    // A newly constructed facade has no in-memory native session identity.
    // Validate only the immutable location here, then reattach the exact
    // persisted backend session before asking it to produce an authority
    // release proof. A managed runtime restart can legitimately have a new
    // generation-only authority; releaseExecution verifies its durable receipt
    // for the prior authority, while ordinary session reuse must reject it.
    const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
    if (!endpoint
      || resolve(endpoint.location.directory) !== resolve(projection.runtimeBinding.location.directory)
      || (endpoint.location.workspace ?? "") !== (projection.runtimeBinding.location.workspace ?? "")) {
      throw Object.assign(new Error("release runtime does not match the persisted execution location"), {
        code: "binding-mismatch",
      });
    }
    const attachedBackendId = await boundedRuntimeAwait(
      runtime.ensureSession({
        projectId: projection.projectId,
        title: projection.title,
        titleSource: projection.titleSource,
        sessionId,
        cwd,
        backendSessionId: projection.backendSessionId,
        ...(projection.model ? { model: projection.model } : {}),
        ...(projection.agent ? { agent: projection.agent } : {}),
      }),
      `reattach-for-release:${sessionId}`,
    );
    if (attachedBackendId !== projection.backendSessionId) {
      throw Object.assign(new Error("runtime reattached a different backend execution"), {
        code: "binding-mismatch",
      });
    }
    return { runtime, projection };
  };

  const materializeSession = async (
    sessionId: string,
    proj: SessionProjection,
    admittedPreparedOperationId?: string,
  ): Promise<AgentRuntime> => {
    const currentProjection = await store.projection(sessionId);
    assertHasAgent(currentProjection ?? proj);
    if (sourceExecutionReleased(currentProjection)) {
      throw Object.assign(new Error("source runtime was already released for a harness switch"), {
        code: "conflict",
      });
    }
    proj = currentProjection ?? proj;
    let rt = sessionRuntime.get(sessionId);
    if (!rt) {
      const project = await projects.get(proj.projectId);
      if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      const cwd = await executionCwd(proj, project);
      rt = await runtimeFor(proj, cwd);
      if (sourceExecutionReleased(await store.projection(sessionId))) {
        throw Object.assign(new Error("source runtime was already released for a harness switch"), {
          code: "conflict",
        });
      }
      const endpoint = await (rt as ReliabilityRuntime).endpoint?.();
      if (endpoint) rememberEndpoint(rt, endpoint);
      const failed = materializationFailures.get(sessionId);
      if (failed) {
        const harnessId = rt.harnessId ?? proj.resolvedHarnessId;
        const authorityId = endpoint?.authorityId ?? proj.runtimeBinding?.authorityId;
        const generation = endpoint?.generation ?? proj.runtimeBinding?.generation;
        const sameIncarnation = failed.runtime === rt
          && failed.harnessId === harnessId
          && failed.backendSessionId === proj.backendSessionId
          && failed.authorityId === authorityId
          && failed.generation === generation;
        if (sameIncarnation && Date.now() < failed.retryAt) throw failed.error;
        materializationFailures.delete(sessionId);
      }
      let attachedProjection = proj;
      // A Snapshot import and a fork that branched nothing natively (a
      // continuity fork, or Fork and edit on the first prompt) publish no
      // native session: their own runtime creates it on first use.
      if (!proj.backendSessionId && (await store.events(sessionId)).some((event) =>
        event.type === "session/snapshot-imported" || event.type === "session/forked")) {
        let operation = (await durable.operations(sessionId)).find((op) => op.mutationKind === "session-create");
        if (!operation) operation = (await broadcastTail(sessionId, () => durable.prepareOperation({
          sessionId, mutationKind: "session-create",
          intentEvent: { type: "session/native-create-requested", data: {}, ignorable: true },
        }))).operation;
        if (rt.harnessId && !proj.resolvedHarnessId) await updateProjection(sessionId, { resolvedHarnessId: rt.harnessId });
        if (operation.state === "prepared") {
          const request = { sessionId, projectId: proj.projectId, title: proj.title, titleSource: proj.titleSource, cwd, ...(proj.workspace ? { workspace: proj.workspace } : {}), ...(proj.model ? { model: proj.model } : {}), ...(proj.agent ? { agent: proj.agent } : {}) };
          const outcome = await runPreparedOperation<{ backendSessionId: string }, string>(operation,
            (id) => rt!.createSessionOperation ? rt!.createSessionOperation(request, id) : rt!.ensureSession(request),
            (backendSessionId) => ({ backendSessionId }),
            (result, unknownCode) => settleOperation(operation!, result.kind === "confirmed" ? { ...result, receipt: result.value.backendSessionId } : result, unknownCode));
          if (outcome.kind !== "confirmed") throw outcomeError(outcome);
        }
        attachedProjection = (await store.projection(sessionId))!;
      }

      // A missing binding after an unknown create is recovered only from an
      // exact protocol receipt. Listing/title similarity is deliberately not
      // enough and this path never issues another create.
      if (!attachedProjection.backendSessionId) {
        const creates = (await durable.operations(sessionId))
          .filter((operation) => operation.mutationKind === "session-create");
        const latestCreate = creates.at(-1);
        // A refused create left nothing uncertain: the chat stays as its start
        // failure left it, and its next send provisions afresh. Calling this
        // "outcome unknown" (and marking the chat so) stranded it.
        if (latestCreate?.state === "rejected" && !startFlights.has(sessionId)) {
          throw Object.assign(
            new Error(`this chat's native session was never created${latestCreate.message ? `: ${latestCreate.message}` : ""}`),
            { code: "conflict" },
          );
        }
        const createOperation = creates.find((operation) =>
          operation.state === "unknown" || operation.state === "confirmed");
        const confirmedBackendId =
          createOperation?.state === "confirmed" ? createOperation.receipt : undefined;
        const matches = createOperation?.state === "unknown"
          ? (await boundedRuntimeAwait(rt.sessions(), `recover-create:${sessionId}`))
              .filter((candidate) => candidate.operationId === createOperation.operationId)
          : [];
        const recoveredBackendId = confirmedBackendId
          ?? (matches.length === 1 ? matches[0]!.id : undefined);
        if (createOperation && recoveredBackendId) {
          if (createOperation.state === "unknown") {
            await broadcastTail(sessionId, () => durable.settleOperation(
              createOperation.operationId,
              { kind: "confirmed", receipt: recoveredBackendId },
            ));
          }
          attachedProjection = {
            ...attachedProjection,
            backendSessionId: recoveredBackendId,
            runtimeBinding: attachedProjection.runtimeBinding ?? await newRuntimeBinding(rt, recoveredBackendId, cwd, "empty"),
            status: "reconciling",
          };
          await store.upsertProjection(attachedProjection);
          publishProjection(attachedProjection);
        } else {
          // A start's provisioning still owns this create and the status with it.
          if (!startFlights.has(sessionId)) await updateProjectionQuietly(sessionId, { status: "unknown" });
          throw Object.assign(new Error("backend session creation outcome is unknown"), {
            code: "outcome-unknown",
          });
        }
      }
      // Validate/persist the durable endpoint binding before the facade is
      // allowed to register an existing backend ID in its in-memory map.
      const bindEndpoint = async (candidate: AgentRuntime): Promise<void> => {
        try {
          await runtimeBinding(candidate, attachedProjection, cwd);
        } catch (error) {
          if (await markOwnedEpochPending(sessionId, attachedProjection, candidate, error)) {
            throw Object.assign(
              new Error("runtime replacement is pending a durable epoch transition"),
              { code: "epoch-pending" },
            );
          }
          throw error;
        }
      };
      const attach = (candidate: AgentRuntime): Promise<unknown> => boundedRuntimeAwait(
        candidate.ensureSession({
          projectId: attachedProjection.projectId,
          title: attachedProjection.title,
          titleSource: attachedProjection.titleSource,
          sessionId,
          cwd,
          backendSessionId: attachedProjection.backendSessionId,
          ...(attachedProjection.model ? { model: attachedProjection.model } : {}),
          ...(attachedProjection.agent ? { agent: attachedProjection.agent } : {}),
        }),
        `reattach:${sessionId}`,
      );
      await bindEndpoint(rt);
      try {
        try {
          await attach(rt);
        } catch (error) {
          const { nativeResume } = error as NativeResumeFailure;
          if (!nativeResume) throw error;
          // Its process is gone and took no turn: this runtime is of no use.
          await runtimes.retireSession?.(sessionId);
          if (nativeResume !== "refused") throw error;
          // The harness will not continue this native session, and its proof
          // has ended: a new runtime is bound as one that starts over, which
          // takes the usual epoch path with the retelling. If the proof could
          // not be ended, this second try is the last.
          rt = await runtimeFor(attachedProjection, cwd);
          const renewed = await (rt as ReliabilityRuntime).endpoint?.();
          if (renewed) rememberEndpoint(rt, renewed);
          attachedProjection = (await store.projection(sessionId)) ?? attachedProjection;
          await bindEndpoint(rt);
          await attach(rt);
        }
      } catch (error) {
        if ((error as { code?: unknown }).code === "epoch-pending") throw error;
        // Nothing started, so nothing is unknown: the next message tries again.
        if ((error as NativeResumeFailure).nativeResume === "not-started") throw error;
        await updateProjectionQuietly(sessionId, { status: "unknown" });
        const failure = error instanceof Error ? error : new Error(String(error));
        const details = failure as Error & {
          code?: unknown;
          rpcMethod?: unknown;
          rpcCode?: unknown;
          remoteMessage?: unknown;
        };
        if (
          details.code === "runtime-rejected"
          && typeof details.rpcMethod === "string"
          && typeof details.rpcCode === "number"
        ) {
          let failedEndpoint = endpoint;
          try {
            failedEndpoint = await (rt as ReliabilityRuntime).endpoint?.() ?? endpoint;
          } catch {
            // The rejection remains authoritative; endpoint refresh failure
            // merely means the persisted generation is the best fingerprint.
          }
          const failedHarnessId = rt.harnessId ?? attachedProjection.resolvedHarnessId;
          const failedAuthorityId = failedEndpoint?.authorityId
            ?? attachedProjection.runtimeBinding?.authorityId;
          const failedGeneration = failedEndpoint?.generation
            ?? attachedProjection.runtimeBinding?.generation;
          materializationFailures.set(sessionId, {
            runtime: rt,
            ...(failedHarnessId ? { harnessId: failedHarnessId } : {}),
            ...(attachedProjection.backendSessionId
              ? { backendSessionId: attachedProjection.backendSessionId }
              : {}),
            ...(failedAuthorityId ? { authorityId: failedAuthorityId } : {}),
            ...(failedGeneration !== undefined ? { generation: failedGeneration } : {}),
            retryAt: Date.now() + MATERIALIZATION_REJECTION_BACKOFF_MS,
            error: failure,
          });
          materializationLoggedErrors.add(failure);
          console.warn(
            `[polyth] runtime.materialization.rejected session=${materializationLogText(sessionId)} `
              + `harness=${materializationLogText(rt.harnessId ?? attachedProjection.resolvedHarnessId ?? "unknown")} `
              + `method=${materializationLogText(details.rpcMethod)} rpcCode=${details.rpcCode} `
              + `message=${materializationLogText(
                typeof details.remoteMessage === "string" ? details.remoteMessage : failure.message,
              )}`,
          );
        }
        throw failure;
      }
      if (rt.harnessId && !attachedProjection.runtimeLeg) {
        const history = await store.events(sessionId);
        const imported = history.some((event) => event.type === "session/snapshot-imported");
        await updateProjection(sessionId, {
          harness: attachedProjection.harness ?? { mode: "auto" }, resolvedHarnessId: rt.harnessId,
          runtimeLeg: { id: randomUUID(), harnessId: rt.harnessId, nativeSessionId: attachedProjection.backendSessionId!, startedAt: Date.now(), canonicalThroughSeq: imported ? 0 : dialogueThrough(history), bootstrap: imported ? "continuity" : "native-resume" },
        });
      }
      wire(sessionId, rt);
      if (typeof (rt as ReliabilityRuntime).reconcile === "function") {
        await reconcileSession(
          sessionId,
          attachedProjection,
          rt,
          "session-reattached",
          admittedPreparedOperationId,
        );
      }
    }
    return rt;
  };

  const ensureWired = (
    sessionId: string,
    proj: SessionProjection,
    admittedPreparedOperationId?: string,
  ): Promise<AgentRuntime> => {
    const wired = sessionRuntime.get(sessionId);
    if (wired) {
      touchSessionRuntime(sessionId);
      return Promise.resolve(wired);
    }
    const existing = materializationFlights.get(sessionId);
    if (existing) return existing;
    const flight = materializeSession(sessionId, proj, admittedPreparedOperationId)
      .finally(() => {
        if (materializationFlights.get(sessionId) === flight) {
          materializationFlights.delete(sessionId);
        }
      });
    materializationFlights.set(sessionId, flight);
    return flight;
  };

  const turnActive = (sessionId: string): boolean =>
    lastTurnId.has(sessionId) || admitting.has(sessionId);

  const activeAgentToolSession = async (input: {
    spaceId: string;
    projectId: string;
    cwd: string;
    harnessId?: string;
    sessionId?: string;
    runtimeSessionId?: string;
  }): Promise<SessionProjection | undefined> => selectAgentToolSessionOwner({
    ...input,
  }, {
    liveSessionIds: () => [...new Set([...lastTurnId.keys(), ...admitting])],
    projection: (sessionId) => store.projection(sessionId),
    projectSessions: () => store.projections(input.projectId, { spaceId: input.spaceId }),
    workspaceCwds: async (projection) => {
      const facts = await workspaceFacts(projection);
      return [facts.effectiveCwd, facts.runtimeCwd];
    },
  });



  /** Truthful Revert/Fork eligibility, evaluated fresh under the session lock.
   *  Live runtime admission + durable unresolved requests are authoritative; a
   *  stale `working` projection from an interrupted process must not turn the
   *  offered action into a deterministic 409. */
  const assertMutable = async (
    sessionId: string,
    opts: { allowActiveTurn?: boolean; allowQueued?: boolean } = {},
  ): Promise<{ proj: SessionProjection; events: SessionEvent[] }> => {
    const proj = await store.projection(sessionId);
    if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
    if (await historyImportPending(proj)) throw Object.assign(new Error("history import is not complete"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
    assertIsolationExecutable(proj);
    if (proj.status === "archived") {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    if (
      proj.status === "reconciling"
      || proj.status === "epoch-pending"
      || proj.status === "unknown"
    ) {
      throw Object.assign(new Error(`unavailable while the session is ${proj.status}`), { code: "conflict" });
    }
    const reconciliation = await durable.reconciliation(sessionId);
    if (reconciliation?.state === "reconciling"
      || reconciliation?.state === "blocked") {
      throw Object.assign(new Error(`unavailable while reconciliation is ${reconciliation.state}`), {
        code: "conflict",
      });
    }
    // A stale/insufficient reconciliation snapshot is not itself a mutation
    // in flight. The runtime binding and live admission checks below are the
    // authoritative guards; blocking here strands otherwise idle sessions.
    const unresolvedOperation = await blockingOperation(sessionId);
    if (unresolvedOperation) {
      throw Object.assign(
        new Error(`unavailable while operation ${unresolvedOperation.operationId} is ${unresolvedOperation.state}`),
        { code: "conflict" },
      );
    }
    if (turnActive(sessionId) && !opts.allowActiveTurn) {
      throw Object.assign(new Error("unavailable while a turn is running"), { code: "conflict" });
    }
    const events = await store.events(sessionId);
    if (openRequestCount(events) > 0) {
      throw Object.assign(new Error("unavailable while a request is waiting"), { code: "conflict" });
    }
    if (!opts.allowQueued && deps.queue && (await deps.queue.queueList(sessionId)).length > 0) {
      throw Object.assign(new Error("unavailable while messages are queued"), { code: "conflict" });
    }
    return { proj, events };
  };

  /** Revert and its Restore only write a soft marker: the edited send owns
   *  the interrupt and the backend branch. So a running turn, a waiting
   *  request, queued messages (held while the marker stands, see
   *  dispatchQueue), a recovering runtime or an unresolved operation never
   *  refuse them; only a chat with no history to act on does. `settled: false`
   *  means execution may still be uncertain: files on disk are then left as
   *  they are, never written. */
  const rewindSource = async (
    sessionId: string,
  ): Promise<{ proj: SessionProjection; events: SessionEvent[]; settled: boolean }> => {
    const proj = await store.projection(sessionId);
    if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
    if (await historyImportPending(proj)) throw Object.assign(new Error("history import is not complete"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
    if (proj.status === "archived") {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    const events = await store.events(sessionId);
    const reconciliation = await durable.reconciliation(sessionId);
    const settled = proj.status !== "reconciling" && proj.status !== "epoch-pending" && proj.status !== "unknown"
      && reconciliation?.state !== "reconciling" && reconciliation?.state !== "blocked"
      && !(await blockingOperation(sessionId));
    return { proj, events, settled };
  };

  /** Files on disk are written only where execution is known: a settled
   *  session whose workspace can run. Callers also refuse a running turn. */
  const assertFilesWritable = (proj: SessionProjection, settled: boolean): void => {
    if (!settled) {
      throw Object.assign(new Error("files can be put back once the chat has recovered"), { code: "conflict" });
    }
    assertIsolationExecutable(proj);
  };

  /** Fork reads canonical history and never needs the source at rest. A
   *  source that is busy or recovering (running turn, waiting request, queued
   *  messages, unresolved operation, reconciling / epoch-pending / unknown)
   *  is `settled: false`: it gets a continuity fork, which touches neither the
   *  source nor its runtime. Only states with no history to copy still refuse. */
  const forkSource = async (
    sessionId: string,
  ): Promise<{ proj: SessionProjection; events: SessionEvent[]; settled: boolean }> => {
    const proj = await store.projection(sessionId);
    if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
    if (await historyImportPending(proj)) throw Object.assign(new Error("history import is not complete"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
    if (proj.status === "archived") {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    const events = await store.events(sessionId);
    const reconciliation = await durable.reconciliation(sessionId);
    const settled = proj.status !== "reconciling" && proj.status !== "epoch-pending" && proj.status !== "unknown"
      && reconciliation?.state !== "reconciling" && reconciliation?.state !== "blocked"
      && !(await blockingOperation(sessionId))
      && !turnActive(sessionId)
      && openRequestCount(events) === 0
      && !(deps.queue && (await deps.queue.queueList(sessionId)).length > 0);
    return { proj, events, settled };
  };

  /** What a copied prefix still holds open, closed for the child only: a
   *  fork taken mid-turn must not open as a chat that is working, waiting on
   *  a request nobody can answer, or running tools that are not its own. */
  const forkClosingEvents = (
    prefix: readonly SessionEvent[],
  ): { type: string; data: JsonObject; ignorable: true }[] => {
    const closing: { type: string; data: JsonObject; ignorable: true }[] = [];
    for (const [callId, active] of activeToolsFromEvents(prefix)) {
      closing.push({
        type: "tool/error",
        data: { callId, tool: active.tool, input: active.input, error: "Still running when this chat was forked." },
        ignorable: true,
      });
    }
    const open = new Map<string, string>();
    for (const event of prefix) {
      const requestId = (event.data as { requestId?: unknown }).requestId;
      if (typeof requestId !== "string" || !requestId) continue;
      const [kind, verb] = event.type.split("/");
      if (kind !== "question" && kind !== "permission" && kind !== "secret" && kind !== "ask") continue;
      const key = `${kind}\0${requestId}`;
      if (verb === "asked" || verb === "requested" || verb === "opened") open.set(key, kind === "ask" ? "ask/closed" : `${kind}/expired`);
      else if (verb === "answered" || verb === "resolved" || verb === "expired" || verb === "closed") open.delete(key);
    }
    for (const [key, type] of open) {
      closing.push({ type, data: { requestId: key.slice(key.indexOf("\0") + 1), reason: "forked" }, ignorable: true });
    }
    const turn = openTurnFromEvents(prefix);
    if (turn) closing.push({ type: "turn/stopped", data: { turnId: turn.turnId, reason: "aborted" }, ignorable: true });
    return closing;
  };

  type BoundedShellRun = {
    output: string;
    exitCode: number | null;
    timedOut: boolean;
    truncated: boolean;
    handles: readonly string[];
  };

  /** The one bounded local execution used by the person's composer shell and
   *  the agent's Credential Vault run tool: resolve only the env refs the
   *  command names (`envRefs` when the caller already has the full set), run
   *  once, and redact every known value from the captured output. Output of a
   *  run that carries values is plain text. Audit stays in the resolver
   *  (handle names only). */
  const runBoundedShellCommand = async (input: {
    proj: SessionProjection;
    project: NonNullable<Awaited<ReturnType<typeof projects.get>>>;
    command: string;
    envRefs?: readonly string[];
    shellName?: VaultRunShell;
    actorUserId?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
  }): Promise<BoundedShellRun> => {
    if (!deps.shell) throw Object.assign(new Error("composer shell unavailable"), { code: "unsupported" });
    const envRefs = input.envRefs ?? extractSecureSafeEnvRefs(input.command);
    if (envRefs.length > 0 && input.project.remote) {
      throw Object.assign(
        new Error("Credential Vault env refs are supported only by local bounded shell runs"),
        { code: "unsupported" },
      );
    }
    let secureEnv: Readonly<Record<string, string>> | undefined;
    let handles: readonly string[] = [];
    if (envRefs.length > 0) {
      const resolver = deps.secureSafe?.resolveExecutionEnv;
      if (!resolver) {
        throw Object.assign(
          new Error("Credential Vault execution resolver is unavailable"),
          { code: "unsupported" },
        );
      }
      // The person who approved/runs it resolves their own entries first;
      // without one (legacy approval reply, system work) only the Space's.
      const resolved = resolver.call(deps.secureSafe, {
        projectId: input.proj.projectId,
        envRefs,
        ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
      });
      secureEnv = resolved.env;
      handles = resolved.handles;
    }
    // A local run acts as the person who runs or approved it; a remote one
    // runs on another host, where their home does not exist.
    const personHome = input.project.remote
      ? undefined
      : deps.personHome?.(input.actorUserId, input.proj.spaceId ?? input.project.spaceId);
    const result = await deps.shell.run({
      projectId: input.proj.projectId,
      cwd: await executionCwd(input.proj, input.project),
      cmd: input.command,
      ...(secureEnv ? { secureEnv } : {}),
      ...(input.shellName ? { shellName: input.shellName } : {}),
      ...(personHome ? { personHome } : {}),
    }, { timeoutMs: input.timeoutMs ?? 120_000, maxOutputBytes: input.maxOutputBytes ?? 64 * 1_024 });
    const suffix = result.timedOut
      ? "\n[command timed out]"
      : result.truncated
        ? "\n[earlier output truncated]"
        : "";
    const redact = (text: string) => deps.secureSafe?.redact?.(text) ?? text;
    return {
      output: secureEnv
        ? `${secretRunOutput(result.output, secureEnv, redact, result.truncated)}${suffix}`
        : redact(`${result.output}${suffix}`),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncated: result.truncated,
      handles,
    };
  };

  const finishShell = async (
    sessionId: string,
    proj: SessionProjection,
    command: string,
    callId: string,
    rejected = false,
    actorUserId?: string,
  ): Promise<void> => {
    await appendAndBroadcast(sessionId, "tool/call", {
      callId,
      tool: "shell",
      input: { command },
    }, { producerPlugin: "composer-shell" });
    if (rejected) {
      await appendAndBroadcast(sessionId, "tool/result", {
        callId,
        tool: "shell",
        output: "Command rejected by the shell permission policy.",
        title: `!${command}`,
        input: { command },
        metadata: { rejected: true },
      }, { producerPlugin: "composer-shell" });
      return;
    }
    if (!deps.shell) throw Object.assign(new Error("composer shell unavailable"), { code: "unsupported" });
    const project = await projects.get(proj.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    try {
      const result = await runBoundedShellCommand({ proj, project, command, ...(actorUserId ? { actorUserId } : {}) });
      await appendAndBroadcast(sessionId, "tool/result", {
        callId,
        tool: "shell",
        output: result.output,
        title: `!${command}`,
        input: { command },
        metadata: {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          truncated: result.truncated,
        },
      }, { producerPlugin: "composer-shell" });
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      await appendAndBroadcast(sessionId, "tool/result", {
        callId,
        tool: "shell",
        output: deps.secureSafe?.redact?.(raw) ?? raw,
        title: `!${command}`,
        input: { command },
        metadata: { failed: true },
      }, { producerPlugin: "composer-shell" });
      throw err;
    }
  };

  const runResponseOperation = async <T, R>(
    operation: DurableOperation,
    call: (operationId: string) => Promise<R | MutationOutcome<T>>,
    confirmed: (value: R) => T,
    completionEvent: { type: string; data: JsonObject; ignorable?: boolean },
  ): Promise<MutationOutcome<T>> =>
    runPreparedOperation(operation, call, confirmed, async (outcome, unknownCode) => {
      if (outcome.kind === "confirmed") {
        await broadcastTail(operation.sessionId, () => durable.settleResponseIntent(
          operation.operationId,
          {
            kind: "confirmed",
            ...(outcome.receipt ? { receipt: outcome.receipt } : {}),
            completionEvent,
          },
        ));
      } else if (outcome.kind === "rejected") {
        await broadcastTail(operation.sessionId, () => durable.settleResponseIntent(
          operation.operationId,
          { kind: "rejected", code: outcome.code, message: outcome.message },
        ));
      } else {
        await broadcastTail(operation.sessionId, () => durable.settleResponseIntent(
          operation.operationId,
          {
            kind: "unknown",
            code: unknownCode ?? "runtime-outcome-unknown",
            message: outcome.message,
          },
        ));
      }
    });

  const assertChosenIntent = (
    choice: Awaited<ReturnType<RuntimeDurability["chooseResponseIntent"]>>,
    expected: JsonObject,
  ): DurableOperation => {
    if (choice.kind === "chosen") return choice.operation;
    if (JSON.stringify(choice.intent.payload) !== JSON.stringify(expected)) {
      throw Object.assign(new Error("a different response already won this request"), {
        code: "conflict",
        operationId: choice.operation.operationId,
      });
    }
    if (choice.operation.state !== "prepared") {
      throw Object.assign(new Error(`response is already ${choice.operation.state}`), {
        code: "conflict",
        operationId: choice.operation.operationId,
      });
    }
    // A crash before claim leaves a prepared response intent that is safe to
    // resume with the same durable operation identity.
    return choice.operation;
  };

  /** Atomic send-time arbitration: reject open questions and deny open
   *  permissions of this exact session before the new message is admitted.
   *  Resolution events precede the queue/user events in the durable log. */
  const dismissPendingRequests = async (sessionId: string, rt: AgentRuntime): Promise<void> => {
    const facts = await logFacts(sessionId);
    for (const rid of [...facts.openPermissions.keys()]) {
      const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
        kind: "permission",
        sessionId,
        requestId: rid,
        reply: "reject",
      }));
      const operation = assertChosenIntent(choice, { reply: "reject" });
      const outcome = await runResponseOperation<Record<string, never>, void>(
        operation,
        (operationId) => rt.replyPermissionOperation
          ? rt.replyPermissionOperation(sessionId, rid, "reject", operationId)
          : rt.replyPermission(sessionId, rid, "reject"),
        () => ({}),
        { type: "permission/resolved", data: { requestId: rid, reply: "reject" }, ignorable: true },
      );
      if (runtimeRequestMissing(outcome)) {
        await expirePermissionRequest(sessionId, rid);
        continue;
      }
      if (outcome.kind !== "confirmed") throw outcomeError(outcome);
    }
    for (const rid of [...facts.openQuestions.keys()]) {
      const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
        kind: "question",
        sessionId,
        requestId: rid,
        answers: {},
        reject: true,
      }));
      const operation = assertChosenIntent(choice, { answers: {}, reject: true });
      const outcome = await runResponseOperation<Record<string, never>, void>(
        operation,
        (operationId) => rt.replyQuestionOperation
          ? rt.replyQuestionOperation(sessionId, rid, { action: "reject" }, operationId)
          : rt.replyQuestion(sessionId, rid, { action: "reject" }),
        () => ({}),
        { type: "question/answered", data: { requestId: rid, rejected: true }, ignorable: true },
      );
      if (runtimeRequestMissing(outcome)) {
        await expireQuestionRequest(sessionId, rid);
        continue;
      }
      if (outcome.kind !== "confirmed") throw outcomeError(outcome);
    }
    for (const [rid, requested] of [...facts.openSecrets]) {
      const handle = (requested.data as { handle?: string }).handle;
      const result: SecretResolvedData = {
        requestId: rid,
        action: "dismissed",
        ...(handle ? { handle } : {}),
      };
      const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
        kind: "secret",
        sessionId,
        requestId: rid,
        action: "dismiss",
        ...(handle ? { handle } : {}),
      }));
      const operation = assertChosenIntent(choice, {
        action: "dismiss",
        ...(handle ? { handle } : {}),
      });
      // A tool-opened form has no runtime request behind it: its tool call
      // is the one waiting.
      const toolOrigin = (requested.data as { origin?: unknown }).origin === "agent-tool";
      const outcome = await runResponseOperation<Record<string, never>, void>(
        operation,
        (operationId) => toolOrigin
          ? Promise.resolve()
          : rt.replySecret
          ? (rt.replySecretOperation
              ? rt.replySecretOperation(sessionId, rid, result, operationId)
              : rt.replySecret(sessionId, rid, result))
          : (rt.replyQuestionOperation
              ? rt.replyQuestionOperation(sessionId, rid, { action: "reject" }, operationId)
              : rt.replyQuestion(sessionId, rid, { action: "reject" })),
        () => ({}),
        { type: "secret/resolved", data: result as unknown as JsonObject, ignorable: true },
      );
      if (outcome.kind !== "confirmed") throw outcomeError(outcome);
      if (toolOrigin) settleAgentToolSecret(sessionId, result);
    }
  };


  const closeParentRequestMirror = async (
    childSessionId: string,
    requestId: string,
    kind: "permission" | "question",
    payload: JsonObject,
    expired = false,
  ): Promise<void> => {
    const child = await store.projection(childSessionId);
    if (!child?.parentId) return;
    const parentId = child.parentId;
    // One close at a time per parent: the explicit close after a reply and
    // the broadcast hook below may both reach the same mirror.
    const previous = mirrorCloses.get(parentId) ?? Promise.resolve();
    const run = previous.then(async () => {
      const parentFacts = await logFacts(parentId);
      const mirror = kind === "permission"
        ? parentFacts.openPermissions.get(requestId)
        : parentFacts.openQuestions.get(requestId);
      // Only this child's mirror: the parent's own request is not touched.
      if ((mirror?.data as { sourceSessionId?: unknown } | undefined)?.sourceSessionId !== childSessionId) return;
      await appendAndBroadcast(
        parentId,
        expired
          ? kind === "permission" ? "permission/expired" : "question/expired"
          : kind === "permission" ? "permission/resolved" : "question/answered",
        { requestId, ...payload },
        { ignorable: true },
      );
      await settleAfterLastRequest(parentId);
    });
    const settled = run.catch(() => undefined);
    mirrorCloses.set(parentId, settled);
    try {
      await run;
    } finally {
      if (mirrorCloses.get(parentId) === settled) mirrorCloses.delete(parentId);
    }
  };
  const mirrorCloses = new Map<string, Promise<void>>();
  const MIRROR_CLOSES: Record<string, { kind: "permission" | "question"; expired: boolean }> = {
    "question/answered": { kind: "question", expired: false },
    "question/expired": { kind: "question", expired: true },
    "permission/resolved": { kind: "permission", expired: false },
    "permission/expired": { kind: "permission", expired: true },
  };
  childRequestClosed = (event) => {
    const close = MIRROR_CLOSES[event.type];
    if (!close) return;
    const { requestId, ...payload } = event.data as JsonObject & { requestId?: unknown };
    if (typeof requestId !== "string" || !requestId) return;
    void closeParentRequestMirror(event.sessionId, requestId, close.kind, payload, close.expired)
      .catch((error: unknown) => console.warn("[polyth] closing a parent's request mirror failed", error));
  };

  /** A parent's mirror whose child request is no longer open can never be
   *  answered (the child may have declined it on a send, expired it or been
   *  deleted). Close the mirror so the person is not left with a card that
   *  only fails. True when the mirror was stale. */
  const closeStaleMirror = async (
    parentId: string,
    childId: string,
    requestId: string,
    kind: "permission" | "question",
  ): Promise<boolean> => {
    const childFacts = await logFacts(childId);
    const open = kind === "permission" ? childFacts.openPermissions : childFacts.openQuestions;
    if (open.has(requestId)) return false;
    const parentFacts = await logFacts(parentId);
    if ((kind === "permission" ? parentFacts.openPermissions : parentFacts.openQuestions).has(requestId)) {
      await appendAndBroadcast(
        parentId,
        kind === "permission" ? "permission/expired" : "question/expired",
        { requestId, reason: "source-request-closed" },
        { ignorable: true },
      );
      await settleAfterLastRequest(parentId);
    }
    return true;
  };

  async function expireQuestionRequest(sessionId: string, requestId: string): Promise<void> {
    const data = { requestId, reason: "runtime-request-not-found" };
    if ((await logFacts(sessionId)).openQuestions.has(requestId)) {
      await appendAndBroadcast(sessionId, "question/expired", data, { ignorable: true });
      await settleAfterLastRequest(sessionId);
    }
    await closeParentRequestMirror(sessionId, requestId, "question", data, true);
  }

  /** The runtime no longer holds this permission request (already resolved or
   *  cancelled), so a reply can have had no effect. Close the canonical request
   *  instead of surfacing an error: a live user prompt that outlived its turn
   *  must not become a permanent admission barrier. */
  async function expirePermissionRequest(sessionId: string, requestId: string): Promise<void> {
    const data = { requestId, reason: "runtime-request-not-found" };
    if ((await logFacts(sessionId)).openPermissions.has(requestId)) {
      await appendAndBroadcast(sessionId, "permission/expired", data, { ignorable: true });
      await settleAfterLastRequest(sessionId);
    }
    await closeParentRequestMirror(sessionId, requestId, "permission", data, true);
  }

  // A permission nobody answers must not hold queued work for ever: a chat
  // that asked while its person was away kept its own wake-up queued behind
  // the card all night (2026-12-15). Once a request and the queue head have
  // both waited REQUEST_QUEUE_HOLD_MS, the request is declined the way a Deny
  // on the card would be (recorded `auto`), so the turn ends and the queue
  // moves. A chat with nothing queued keeps its card for as long as it likes.
  // ponytail: permissions only, timers in memory only. A question or a Vault
  // form still holds a queue, and a restart drops the timers (the epoch
  // change that comes with it expires the requests). Extend here if it bites.
  const REQUEST_QUEUE_HOLD_MS = Math.max(0, Math.floor(deps.requestQueueHoldMs ?? 15 * 60_000));
  const unansweredTimers = new Map<string, NodeJS.Timeout>();
  const armUnansweredRequests = (sessionId: string, delay = REQUEST_QUEUE_HOLD_MS): void => {
    if (serviceDisposed || REQUEST_QUEUE_HOLD_MS <= 0 || unansweredTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      unansweredTimers.delete(sessionId);
      void declineUnansweredRequests(sessionId).catch((error: unknown) =>
        console.warn(`[polyth] declining unanswered requests failed for ${sessionId}`, error));
    }, Math.max(0, delay));
    timer.unref?.();
    unansweredTimers.set(sessionId, timer);
  };
  const declineUnansweredRequests = async (sessionId: string): Promise<void> => {
    if (serviceDisposed || deps.isShuttingDown?.()) return;
    // Either side missing: the next request or queued message arms this again.
    const head = (await deps.queue?.queueList(sessionId))?.[0];
    const open = head ? [...(await logFacts(sessionId)).openPermissions] : [];
    const now = Date.now();
    let next = Number.POSITIVE_INFINITY;
    for (const [requestId, requested] of open) {
      const due = Math.max(requested.time, head!.createdAt) + REQUEST_QUEUE_HOLD_MS;
      if (due > now) {
        next = Math.min(next, due);
        continue;
      }
      await withSessionLock(sessionId, async () => {
        const current = (await logFacts(sessionId)).openPermissions.get(requestId);
        if (!current) return;
        // A parent's mirror is answered in the child that asked, as a card click is.
        const { sourceSessionId: source, patterns } = current.data as { sourceSessionId?: unknown; patterns?: unknown };
        const target = typeof source === "string" ? source : sessionId;
        // The same boundary as a card click: a person-approved tool's mirror
        // is never answered from the parent, not even with a refusal.
        if (target !== sessionId && personApprovedToolOf(patterns)) return;
        if (target !== sessionId && await closeStaleMirror(sessionId, target, requestId, "permission")) return;
        console.warn(`[polyth] permission ${requestId} in ${sessionId} went unanswered with queued work behind it; declined`);
        await replyPermissionCore(target, requestId, "reject", undefined, true);
        if (target !== sessionId) await settleAfterLastRequest(sessionId);
      }).catch((error: unknown) =>
        console.warn(`[polyth] declining unanswered permission ${requestId} failed for ${sessionId}`, error));
    }
    if (Number.isFinite(next)) armUnansweredRequests(sessionId, next - now);
  };
  requestHoldStarted = (event) => {
    if (event.type !== "permission/requested" && event.type !== "queue/enqueued") return;
    const { sessionId } = event;
    armUnansweredRequests(sessionId);
    // The dispatcher is not asked while a card is open, so the reason a queue
    // waits behind one is written here, once the event's own writer is done.
    void withSessionLock(sessionId, async () => {
      if (serviceDisposed) return;
      if ((await store.projection(sessionId))?.status === "waiting") await noteDispatchHeld(sessionId, "request-open");
    }).catch(() => undefined);
  };

  const replyPermissionCore = async (
    sessionId: string,
    requestId: string,
    reply: "once" | "always" | "reject",
    scope?: "session" | "project",
    auto = false,
    release?: OutgoingHold,
    revise?: string,
  ): Promise<void> => {
    if (reply !== "once" && reply !== "always" && reply !== "reject") {
      throw Object.assign(new Error("permission reply must be once, always, or reject"), { code: "invalid-input" });
    }
    const facts = await logFacts(sessionId);
    const original = facts.openPermissions.get(requestId);
    if (!original) {
      if (store.hasRequest ? await store.hasRequest(sessionId, "permission/requested", requestId) : facts.requestedPermissions.has(requestId)) {
        throw Object.assign(new Error("permission request already resolved"), { code: "conflict" });
      }
      throw Object.assign(new Error("permission request not found"), { code: "not-found" });
    }
    // What leaves a matter is let go only by its own hold, whoever asks.
    if (reply !== "reject" && outgoingOf(original)
      && (reply !== "once" || !release?.releasing || pendingAgentToolPermissions.get(requestId)?.outgoing?.hold !== release)) {
      throw Object.assign(new Error("a person lets this out, and it can be taken back for ten seconds"), { code: "forbidden" });
    }
    const proj = await store.projection(sessionId);
    if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
    const shellRequest = (original.data as { permission?: string }).permission === "shell"
      ? original
      : undefined;
    const isAgentToolRequest = (original.data as { permission?: string }).permission === "package-tool";
    const pendingAgentToolRequest = isAgentToolRequest
      ? pendingAgentToolPermissions.get(requestId)
      : undefined;
    const agentToolRequest = pendingAgentToolRequest?.sessionId === sessionId
      ? pendingAgentToolRequest
      : undefined;
    const rt = shellRequest || isAgentToolRequest ? undefined : await ensureWired(sessionId, proj);
    const expected: JsonObject = { reply, ...(scope ? { scope } : {}), ...(auto ? { auto: true } : {}) };
    const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
      kind: "permission",
      sessionId,
      requestId,
      reply,
      ...(scope ? { scope } : {}),
      ...(auto ? { auto: true } : {}),
    }));
    const operation = assertChosenIntent(choice, expected);
    const completion = {
      type: "permission/resolved",
      data: { requestId, reply, ...(scope ? { scope } : {}), ...(auto ? { auto: true } : {}), ...(revise ? { revise } : {}) },
      ignorable: true,
    };
    const outcome = shellRequest
      ? await runResponseOperation<Record<string, never>, void>(
          operation,
          async () => {
            const data = shellRequest.data as { patterns?: string[]; callId?: string };
            const command = data.patterns?.[0] ?? "";
            const callId = data.callId ?? `shell_${randomUUID()}`;
            await finishShell(sessionId, proj, command, callId, reply === "reject");
          },
          () => ({}),
          completion,
        )
      : isAgentToolRequest
        ? await runResponseOperation<Record<string, never>, void>(
            operation,
            async () => {},
            () => ({}),
            completion,
          )
      : await runResponseOperation<Record<string, never>, void>(
          operation,
          (operationId) => rt!.replyPermissionOperation
            ? rt!.replyPermissionOperation(sessionId, requestId, reply, operationId)
            : rt!.replyPermission(sessionId, requestId, reply),
          () => ({}),
          completion,
        );
    if (outcome.kind !== "confirmed") {
      if (runtimeRequestMissing(outcome)) {
        await expirePermissionRequest(sessionId, requestId);
        return;
      }
      if (outcome.kind === "unknown") {
        await updateProjection(sessionId, { status: "unknown" });
        if (rt) {
          scheduleReconciliation(sessionId, proj, rt, "permission-outcome-unknown");
        }
      }
      throw outcomeError(outcome);
    }
    const permissionData = original.data as { permission?: string; patterns?: string[] };
    if (reply === "always") {
      // Without a scope, "always" is remembered for this session only: a
      // remembered approval never reaches other projects or Spaces.
      for (const pattern of permissionData.patterns?.length ? permissionData.patterns : ["*"]) {
        if (scope === "project") {
          permissions.addRule({ permission: permissionData.permission ?? "*", pattern, action: "allow", scope: "project", projectId: proj.projectId });
        } else {
          permissions.addRule({ permission: permissionData.permission ?? "*", pattern, action: "allow", scope: "session", sessionId });
        }
      }
    }
    if (agentToolRequest) {
      pendingAgentToolPermissions.delete(requestId);
      const denied = permissions.evaluate(
        permissionData.permission ?? "package-tool",
        permissionData.patterns ?? ["*"],
        proj.projectId,
        sessionId,
      ) === "deny";
      agentToolRequest.resolve(reply === "reject" || denied ? "deny" : "allow");
    }
    await settleAfterLastRequest(sessionId);
    await closeParentRequestMirror(sessionId, requestId, "permission", {
      reply,
      ...(auto ? { auto: true } : {}),
      ...(scope ? { scope } : {}),
    });
  };

  /** A child's hold is shown on its parent's mirrored card too. */
  const appendHoldEvent = async (sessionId: string, type: "permission/held" | "permission/hold-cancelled" | "permission/edited", data: JsonObject): Promise<void> => {
    await appendAndBroadcast(sessionId, type, data, { ignorable: true });
    const parentId = (await store.projection(sessionId))?.parentId;
    if (!parentId) return;
    const mirror = (await logFacts(parentId)).openPermissions.get(String(data.requestId));
    if (mirror?.data.sourceSessionId === sessionId) await appendAndBroadcast(parentId, type, data, { ignorable: true });
  };

  // Nothing of a call that ended, was refused, or whose turn or chat is over
  // may stay releasable. Seen at the event itself, however it came about.
  outgoingEnded = (event) => {
    if (event.type === "permission/expired" || (event.type === "permission/resolved" && event.data.reply === "reject")) {
      const pending = pendingAgentToolPermissions.get(String(event.data.requestId));
      if (!pending?.outgoing || pending.sessionId !== event.sessionId) return;
      pendingAgentToolPermissions.delete(String(event.data.requestId));
      pending.resolve("deny");
    } else if (event.type === "turn/stopped") {
      askedAgain.delete(event.sessionId);
      for (const pending of [...pendingAgentToolPermissions.values()]) {
        if (pending.outgoing && pending.sessionId === event.sessionId) pending.close();
      }
    }
  };

  const redactShown = (text: string): string => deps.secureSafe?.redact?.(text) ?? text;
  /** Read once for everybody who looks; `again` only after a failure. */
  const aboutOf = async (call: OutgoingCall, again = false): Promise<AboutAnswer | undefined> => {
    if (!call.read) return undefined;
    const known = call.about;
    if (known) {
      const answer = await known;
      // Somebody else may have asked again, or it was dropped, meanwhile.
      if (call.about !== known) return aboutOf(call);
      if (!again || !("failed" in answer)) return answer;
    }
    const reading = readAbout(call.read, holdClock, redactShown).then((answer) => {
      if (call.about === reading && "mark" in answer && answer.mark) call.mark = answer.mark;
      return answer;
    });
    call.about = reading;
    return reading;
  };

  /** What was shown is what leaves: the tool is asked again, past the kept
   *  answer. Nothing shown, or nothing to compare, leaves as it is. */
  const aboutStands = async (call: OutgoingCall): Promise<"same" | "changed" | "release-failed"> => {
    // A page may still be waiting for its first answer.
    await call.about;
    if (!call.read || call.mark === undefined) return "same";
    const now = await readAbout(call.read, holdClock, redactShown);
    if ("failed" in now || !now.mark) return "release-failed";
    return now.mark === call.mark ? "same" : "changed";
  };

  /** The end of the ten seconds. Everything is checked again under the lock,
   *  and the take-back mark last, with nothing awaited before the commit. */
  const releaseHold = (sessionId: string, requestId: string, hold: OutgoingHold): Promise<void> =>
    withSessionLock(sessionId, async () => {
      const pending = pendingAgentToolPermissions.get(requestId);
      const stillHeld = (): boolean => !hold.takenBack && !serviceDisposed && !deps.isShuttingDown?.()
        && pendingAgentToolPermissions.get(requestId) === pending && pending?.outgoing?.hold === hold;
      if (!pending || !stillHeld()) return;
      const reopen = async (reason: "late" | "release-failed" | "changed"): Promise<void> => {
        pending.outgoing!.hold = undefined;
        await appendHoldEvent(sessionId, "permission/hold-cancelled", { requestId, reason });
      };
      // First, because it takes a while: whatever happens meanwhile is met by
      // the checks below, and a take-back by its mark.
      const stands = await aboutStands(pending.outgoing!);
      const projection = await store.projection(sessionId);
      const request = (await logFacts(sessionId)).openPermissions.get(requestId);
      if (!stillHeld()) return;
      if (!request || !projection || projection.status === "archived" || !turnActive(sessionId)
        || (hold.turnId && lastTurnId.get(sessionId) !== hold.turnId)) {
        pending.close();
        return;
      }
      if (holdClock.now() - hold.until! > OUTGOING_LATE_MS) return reopen("late");
      if (stands !== "same") {
        if (stands === "changed") pending.outgoing!.about = undefined;
        return reopen(stands);
      }
      const denied = permissions.evaluate(
        "package-tool", (request.data.patterns as string[] | undefined) ?? ["*"], projection.projectId, sessionId,
      ) === "deny";
      hold.releasing = true;
      try {
        await replyPermissionCore(sessionId, requestId, denied ? "reject" : "once", undefined, false, hold);
      } catch (error) {
        console.warn(`[polyth] releasing held call ${requestId} in ${sessionId} failed`, error);
        // Still standing: the approval did not reach it, so it is open again.
        if (pendingAgentToolPermissions.get(requestId) === pending) await reopen("release-failed");
      }
    });

  /** The chat that asked, for its own card or a parent's mirror of it. */
  const requestOwner = async (sessionId: string, requestId: string): Promise<string> => {
    const source = (await logFacts(sessionId)).openPermissions.get(requestId)?.data.sourceSessionId;
    return typeof source === "string" ? source : sessionId;
  };

  /** Only the person whose turn it is approves a person-approved tool. */
  const assertTurnPerson = async (target: string, tool: string | undefined, person: SessionPersonScope | undefined): Promise<void> => {
    const actor = tool ? (await store.projection(target))?.actor?.userId : undefined;
    if (tool && actor && person && person.userId !== actor) {
      throw Object.assign(new Error(`only the person whose turn it is can approve ${personApprovedToolLabel(tool)}`), { code: "forbidden" });
    }
  };

  const holdPermission = async (
    sessionId: string,
    requestId: string,
    action: PermissionHoldAction,
    person?: SessionPersonScope,
    options?: { revision?: number },
  ): Promise<PermissionHoldResult | undefined> => {
    if (action !== "start" && action !== "stop" && action !== "cancel") {
      throw Object.assign(new Error("action must be start, stop or cancel"), { code: "invalid-input" });
    }
    const asked = pendingAgentToolPermissions.get(requestId);
    // Before anything is awaited, so that a press ahead of the release wins.
    // A mirrored card is told apart from a foreign id by the log, below.
    if (action !== "start" && asked?.sessionId === sessionId) takeBackHold(asked.outgoing?.hold);
    const target = await requestOwner(sessionId, requestId);
    if (action !== "start" && target !== sessionId && asked?.sessionId === target) takeBackHold(asked.outgoing?.hold);
    // Any other request keeps its own way, and waits for no lock here.
    if (action === "start" && !outgoingOf((await logFacts(target)).openPermissions.get(requestId))) return undefined;
    return withSessionLock(target, async (): Promise<PermissionHoldResult | undefined> => {
      const by: JsonObject = person ? { by: person.userId } : {};
      const request = (await logFacts(target)).openPermissions.get(requestId);
      if (!request) {
        // An unknown request, too, is replyPermission's to refuse.
        if (action === "start") return undefined;
        const replied = (await eventsOfTypeList(target, ["permission/resolved"]))
          .find((event) => event.data.requestId === requestId)?.data.reply;
        if (replied === "once") throw Object.assign(new Error("too late: it was already let go"), { code: "already-released" });
        const known = replied !== undefined
          || (await eventsOfTypeList(target, ["permission/expired"])).some((event) => event.data.requestId === requestId);
        throw known
          ? Object.assign(new Error("already closed; nothing left"), { code: "already-cancelled" })
          : Object.assign(new Error("permission request not found"), { code: "not-found" });
      }
      if (!outgoingOf(request)) {
        if (action === "start") return undefined;
        throw Object.assign(new Error("this request is not held before it runs"), { code: "invalid-input" });
      }
      const pending = pendingAgentToolPermissions.get(requestId);
      const projection = await store.projection(target);
      if (!pending?.outgoing || pending.sessionId !== target || !projection || projection.status === "archived" || !turnActive(target)) {
        // The call is gone (a restart, a stopped turn): there is nothing to let out.
        if (pending?.outgoing) pending.close();
        else await expirePermissionRequest(target, requestId);
        throw Object.assign(new Error("the call is no longer waiting; nothing left"), { code: "conflict" });
      }
      const call = pending.outgoing;
      if (action === "cancel" || action === "stop") {
        if (!call.hold) throw Object.assign(new Error("already taken back; nothing left"), { code: "already-cancelled" });
        // The mark above may have met an older hold than this one.
        takeBackHold(call.hold);
        if (action === "stop") {
          if (call.hold.until !== null) {
            call.hold = { until: null };
            await appendHoldEvent(target, "permission/held", { requestId, until: null, ...by });
          }
          return { state: "held", until: null };
        }
        call.hold = undefined;
        await appendHoldEvent(target, "permission/hold-cancelled", { requestId, ...by });
        return { state: "open" };
      }
      await assertTurnPerson(target, personApprovedToolOf(request.data.patterns), person);
      if (options?.revision !== undefined && options.revision !== call.revision) {
        throw Object.assign(new Error("it has been changed since; nothing left"), { code: "changed" });
      }
      if (call.hold && call.hold.until !== null && !call.hold.takenBack) return { state: "held", until: call.hold.until };
      const turnId = lastTurnId.get(target);
      const until = holdClock.now() + OUTGOING_HOLD_MS;
      const hold: OutgoingHold = { until, ...(turnId ? { turnId } : {}) };
      // In place before it is written: a take-back during the write counts.
      call.hold = hold;
      try {
        await appendHoldEvent(target, "permission/held", { requestId, until, ...by });
      } catch (error) {
        takeBackHold(hold);
        throw error;
      }
      if (!hold.takenBack && pendingAgentToolPermissions.get(requestId) === pending) {
        hold.disarm = holdClock.after(Math.max(0, until - holdClock.now()), () => {
          void releaseHold(target, requestId, hold).catch((error: unknown) =>
            console.warn(`[polyth] releasing held call ${requestId} failed`, error));
        });
      }
      return { state: "held", until };
    });
  };

  /** An open outgoing request whose call still stands, under the session
   *  lock, for the person who changes it. Whatever is changed needs a new
   *  press, so a hold on it is taken back first. */
  const withStandingCall = async <T>(
    sessionId: string,
    requestId: string,
    person: SessionPersonScope | undefined,
    change: (target: string, call: OutgoingCall, by: JsonObject) => Promise<T>,
  ): Promise<T> => {
    const asked = pendingAgentToolPermissions.get(requestId);
    // Before anything is awaited, so that the change wins over the release.
    if (asked?.sessionId === sessionId) takeBackHold(asked.outgoing?.hold);
    const target = await requestOwner(sessionId, requestId);
    if (target !== sessionId && asked?.sessionId === target) takeBackHold(asked.outgoing?.hold);
    return withSessionLock(target, async () => {
      const request = (await logFacts(target)).openPermissions.get(requestId);
      if (!request) {
        const replied = (await eventsOfTypeList(target, ["permission/resolved"]))
          .find((event) => event.data.requestId === requestId)?.data.reply;
        if (replied === "once") throw Object.assign(new Error("too late: it was already let go"), { code: "already-released" });
        throw Object.assign(new Error("permission request not found"), { code: replied === undefined ? "not-found" : "already-cancelled" });
      }
      const pending = pendingAgentToolPermissions.get(requestId);
      const projection = await store.projection(target);
      if (!outgoingOf(request)) throw Object.assign(new Error("this request cannot be changed"), { code: "invalid-input" });
      if (!pending?.outgoing || pending.sessionId !== target || !projection || projection.status === "archived" || !turnActive(target)) {
        if (pending?.outgoing) pending.close();
        else await expirePermissionRequest(target, requestId);
        throw Object.assign(new Error("the call is no longer waiting; nothing left"), { code: "conflict" });
      }
      await assertTurnPerson(target, personApprovedToolOf(request.data.patterns), person);
      const by: JsonObject = person ? { by: person.userId } : {};
      const call = pending.outgoing;
      if (call.hold) {
        takeBackHold(call.hold);
        call.hold = undefined;
        await appendHoldEvent(target, "permission/hold-cancelled", { requestId, ...by });
      }
      return change(target, call, by);
    });
  };

  const readPermissionInput = async (
    sessionId: string,
    requestId: string,
    person?: SessionPersonScope,
    options?: { again?: boolean },
  ): Promise<PermissionInputDto> => {
    const target = await requestOwner(sessionId, requestId);
    const request = (await logFacts(target)).openPermissions.get(requestId);
    const pending = pendingAgentToolPermissions.get(requestId);
    if (!request || !outgoingOf(request) || !pending?.outgoing || pending.sessionId !== target) {
      throw Object.assign(new Error("permission request not found"), { code: "not-found" });
    }
    await assertTurnPerson(target, personApprovedToolOf(request.data.patterns), person);
    const { outgoing } = pending;
    const { revision } = outgoing;
    const about = await aboutOf(outgoing, options?.again);
    // The call may have ended, or another person's turn begun, meanwhile.
    if (about) {
      if (pendingAgentToolPermissions.get(requestId) !== pending) {
        throw Object.assign(new Error("permission request not found"), { code: "not-found" });
      }
      await assertTurnPerson(target, personApprovedToolOf(request.data.patterns), person);
    }
    // Changed meanwhile: what was read is about the words before.
    if (outgoing.revision !== revision) return readPermissionInput(sessionId, requestId, person);
    const shown = about && ("failed" in about ? about : about.shown);
    const editable = editableFields(outgoing);
    return {
      requestId, tool: outgoing.tool, ...outgoing.shown,
      ...(shown && Object.keys(shown).length ? { about: shown } : {}),
      revision: outgoing.revision,
      ...(editable.length ? { editable, versions: outgoing.versions, current: outgoing.current } : {}),
    };
  };

  const replyQuestionCore = async (
    sessionId: string,
    requestId: string,
    answers: JsonObject,
  ): Promise<void> => {
    const facts = await logFacts(sessionId);
    const original = facts.openQuestions.get(requestId);
    if (!original) {
      if (store.hasRequest ? await store.hasRequest(sessionId, "question/asked", requestId) : facts.askedQuestions.has(requestId)) {
        throw Object.assign(new Error("question request already answered"), { code: "conflict" });
      }
      throw Object.assign(new Error("question request not found"), { code: "not-found" });
    }
    const proj = await store.projection(sessionId);
    if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
    const rt = await ensureWired(sessionId, proj);
    const reject = Boolean((answers as { __reject?: boolean }).__reject);
    const expected: JsonObject = { answers, ...(reject ? { reject: true } : {}) };
    const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
      kind: "question",
      sessionId,
      requestId,
      answers,
      ...(reject ? { reject: true } : {}),
    }));
    const operation = assertChosenIntent(choice, expected);
    const questions = Array.isArray((original.data as { questions?: unknown }).questions)
      ? (original.data as { questions: JsonObject[] }).questions
      : [];
    const runtimeAnswer: JsonObject = reject
      ? { action: "reject" }
      : openCodeQuestionReply(questions, answers);
    const outcome = await runResponseOperation<Record<string, never>, void>(
      operation,
      (operationId) => rt.replyQuestionOperation
        ? rt.replyQuestionOperation(sessionId, requestId, runtimeAnswer, operationId)
        : rt.replyQuestion(sessionId, requestId, runtimeAnswer),
      () => ({}),
      {
        type: "question/answered",
        data: { requestId, ...(reject ? { rejected: true } : { answers }) },
        ignorable: true,
      },
    );
    if (outcome.kind !== "confirmed") {
      if (runtimeRequestMissing(outcome)) {
        await expireQuestionRequest(sessionId, requestId);
        return;
      }
      if (outcome.kind === "unknown") {
        await updateProjection(sessionId, { status: "unknown" });
        scheduleReconciliation(sessionId, proj, rt, "question-outcome-unknown");
      }
      throw outcomeError(outcome);
    }
    await settleAfterLastRequest(sessionId);
    await closeParentRequestMirror(sessionId, requestId, "question", {
      ...(reject ? { rejected: true } : { answers }),
    });
  };

  /** Shape-check + prepare attachments before anything is logged or
   *  queued. Ordinary project files are existence-checked against the
   *  session's execution root; staged `_inbox/*` uploads are materialized
   *  into that root (a linked worktree or remote host needs its own copy).
   *  Failures raise a typed, name-only error — no path or file contents. */
  /** A draft's pills from an untrusted body: the same shape check and
   *  people-room rule as a sent turn (URLs recomputed, no `..`, no other
   *  chat's files), but no existence check or staging; a file that is gone
   *  by send time is refused then. */
  const draftAttachmentsFor = async (
    proj: SessionProjection, sessionId: string, raw: readonly unknown[],
  ): Promise<AttachmentRef[]> => {
    const refs = sanitizeAttachments(raw, { projectId: proj.projectId, sessionId });
    if (refs.length === 0) return refs;
    const foreign = foreignRoomAttachment(await projects.get(proj.projectId), refs, sessionId);
    if (foreign) {
      throw Object.assign(new Error(`attachment could not be kept: ${foreign.name}`), { code: "invalid-input" });
    }
    return refs;
  };

  const prepareAttachments = async (
    proj: SessionProjection, raw: unknown, sessionId: string,
  ): Promise<AttachmentRef[] | undefined> => {
    return prepareShapedAttachments(
      proj,
      sanitizeAttachments(raw, { projectId: proj.projectId, sessionId }),
      sessionId,
    );
  };

  /** One people-room chat's own folder, the only part of the room it reads. */
  const roomChatFolder = (project: Project, sessionId: string): string | undefined =>
    project.spaceId ? roomChatDirectory(deps.peopleRoomFolder?.(project.spaceId), sessionId) : undefined;

  /** The IO half of preparation for refs that are already shape-checked
   *  (the prompt's own plus carried person-message refs). */
  const prepareShapedAttachments = async (
    proj: SessionProjection, refs: AttachmentRef[], sessionId: string,
  ): Promise<AttachmentRef[] | undefined> => {
    if (refs.length === 0) return undefined;
    const project = await projects.get(proj.projectId);
    // Another chat's file is refused like a file that is not there.
    const foreign = foreignRoomAttachment(project, refs, sessionId);
    if (foreign) {
      throw Object.assign(new Error(`attachment could not be prepared: ${foreign.name}`), { code: "invalid-input" });
    }
    const committedIds: string[] = [];
    for (const ref of refs) {
      if (ref.kind !== "browser-context") continue;
      const ctx = ref.browserContext;
      if (!ctx) {
        throw Object.assign(new Error("browser context required"), { code: "invalid-input" });
      }
      for (const key of ["screenshot", "crop"] as const) {
        const art = ctx[key];
        if (!art) continue;
        if (!deps.browserArtifacts) {
          throw Object.assign(new Error("browser artifacts unavailable"), { code: "unavailable" });
        }
        const resolved = await deps.browserArtifacts.resolve(art.id, proj.projectId);
        if (!resolved) {
          delete ctx[key];
          continue;
        }
        art.mime = resolved.mime;
        art.size = resolved.size;
        art.localPath = resolved.localPath;
        committedIds.push(art.id);
      }
      const thumb = ctx.crop ?? ctx.screenshot;
      if (thumb) ref.url = `/api/browser/artifacts?id=${encodeURIComponent(thumb.id)}`;
      else delete ref.url;
    }
    if (committedIds.length && deps.browserArtifacts?.commit) {
      await deps.browserArtifacts.commit(committedIds, proj.projectId);
    }
    if (!deps.attachments) {
      // The files package failed to load: nothing can be checked or copied, but
      // the upload is still stored in the project, so the turn is admitted and
      // the file is named by path (stored-only delivery).
      return refs;
    }
    if (!project) {
      throw Object.assign(new Error("project not found"), { code: "not-found" });
    }
    if (project.people) {
      // `foreignRoomAttachment` proved every path is a file directly in this
      // chat's folder, so its name inside that folder is all there is to check.
      const folder = roomChatFolder(project, sessionId);
      for (const ref of refs) {
        if (!ref.path) continue;
        const stat = folder
          ? await deps.attachments.stat(folder, basename(ref.path), proj.projectId).catch(() => undefined)
          : undefined;
        if (stat?.kind !== "file") {
          throw Object.assign(new Error(`attachment could not be prepared: ${ref.name}`), { code: "invalid-input" });
        }
        ref.size = stat.size;
      }
      return refs;
    }
    const context = resolveWorkspaceContext(project, proj);
    const registered = new Map(projectRepositories(project).map((repository) => [repository.id, repository]));
    const executionRoot = await executionCwd(proj, project);
    for (const ref of refs) {
      if (ref.kind === "browser-context") continue;
      if (!ref.path) continue; // url attachments have nothing on disk
      const rel = ref.path;
      const selected = ref.repositoryId === undefined
        ? undefined
        : workspaceRepository(context, ref.repositoryId);
      if (selected?.state === "missing") {
        throw Object.assign(new Error(`attachment repository is unavailable: ${ref.name}`), { code: "not-found" });
      }
      const primaryId = project.primaryRepositoryId
        ?? projectRepositories(project).find((repository) => repository.path === project.path)?.id
        ?? (projectRepositories(project).length === 1 ? projectRepositories(project)[0]!.id : undefined);
      // `_inbox/*` is staged once at the project root. An omitted selector and
      // an explicit primary selector therefore share that source even when the
      // session executes from a linked/isolated primary checkout. Secondary
      // repository selectors retain their own checkout as both source and
      // destination.
      const sourceRoot = selected && selected.repositoryId !== primaryId
        ? registered.get(selected.repositoryId)?.path
        : project.path;
      const execRoot = selected?.path ?? executionRoot;
      if (!sourceRoot || !execRoot) {
        throw Object.assign(new Error("attachment repository is unavailable"), { code: "not-found" });
      }
      let stat: { kind: "file" | "dir"; size: number };
      try {
        // Without a materializer (or on a remote project that has none) a staged
        // upload stays where it is stored, in the project root.
        stat = rel.startsWith("_inbox/") && typeof deps.attachments.materialize !== "function"
          ? await deps.attachments.stat(sourceRoot, rel, proj.projectId)
          : rel.startsWith("_inbox/")
          ? await deps.attachments.materialize({ projectId: proj.projectId, projectRoot: sourceRoot, execRoot, rel })
          : await deps.attachments.stat(execRoot, rel, proj.projectId);
      } catch {
        console.warn(
          `[polyth] attachment prepare failed attachmentId=${ref.id} sessionId=${sessionId} `
          + `projectId=${proj.projectId} execRoot=${execRoot} rel=${rel}`,
        );
        throw Object.assign(new Error(`attachment could not be prepared: ${ref.name}`), { code: "invalid-input" });
      }
      if (stat.kind !== "file") {
        throw Object.assign(new Error(`attachment could not be prepared: ${ref.name}`), { code: "invalid-input" });
      }
      // No size limit: a file too big to send inside a message goes by path.
      ref.size = stat.size; // trust disk, not the client
    }
    return refs;
  };

  const enqueueMessage = async (
    sessionId: string, text: string, delivery: DeliveryMode, fallbackReason?: string,
    attachments?: AttachmentRef[], command?: QueueItemDto["command"], sourceOperationId?: string, clientOperationId?: string,
    clientRequestFingerprint?: string, hiddenUserMessage?: boolean, memory?: MemoryNarrowing, author?: SessionPerson,
    displayText?: string,
  ): Promise<SendResult> => {
    if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
    const admission = await deps.queue.enqueue(
      sessionId, text, delivery, attachments, clientOperationId, command, hiddenUserMessage, memory, author, displayText,
    );
    const item = admission.item;
    if (!admission.created) return { queueId: item.id, queued: true };
    if (fallbackReason) {
      await appendAndBroadcast(sessionId, "delivery/fallback-queued", { queueId: item.id, reason: fallbackReason }, { ignorable: true });
    }
    await appendAndBroadcast(sessionId, "queue/enqueued", {
      queueId: item.id, text, delivery,
      ...(attachments?.length ? { attachments: attachments as unknown as JsonObject[] } : {}),
      ...(command ? { command: command as unknown as JsonObject } : {}),
      ...(hiddenUserMessage ? { hiddenUserMessage: true } : {}),
      ...(displayText !== undefined ? { displayText } : {}),
      ...(memory ? { memory: memory as unknown as JsonObject } : {}),
      ...(author ? { author: author as unknown as JsonObject } : {}),
      ...(sourceOperationId ? { sourceOperationId } : {}),
      ...(clientOperationId && clientRequestFingerprint ? { clientRequestFingerprint } : {}),
    }, { ignorable: true });
    return { queueId: item.id, queued: true };
  };

  /** Whether the session's current leg is the one a prepared rewind
   *  replacement produced for this marker and no prompt has reached it yet.
   *  The leg carries the transition's id, and `session/replacement-intended`
   *  names both, so this holds across a server restart too. */
  const rewindReplacementPrepared = (
    events: readonly SessionEvent[],
    rewind: { markerSeq: number },
    projection: SessionProjection,
  ): boolean => {
    const leg = projection.runtimeLeg;
    if (!leg || projection.harnessTransition) return false;
    const intended = events.findLast((event) =>
      event.type === "session/replacement-intended"
      && Number((event.data as { rewindSeq?: unknown }).rewindSeq) === rewind.markerSeq);
    if (!intended || (intended.data as { transitionId?: unknown }).transitionId !== leg.id) return false;
    return leg.bootstrap === "continuity"
      ? leg.canonicalThroughSeq === 0
      : leg.bootstrap === "native-resume" && leg.canonicalThroughSeq === dialogueThrough(events);
  };

  /** The native history a rewind replacement may copy: the released leg's
   *  backend session before the rewound prompt's own turn start. Absent when
   *  that prompt never started a turn on this leg's harness (a question
   *  answer, a rejected start) or nothing precedes it. The adapter still has
   *  to prove the prefix; this only names it. */
  const rewoundNativePrefix = async (
    sessionId: string,
    projection: SessionProjection,
    events: readonly SessionEvent[],
    rewind: { atSeq: number },
  ): Promise<RuntimeNativePrefix | undefined> => {
    const backendSessionId = projection.runtimeBinding?.backendSessionId;
    const canonicalThroughSeq = dialogueThrough(events);
    if (!backendSessionId || !canonicalThroughSeq) return undefined;
    const start = (await durable.operations(sessionId)).find((operation) =>
      operation.ownerEventSeq === rewind.atSeq
      && operation.mutationKind === "turn-submit"
      && operation.state === "confirmed");
    return start ? { backendSessionId, beforeTurnId: start.operationId, canonicalThroughSeq } : undefined;
  };

  /** A rewind on an idle chat whose harness has to replace its process to
   *  change history: run that replacement now, while the person edits the
   *  reverted prompt, so their send starts like any other message. The marker
   *  stays, so Restore still works; a restored tail then makes this leg stale
   *  and the next send starts one more with canonical continuity. Best
   *  effort: whatever this leaves undone, the send does as before. */
  const REWIND_PREPARE_DELAY_MS = 250;
  const rewindPreparations = new Set<ReturnType<typeof setTimeout>>();
  const prepareRewoundRuntime = (sessionId: string): void => {
    if (deps.rewindPrepareDelayMs === false) return;
    // Regenerate rewinds and sends in one gesture. Let that send take the
    // lock first; it replaces the runtime itself and this finds no marker.
    const timer = setTimeout(() => {
      rewindPreparations.delete(timer);
      void withSessionLock(sessionId, async () => {
        if (serviceDisposed || deps.isShuttingDown?.()) return;
        const current = await store.projection(sessionId);
        if (!current || current.status !== "idle" || current.harnessTransition || turnActive(sessionId)) return;
        if (!current.runtimeBinding?.backendSessionId || !current.resolvedHarnessId) return;
        const events = await store.events(sessionId);
        const rewind = activeRewind(events);
        if (!rewind || rewindReplacementPrepared(events, rewind, current)) return;
        if (await blockingOperation(sessionId)) return;
        const project = await projects.get(current.projectId);
        if (!project) return;
        const rt = await runtimeFor(current, await executionCwd(current, project));
        // An exact in-place branch is quick and keeps the process.
        if (rt.branchSession || rt.branchSessionOperation) return;
        await replaceRewoundRuntimeWithFreshRuntimeEpochUnderLock(sessionId, current, rt, false);
      }).catch((error) => {
        console.warn(`[polyth] could not prepare the runtime for the rewind of ${sessionId}`, error);
      });
    }, deps.rewindPrepareDelayMs ?? REWIND_PREPARE_DELAY_MS);
    timer.unref?.();
    rewindPreparations.add(timer);
  };

  /** Commit a staged rewind after the old turn has released execution. The
   * caller owns the session lock. Exact native branching is preferred; runtimes
   * without fork support use a fresh runtime epoch with canonical continuity.
   * Failures leave the marker and any queued replacement intact. */
  const replaceRewoundRuntimeUnderLock = async (
    sessionId: string,
    projection: SessionProjection,
    rt: AgentRuntime,
  ): Promise<SessionProjection> => {
    const events = await store.events(sessionId);
    const rewind = activeRewind(events);
    let current = (await store.projection(sessionId)) ?? projection;
    if (!rewind) return current;
    if (turnActive(sessionId)) {
      throw Object.assign(new Error("cannot replace rewound history while a turn is running"), { code: "conflict" });
    }
    // The replacement already ran while the person edited the reverted prompt
    // (prepareRewoundRuntime) and its leg is untouched: submitting only
    // commits the marker.
    if (rewindReplacementPrepared(events, rewind, current)) {
      await appendAndBroadcast(sessionId, "session/rewind-cleared", {
        rewindSeq: rewind.markerSeq,
        replaced: true,
        strategy: "fresh-runtime-epoch",
      });
      return (await store.projection(sessionId)) ?? current;
    }
    // A submit-time switch has already released the old leg and published a
    // fresh empty target. It has not received a prompt yet, so its first turn
    // can carry the rewind-effective canonical continuity directly; avoid a
    // second native reset for that cross-harness path.
    if (
      current.runtimeBinding?.historyBaseline === "empty"
      && current.runtimeLeg?.bootstrap === "continuity"
      && current.runtimeLeg.canonicalThroughSeq === 0
    ) {
      await appendAndBroadcast(sessionId, "session/rewind-cleared", {
        rewindSeq: rewind.markerSeq,
        replaced: true,
        strategy: "fresh-runtime-epoch",
      });
      return (await store.projection(sessionId)) ?? current;
    }
    if (!rt.branchSession && !rt.branchSessionOperation) {
      return replaceRewoundRuntimeWithFreshRuntimeEpochUnderLock(sessionId, current, rt);
    }
    const project = await projects.get(current.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const cwd = await executionCwd(current, project);
    // effectiveHistory keeps output that arrived after a running-turn marker
    // in the hidden tail, so this is exactly the confirmed prefix before the
    // reverted prompt — never late output from the retired turn.
    const request = {
      sourceSessionId: sessionId,
      target: {
        projectId: current.projectId,
        title: current.title,
        sessionId,
        cwd,
        ...(current.model ? { model: current.model } : {}),
        ...(current.agent ? { agent: current.agent } : {}),
      },
      history: deriveMessages(events),
    };
    const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
      sessionId,
      mutationKind: "session-revert",
      intentEvent: {
        type: "session/replacement-intended",
        data: { rewindSeq: rewind.markerSeq, atSeq: rewind.atSeq },
        ignorable: true,
      },
    }));
    const outcome = await runPreparedOperation<{ backendSessionId: string }, string>(
      prepared.operation,
      (operationId) => rt.branchSessionOperation
        ? rt.branchSessionOperation(request, operationId)
        : rt.branchSession!(request),
      (backendSessionId) => ({ backendSessionId }),
    );
    // A definitive missing-prefix rejection made no branch. Native history
    // can diverge after continuity recovery; reuse the release-proven epoch
    // path instead of requiring that disposable history to contain the prefix.
    // Unknown outcomes must still reconcile, never trigger another mutation.
    if (outcome.kind === "rejected" && outcome.code === "history-mismatch") {
      return replaceRewoundRuntimeWithFreshRuntimeEpochUnderLock(sessionId, current, rt);
    }
    if (outcome.kind !== "confirmed") {
      if (outcome.kind === "unknown") {
        await updateProjection(sessionId, { status: "unknown" });
        scheduleReconciliation(sessionId, current, rt, "revert-outcome-unknown");
      }
      throw outcomeError(outcome);
    }
    const backendSessionId = outcome.value.backendSessionId;
    // The branch replaces the native conversation authority for this
    // canonical session; observations from the old backend are fenced out.
    const rewoundBinding = current.runtimeBinding
      ? { ...current.runtimeBinding, backendSessionId, historyBaseline: "copied" as const }
      : undefined;
    // The same leg now continues on the branch, which holds exactly the
    // rewind-effective dialogue. Record that checkpoint so a later send does
    // not mistake the shorter history for a stale leg.
    const rewoundLeg = current.runtimeLeg
      ? {
          ...current.runtimeLeg,
          nativeSessionId: backendSessionId,
          canonicalThroughSeq: dialogueThrough(events),
          bootstrap: "native-resume" as const,
        }
      : undefined;
    await updateProjection(sessionId, {
      backendSessionId,
      status: "idle",
      ...(rewoundBinding ? { runtimeBinding: rewoundBinding } : {}),
      ...(rewoundLeg ? { runtimeLeg: rewoundLeg } : {}),
    });
    current = {
      ...current,
      backendSessionId,
      status: "idle",
      ...(rewoundBinding ? { runtimeBinding: rewoundBinding } : {}),
      ...(rewoundLeg ? { runtimeLeg: rewoundLeg } : {}),
    };
    await appendAndBroadcast(sessionId, "session/rewind-cleared", {
      rewindSeq: rewind.markerSeq,
      replaced: true,
    });
    return current;
  };

  const runtimeEpochRecoveryPlan = async (
    sessionId: string,
    events: readonly SessionEvent[],
    includeWorkflow: boolean,
    // `inspect`: diagnostics may recompute a restored plan, but must not load a
    // model catalog, so an unmeasured window reads as unknown there.
    { inspect: includeRestored = false, model: turnModel }: { inspect?: boolean; model?: ModelRef | undefined } = {},
  ) => {
    if (!events.some((event) => event.type === "runtime/epoch-replaced" || event.type === "session/snapshot-imported")) return null;
    const operations = await durable.operations(sessionId);
    // The marker stays in the log for good; only the first confirmed prompt of an
    // epoch carries the recovery. Every later send must stop here, before any of
    // the work below: it would hold the server (and on the desktop, the window).
    if (!includeRestored && !runtimeEpochRecoveryPending(events, operations)) return null;
    const heldQueueIds = new Set(
      (await deps.queue?.queueList(sessionId) ?? [])
        .filter((item) => item.heldForReview)
        .map((item) => item.id),
    );
    const workflow = includeWorkflow
      ? await hooks.runtimeEpochContext?.(sessionId, events)
      : undefined;
    const proj = await store.projection(sessionId);
    const sensitiveEnv = Object.entries(process.env).filter(([key, value]) => value && /TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION/i.test(key)).map(([, value]) => value!);
    const sanitize = (value: string) => redactContinuity(deps.secureSafe?.redact?.(value) ?? value, sensitiveEnv);
    const project = proj ? await projects.get(proj.projectId) : undefined;
    const workspace = proj && project
      ? await continuityWorkspace(await executionCwd(proj, project), Boolean(project.remote))
      : undefined;
    const safeWorkspace = workspace ? JSON.parse(JSON.stringify(workspace, (_key, value) => typeof value === "string" ? sanitize(value) : value)) as typeof workspace : undefined;
    const safeWorkflow = workflow ? JSON.parse(JSON.stringify(workflow, (_key, value) => typeof value === "string" ? sanitize(value) : value)) as typeof workflow : undefined;
    const harnessId = proj?.resolvedHarnessId;
    const wanted = harnessId ? deps.harnesses?.recoveryLimits?.(harnessId) : undefined;
    let contextTokens: number | undefined;
    if (wanted) {
      const model = turnModel ?? proj?.model;
      // Capacity belongs to the model, so what the replaced leg measured holds.
      const state = runtimeFeatureState.get(sessionId);
      if (state?.contextWindow?.harnessId === harnessId && modelRouteKey(state?.contextWindowModel) === modelRouteKey(model)) {
        contextTokens = state?.contextWindow?.limitTokens;
      }
      if (contextTokens === undefined && model && !includeRestored) {
        contextTokens = await deps.modelContextLimit?.(model, harnessId).catch(() => undefined);
      }
    }
    const ownHistory = harnessId && deps.ownHistoryReachable
      ? await deps.ownHistoryReachable(sessionId, harnessId).catch(() => false)
      : false;
    return planRuntimeEpochRecovery({
      events,
      sanitize,
      limits: resolveEpochRecoveryLimits(wanted, contextTokens),
      ...(ownHistory ? { historySessionId: sessionId } : {}),
      ...(safeWorkspace ? { workspace: safeWorkspace } : {}),
      operations,
      heldQueueIds,
      includeWorkflow,
      includeRestored,
      workflow: {
        ...(safeWorkflow?.objective ? { objective: safeWorkflow.objective } : {}),
        ...(safeWorkflow?.pinned ? { pinned: safeWorkflow.pinned } : {}),
        ...(safeWorkflow?.behavior ? { behavior: safeWorkflow.behavior } : {}),
        ...(safeWorkflow?.agent ?? proj?.runtimeLeg?.agentIntent ?? proj?.agent
          ? { agent: sanitize((safeWorkflow?.agent ?? proj?.runtimeLeg?.agentIntent ?? proj?.agent)!) }
          : {}),
      },
    });
  };


  /** A queued item the harness's own catalog definitely refuses (a model or
   *  thinking level it does not offer) can never be delivered as queued. Its
   *  reservation was already released, so leave the queue with a visible,
   *  ignorable error event instead of stalling every later send behind it. A
   *  start's first turn is a start failure (text back to its author's draft,
   *  `session/start-failed`); a later item returns its text to its author's
   *  empty draft. An item that is no longer queued (the adapter path already
   *  handed it back) is left alone. */
  const refuseQueuedDispatch = async (
    sessionId: string,
    queueId: string,
    error: unknown,
    firstTurn: boolean,
  ): Promise<void> => {
    const queued = (await deps.queue!.queueList(sessionId)).find((item) => item.id === queueId);
    if (!queued) return;
    const code = String((error as { code?: unknown })?.code);
    const message = error instanceof Error && error.message.trim() ? error.message : "The queued message was refused";
    // The same event the adapter-refusal path records: session.debug reads it.
    if ((await store.projection(sessionId))?.status !== "failed") {
      await appendAndBroadcast(sessionId, "turn/failed", { error: message, code, queueId }, { ignorable: true });
    }
    if (firstTurn) {
      await failStart(sessionId, error);
      return;
    }
    if (!(await deps.queue!.queueRemove(sessionId, queueId))) return;
    await appendAndBroadcast(sessionId, "queue/removed", { queueId }, { ignorable: true });
    const personId = queued.author?.userId;
    const own = personId ? store.personStates?.([sessionId], personId)[sessionId]?.draft : undefined;
    const legacy = personId && store.personStates ? undefined : (await store.projection(sessionId))?.draft;
    if (queued.text.trim() && !(own ?? legacy)?.trim()) {
      await service.saveDraft?.(sessionId, queued.text, undefined, personId ? { userId: personId } : undefined)
        .catch((cause: unknown) => console.warn(`[polyth] refused queue item draft restore failed for ${sessionId}`, cause));
    }
  };

  /** Dispatch the next queued message iff the session is idle. Never enters an
   *  active stream: re-checked after every await. */
  // Why a waiting queue does not move, once per reason: the server's own logs
  // are not always readable, and a queue that silently stops (2026-12-07) left
  // nothing in the session to say which gate held it. Diagnostic only.
  const dispatchHeldNoted = new Map<string, string>();
  const noteDispatchHeld = async (sessionId: string, reason: string): Promise<void> => {
    if (dispatchHeldNoted.get(sessionId) === reason) return;
    const head = (await deps.queue?.queueList(sessionId))?.[0];
    if (!head) return;
    dispatchHeldNoted.set(sessionId, reason);
    await appendAndBroadcast(sessionId, "queue/dispatch-held", { reason, queueId: head.id }, { ignorable: true });
  };
  const dispatchQueue = async (sessionId: string): Promise<void> => {
    if (!deps.queue) return;
    // A start's first turn refused at dispatch (e.g. invalid-model) is a start
    // failure: it leaves the queue for its author's draft.
    let startTurnQueueId: string | undefined;
    let dispatchedQueueId: string | undefined;
    try {
      await withSessionLock(sessionId, async () => {
        if (deps.isShuttingDown?.() || deps.admission?.fenced()) return;
        let proj = await store.projection(sessionId);
        if (proj?.harnessTransition) {
          try {
            proj = await finishHarnessSwitchUnderLock(sessionId);
          } catch (error) {
            // A withdrawn switch hands the queue back to the harness that kept
            // the chat; only a transition that is still pending stops here.
            proj = await store.projection(sessionId);
            if (proj?.harnessTransition) throw error;
            console.warn(`[polyth] harness switch withdrawn for ${sessionId}; queued work stays on the current harness`, error);
          }
        }
        if (deps.isShuttingDown?.() || deps.admission?.fenced()) return;
        if (lastTurnId.has(sessionId)) await releaseRecordedStoppedTurn(sessionId);
        if (turnActive(sessionId)) {
          // Idle with a turn still held is the split that strands a queue.
          if (proj?.status === "idle") await noteDispatchHeld(sessionId, "turn-open");
          return;
        }
        if (!proj || proj.harnessTransition) return;
        if (proj.status !== "idle") {
          // No turn runs (that returned above), yet the chat is not free: an
          // unanswered request or a failed start holds the queue.
          if (proj.status === "waiting") await noteDispatchHeld(sessionId, "request-open");
          else if (proj.status === "failed") await noteDispatchHeld(sessionId, "status-failed");
          return;
        }
        // Drained once the compaction ends.
        if (compactions.has(sessionId)) {
          await noteDispatchHeld(sessionId, "compaction");
          return;
        }
        // An idle transition fires this dispatcher even with nothing to send.
        // Reading the queue head first keeps a transient rebind window from
        // logging "isolation needs recovery" for a session that has no work.
        const queued = await deps.queue!.queueList(sessionId);
        if (!queued[0]) return;
        // A person's pause holds automatic hidden work (what was queued before
        // it is held like after any Stop); a person's own message, queued for
        // a moment by a switch or compaction, continues it on admission, and
        // so does a Continue that had to wait the same way.
        if (proj.paused && queued[0].hiddenUserMessage && queued[0].text !== PAUSE_CONTINUE_PROMPT) return;
        if (queued[0] && queueEditHeld(sessionId, queued[0].id)) return;
        // A standing revert is committed only by the edited prompt sent after
        // it. Whatever was queued before the marker waits until that send
        // (or a Restore) settles it, rather than taking the edit's place.
        const standingRewind = (await logFacts(sessionId)).rewind;
        if (standingRewind) {
          const enqueuedAt = (await store.events(sessionId)).findLast((event) =>
            event.type === "queue/enqueued"
            && (event.data as { queueId?: unknown }).queueId === queued[0]!.id)?.seq;
          if (enqueuedAt === undefined || enqueuedAt < standingRewind.markerSeq) {
            await noteDispatchHeld(sessionId, "rewind-pending");
            return;
          }
        }
        // A message that waited behind a compaction for a model switch runs on
        // the model this queue head was chosen for; any later head drops it.
        const pendingModel = queuedTurnModels.get(sessionId);
        if (pendingModel) {
          queuedTurnModels.delete(sessionId);
          if (pendingModel.queueId === queued[0].id
            && modelRouteKey(proj.model) !== modelRouteKey(pendingModel.model)) {
            await updateProjection(sessionId, { model: pendingModel.model });
            proj = (await store.projection(sessionId)) ?? proj;
          }
        }
        assertIsolationExecutable(proj);
        const reconciliation = await durable.reconciliation(sessionId);
        // `unknown` with the turn's stop on record is the state the reconciler
        // itself settles as idle and send admission accepts (`admissionBlock`):
        // the runtime gave no status, but no turn of ours can still be running.
        // Holding the queue there stranded every queued message behind a Codex
        // stream disconnect until the runtime was replaced, while a message
        // sent into an empty queue went straight through (2026-12-15). Nothing
        // is restarted here; an unknown turn with no recorded stop still holds.
        if (reconciliation?.state === "reconciling"
          || reconciliation?.state === "blocked"
          || (reconciliation?.state === "unknown" && !(await stoppedTurnPersisted(sessionId)))) {
          if (reconciliation.state !== "reconciling") await noteDispatchHeld(sessionId, `reconciliation-${reconciliation.state}`);
          return;
        }
        // Ending the compaction runs this dispatcher again.
        const toCompact = !queued[0].command
          ? await compactionDueBeforeTurn(sessionId, proj, { harnessId: proj.resolvedHarnessId, model: proj.model })
          : undefined;
        if (toCompact) {
          startCompactionBeforeTurn(sessionId, proj, toCompact.fraction, toCompact.model);
          return;
        }
        // A replacement submitted while the old turn was running is queued
        // ahead of its abort. Only after the confirmed stop reaches this idle
        // dispatcher do we replace the runtime leg and resolve the soft rewind.
        let rt: AgentRuntime | undefined;
        if ((await logFacts(sessionId)).rewind) {
          rt = await ensureWired(sessionId, proj);
          proj = await replaceRewoundRuntimeUnderLock(sessionId, proj, rt);
          if (turnActive(sessionId) || proj.status !== "idle") return;
          // A non-fork rewind retires the old facade and wires a fresh runtime
          // epoch. Do not let the queued turn use the pre-replacement object.
          rt = await ensureWired(sessionId, proj);
        }
        // Queued work carries no per-send model: the eventual turn uses the
        // session's persisted selection. A launch-locked runtime must therefore
        // be re-launched with that selection before the head is reserved.
        const launchAligned = await alignLaunchSelectionUnderLock(
          sessionId,
          proj,
          rt ?? await ensureWired(sessionId, proj),
          proj.model,
          proj.agent,
        );
        if (launchAligned) {
          proj = launchAligned.projection;
          rt = launchAligned.runtime;
        }
        const reserved = await broadcastTail(
          sessionId,
          async () => {
            if (queued[0]!.delivery === "notice") await deps.queue!.foldNotices?.(sessionId);
            return deps.queue!.reserveQueueHead({ sessionId, mutationKind: "turn-submit" });
          },
        );
        if (reserved.kind === "empty") return;
        if (reserved.kind === "held") return;
        if (reserved.kind === "blocked" && reserved.reservation.operation.state !== "prepared") return;
        dispatchedQueueId = reserved.reservation.queueItem.id;
        dispatchHeldNoted.delete(sessionId);
        rt ??= await ensureWired(sessionId, proj, reserved.reservation.operation.operationId);
        const current = await store.projection(sessionId);
        if (!current || current.status !== "idle" || turnActive(sessionId)) return;
        // Re-prepare on dispatch: a queued `_inbox/*` upload was materialized at
        // send time, but the owning worktree may have changed since, so ensure
        // the bytes are present at the current execution root before admission.
        const queuedAttachments = reserved.reservation.queueItem.attachments?.length
          ? await prepareAttachments(current, reserved.reservation.queueItem.attachments, sessionId)
          : undefined;
        const startTurn = startFirstTurns.get(sessionId);
        if (startTurn?.firstTurnQueueId === reserved.reservation.queueItem.id) startTurnQueueId = startTurn.firstTurnQueueId;
        await admitTurnCore(sessionId, current, rt, {
          text: reserved.reservation.queueItem.text,
          // Queue rows carry no title intent; the start marker kept it.
          ...(startTurnQueueId && startTurn?.autoTitle ? { autoTitle: true } : {}),
          ...(queuedAttachments?.length ? { attachments: queuedAttachments } : {}),
          ...(reserved.reservation.queueItem.command ? { command: reserved.reservation.queueItem.command } : {}),
          ...(() => {
            const memory = mergeMemoryNarrowing(
              storedMemoryNarrowing(current.memoryPolicy),
              reserved.reservation.queueItem.memory,
            );
            return memory ? { memory } : {};
          })(),
          ...(reserved.reservation.queueItem.hiddenUserMessage ? { hiddenUserMessage: true } : {}),
          ...(reserved.reservation.queueItem.displayText !== undefined
            ? { displayText: reserved.reservation.queueItem.displayText }
            : {}),
          // Admitted as whoever queued it, not whoever's action freed the queue.
          ...(reserved.reservation.queueItem.author ? { author: reserved.reservation.queueItem.author } : {}),
        }, {
          operation: reserved.reservation.operation,
          queueId: reserved.reservation.queueItem.id,
        });
        if (startTurnQueueId) startFirstTurns.delete(sessionId);
      });
    } catch (err) {
      // Only a definite refusal: the admission released the row back to the
      // queue and failed the session. An unknown outcome keeps the turn.
      if (startTurnQueueId && (await store.projection(sessionId))?.status === "failed"
        && (await deps.queue.queueList(sessionId)).some((item) => item.id === startTurnQueueId)) {
        await failStart(sessionId, err).catch((cause: unknown) => {
          console.error(`[polyth] start failure for ${sessionId} was not recorded`, cause);
        });
      }
      const refusalCode = String((err as { code?: unknown })?.code);
      if (DEFINITE_DISPATCH_REFUSALS.has(refusalCode) && dispatchedQueueId) {
        await refuseQueuedDispatch(sessionId, dispatchedQueueId, err, startTurnQueueId === dispatchedQueueId)
          .catch((cause: unknown) => {
            console.error(`[polyth] refusal of a queued dispatch for ${sessionId} was not recorded`, cause);
          });
      }
      if (QUIET_DISPATCH_ERRORS.has(refusalCode)) return;
      console.error(`[polyth] queued dispatch failed for ${sessionId}`, err);
    }
  };

  /** An admitted prompt consumes the composer draft it was typed in. The
   *  follow-up clear is a debounced client PATCH, so a reload, a killed tab or
   *  another device can lose it; the stale draft would then mark a working
   *  chat as Draft and put an already-sent prompt back into its composer. Only
   *  the author's own draft changes, and only while it still holds exactly the
   *  submitted bytes (newer typing is never discarded). A draft of pills only
   *  is consumed when every pill went out with the prompt. */
  const consumeAdmittedDraft = async (
    sessionId: string,
    author: SessionPerson | undefined,
    submitted: readonly string[],
    submittedAttachments: readonly { id: string }[] = [],
  ): Promise<void> => {
    const personId = author?.userId;
    if (!personId) return;
    const bytes = new Set(submitted.map((text) => text.trim()).filter(Boolean));
    const sentIds = new Set(submittedAttachments.map((ref) => ref.id));
    if (bytes.size === 0 && sentIds.size === 0) return;
    const consumed = (draft: string | undefined, pills: readonly AttachmentRef[] | undefined): boolean =>
      draft?.trim()
        ? bytes.has(draft.trim())
        : !!pills?.length && pills.every((ref) => sentIds.has(ref.id));
    const own = store.personStates?.([sessionId], personId)[sessionId];
    if (own && consumed(own.draft, own.draftAttachments) && store.savePersonDraft) {
      const now = Math.max(Date.now(), (own.draftUpdatedAt ?? 0) + 1);
      await store.savePersonDraft(sessionId, personId, "", now);
      const refreshed = await store.projection(sessionId);
      if (refreshed) publishProjection(refreshed);
    }
    // A pre-v21 shared draft belongs to the session's owner; a different
    // reader's text is never cleared through it.
    if (!ownsLegacySessionState(sessionId, personId)) return;
    const current = await store.projection(sessionId);
    if (!current || !consumed(current.draft, current.draftAttachments)) return;
    const now = Math.max(Date.now(), (current.draftUpdatedAt ?? 0) + 1);
    await applyProjection(sessionId, ({ draft: _draft, draftAttachments: _pills, ...rest }) => ({
      ...rest,
      draftUpdatedAt: now,
      updatedAt: Date.now(),
    }));
  };

  /** Expansion + user/message append + startTurn. Callers already decided
   *  admission; this is the single place a text enters the model stream. */
  const admitTurnCoreUnfenced = async (
    sessionId: string, proj: SessionProjection, rt: AgentRuntime, input: UserTurnInput,
    reserved: { operation: DurableOperation; queueId: string } | undefined,
    clientRequestFingerprint: string | undefined,
    turn: TurnLatch,
  ): Promise<SendResult> => {
    // The one gate every provider turn passes (person send, queue drain,
    // watchdog/incomplete/epoch continuations, wakes). Runs before anything is
    // persisted or any runtime is touched; a reserved queue row goes back.
    if (deps.modelTurnsDisabled) {
      if (reserved) {
        await broadcastTail(sessionId, () => deps.queue!.releaseQueueReservation(
          reserved.operation.operationId,
          { kind: "rejected", code: "model-turns-disabled", message: MODEL_TURNS_DISABLED_MESSAGE },
        ));
      }
      throw Object.assign(new Error(MODEL_TURNS_DISABLED_MESSAGE), { code: "forbidden" });
    }
    if ((await store.projection(sessionId))?.harnessTransition) {
      throw Object.assign(new Error("harness switch is pending"), { code: "conflict" });
    }
    // /command and #snippet expansion happens before anything is logged, so the
    // durable log holds exactly what the model saw (plus `raw` for the UI).
    const memory = validateMemoryNarrowing(input.memory);
    if (memory !== input.memory) {
      input = { ...input };
      if (memory) input.memory = memory;
      else delete input.memory;
    }
    let text = input.text;
    let raw = input.text;
    let cmdAgent: string | undefined;
    let cmdModel: { providerID: string; modelID: string } | undefined;
    const nativeCommand = input.command;
    let nativeDescriptor: RuntimeCommandDescriptor | undefined;
    if (nativeCommand) {
      const commandCaps = await cachedCapabilities(rt);
      const invoke = commandCaps.commands?.invoke;
      if (invoke !== "raw-native-input") {
        throw Object.assign(new Error("Native harness commands are not supported by this runtime"), { code: "unsupported" });
      }
      const catalog = matchingCommandCatalog(
        sessionId,
        rt.harnessId ?? proj.resolvedHarnessId,
        proj.runtimeBinding?.generation,
      ) ?? (rt.commands ? await rt.commands(sessionId).catch(() => []) : []);
      nativeDescriptor = catalog.find((command) => command.id === nativeCommand.id);
      if (!nativeDescriptor) {
        throw Object.assign(new Error("Native command is not available in this session"), { code: "unsupported" });
      }
    }
    if (!nativeCommand && deps.expand) {
      try {
        // As the admitted author (a queued turn: whoever queued it), so their
        // personal commands expand; unauthored turns see Space commands only.
        const r = await deps.expand(proj.projectId, input.text, input.author?.userId);
        text = r.text; raw = r.raw; cmdAgent = r.agent; cmdModel = r.model;
      } catch (err) {
        console.error("[polyth] command expansion failed", err);
      }
    } else if (nativeDescriptor) {
      raw = input.text;
      if (nativeCommand!.args) text = `/${nativeDescriptor.name} ${nativeCommand!.args}`;
      else text = `/${nativeDescriptor.name}`;
    }
    const model = input.model ?? cmdModel ?? proj.model;
    const agent = input.agent ?? cmdAgent ?? proj.agent;
    await requireLaunchModelForAutoAgent(rt, agent, model);

    // Model + variant are validated here, before anything model-visible is
    // appended: a variant the harness does not advertise must never be quietly
    // dropped on the way to the backend.
    let selectedModel: ModelDescriptor | undefined;
    if (model) {
      let runtimeModels: ModelDescriptor[];
      try {
        runtimeModels = await rt.models();
      } catch {
        const harnessId = rt.harnessId ?? proj.resolvedHarnessId ?? "opencode";
        const harnessName = deps.harnesses?.displayName?.(harnessId) ?? harnessId;
        throw Object.assign(
          new Error(`${harnessName} could not verify its available models.`),
          { code: "discovery-unavailable" },
        );
      }
      const selection = resolveModelSelection(
        runtimeModels,
        model,
        rt.harnessId ?? proj.resolvedHarnessId,
      );
      if (!selection.ok) {
        // The picker offered a model this runtime no longer lists. Its catalog
        // is stale; refresh it before the refusal reaches the client.
        if (selection.code === "invalid-model") {
          signalModelCatalogStale(rt.harnessId ?? proj.resolvedHarnessId, proj.projectId, "preflight-invalid-model");
        }
        // Nothing was delivered: hand the reserved queue row back so the
        // dispatcher can fail it visibly instead of leaving it prepared.
        if (reserved) {
          await broadcastTail(sessionId, () => deps.queue!.releaseQueueReservation(
            reserved.operation.operationId,
            { kind: "rejected", code: selection.code, message: selection.message },
          ));
        }
        throw Object.assign(new Error(selection.message), { code: selection.code });
      }
      selectedModel = selection.descriptor;
    }
    // The pending-context window is read before attachments are decided: a
    // carried person message keeps its attachments owed to this exact prompt.
    // A native command runs only as the runtime's exact input: recovery,
    // instructions or memory around it turn it into an ordinary prompt. None
    // rides with it; each stays pending for the next ordinary turn, whose
    // user/message records what it restored.
    const contextFree = nativeDescriptor !== undefined;
    // An ordinary send reads cached log facts and the few events after the
    // last prompt, never the whole log. Only a send that restores something
    // (a runtime epoch, a compaction) or one a rewind makes ambiguous
    // replays the log, as every send once did. Copied before any await.
    const sendFacts = await logFacts(sessionId);
    const sendThroughSeq = sendFacts.seq;
    const sendWindow = {
      lastPromptSeq: sendFacts.lastPromptSeq,
      rawAfterPrompt: rawHistoryAfter(sendFacts, sendFacts.lastPromptSeq),
    };
    const factsContextTurnStarted = sendFacts.contextTurnStarted;
    const factsCompactionSeq = factsUnrestoredCompactionSeq(sendFacts);
    const factsAnnouncedPressure = sendFacts.announcedPressure;
    const epochMarker = sendFacts.epochMarker;
    const epochRestores = new Map([...sendFacts.epochRestores].map(([seq, claims]) => [seq, [...claims]]));
    let recoveryEvents: readonly SessionEvent[] | undefined;
    let pendingWindow: SessionEvent[] | undefined;
    if (!contextFree) {
      // A marker whose recovery a confirmed prompt already carried stays in
      // the log for good: it costs one operations read, not a replay.
      const epochPending = epochMarker !== undefined
        && factsEpochRecoveryPending(epochMarker, epochRestores, await durable.operations(sessionId));
      pendingWindow = epochPending || factsCompactionSeq !== null
        ? undefined
        : await pendingContextWindow(sessionId, sendWindow, sendThroughSeq);
      if (!pendingWindow) recoveryEvents = await store.events(sessionId);
    }
    const carriedAttachments = contextFree ? [] : pendingPersonMessageAttachments(recoveryEvents ?? pendingWindow ?? []);
    if (carriedAttachments.length > 0) {
      const merged = mergeAttachmentInputs(input.attachments, carriedAttachments);
      if (Array.isArray(merged) && merged.length > MAX_TURN_ATTACHMENTS) {
        throw Object.assign(
          new Error(`the next message would carry ${merged.length} attachments (max ${MAX_TURN_ATTACHMENTS})`),
          { code: "invalid-input" },
        );
      }
      const shaped = sanitizeAttachments(merged, {
        projectId: proj.projectId,
        sessionId,
      });
      const prepared = await prepareShapedAttachments(proj, shaped, sessionId);
      input = { ...input };
      if (prepared) input.attachments = prepared;
      else delete input.attachments;
    }
    // One delivery decision per attachment, shared with the send-time check.
    // A `text-projection` plan is emulated HERE so the adapter only ever sees
    // refs its harness can actually deliver.
    let deliveredAttachments = input.attachments;
    let projectedSections: string[] = [];
    if (input.attachments?.length) {
      const caps = await cachedCapabilities(rt);
      const project = await projects.get(proj.projectId);
      const harnessId = rt.harnessId ?? proj.resolvedHarnessId ?? "opencode";
      const harnessName = deps.harnesses?.displayName?.(harnessId) ?? harnessId;
      const { support, projected } = effectiveAttachmentDelivery(
        caps,
        selectedModel?.capabilities,
        Boolean(project?.remote),
        Boolean(deps.attachments?.materialize),
      );
      const supportDeclared = caps.attachments?.modalities !== undefined;
      const forwarded: AttachmentRef[] = [];
      const sections: string[] = [];
      for (const ref of input.attachments) {
        const modality = attachmentModality(ref);
        const modelCapabilities = selectedModel?.capabilities;
        if (
          modality === "image"
          && modelCapabilities !== undefined
          && !modelCapabilities.includes("input:image")
        ) {
          const label = ref.name.replace(/[\r\n]+/g, " ").trim() || "image";
          sections.push(`[Attached image: ${label} (omitted: model lacks vision support)]`);
          if (ref.kind === "browser-context" && ref.browserContext) {
            const browserContext = { ...ref.browserContext };
            delete browserContext.screenshot;
            delete browserContext.crop;
            forwarded.push({ ...ref, browserContext });
          }
          continue;
        }
        const referenceable = !project?.remote || Boolean(deps.attachments?.materialize);
        const plan = planAttachmentDelivery({
          ref, support, harnessName, supportDeclared, projected, referenceable, inlineMaxBytes: attachmentInlineMaxBytes(),
        });
        if (plan.kind === "unsupported") {
          throw Object.assign(new Error(plan.reason), { code: plan.code });
        }
        if (plan.kind === "prompt-merged" && plan.modality === "url") {
          sections.push(projectAttachmentLink(ref));
          continue;
        }
        // Any format is accepted: what the engine cannot take as content is
        // handed over by path, and the agent opens it or says it cannot.
        const reference = (reason: string): string => !referenceable
          ? storedAttachmentFile({ path: ref.path!, ...(ref.mime ? { mime: ref.mime } : {}), size: ref.size })
          : referenceAttachmentFile({
            path: ref.path!, ...(ref.mime ? { mime: ref.mime } : {}), size: ref.size, reason,
          });
        if (plan.kind === "file-reference") {
          sections.push(reference(plan.tooLarge
            ? "it is too large to send inside a message"
              + (ref.kind === "range" && ref.range ? `; the part meant is lines ${ref.range[0]}–${ref.range[1]}` : "")
            : `${harnessName} cannot take this kind of file as message content`));
          continue;
        }
        if (plan.kind !== "text-projection") { forwarded.push(ref); continue; }
        const projectRoot = await projects.get(proj.projectId);
        const context = projectRoot ? resolveWorkspaceContext(projectRoot, proj) : undefined;
        const selected = ref.repositoryId === undefined || !context
          ? undefined
          : workspaceRepository(context, ref.repositoryId);
        if (selected?.state === "missing") {
          throw Object.assign(new Error(`${ref.name} repository is unavailable.`), { code: "not-found" });
        }
        const execRoot = selected?.path ?? (projectRoot ? await executionCwd(proj, projectRoot) : undefined);
        const bytes = execRoot && ref.path
          ? await deps.attachments?.read?.(execRoot, ref.path, proj.projectId).catch(() => undefined)
          : undefined;
        if (!bytes) {
          throw Object.assign(
            new Error(`${ref.name} could not be read for this engine.`),
            { code: "invalid-attachment" },
          );
        }
        const projection = plan.modality === "pdf"
          ? projectAttachmentPdf({ path: ref.path!, bytes })
          : projectAttachmentText({
            path: ref.path!,
            ...(ref.kind === "range" && ref.range ? { range: ref.range } : {}),
            bytes,
          });
        if (!projection.ok) {
          // A binary, non-UTF-8 or text-less file is still the person's
          // upload: name it instead of refusing the whole turn.
          if (ref.kind === "range") {
            throw Object.assign(new Error(projection.reason), { code: projection.code });
          }
          sections.push(reference(plan.modality === "pdf"
            ? "Polyth could not extract its text"
            : "it is not plain text, so Polyth did not inline it"));
          continue;
        }
        sections.push(projection.section);
      }
      deliveredAttachments = forwarded;
      projectedSections = sections;
    }
    // Model-visible behavior instructions are logged BEFORE the turn that
    // first runs under a new revision (worst case after restart: one benign
    // re-append, which replay tooling dedupes by revision).
    if (deps.behavior) {
      const cur = await deps.behavior.current().catch(() => null);
      const snapshot = !deps.instructionProvisioned
        ? true
        : await deps.instructionProvisioned(sessionId, proj.resolvedHarnessId).catch(() => false);
      const live = snapshot === true || (typeof snapshot === "object" && snapshot.provisioned);
      const contributions = typeof snapshot === "object" ? snapshot.contributions : undefined;
      const verification = typeof snapshot === "object" ? snapshot.verification : undefined;
      // A context-source policy may deliver this chat a shorter text than the
      // global one; the event names the text that was actually applied.
      const applied = (typeof snapshot === "object" ? snapshot.effective : undefined) ?? cur;
      if (applied && cur && live && behaviorLogged.get(sessionId) !== applied.revision) {
        await appendAndBroadcast(sessionId, "behavior/instructions-applied", {
          revision: applied.revision, digest: applied.digest, scope: "global",
          ...(contributions?.length ? { contributions } : {}),
          ...(verification ? { verification } : {}),
        }, { ignorable: true });
        behaviorLogged.set(sessionId, applied.revision);
      }
    }
    const firstTurnOfRuntimeLeg = proj.runtimeLeg
      ? proj.runtimeLeg.bootstrap !== "native-resume"
      : !(recoveryEvents ? contextTurnStarted(recoveryEvents) : factsContextTurnStarted);
    // Workspace instructions ride in the first user message of a runtime leg.
    // A native compaction may summarize that message away, so the first turn
    // after an unrestored compaction delivers them again, like goals and pins.
    const pendingCompactionSeq = recoveryEvents ? unrestoredCompactionSeq(recoveryEvents) : factsCompactionSeq;
    let workspaceInstructions: string | null = null;
    let workspaceInstructionsEnabled = false;
    if (
      !contextFree
      && (firstTurnOfRuntimeLeg || pendingCompactionSeq !== null)
      && deps.workspaceInstructions
      && deps.workspaceInstructionsEnabled
    ) {
      workspaceInstructionsEnabled = await deps.workspaceInstructionsEnabled().catch(() => false);
    }
    if (workspaceInstructionsEnabled && deps.workspaceInstructions) {
      const project = await projects.get(proj.projectId);
      if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      workspaceInstructions = workspaceInstructionsContext(await deps.workspaceInstructions.read(
        await executionCwd(proj, project),
        proj.projectId,
      ) ?? "");
    }
    // With no compaction awaiting restoration the hook has nothing to
    // decorate and gets no log (see TurnHooks.beforeTurn).
    const decoration = hooks.beforeTurn && !contextFree
      ? await hooks.beforeTurn(sessionId, recoveryEvents ?? [])
      : null;
    // Without a replay no recovery is pending: the plan would be null.
    const epochRecovery = contextFree || !recoveryEvents ? null : await runtimeEpochRecoveryPlan(
      sessionId,
      recoveryEvents,
      decoration === null,
      { model },
    );
    const contextWindow = projectionContextWindow(sessionId, proj);
    const pendingPressure = contextFree
      ? null
      : recoveryEvents
        ? pendingContextPressure(recoveryEvents, contextWindow?.fraction)
        : factsPendingContextPressure(factsAnnouncedPressure, contextWindow?.fraction);
    const pressureLevel = pendingPressure !== null
      && deps.contextPressureEnabled
      && await deps.contextPressureEnabled().catch(() => false)
      ? pendingPressure
      : null;
    const turnProject = await projects.get(proj.projectId);
    if (!turnProject) throw Object.assign(new Error("project not found"), { code: "not-found" });
    let turnWorkspace = resolveWorkspaceContext(turnProject, proj);
    const recoveryContext = contextFree ? "" : [
      proj.purpose ? deps.purposeContext?.(proj) : undefined,
      workspaceManifestContext(proj, turnWorkspace),
      workspaceInstructions,
      epochRecovery?.recoveryContext,
      epochRecovery ? projectMoveContext(recoveryEvents ?? [], turnWorkspace.repositories.find((row) => row.repositoryId === proj.workspace?.executionRepositoryId)?.path) : undefined,
      decoration?.recoveryContext,
      // Package context (a finished workflow's result, ...) appended since the
      // previous prompt never reached the native leg on its own. An epoch
      // recovery already restores it as part of the confirmed dialogue.
      epochRecovery ? undefined : pendingPackageContext(recoveryEvents ?? pendingWindow ?? []),
      pressureLevel !== null ? contextPressureText({
        level: pressureLevel,
        fraction: contextWindow!.fraction!,
        ...(contextWindow!.usedTokens !== undefined ? { usedTokens: contextWindow!.usedTokens } : {}),
        ...(contextWindow!.limitTokens !== undefined ? { limitTokens: contextWindow!.limitTokens } : {}),
      }) : undefined,
    ].filter((value): value is string => Boolean(value)).join("\n\n");
    const epochPinnedSourceSeqs = epochRecovery
      ? [...new Set([
          ...epochRecovery.pinnedSourceSeqs,
          ...(decoration?.pinnedSourceSeqs ?? []),
        ])]
      : [];
    // Preparation is complete: a Stop that arrived during it is honoured before
    // any durable user row exists. A queued dispatch already owns a reserved
    // operation, so it is cancelled only at the claim gate below, whose
    // rejected settlement releases the reservation.
    if (!reserved && turn.earlyAbortRequested()) throw turnCancelled();
    const hiddenUserMessage = input.hiddenUserMessage === true || input.autoResume === true || input.keepAlive === true;
    // This turn answers the pending compaction when it restores anything; the
    // stamp keeps later turns from delivering the same context again.
    const workspaceInstructionsRestored = workspaceInstructions !== null && pendingCompactionSeq !== null;
    const compactionRestoredSeq = decoration?.compactionSeq
      ?? (workspaceInstructionsRestored ? pendingCompactionSeq! : undefined);
    const messageData: JsonObject = {
      text, ...(raw !== text ? { raw } : {}),
      workspace: turnWorkspace as unknown as JsonObject,
      ...(reserved ? { queueId: reserved.queueId } : {}),
      ...(input.githubConflictResolution === true ? { githubConflictResolution: true } : {}),
      ...(hiddenUserMessage ? { hiddenUserMessage: true } : {}),
      ...(typeof input.displayText === "string" && !hiddenUserMessage ? { displayText: input.displayText } : {}),
      ...(input.keepAlive === true ? { keepAlive: true } : {}),
      ...(input.attachments ? { attachments: input.attachments as unknown as JsonObject[] } : {}),
      ...(input.command ? { command: input.command as unknown as JsonObject } : {}),
      ...(memory ? { memory: memory as unknown as JsonObject } : {}),
      ...(recoveryContext ? { recoveryContext } : {}),
      ...(pressureLevel !== null ? { contextPressure: { level: pressureLevel } } : {}),
      ...(compactionRestoredSeq !== undefined ? {
        compactionRecovery: {
          compactionSeq: compactionRestoredSeq,
          ...(decoration?.goalRestored ? { goalRestored: true } : {}),
          ...(decoration?.pinnedSourceSeqs.length
            ? { pinnedSourceSeqs: decoration.pinnedSourceSeqs }
            : {}),
          ...(workspaceInstructionsRestored ? { workspaceInstructionsRestored: true } : {}),
        },
      } : {}),
      ...(epochRecovery ? {
        runtimeEpochRecovery: {
          epoch: epochRecovery.epoch,
          markerSeq: epochRecovery.markerSeq,
          ...(epochRecovery.goalRestored || decoration?.goalRestored
            ? { goalRestored: true }
            : {}),
          ...(epochPinnedSourceSeqs.length
            ? { pinnedSourceSeqs: epochPinnedSourceSeqs }
            : {}),
        },
      } : {}),
      ...(input.agentProfileId !== undefined ? { agentProfileId: input.agentProfileId } : {}),
      ...(input.agentProfileId ? {
        ...(model ? { resolvedModel: model as unknown as JsonObject } : {}),
        ...(agent ? { resolvedAgent: agent } : {}),
      } : {}),
      ...(input.autoResume === true ? { autoResume: true } : {}),
      ...(input.author ? { author: input.author as unknown as JsonObject } : {}),
      ...(input.sentBySessionId ? { sentBySessionId: input.sentBySessionId } : {}),
    };
    let operation = reserved?.operation;
    const existingEvents = await eventsOfTypeList(sessionId, ["user/message", "queue/enqueued", "context/memory-prepared"]);
    type MemoryDeliveryMode = "structured-context" | "text" | "unsupported";
    type MemoryDeliveryStatus = "confirmed" | "degraded" | "unsupported" | "failed";
    const appendMemoryDeliveryReceipt = async (
      status: MemoryDeliveryStatus,
      transportReceipt?: string,
    ): Promise<void> => {
      if (!deps.memory) return;
      const events = await eventsOfTypeList(sessionId, ["context/memory-prepared", "context/memory-delivery"]);
      const prepared = events.find((event) =>
        event.type === "context/memory-prepared"
        && (event.data as { operationId?: unknown }).operationId === operation?.operationId,
      );
      if (!prepared || events.some((event) =>
        event.type === "context/memory-delivery"
        && (event.data as { operationId?: unknown }).operationId === operation?.operationId,
      )) return;
      const preparedData = prepared.data as { modelVisibleText?: unknown };
      // The current adapter-neutral runtime contract has a text request only.
      // Do not claim structured/native transport until an adapter reports it.
      const mode: MemoryDeliveryMode = typeof preparedData.modelVisibleText === "string"
        && preparedData.modelVisibleText.length > 0
        ? "text"
        : "unsupported";
      await appendAndBroadcast(sessionId, "context/memory-delivery", {
        operationId: operation!.operationId,
        preparedEventSeq: prepared.seq,
        harnessId: rt.harnessId ?? proj.resolvedHarnessId ?? "unknown",
        mode,
        status: mode === "unsupported" && status !== "failed" ? "unsupported" : status,
        ...(transportReceipt ? { transportReceipt } : {}),
      }, { ignorable: true });
    };
    let message = reserved
      ? existingEvents.find((event) =>
          event.type === "user/message"
          && (event.data as { queueId?: unknown }).queueId === reserved.queueId)
      : undefined;
    // Only a message this admission created may consume a composer draft; a
    // replayed operation must not clear text typed after it was sent.
    let messageAdmittedHere = false;
    if (reserved && !message) {
      const queued = existingEvents.findLast((event) =>
        event.type === "queue/enqueued"
        && (event.data as { queueId?: unknown }).queueId === reserved.queueId);
      const sourceOperationId = (queued?.data as { sourceOperationId?: unknown } | undefined)
        ?.sourceOperationId;
      if (typeof sourceOperationId === "string") {
        const source = await durable.operation(sourceOperationId);
        message = existingEvents.find((event) =>
          event.type === "user/message" && event.seq === source?.ownerEventSeq);
      }
    }
      if (!operation) {
        const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
          sessionId,
          mutationKind: "turn-submit",
          ...(input.clientOperationId ? { clientOperationId: input.clientOperationId } : {}),
          ...(clientRequestFingerprint ? { clientRequestFingerprint } : {}),
          intentEvent: { type: "user/message", data: messageData },
        }));
        operation = prepared.operation;
        message = prepared.intentEvent;
        messageAdmittedHere = true;
        // A replayed admission may name a durable terminal/unknown operation.
        // It never reaches the runtime again: server reconciliation remains the
        // only authority for an uncertain prior side effect.
        if (input.clientOperationId && operation.state !== "prepared") {
          if (operation.state === "confirmed") {
            // A receipt append may have failed after the runtime operation was
            // durably confirmed. Repair the receipt without replaying runtime.
            await appendMemoryDeliveryReceipt(operation.receipt ? "confirmed" : "degraded", operation.receipt);
            return {};
          }
          if (operation.state === "unknown") {
            await appendMemoryDeliveryReceipt("failed");
            throw outcomeError({ kind: "unknown", operationId: operation.operationId, message: operation.message ?? "admission outcome is unknown" });
          }
          await appendMemoryDeliveryReceipt("failed");
          throw Object.assign(new Error(operation.message ?? "prior admission was rejected"), {
            code: operation.code ?? "client-operation-rejected",
          });
        }
      } else if (!message) {
      // The queue reservation is the transactionally-owned durable intent.
      // The model-visible message still lands before the claimed network call.
      message = await appendAndBroadcast(sessionId, "user/message", messageData);
      messageAdmittedHere = true;
    }
    if ((message?.data as { keepAlive?: unknown } | undefined)?.keepAlive === true) {
      keepAliveTurns.add(sessionId);
    } else {
      keepAliveTurns.delete(sessionId);
      // The user answered the harness's hint (or ignored it): it is spent.
      clearPromptSuggestion(sessionId);
      // A turn admitted into a paused session continues it: Continue, or a
      // person writing to it.
      if (messageAdmittedHere) await endPause(sessionId, "continued");
    }

    // The session now acts for the person who wrote this message. Tools read
    // it to choose whose account to use, so it is durable before the runtime
    // sees the prompt. The recorded author wins over the input on a replay.
    const turnAuthor = normalizeSessionPerson((message?.data as { author?: unknown } | undefined)?.author);
    if (turnAuthor && !isDeepStrictEqual(proj.actor, turnAuthor)) {
      await applyProjection(sessionId, (current) =>
        isDeepStrictEqual(current.actor, turnAuthor) ? current : { ...current, actor: turnAuthor });
    }
    // Only a person who typed it (no delegation, schedule or judge) can own
    // the chat; a delegated child inherits its parent's owner instead.
    if (messageAdmittedHere && turnAuthor && !turnAuthor.via && !proj.parentId && proj.spaceId && deps.personWrote) {
      try {
        await deps.personWrote({ sessionId, spaceId: proj.spaceId, userId: turnAuthor.userId });
      } catch (error) {
        console.warn(`[polyth] owner registration failed for ${sessionId}`, error);
      }
    }
    if (messageAdmittedHere && !hiddenUserMessage) {
      await consumeAdmittedDraft(sessionId, turnAuthor, [input.text, text, raw], input.attachments ?? []);
    }

    const recordedWorkspace = (message?.data as { workspace?: WorkspaceContext } | undefined)?.workspace;
    if (recordedWorkspace) {
      if (!isDeepStrictEqual(recordedWorkspace, turnWorkspace)) {
        throw Object.assign(new Error("Workspace changed since this turn was prepared; submit a new turn in the current workspace"), { code: "conflict" });
      }
      turnWorkspace = recordedWorkspace;
    }

    // Who is speaking, who reads this chat and which memory it has. Persisted
    // before delivery; a retry sends the exact recorded block, so a changed
    // audience never rewrites what an operation already told the model.
    if (operation && !contextFree && input.keepAlive !== true) {
      // `existingEvents` does not load this type: read it explicitly so a replay
      // finds the recorded block instead of assembling it again.
      const recorded = (await eventsOfTypeList(sessionId, ["context/people-prepared"])).find((event) =>
        (event.data as { operationId?: unknown }).operationId === operation!.operationId,
      );
      let peopleText = typeof (recorded?.data as { modelVisibleText?: unknown } | undefined)?.modelVisibleText === "string"
        ? (recorded!.data as { modelVisibleText: string }).modelVisibleText
        : undefined;
      if (!recorded) {
        const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
        // An agent wrote this turn to its worker: naming a speaker would make
        // the packet the person's words. Who may read is decided elsewhere.
        const byAgent = isDelegatedWorker(proj)
          && (!turnAuthor || turnAuthor.via !== undefined || Boolean((message?.data as { sentBySessionId?: unknown } | undefined)?.sentBySessionId));
        const block = spaceId && !byAgent ? turnPeopleBlock(spaceId, sessionId, turnAuthor) : undefined;
        if (block) {
          await appendAndBroadcast(sessionId, "context/people-prepared", {
            operationId: operation.operationId,
            modelVisibleText: block.text,
            ...(block.speaker ? { speaker: block.speaker as unknown as JsonObject } : {}),
            readers: block.readers as unknown as JsonObject[],
          }, { ignorable: true });
          peopleText = block.text;
        }
      }
      if (peopleText) projectedSections.push(peopleText);

      // Package-owned blocks (e.g. running project actions). Same rule: recorded
      // once per operation, a retry resends the exact recorded text.
      // Chats the message names join the same record: by the mention token
      // `[@Title](polyth://session/<id>)`, by a bare `polyth://session/<id>`
      // link or by a bare id (a pasted chat id is a UUID). Each candidate is
      // looked up and re-checked here, on the admitted message only; an id
      // that is no chat the author and every reader can open leaves no trace.
      const messageText = typeof (message?.data as { text?: unknown } | undefined)?.text === "string"
        ? (message!.data as { text: string }).text : "";
      const mentionIds = sessionReferenceIds(messageText);
      // Projects and chat folders the message names, by token or bare link.
      const placeRefs = placeReferences(messageText);
      const turnContextEvents = await eventsOfTypeList(sessionId, CANCELLED_WAIT_EVENTS);
      const cancelledWaits = untoldCancelledWaits(turnContextEvents);
      if (deps.turnContext || mentionIds.length > 0 || placeRefs.length > 0 || cancelledWaits.length > 0) {
        const recordedContext = turnContextEvents.find((event) => event.type === "context/turn-prepared"
          && (event.data as { operationId?: unknown }).operationId === operation!.operationId,
        );
        let contextText = typeof (recordedContext?.data as { modelVisibleText?: unknown } | undefined)?.modelVisibleText === "string"
          ? (recordedContext!.data as { modelVisibleText: string }).modelVisibleText
          : undefined;
        if (!recordedContext) {
          const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
          let worktreePath: string | undefined;
          if (!turnProject.remote) {
            try { worktreePath = workspaceExecutionPath(turnProject, proj); } catch { worktreePath = undefined; }
          }
          const collected = spaceId && deps.turnContext
            ? await deps.turnContext.collect({ spaceId, sessionId, projectId: proj.projectId, userId: turnAuthor?.userId, worktreePath }).catch(() => "")
            : "";
          const mentioned = spaceId && mentionIds.length > 0
            ? await mentionedChatsBlock({
                spaceId, current: proj, ids: mentionIds, authorId: turnAuthor?.userId,
                lookup: (id) => store.projection(id),
                projectName: async (id) => (await projects.get(id))?.name,
              }).catch(() => undefined)
            : undefined;
          const places = spaceId && placeRefs.length > 0
            ? await mentionedPlacesBlock({
                spaceId, current: proj, refs: placeRefs, authorId: turnAuthor?.userId,
                project: async (id) => {
                  const row = await projects.get(id);
                  return row ? { name: row.name || "project", ...(row.spaceId ? { spaceId: row.spaceId } : {}) } : undefined;
                },
                folders: async (id) => deps.org ? deps.org.folderList(id) : [],
                chats: (id) => store.projections(id),
              }).catch(() => undefined)
            : undefined;
          const cancelled = cancelledWaits.length > 0
            ? cancelledWaitsBlock(cancelledWaits, await eventsOfTypeList(sessionId, [SESSION_WAIT_ARMED_EVENT]))
            : undefined;
          const combined = [collected, cancelled, mentioned, places].filter((part): part is string => Boolean(part)).join("\n\n");
          if (combined) {
            await appendAndBroadcast(sessionId, "context/turn-prepared", {
              operationId: operation.operationId,
              modelVisibleText: combined,
              ...(cancelled ? { cancelledWaits } : {}),
            }, { ignorable: true });
            contextText = combined;
          }
        }
        if (contextText) projectedSections.push(contextText);
      }
    }

    // Memory is prepared after the durable operation has an operationId, but
    // before runtime delivery. Retries recover the exact persisted package;
    // they never perform a second recall against changed project state.
    let memoryContribution: MemoryRuntimeContribution | undefined;
    let memoryScope: { spaceId: string; projectId: string; principalId: string } | undefined;
    let memoryPreparedEventSeq: number | undefined;
    if (deps.memory && operation && !contextFree) {
      const prepared = existingEvents.find((event) =>
        event.type === "context/memory-prepared"
        && (event.data as { operationId?: unknown }).operationId === operation!.operationId,
      );
      if (prepared) {
        memoryPreparedEventSeq = prepared.seq;
        const data = prepared.data as unknown as MemoryRuntimeContribution & { operationId: string };
        memoryContribution = {
          status: data.status,
          ...(data.requiresMemory === true ? { requiresMemory: true } : {}),
          ...(typeof data.modelVisibleText === "string" ? { modelVisibleText: data.modelVisibleText } : {}),
          selected: (Array.isArray(data.selected) ? data.selected : []) as MemoryRuntimeContribution["selected"],
          omittedCount: Number(data.omittedCount) || 0,
          estimate: (data.estimate && typeof data.estimate === "object"
            ? data.estimate
            : { bytes: 0, estimated: true }) as MemoryRuntimeContribution["estimate"],
          dataRevision: String(data.dataRevision),
          settingsRevision: String(data.settingsRevision),
          generation: String(data.generation),
          digest: String(data.digest),
          reasons: Array.isArray(data.reasons) ? data.reasons.map(String) : [],
        };
      } else {
        const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
        if (!spaceId) throw Object.assign(new Error("memory Space scope is unavailable"), { code: "forbidden" });
        // The session is the trusted internal principal for a canonical run;
        // no client/model-supplied principal or Space value enters this scope.
        memoryScope = { spaceId, projectId: proj.projectId, principalId: `session:${sessionId}` };
        memoryContribution = await deps.memory.recall(memoryScope, {
          sessionId,
          operationId: operation.operationId,
          intent: text,
          // A worker starts without the memory policy, so its block explains itself.
          ...(isDelegatedWorker(proj) ? { explain: true } : {}),
          ...(recoveryContext ? { workingContext: recoveryContext } : {}),
          ...(input.memory ? { memory: input.memory } : {}),
        });
        const preparedEvent = await appendAndBroadcast(sessionId, "context/memory-prepared", {
          operationId: operation.operationId,
          status: memoryContribution.status,
          ...(memoryContribution.requiresMemory ? { requiresMemory: true } : {}),
          ...(memoryContribution.modelVisibleText ? { modelVisibleText: memoryContribution.modelVisibleText } : {}),
          selected: memoryContribution.selected as unknown as JsonObject[],
          omittedCount: memoryContribution.omittedCount,
          estimate: memoryContribution.estimate as unknown as JsonObject,
          dataRevision: memoryContribution.dataRevision,
          settingsRevision: memoryContribution.settingsRevision,
          generation: memoryContribution.generation,
          digest: memoryContribution.digest,
          reasons: memoryContribution.reasons,
          ...(input.memory ? { memory: input.memory as unknown as JsonObject } : {}),
        }, { ignorable: true });
        memoryPreparedEventSeq = preparedEvent.seq;
      }
      if (!memoryScope) {
        const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
        if (!spaceId) throw Object.assign(new Error("memory Space scope is unavailable"), { code: "forbidden" });
        memoryScope = { spaceId, projectId: proj.projectId, principalId: `session:${sessionId}` };
      }
      if (!(await deps.memory.checkFence(memoryScope, {
        generation: memoryContribution.generation,
        settingsRevision: memoryContribution.settingsRevision,
      }))) {
        await appendMemoryDeliveryReceipt("failed");
        throw Object.assign(new Error("memory policy changed while preparing this turn"), { code: "conflict" });
      }
      if (memoryAdmissionBlocked(memoryContribution)) {
        await appendMemoryDeliveryReceipt("failed");
        throw Object.assign(new Error("memory is required before this turn can run"), { code: "memory-required" });
      }
      if (memoryContribution.modelVisibleText) projectedSections.push(memoryContribution.modelVisibleText);
      // Before delivery: once it is sent the harness holds it for good.
      if (memoryContribution.selected.some((item) => (item as { layer?: unknown }).layer === "person")) {
        await markPersonalContext(sessionId);
      }
    }

    // The files as they are before the runtime sees this prompt: what a later
    // rollback to it puts back. Local checkouts only.
    if (!turnProject.remote) {
      let checkpointCwd: string | undefined;
      try { checkpointCwd = workspaceExecutionPath(turnProject, proj); } catch { checkpointCwd = undefined; }
      await checkpointBeforeTurn(sessionId, checkpointCwd, message?.seq);
    }

    admitting.add(sessionId);
    // A hidden message (e.g. a delegated-permission wake) is not the person's
    // request: it neither names the session nor cancels a title that is still
    // being resolved from the real request (a workflow parent's run input).
    const titleNeutralTurn = input.hiddenUserMessage === true || input.keepAlive === true;
    if (titleNeutralTurn) {
      // Title intent stays with whoever requested it.
    } else if (isPlaceholderTitle(proj.title, sessionId)) {
      const titlePolicy = await resolveAutomaticTitlePolicy(sessionId);
      const wantsAutomaticTitle = input.autoTitle === true || titlePolicy !== undefined;
      if (wantsAutomaticTitle) {
        autoTitleRequested.add(sessionId);
        if (input.text.trim()) {
          autoTitlePrompt.set(sessionId, input.text);
          autoTitleFilesOnly.delete(sessionId);
        } else if (input.attachments?.length && !autoTitlePrompt.has(sessionId)) {
          autoTitleFilesOnly.set(sessionId, input.attachments.map((ref) => ref.name ?? "").filter((name) => name.trim()));
        }
        if (titlePolicy?.mode === "always") titleFallbackClaimed.add(sessionId);
      } else {
        clearAutomaticTitleTracking(sessionId);
      }
    } else {
      clearAutomaticTitleTracking(sessionId);
    }
    // Spawn timing: claimed dispatch through its settled receipt. Only a
    // session's first delivered admission is kept, whatever its outcome.
    const outcome = await spawnTelemetry.time(sessionId, "turnAdmissionMs", () => runPreparedOperation<{ admissionId?: string }, void>(
      operation,
      async (operationId) => {
        // Last gate, after the claim and before anything leaves the process:
        // returned before any runtime call, so `rejected` is a proven
        // non-application. Its settlement also releases a queue reservation.
        if (turn.earlyAbortRequested()) {
          return { kind: "rejected", code: "turn-cancelled", message: turnCancelled().message };
        }
        if (deps.memory && memoryContribution && memoryScope && !(await deps.memory.checkFence(memoryScope, {
          generation: memoryContribution.generation,
          settingsRevision: memoryContribution.settingsRevision,
        }))) {
          throw Object.assign(new Error("memory policy changed before runtime delivery"), { code: "conflict" });
        }
        if (memoryAdmissionBlocked(memoryContribution)) {
          throw Object.assign(new Error("memory is required before this turn can run"), { code: "memory-required" });
        }
        const request = {
          sessionId,
          workspace: turnWorkspace,
          text: composeProjectedPrompt(
            recoveredUserText(text, recoveryContext || undefined),
            projectedSections,
          ),
          ...(nativeDescriptor ? {
            command: {
              id: nativeDescriptor.id,
              owner: "native" as const,
              name: nativeDescriptor.name,
              ...(nativeCommand?.args ? { args: nativeCommand.args } : {}),
            },
          } : {}),
          // Only the refs the harness itself can deliver. A projected text
          // file is already in `text`; forwarding it too would duplicate it.
          ...(deliveredAttachments?.length ? { attachments: deliveredAttachments } : {}),
          ...(model ? { model } : {}),
          ...(agent ? { agent } : {}),
        };
        syncAutoCompaction(sessionId, proj, rt);
        return rt.startTurnOperation
          ? rt.startTurnOperation(request, operationId)
          : rt.startTurn(request);
      },
      () => ({}),
      reserved
        ? async (settled, unknownCode) => {
            if (settled.kind === "confirmed") {
              await broadcastTail(sessionId, () => deps.queue!.confirmQueueReservation(
                operation!.operationId,
                settled.receipt,
              ));
            } else if (settled.kind === "rejected") {
              await broadcastTail(sessionId, () => deps.queue!.releaseQueueReservation(
                operation!.operationId,
                { kind: "rejected", code: settled.code, message: settled.message },
              ));
            } else {
              await settleOperation(operation!, settled, unknownCode);
            }
          }
      : undefined,
      // The epoch's first prompt goes to a leg whose native process may still
      // be starting; an unconfirmed admission past this bound is unknown.
      epochRecovery ? RUNTIME_STARTUP_AWAIT_MS : RUNTIME_AWAIT_MS,
    ));
    if (memoryContribution && memoryPreparedEventSeq !== undefined) {
      const status = outcome.kind === "confirmed"
        ? (outcome.receipt ? "confirmed" : "degraded")
        : "failed";
      await appendMemoryDeliveryReceipt(status, outcome.kind === "confirmed" ? outcome.receipt : undefined);
    }
    if (outcome.kind !== "confirmed") {
      admitting.delete(sessionId);
      clearAutomaticTitleTracking(sessionId);
      if (outcome.kind === "rejected" && (outcome.code === "invalid-model" || outcome.code === "invalid-variant")) {
        // The adapter's own model check refused what the catalog offered.
        signalModelCatalogStale(rt.harnessId ?? proj.resolvedHarnessId, proj.projectId, "preflight-invalid-model");
      }
      if (outcome.kind === "rejected") {
        // An early cancel is a user Stop, not a failure: no `turn/failed` and no
        // failed projection. The caller's rejected-send path hands the prompt
        // back to the composer, and the session stays idle.
        if (outcome.code !== "turn-cancelled") {
          await appendAndBroadcast(sessionId, "turn/failed", {
            error: outcome.message,
            operationId: operation.operationId,
          }, { ignorable: true });
          await updateProjection(sessionId, { status: "failed" });
        }
      } else {
        await updateProjection(sessionId, { status: "unknown" });
        scheduleReconciliation(sessionId, proj, rt, "mutation-outcome-unknown");
      }
      throw outcome.kind === "rejected" && outcome.code === "turn-cancelled"
        ? turnCancelled()
        : outcomeError(outcome);
    }
    if (!titleNeutralTurn && autoTitleRequested.has(sessionId)) beginAutomaticTitleResolution(sessionId, rt, true);
    if (decoration?.goalRestored) {
      await appendAndBroadcast(sessionId, "goal/context-restored", {
        compactionSeq: decoration.compactionSeq,
        sourceMessageSeq: message!.seq,
      }, { ignorable: true });
    }
    if (decoration?.pinnedSourceSeqs.length) {
      await appendAndBroadcast(sessionId, "context/restored", {
        compactionSeq: decoration.compactionSeq,
        sourceMessageSeq: message!.seq,
        pinnedSourceSeqs: decoration.pinnedSourceSeqs,
      }, { ignorable: true });
    }
    if (epochRecovery && !decoration && epochRecovery.goalRestored) {
      await appendAndBroadcast(sessionId, "goal/context-restored", {
        epoch: epochRecovery.epoch,
        epochMarkerSeq: epochRecovery.markerSeq,
        sourceMessageSeq: message!.seq,
      }, { ignorable: true });
    }
    if (epochRecovery && !decoration && epochRecovery.pinnedSourceSeqs.length) {
      await appendAndBroadcast(sessionId, "context/restored", {
        epoch: epochRecovery.epoch,
        epochMarkerSeq: epochRecovery.markerSeq,
        sourceMessageSeq: message!.seq,
        pinnedSourceSeqs: epochRecovery.pinnedSourceSeqs,
      }, { ignorable: true });
    }
    return { turnId: randomUUID() };
  };

  const admitTurnCore = (
    sessionId: string, proj: SessionProjection, rt: AgentRuntime, input: UserTurnInput,
    reserved?: { operation: DurableOperation; queueId: string },
    clientRequestFingerprint?: string,
  ): Promise<SendResult> => {
    // Callers hold the session lock, so this is the only turn in preparation.
    // The latch lives until admission returns or throws, never past dispatch.
    const latch = turnPhases.open(sessionId);
    const admit = () => admitTurnCoreUnfenced(sessionId, proj, rt, input, reserved, clientRequestFingerprint, latch);
    return (deps.admission ? deps.admission.admit(admit) : admit())
      .finally(() => turnPhases.release(sessionId, latch));
  };

  /** Admission joins the same per-session serialization as runtime callbacks
   *  and Revert/Fork, closing the idle-row-vs-new-turn activation race. */
  const admitTurn = (
    sessionId: string, proj: SessionProjection, rt: AgentRuntime, input: UserTurnInput,
    reserved?: { operation: DurableOperation; queueId: string },
    clientRequestFingerprint?: string,
  ): Promise<SendResult> =>
    withSessionLock(sessionId, async () => {
      let current = (await store.projection(sessionId)) ?? proj;
      assertIsolationExecutable(current);
      if (lastTurnId.has(sessionId)) await releaseRecordedStoppedTurn(sessionId);
      const active = turnActive(sessionId);
      if (current.harnessTransition) {
        current = await finishHarnessSwitchUnderLock(sessionId);
        if (current.harnessTransition) {
          return enqueueMessage(
            sessionId,
            input.text,
            waitingDelivery(input.delivery),
            "harness-switch",
            input.attachments,
            input.command,
            undefined,
            input.clientOperationId,
            clientRequestFingerprint,
            input.hiddenUserMessage === true || input.autoResume === true,
            input.memory,
            input.author,
            input.displayText,
          );
        }
        rt = await ensureWired(sessionId, current);
      }
      let stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
      const unsafeStatus = current.status === "reconciling"
        || (current.status === "unknown" && !stoppedTurnRecorded);
      const reconciliation = await durable.reconciliation(sessionId);
      const barrier = reconciliation?.state === "reconciling"
        || reconciliation?.state === "blocked"
        || (reconciliation?.state === "unknown" && !stoppedTurnRecorded);
      const unresolved = await sendAdmissionBlocking(sessionId);
      const reservedId = reserved?.operation.operationId;
      const blocking = unresolved && unresolved.operationId !== reservedId
        ? unresolved
        : undefined;
      const requestsWaiting = blockingRequestTotal(await logFacts(sessionId)) > 0;
      if (active || unsafeStatus || barrier || blocking || requestsWaiting) {
        if (!deps.queue || reserved) {
          throw Object.assign(new Error("turn admission changed while the request was waiting"), {
            code: "conflict",
          });
        }
        const delivery = queuedDelivery(input.delivery);
        const reason = active
          ? "turn-active"
          : barrier
            ? "reconciliation-active"
            : blocking
              ? "mutation-active"
              : requestsWaiting
                ? "request-waiting"
                : `session-${current.status}`;
        return enqueueMessage(
          sessionId,
          input.text,
          delivery,
          reason,
          input.attachments,
          input.command,
          undefined,
          input.clientOperationId,
          clientRequestFingerprint,
            input.hiddenUserMessage === true || input.autoResume === true,
            input.memory,
            input.author,
            input.displayText,
        );
      }
      // A launch-locked runtime (e.g. Antigravity) freezes model/effort/agent
      // at native creation. Apply the next turn's selection by replacing the
      // idle leg first, instead of admitting a turn the runtime must refuse.
      const launchAligned = await alignLaunchSelectionUnderLock(
        sessionId,
        current,
        rt,
        input.model ?? current.model,
        input.agent ?? current.agent,
      );
      if (launchAligned) {
        current = launchAligned.projection;
        rt = launchAligned.runtime;
      }
      return admitTurnCore(sessionId, current, rt, input, reserved, clientRequestFingerprint);
    });

  // Import half: one scan shared by browse/import/sync — backend sessions
  // deduped by id, already-adopted ones filtered out, most recent first.
  const backendSessionScan = async (projectId: string) => {
    const project = await projects.get(projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const runtime = await runtimes.forProject(projectId, project.path);
    const known = await store.projections(projectId);
    const adopted = new Set(known.map((s) => s.backendSessionId).filter(Boolean));
    const seen = new Set<string>();
    const items: RuntimeSession[] = [];
    let total = 0;
    for (const remote of await runtime.sessions()) {
      if (seen.has(remote.id)) continue;
      seen.add(remote.id);
      total += 1;
      if (adopted.has(remote.id)) continue;
      const binding = await newRuntimeBinding(runtime, remote.id, project.path, undefined);
      if (await durable.hasDeletionTombstone({
        canonicalSessionId: `candidate:${remote.id}`,
        authorityId: binding.authorityId,
        generation: binding.generation,
        location: binding.location,
        backendSessionId: remote.id,
      })) continue;
      items.push(remote);
    }
    items.sort((a, b) => b.updatedAt - a.updatedAt);
    return { project, runtime, items, total };
  };

  const transitionRuntimeEpochUnderLock = async (
    sessionId: string,
    runtime: AgentRuntime,
    options: RuntimeEpochTransitionOptions,
  ): Promise<RuntimeEpochTransitionResult> => {
        let projection = await store.projection(sessionId);
        if (!projection) {
          throw Object.assign(new Error("session not found"), { code: "not-found" });
        }
        const oldBinding = projection.runtimeBinding;
        if (!oldBinding || projection.backendSessionId !== oldBinding.backendSessionId) {
          throw Object.assign(
            new Error("runtime epoch transition requires a complete persisted binding"),
            { code: "binding-mismatch" },
          );
        }
        const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
        if (!endpoint) {
          throw Object.assign(
            new Error("runtime epoch transition requires endpoint identity"),
            { code: "unsupported" },
          );
        }
        let fence: RuntimeEpochFence | undefined;
        if (options.authorityDisposition.kind === "unknown-session-replaced") {
          if (lastTurnId.has(sessionId) || admitting.has(sessionId)) {
            throw Object.assign(
              new Error("cannot replace an unknown session while a turn is active"),
              { code: "conflict" },
            );
          }
        } else if (options.authorityDisposition.kind === "session-execution-released") {
          const disposition = options.authorityDisposition;
          if (
            disposition.authorityId !== oldBinding.authorityId
            || disposition.generation !== oldBinding.generation
            || disposition.backendSessionId !== oldBinding.backendSessionId
          ) {
            throw Object.assign(
              new Error("runtime epoch requires proof of the released session binding"),
              { code: "epoch-proof-required" },
            );
          }
          fence = {
            mode: "session-released",
            authorityId: disposition.authorityId,
            generation: disposition.generation,
            backendSessionId: disposition.backendSessionId,
          };
        } else if (endpoint.control.kind === "owned") {
          const disposition = options.authorityDisposition;
          if (
            disposition.kind !== "owned-authority-destroyed"
            ||
            disposition.authorityId !== oldBinding.authorityId
            || disposition.generation !== oldBinding.generation
          ) {
            throw Object.assign(
              new Error("owned runtime epoch requires proof of the released binding"),
              { code: "epoch-proof-required" },
            );
          }
          if (endpoint.authorityId === oldBinding.authorityId) {
            throw Object.assign(
              new Error("owned runtime epoch requires proof of the destroyed binding"),
              { code: "epoch-proof-required" },
            );
          }
          fence = {
            mode: "destroyed",
            authorityId: disposition.authorityId,
            generation: disposition.generation,
          };
        } else if (options.authorityDisposition.kind !== "borrowed-runtime-confirmed") {
          throw Object.assign(
            new Error("borrowed runtime epoch requires explicit user confirmation"),
            { code: "confirmation-required" },
          );
        } else if (turnActive(sessionId)) {
          throw Object.assign(
            new Error("borrowed runtime epoch cannot replace an active turn"),
            { code: "conflict" },
          );
        }

        const reset = await durable.operation(options.resetOperationId);
        if (
          !reset
          || reset.sessionId !== sessionId
          || reset.mutationKind !== "session-reset"
          || reset.state !== "confirmed"
          || !reset.receipt
          || reset.receipt === oldBinding.backendSessionId
        ) {
          throw Object.assign(
            new Error("runtime epoch transition requires a confirmed fresh session-reset"),
            { code: "epoch-reset-unconfirmed" },
          );
        }
        const epoch = oldBinding.epoch ?? 0;
        if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch >= Number.MAX_SAFE_INTEGER) {
          throw Object.assign(new Error("runtime epoch is invalid or exhausted"), {
            code: "invalid-input",
          });
        }
        const protocol = await (runtime as ReliabilityRuntime).protocol?.()
          ?? oldBinding.protocol;
        const currentEndpoint = await (runtime as ReliabilityRuntime).endpoint?.();
        if (
          !currentEndpoint
          || currentEndpoint.authorityId !== endpoint.authorityId
          || currentEndpoint.generation !== endpoint.generation
          || currentEndpoint.location.directory !== endpoint.location.directory
          || (currentEndpoint.location.workspace ?? "") !== (endpoint.location.workspace ?? "")
        ) {
          throw Object.assign(
            new Error("runtime endpoint changed during epoch preparation"),
            { code: "stale-evidence" },
          );
        }
        const replacementBinding: PersistedRuntimeBinding = {
          backendSessionId: reset.receipt,
          authorityId: endpoint.authorityId,
          generation: endpoint.generation,
          epoch: epoch + 1,
          continuity: endpoint.continuity,
          protocol,
          location: endpoint.location,
          historyBaseline: options.historyBaseline ?? "empty",
        };
        const result = await broadcastTail(sessionId, () => durable.transitionRuntimeEpoch({
          sessionId,
          expectedBinding: oldBinding,
          replacementBinding,
          resetOperationId: reset.operationId,
          reason: options.reason,
          ...(options.harness ? { harness: options.harness } : {}),
          ...(fence ? { fence } : {}),
        }));
        lastTurnId.delete(sessionId);
        admitting.delete(sessionId);
        await unwire(sessionId);
        publishProjection(result.projection);
        return result;
  };

  const prepareFreshEpochResetUnderLock = async (
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    endpoint: RuntimeEndpoint,
    cwd: string,
  ): Promise<DurableOperation> => {
    const oldBinding = projection.runtimeBinding;
    if (!oldBinding) {
      throw Object.assign(
        new Error("runtime epoch recovery requires a complete persisted binding"),
        { code: "binding-mismatch" },
      );
    }
    const events = await store.events(sessionId);
    const eventBySeq = new Map(events.map((event) => [event.seq, event]));
    const resetCandidates = (await durable.operations(sessionId))
      .filter((operation) => {
        if (
          operation.mutationKind !== "session-reset"
          || operation.state === "fenced"
          || operation.state === "rejected"
          || operation.state === "not-applied"
          || operation.receipt === oldBinding.backendSessionId
        ) {
          return false;
        }
        const owner = operation.ownerEventSeq === undefined
          ? undefined
          : eventBySeq.get(operation.ownerEventSeq);
        const data = owner?.data as {
          reason?: unknown;
          targetAuthorityId?: unknown;
          targetGeneration?: unknown;
          targetContinuity?: unknown;
        } | undefined;
        return owner?.type === "session/reset-intended"
          && data?.reason === "runtime-epoch-rehydration"
          && data.targetAuthorityId === endpoint.authorityId
          && (
            Number(data.targetGeneration) === endpoint.generation
            || (
              data.targetContinuity === "verified"
              && endpoint.continuity === "verified"
            )
          );
      })
      .sort((left, right) => right.ordinal - left.ordinal);
    let reset = resetCandidates[0];
    if (reset?.state === "executing" || reset?.state === "unknown") {
      throw Object.assign(
        new Error("fresh backend session creation outcome remains unknown"),
        { code: "outcome-unknown", operationId: reset.operationId },
      );
    }
    if (!reset) {
      const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
        sessionId,
        mutationKind: "session-reset",
        intentEvent: {
          type: "session/reset-intended",
          data: {
            reason: "runtime-epoch-rehydration",
            oldAuthorityId: oldBinding.authorityId,
            oldGeneration: oldBinding.generation,
            oldEpoch: oldBinding.epoch ?? 0,
            targetAuthorityId: endpoint.authorityId,
            targetGeneration: endpoint.generation,
            targetContinuity: endpoint.continuity,
          },
          ignorable: true,
        },
      }));
      reset = prepared.operation;
    }
    if (reset.state === "prepared") {
      const outcome = await runPreparedOperation<{ backendSessionId: string }, string>(
        reset,
        (operationId) => freshBackendSessionOperation(runtime, {
          projectId: projection.projectId,
          title: projection.title,
          titleSource: projection.titleSource,
          sessionId,
          cwd,
          ...(projection.model ? { model: projection.model } : {}),
          ...(projection.agent ? { agent: projection.agent } : {}),
        }, operationId, "epoch"),
        (backendSessionId) => ({ backendSessionId }),
        undefined,
        RUNTIME_STARTUP_AWAIT_MS,
      );
      if (outcome.kind !== "confirmed") throw outcomeError(outcome);
      reset = (await durable.operation(reset.operationId))!;
    }
    return reset;
  };

  const establishFreshRuntimeEpochUnderLock = async (
    sessionId: string,
    projection: SessionProjection,
    _runtime: AgentRuntime,
    resetOperationId?: string,
  ): Promise<SessionProjection> => {
    await unwire(sessionId);
    await ensureWired(sessionId, projection);
    let ready = await store.projection(sessionId);
    let reconciliation = await durable.reconciliation(sessionId);
    const resetOrdinal = resetOperationId
      ? (await durable.operation(resetOperationId))?.ordinal
      : undefined;
    const currentBlocker = (await durable.operations(sessionId)).some((operation) =>
      isRuntimeOperationBlocking(operation)
      && !(operation.state === "unknown"
        && resetOrdinal !== undefined
        && operation.ordinal < resetOrdinal),
    );
    const reconciliationOrdinal = reconciliation?.ordinal;
    if (!currentBlocker
      && ready?.status === "unknown"
      && resetOrdinal !== undefined
      && reconciliationOrdinal !== undefined
      && reconciliation?.state !== "ready") {
      await broadcastTail(sessionId, () => durable.settleReconciliation(
        sessionId,
        reconciliationOrdinal,
        "ready",
      ));
      await updateProjection(sessionId, { status: "idle" });
      ready = await store.projection(sessionId);
      reconciliation = await durable.reconciliation(sessionId);
    }
    if (
      !ready
      || ready.status !== "idle"
      || reconciliation?.state !== "ready"
    ) {
      throw Object.assign(
        new Error("fresh runtime epoch could not establish an idle reconciled session"),
        { code: ready?.status === "unknown" ? "outcome-unknown" : "conflict" },
      );
    }
    return ready;
  };


  const recoverFreshRuntimeEpochUnderLock = async (
    sessionId: string,
    recoveryKind: "epoch" | "unknown" = "epoch",
  ): Promise<{ projection: SessionProjection; runtime: AgentRuntime }> => {
    if ((await store.projection(sessionId))?.harnessTransition) throw Object.assign(new Error("harness switch pending"), { code: "conflict" });
    const replacingUnknown = recoveryKind === "unknown";
    let resetOperationId: string | undefined;
    let projection = await store.projection(sessionId);
    if (!projection?.runtimeBinding || !projection.backendSessionId) {
      throw Object.assign(
        new Error("runtime epoch recovery requires a complete persisted binding"),
        { code: "binding-mismatch" },
      );
    }
    const project = await projects.get(projection.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const cwd = await executionCwd(projection, project);
    // A fresh native session started in a deleted checkout never confirms, and
    // its unknown reset would fence every later recovery. Refuse before any
    // durable intent; releasing a vanished isolation moves the checkout. Only
    // a local managed worktree is checked: a remote project's path lives on
    // its host.
    const isolatedCheckouts = [projection.isolation, ...(projection.workspace?.repositories.map((row) => row.isolation) ?? [])]
      .filter((isolation): isolation is SessionIsolation => isolation?.kind === "git-worktree")
      .map((isolation) => resolve(isolation.worktreePath));
    if (!project.remote && isolatedCheckouts.includes(resolve(cwd)) && !existsSync(cwd)) {
      throw Object.assign(new Error("session execution checkout is missing"), {
        code: "not-found",
        mutationOutcome: "rejected",
      });
    }
    const runtime = await runtimeFor(projection, cwd);
    if (replacingUnknown && !runtime.resetSessionOperation && !runtime.resetSession) {
      throw Object.assign(new Error("cannot send while the session is unknown"), {
        code: "conflict",
      });
    }
    if (replacingUnknown && (lastTurnId.has(sessionId) || admitting.has(sessionId))) {
      throw Object.assign(
        new Error("cannot replace an unknown session while a turn is active"),
        { code: "conflict" },
      );
    }
    if (replacingUnknown && projection.status !== "unknown") {
      await ensureWired(sessionId, projection);
      return {
        projection: (await store.projection(sessionId)) ?? projection,
        runtime,
      };
    }
    const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
    if (!endpoint) {
      throw Object.assign(new Error("runtime epoch recovery requires endpoint identity"), {
        code: "unsupported",
      });
    }
    const events = await store.events(sessionId);
    const marker = events.findLast((event) => event.type === "runtime/epoch-replaced");
    const markerNew = marker?.data as {
      new?: { authorityId?: unknown; generation?: unknown; epoch?: unknown };
    } | undefined;
    const bindingEpoch = projection.runtimeBinding.epoch ?? 0;
    const protocol = await (runtime as ReliabilityRuntime).protocol?.()
      ?? projection.runtimeBinding.protocol;
    if (replacingUnknown && !canRebindPersistedSession(projection.runtimeBinding, {
      backendSessionId: projection.backendSessionId,
      endpoint,
      protocol,
    })) {
      throw Object.assign(
        new Error("runtime epoch requires explicit confirmation for this endpoint"),
        { code: endpoint.control.kind === "owned" ? "epoch-proof-required" : "confirmation-required" },
      );
    }
    // A chat that moved left its old leg behind with evidence that it executes
    // nothing. That is enough on any endpoint, owned, borrowed or sharing the
    // old authority; no other proof about the old authority applies to it.
    const movedAway = replacingUnknown ? undefined : releasedExecutionOf(projection);
    const transitionAlreadyCommitted = !replacingUnknown && !movedAway
      && markerNew?.new?.authorityId === projection.runtimeBinding.authorityId
      && Number(markerNew.new.epoch) === bindingEpoch
      && endpoint.authorityId === projection.runtimeBinding.authorityId
      && canRebindPersistedSession(projection.runtimeBinding, {
        backendSessionId: projection.backendSessionId,
        endpoint,
        protocol,
      });

    if (!transitionAlreadyCommitted) {
      if (movedAway) {
        await unwire(sessionId);
        const reset = await prepareFreshEpochResetUnderLock(sessionId, projection, runtime, endpoint, cwd);
        resetOperationId = reset.operationId;
        await transitionRuntimeEpochUnderLock(sessionId, runtime, {
          resetOperationId: reset.operationId,
          reason: "session moved to another project; restoring confirmed canonical history",
          authorityDisposition: {
            kind: "session-execution-released",
            authorityId: movedAway.authorityId,
            generation: movedAway.generation,
            backendSessionId: movedAway.backendSessionId,
          },
        });
        projection = (await store.projection(sessionId))!;
      } else if (replacingUnknown) {
        // Stop listening to the unusable backend before creating its
        // replacement. The canonical log remains the source of recovery
        // context; only the runtime context is replaced.
        const eventsBeforeReset = await store.events(sessionId);
        if (openTurnFromEvents(eventsBeforeReset) || activeToolsFromEvents(eventsBeforeReset).size > 0) {
          await stopLocally(sessionId);
        }
        await unwire(sessionId);
        let reset: DurableOperation;
        try {
          reset = await prepareFreshEpochResetUnderLock(
            sessionId,
            projection,
            runtime,
            endpoint,
            cwd,
          );
        } catch (error) {
          const code = (error as { code?: unknown }).code;
          if (code === "unsupported" || code === "capability-unsupported") {
            throw Object.assign(new Error("cannot send while the session is unknown"), {
              code: "conflict",
            });
          }
          throw error;
        }
        resetOperationId = reset.operationId;
        await transitionRuntimeEpochUnderLock(sessionId, runtime, {
          resetOperationId: reset.operationId,
          reason: "unknown backend session replaced; restoring confirmed canonical history",
          authorityDisposition: { kind: "unknown-session-replaced" },
        });
        projection = (await store.projection(sessionId))!;
      } else {
        const oldBinding = projection.runtimeBinding;
        if (endpoint.control.kind !== "owned") {
          throw Object.assign(
            new Error("runtime epoch requires explicit confirmation for this endpoint"),
            { code: "confirmation-required" },
          );
        }
        // A stable owned authority (Pi/CommandCode keeps its id while advancing
        // generation across its own restart) is not a new authority: the live
        // successor is the authority Polyth must keep using. Its prior
        // generation-only backend session cannot be reattached and cannot be
        // proven released through `releaseExecution` without destroying that
        // live successor, so start a fresh native context on the live authority
        // and restore confirmed canonical history instead. A generation that is
        // not a strict successor stays a hard refusal.
        const sameAuthority = endpoint.authorityId === oldBinding.authorityId;
        if (sameAuthority && endpoint.generation <= oldBinding.generation) {
          throw Object.assign(
            new Error("runtime epoch requires explicit confirmation for this endpoint"),
            { code: "epoch-proof-required" },
          );
        }
        if (sameAuthority) {
          // Terminalize any cut turn before the epoch marker so admission after
          // rehydration does not see a still-open turn in the durable log.
          const eventsBeforeReset = await store.events(sessionId);
          if (openTurnFromEvents(eventsBeforeReset) || activeToolsFromEvents(eventsBeforeReset).size > 0) {
            await stopLocally(sessionId);
          }
          await unwire(sessionId);
        }
        const reset = await prepareFreshEpochResetUnderLock(
          sessionId,
          projection,
          runtime,
          endpoint,
          cwd,
        );
        resetOperationId = reset.operationId;
        await transitionRuntimeEpochUnderLock(sessionId, runtime, {
          resetOperationId: reset.operationId,
          // The recovery text names the reason (REPLACED_BECAUSE in recovery.ts).
          // A private leg Polyth kept a file for was bound as `verified`; it
          // is here because that file did not check out.
          reason: projection.privateSession && oldBinding.continuity !== "verified"
            ? "private session ended with its process; restoring confirmed canonical history"
            : "owned runtime authority changed; restoring confirmed canonical history",
          authorityDisposition: sameAuthority
            ? { kind: "unknown-session-replaced" }
            : {
                kind: "owned-authority-destroyed",
                authorityId: oldBinding.authorityId,
                generation: oldBinding.generation,
              },
        });
        projection = (await store.projection(sessionId))!;
      }
    }

    const ready = await establishFreshRuntimeEpochUnderLock(
      sessionId,
      projection,
      runtime,
      resetOperationId,
    );
    return { projection: ready, runtime };
  };

  /** Hidden continuation after owned epoch rehydration when a turn was cut mid-flight.
   *  This admits a *new* turn with recovery context — it never replays the interrupted
   *  mutation. Same autoResume seam as rate-limit resume. */
  const EPOCH_CONTINUE_PROMPT =
    "Continue from where you left off after the runtime recovery.";

  const planEpochTurnContinue = async (sessionId: string): Promise<{
    text: string;
    attachments?: AttachmentRef[];
    memory?: MemoryNarrowing;
    model?: ModelRef;
  } | null> =>
    withSessionLock(sessionId, async () => {
      // Every refusal says why: a cut turn nobody continues otherwise sits
      // until a person writes or the tool watchdog closes it.
      const skip = (reason: string): null => {
        console.warn(`[polyth] epoch turn continue skipped for ${sessionId}: ${reason}`);
        return null;
      };
      const proj = await store.projection(sessionId);
      if (!proj || proj.status === "archived" || proj.status === "working" || proj.harnessTransition) {
        return skip(proj?.harnessTransition ? "harness switch pending" : `status ${proj?.status ?? "missing"}`);
      }
      if (proj.status !== "idle") return skip(`status ${proj.status}`);
      const reconciliation = await durable.reconciliation(sessionId);
      if (
        reconciliation
        && (
          reconciliation.state === "reconciling"
          || reconciliation.state === "blocked"
          || reconciliation.state === "unknown"
        )
      ) {
        return skip(`reconciliation ${reconciliation.state}${reconciliation.reason ? ` (${reconciliation.reason})` : ""}`);
      }
      const queued = deps.queue ? await deps.queue.queueList(sessionId) : [];
      if (queued.some((item) => !item.heldForReview)) return skip("a queued message goes first");
      const events = await store.events(sessionId);
      const marker = events.findLast((event) => event.type === "runtime/epoch-replaced");
      if (!marker) return skip("no runtime/epoch-replaced marker");
      const epoch = Number((marker.data as { new?: { epoch?: unknown } }).new?.epoch);
      if (!Number.isSafeInteger(epoch) || epoch <= 0) return skip("epoch marker has no valid epoch");
      const alreadyRestored = events.some((event) => {
        if (event.type !== "user/message") return false;
        const metadata = (event.data as {
          runtimeEpochRecovery?: { markerSeq?: unknown; epoch?: unknown };
        }).runtimeEpochRecovery;
        return Number(metadata?.markerSeq) === marker.seq
          && Number(metadata?.epoch) === epoch;
      });
      if (alreadyRestored) return null;
      const last = lastUserMessage(events);
      const text = last?.text.trim() ? last.text : EPOCH_CONTINUE_PROMPT;
      return {
        text,
        ...(last?.attachments
          ? { attachments: last.attachments as unknown as AttachmentRef[] }
          : {}),
        ...(last?.memory ? { memory: last.memory } : {}),
        ...(proj.model ? { model: proj.model } : {}),
      };
    });

  const runEpochTurnContinue = async (sessionId: string): Promise<void> => {
    const plan = await planEpochTurnContinue(sessionId);
    if (!plan) return;
    try {
      await service.send(sessionId, {
        text: plan.text,
        ...(plan.attachments ? { attachments: plan.attachments } : {}),
        ...(plan.memory ? { memory: plan.memory } : {}),
        ...(plan.model ? { model: plan.model } : {}),
        autoResume: true,
      });
    } catch (error) {
      // Leave the session idle with a ready recovery plan; the user can still
      // continue manually. Do not loop speculative retries.
      console.error(`[polyth] epoch turn continue failed for ${sessionId}`, error);
    }
  };

  const ownedEpochRecoveryFlights = new Map<string, Promise<void>>();
  // Each recovery may spawn a native process (Claude/Pi/Antigravity are one
  // process per session). Bound how many start at once so a mass identity
  // break degrades into a short queue instead of a fork storm.
  const EPOCH_RECOVERY_CONCURRENCY = 2;
  let epochRecoveriesRunning = 0;
  const epochRecoveryWaiters: Array<() => void> = [];
  const withEpochRecoverySlot = async <T,>(work: () => Promise<T>): Promise<T> => {
    while (epochRecoveriesRunning >= EPOCH_RECOVERY_CONCURRENCY) {
      await new Promise<void>((resolve) => { epochRecoveryWaiters.push(resolve); });
    }
    epochRecoveriesRunning += 1;
    try {
      return await work();
    } finally {
      epochRecoveriesRunning -= 1;
      epochRecoveryWaiters.shift()?.();
    }
  };
  recoverOwnedEpochIfPendingUnderLock = async (sessionId: string): Promise<boolean> => {
    const projection = await store.projection(sessionId);
    if (isConversation(projection)) {
      recoverableOwnedEpochs.delete(sessionId);
      return false;
    }
    if (
      !projection
      || projection.status !== "epoch-pending"
      || projection.runtimeControl !== "owned"
    ) {
      recoverableOwnedEpochs.delete(sessionId);
      return false;
    }
    if (deps.isShuttingDown?.()) return false;
    const eventsBefore = await store.events(sessionId);
    const interrupted = Boolean(
      openTurnFromEvents(eventsBefore) || activeToolsFromEvents(eventsBefore).size > 0,
    );
    // Terminalize the cut turn before the epoch marker so admission after
    // rehydration does not see a still-open turn in the durable log.
    if (interrupted) {
      // Says why the turn stops: whoever waits on it (a scheduled agent run)
      // keeps waiting for the continuation sent after the new epoch.
      await appendAndBroadcast(sessionId, "turn/abort-requested", {
        reason: "runtime-replaced",
        source: "runtime-epoch",
      }, { ignorable: true });
      await stopLocally(
        sessionId,
        "Runtime authority was replaced before the turn finished.",
      );
    }
    await recoverFreshRuntimeEpochUnderLock(sessionId);
    return interrupted;
  };
  recoverOwnedEpochIfPending = (sessionId: string): Promise<void> => {
    const existing = ownedEpochRecoveryFlights.get(sessionId);
    if (existing) return existing;
    // The slot is taken before the session lock: a queued recovery must not
    // hold the lock and block the session's own sends while it waits.
    const flight = withEpochRecoverySlot(() => withSessionLock(
      sessionId,
      () => recoverOwnedEpochIfPendingUnderLock(sessionId),
    )).then((interrupted) => {
      if (!interrupted || deps.isShuttingDown?.()) return;
      // Outside the session lock — mirrors rate-limit auto-resume.
      void runEpochTurnContinue(sessionId);
    }).catch(async (error) => {
      // Keep the durable pending state when a fresh runtime cannot be created;
      // a later runtime event or send can retry the same recovery path.
      console.error(`[polyth] automatic runtime epoch recovery failed for ${sessionId}`, error);
      // A per-session runtime started for the failed replacement (a Claude
      // process whose reset timed out, say) serves nothing until that retry.
      // Release it rather than leave the process resident.
      try {
        await withSessionLock(sessionId, async () => {
          if (
            sessionRuntime.has(sessionId)
            || turnActive(sessionId)
            || !runtimes.retireSession
            || !runtimes.isSessionScoped?.(sessionId)
            || (await store.projection(sessionId))?.status !== "epoch-pending"
          ) return;
          await runtimes.retireSession(sessionId);
        });
      } catch (releaseError) {
        console.warn(`[polyth] runtime release after failed epoch recovery for ${sessionId}`, releaseError);
      }
    }).finally(() => {
      if (ownedEpochRecoveryFlights.get(sessionId) === flight) {
        ownedEpochRecoveryFlights.delete(sessionId);
      }
    });
    ownedEpochRecoveryFlights.set(sessionId, flight);
    return flight;
  };

  const confirmBorrowedRuntimeEpochUnderLock = async (
    sessionId: string,
  ): Promise<SessionProjection> => {
    const projection = await store.projection(sessionId);
    if (!projection) {
      throw Object.assign(new Error("session not found"), { code: "not-found" });
    }
    if (projection.status === "archived") {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    if (turnActive(sessionId)) {
      throw Object.assign(new Error("borrowed runtime epoch cannot replace an active turn"), {
        code: "conflict",
      });
    }
    if (!projection.runtimeBinding || !projection.backendSessionId) {
      throw Object.assign(
        new Error("runtime epoch confirmation requires a complete persisted binding"),
        { code: "binding-mismatch" },
      );
    }
    const project = await projects.get(projection.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const cwd = await executionCwd(projection, project);
    const runtime = await runtimeFor(projection, cwd);
    const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
    if (!endpoint) {
      throw Object.assign(new Error("runtime epoch confirmation requires endpoint identity"), {
        code: "unsupported",
      });
    }
    if (endpoint.control.kind === "owned") {
      throw Object.assign(
        new Error("owned runtime epoch requires proof of the destroyed binding"),
        { code: "epoch-proof-required" },
      );
    }
    if (
      projection.status !== "epoch-pending"
      || projection.runtimeControl !== "borrowed"
    ) {
      throw Object.assign(
        new Error("borrowed runtime epoch confirmation is only allowed for a pending borrowed identity break"),
        { code: "confirmation-not-required" },
      );
    }
    const protocol = await (runtime as ReliabilityRuntime).protocol?.()
      ?? projection.runtimeBinding.protocol;
    if (canRebindPersistedSession(projection.runtimeBinding, {
      backendSessionId: projection.backendSessionId,
      endpoint,
      protocol,
    })) {
      throw Object.assign(
        new Error("borrowed runtime epoch confirmation requires a failed rebind"),
        { code: "confirmation-not-required" },
      );
    }
    const reset = await prepareFreshEpochResetUnderLock(
      sessionId,
      projection,
      runtime,
      endpoint,
      cwd,
    );
    await transitionRuntimeEpochUnderLock(sessionId, runtime, {
      resetOperationId: reset.operationId,
      reason: "user confirmed replacement of an external runtime",
      authorityDisposition: { kind: "borrowed-runtime-confirmed" },
    });
    const next = (await store.projection(sessionId))!;
    await unwire(sessionId);
    await ensureWired(sessionId, next);
    let ready = await store.projection(sessionId);
    let reconciliation = await durable.reconciliation(sessionId);
    const resetOrdinal = (await durable.operation(reset.operationId))?.ordinal;
    const unresolved = await blockingOperation(sessionId);
    if (
      unresolved?.state === "unknown"
      && resetOrdinal !== undefined
      && unresolved.ordinal < resetOrdinal
    ) {
      const current = await durable.reconciliation(sessionId);
      if (current && current.state !== "ready") {
        await broadcastTail(sessionId, () => durable.settleReconciliation(
          sessionId,
          current.ordinal,
          "ready",
        ));
      }
      if (ready?.status !== "idle") {
        await updateProjection(sessionId, { status: "idle" });
      }
      ready = await store.projection(sessionId);
      reconciliation = await durable.reconciliation(sessionId);
    }
    if (
      !ready
      || ready.status !== "idle"
      || reconciliation?.state !== "ready"
    ) {
      throw Object.assign(
        new Error("fresh runtime epoch could not establish an idle reconciled session"),
        { code: ready?.status === "unknown" ? "outcome-unknown" : "conflict" },
      );
    }
    return ready;
  };

  const latestConfirmedEpochResetOrdinal = (sessionId: string): Promise<number | undefined> =>
    latestConfirmedEpochResetOrdinalOf(durable, sessionId);

  /** Shared with idle runtime release and boot status recovery: a prior-epoch
   *  or restart-recovered `unknown` stays unknown for fork/rewind/audit but no
   *  longer gates the session. */
  const sendAdmissionBlocking = (sessionId: string): Promise<DurableOperation | undefined> =>
    admissionBlockingOperation(durable, sessionId);

  /** Stop ends whatever the turn was waiting for: the runtime drops its side of
   *  a request without a word, so its card would keep the chat `waiting` and
   *  its queue held for good. Closes this chat's own open requests; a child's
   *  mirrored card stays, as the child behind it is not stopped here. A request
   *  whose answer is still unsettled stays too: reconciliation settles that
   *  answer through its open request. True when anything was closed. */
  const expireStoppedRequests = async (sessionId: string): Promise<boolean> => {
    const facts = await logFacts(sessionId);
    let closed = false;
    for (const [kind, requests] of [
      ["permission", facts.openPermissions],
      ["question", facts.openQuestions],
      ["secret", facts.openSecrets],
    ] as const) {
      for (const [requestId, requested] of [...requests]) {
        const { sourceSessionId, handle } = requested.data as { sourceSessionId?: unknown; handle?: unknown };
        if (typeof sourceSessionId === "string" && sourceSessionId !== sessionId) continue;
        const intent = await durable.responseIntent(sessionId, kind, requestId);
        const answer = intent && await durable.operation(intent.operationId);
        if (answer && isRuntimeOperationBlocking(answer)) continue;
        // The broadcast closes a parent's mirror and denies an outgoing call.
        await appendAndBroadcast(sessionId, `${kind}/expired`, { requestId, reason: "turn-stopped" }, { ignorable: true });
        closed = true;
        // A Polyth tool call waits in memory, not in the runtime.
        if (kind === "permission") {
          const pending = pendingAgentToolPermissions.get(requestId);
          if (pending?.sessionId === sessionId) {
            pendingAgentToolPermissions.delete(requestId);
            pending.resolve("deny");
          }
        } else if (kind === "secret") {
          settleAgentToolSecret(sessionId, {
            requestId,
            action: "dismissed",
            ...(typeof handle === "string" ? { handle } : {}),
          });
        }
      }
    }
    return closed;
  };

  /** Closes the turn a Stop ended together with the requests it left open. */
  const stopTurnAndRequests = async (sessionId: string, toolError: string, timedOutCallId?: string): Promise<void> => {
    const statusNow = async () => (await store.projection(sessionId))?.status;
    // Requests close first, so the stop finds a chat nothing holds. A `working`
    // chat waits for nobody: its stop is not delayed by a read of the log.
    if (await statusNow() !== "working" && await expireStoppedRequests(sessionId)
      && !turnActive(sessionId) && !(await logFacts(sessionId)).turnOpen) {
      // The runtime already reported this stop: do not record a second one.
      await settleAfterLastRequest(sessionId);
    }
    await stopLocally(sessionId, toolError, timedOutCallId);
    // A request that arrived with the stop, or a runtime stop that still
    // counted the requests closed above.
    if (await statusNow() === "waiting") {
      await expireStoppedRequests(sessionId);
      await settleAfterLastRequest(sessionId);
    }
  };

  async function abortTurnUnderLock(
    sessionId: string,
    reason: "user" | "tool-timeout",
    toolError: string,
    source?: string,
    timedOutCallId?: string,
    pause = false,
    epochHandoff = false,
    bySessionId?: string,
  ): Promise<MutationOutcome<Record<string, never>>["kind"] | "epoch-recovery"> {
    const projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    // Stop is an unconditional intent. Whatever the session state — idle,
    // working, failed, or `unknown` after a Polyth restart stranded an
    // in-flight turn — the canonical turn is closed locally and controls never
    // wedge. Backend I/O is best-effort.
    let runtime: AgentRuntime | undefined = sessionRuntime.get(sessionId);
    if (!runtime) {
      try {
        runtime = await ensureWired(sessionId, projection);
      } catch (error) {
        // The runtime that ran this turn is gone (a Polyth restart replaced
        // it), so nothing is left to kill. When the caller only wanted the
        // turn unstuck, the owned-epoch recovery already queued by wiring
        // closes the cut turn and continues it on a fresh runtime; closing it
        // here first would leave that recovery nothing to continue.
        if (
          epochHandoff
          && (error as { code?: unknown } | null)?.code === "epoch-pending"
          && recoverableOwnedEpochs.has(sessionId)
        ) return "epoch-recovery";
        console.error(`[polyth] abort could not wire a runtime for ${sessionId}`, error);
      }
    }
    if (!runtime) {
      // No runtime to ask, but the local stop is still a paused one, or one
      // an agent chat asked for.
      if (pause || bySessionId) {
        await appendAndBroadcast(sessionId, "turn/abort-requested", {
          reason,
          ...(source ? { source } : {}),
          ...(pause ? { pause: true } : {}),
          ...(bySessionId ? { bySessionId } : {}),
        }, { ignorable: true });
      }
      await stopTurnAndRequests(sessionId, toolError, timedOutCallId);
      return "unknown";
    }
    const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
      sessionId,
      mutationKind: "turn-abort",
      intentEvent: {
        type: "turn/abort-requested",
        // `pause` makes the stop it causes a paused one (pauseRequested).
        data: {
          reason,
          ...(source ? { source } : {}),
          ...(pause ? { pause: true } : {}),
          ...(bySessionId ? { bySessionId } : {}),
        },
        ignorable: true,
      },
    }));
    const outcome = await runPreparedOperation<Record<string, never>, void>(
      prepared.operation,
      (operationId) => runtime!.abortOperation
        ? runtime!.abortOperation(sessionId, operationId)
        : runtime!.abort(sessionId),
      () => ({}),
      undefined,
      ABORT_AWAIT_MS,
    );
    await stopTurnAndRequests(sessionId, toolError, timedOutCallId);
    if (outcome.kind === "unknown") {
      scheduleReconciliation(sessionId, projection, runtime, "abort-outcome-unknown");
    }
    return outcome.kind;
  }

  /** Stop one tool that blew the execution safety limit, then push the agent
   *  forward instead of dropping the turn. The kill is unconditional; the
   *  continuation is bounded and only follows a proven abort. */
  async function stopTimedOutTool(
    sessionId: string,
    callId: string,
    cause: "silence" | "hard-limit" = "silence",
    epochHandoff = true,
    /** How long the call's processes were watched and did nothing. */
    idleMs?: number,
  ): Promise<void> {
    const continuation = await withSessionLock(sessionId, async (): Promise<
      { text: string } | { epoch: true } | undefined
    > => {
      if (serviceDisposed) return undefined;
      const active = (await currentTurnActiveTools(sessionId)).get(callId);
      if (!active) return undefined;
      // Human latency is not a stuck execution. The durable request remains
      // actionable after a Polyth restart until it is answered or rejected.
      if (toolAwaitingRequest(sessionId, callId, active.tool, await logFacts(sessionId))) {
        pausedToolWatchdogs.add(toolWatchdogKey(sessionId, callId));
        await syncToolWatchdogsForRequests(sessionId);
        return undefined;
      }
      const limitMs = cause === "silence"
        ? toolSilenceLimitMs(sessionId, toolWatchdogClocks.get(toolWatchdogKey(sessionId, callId))?.windowFrom ?? Date.now())
        : TOOL_EXECUTION_HARD_LIMIT_MS;
      const span = (ms: number): string => {
        const minutes = Math.round(ms / 60_000);
        return ms < 60_000 ? `${ms}ms` : minutes === 1 ? "minute" : `${minutes} minutes`;
      };
      const duration = span(limitMs);
      const idle = idleMs === undefined ? "" : `, and its processes showed no activity in the last ${span(idleMs)}`;
      const allowed = (toolTimeoutContinues.get(sessionId) ?? 0) < TOOL_TIMEOUT_CONTINUE_LIMIT;
      const text = allowed ? toolTimeoutContinuePrompt(active, duration, cause, idle) : undefined;
      if (text) toolTimeoutContinues.set(sessionId, (toolTimeoutContinues.get(sessionId) ?? 0) + 1);
      const kind = await abortTurnUnderLock(
        sessionId,
        "tool-timeout",
        cause === "silence"
          ? `${active.tool} was stopped after ${duration} without output${idle}. Run long commands in the background (the harness's background option, or \`nohup … > file 2>&1 &\`) and check on them instead of waiting.`
          : `${active.tool} was stopped at the ${duration} hard execution limit. Run long commands in the background and check on them instead of waiting.`,
        text ? "tool-watchdog" : undefined,
        callId,
        false,
        epochHandoff,
      );
      if (kind === "epoch-recovery") {
        // Nothing was stopped, so no watchdog nudge was spent.
        if (text) toolTimeoutContinues.set(sessionId, Math.max(0, (toolTimeoutContinues.get(sessionId) ?? 1) - 1));
        return { epoch: true };
      }
      // An unproven abort must not be followed by more work: reconciliation
      // owns that session until the release is settled, and only a later
      // ready + idle settle runs the deferred nudge.
      if (!text) return undefined;
      if (kind === "unknown") {
        deferredToolTimeoutContinues.set(sessionId, { text, afterSeq: await store.latestSeq(sessionId) });
        return undefined;
      }
      if (kind !== "confirmed") return undefined;
      return { text };
    });
    if (!continuation) return;
    if ("epoch" in continuation) {
      // Runs outside the lock: recovery takes it itself. When it could not
      // replace the runtime the turn is still open, and the plain local stop
      // runs after all so the session never stays stuck behind it.
      await recoverOwnedEpochIfPending(sessionId);
      if (serviceDisposed || deps.isShuttingDown?.()) return;
      if ((await currentTurnActiveTools(sessionId)).has(callId)) {
        await stopTimedOutTool(sessionId, callId, cause, false, idleMs);
      }
      return;
    }
    await runToolTimeoutContinue(sessionId, continuation);
  }

  /** Same autoResume seam as rate-limit resume and owned-epoch recovery: a new
   *  hidden turn on the same native thread, admitted only when the session is
   *  provably idle, reconciled, and free of user-queued work. */
  const runToolTimeoutContinue = async (
    sessionId: string,
    continuation: { text: string; afterSeq?: number },
  ): Promise<void> => {
    if (deps.isShuttingDown?.()) return;
    const plan = await withSessionLock(sessionId, async () => {
      const proj = await store.projection(sessionId);
      // A person's pause outranks the watchdog nudge.
      if (!proj || proj.status !== "idle" || proj.harnessTransition || proj.paused) return undefined;
      const reconciliation = await durable.reconciliation(sessionId);
      if (reconciliation
        && (reconciliation.state === "reconciling"
          || reconciliation.state === "blocked"
          || reconciliation.state === "unknown")) {
        // The barrier was already closed when the tool was stopped (a
        // reconciliation that failed or lacked evidence during the turn). The
        // stop itself is proven, so keep the nudge for the next ready + idle
        // settle instead of leaving the agent stopped for good. A mid-turn
        // `unknown` spent its re-probes while the turn was open; start them
        // again now that it is closed.
        deferredToolTimeoutContinues.set(sessionId, {
          text: continuation.text,
          afterSeq: continuation.afterSeq ?? await store.latestSeq(sessionId),
        });
        const wired = sessionRuntime.get(sessionId);
        if (reconciliation.state === "unknown" && wired) {
          // Only the first deferral restarts the backoff, so it stays bounded.
          if (continuation.afterSeq === undefined) clearReconcileRetry(sessionId);
          scheduleReconcileRetry(sessionId, wired);
        }
        return undefined;
      }
      const events = await store.events(sessionId);
      if (openTurnFromEvents(events) || activeToolsFromEvents(events).size > 0) return undefined;
      // A deferred nudge is stale once anyone started another turn.
      const afterSeq = continuation.afterSeq;
      if (afterSeq !== undefined && events.some((event) => event.seq > afterSeq
        && (event.type === "turn/started" || event.type === "user/message"))) {
        return undefined;
      }
      // The user's own queue wins: a nudge must never jump ahead of it.
      if (deps.queue && (await deps.queue.queueList(sessionId)).some((item) => !item.heldForReview)) {
        return undefined;
      }
      return { text: continuation.text };
    });
    if (!plan) return;
    try {
      await service.send(sessionId, { text: plan.text, autoResume: true, delivery: "notice" });
    } catch (error) {
      // Leave the session idle with the reason already durable; the user can
      // continue manually. No speculative retry loop.
      console.error(`[polyth] tool-watchdog continuation failed for ${sessionId}`, error);
    }
  };

  /** Called under the existing session lock. Release is idempotent against an
   * exact binding; target creation uses the existing durable mutation journal.
   * A requested transition that fails before its old execution is proven
   * released is withdrawn at once (`harness/switch-cancelled` with `reason`):
   * the old harness keeps the chat, its binding and generation, and nothing is
   * started or replayed. A shutdown keeps the intent durable instead, and a
   * transition already past release keeps its own failed/retry path. */
  const releaseIdleDetachedExecution = async (
    sessionId: string,
    projection: SessionProjection,
    transition: HarnessTransition,
  ): Promise<MutationOutcome<ExecutionReleaseProof> | undefined> => {
    const binding = projection.runtimeBinding;
    if (
      transition.timing === "stop-now"
      || projection.status !== "idle"
      || sessionRuntime.has(sessionId)
      || turnActive(sessionId)
      || !binding?.backendSessionId
      || !runtimes.releaseSessionExecution
      || (await durable.operations(sessionId)).some(isRuntimeOperationBlocking)
    ) return undefined;
    const harnessId = projection.resolvedHarnessId;
    const shared = (await store.projections()).some((other) => other.id !== sessionId
      && (other.runtimeBinding?.authorityId === binding.authorityId
        || (other.runtimeBinding?.location.directory === binding.location.directory
          && other.resolvedHarnessId === harnessId)));
    if (shared) return undefined;
    const outcome = await boundedRuntimeAwait(Promise.resolve(runtimes.releaseSessionExecution(projection, {
      canonicalSessionId: sessionId,
      backendSessionId: binding.backendSessionId,
      authorityId: binding.authorityId,
      generation: binding.generation,
      continuity: binding.continuity,
      location: binding.location,
    }, transition.id)), transition.id).catch(() => undefined);
    // Anything less than proof takes the ordinary path with a live runtime.
    return outcome?.kind === "confirmed" ? outcome : undefined;
  };

  const finishHarnessSwitchUnderLock = async (
    sessionId: string,
    retryFailed = false,
    reason = "release-unproven",
  ): Promise<SessionProjection> => {
    const requested = (await store.projection(sessionId))?.harnessTransition;
    try {
      return await advanceHarnessSwitchUnderLock(sessionId, retryFailed);
    } catch (error) {
      if (requested?.phase === "requested" && !deps.isShuttingDown?.()) {
        await withdrawUnprovenSwitch(sessionId, requested.id, reason, error)
          .catch((withdrawError) => console.error(`[polyth] could not withdraw harness switch ${requested.id}`, withdrawError));
      }
      throw error;
    }
  };

  const withdrawUnprovenSwitch = async (sessionId: string, transitionId: string, reason: string, error: unknown) => {
    const current = (await store.projection(sessionId))?.harnessTransition;
    if (current?.id !== transitionId || current.phase !== "requested") return;
    const code = (error as { code?: unknown }).code;
    // The harness's own reason for an unproven release ("Old execution has not
    // been proven idle"); `outcomeError` already redacted and capped it. The
    // stable message alone does not say which proof was missing.
    const details = (error as { details?: unknown }).details;
    await commitHarnessIntent(sessionId, { harnessTransition: undefined }, "harness/switch-cancelled", {
      transitionId,
      targetHarnessId: current.targetHarnessId,
      reason,
      ...(typeof code === "string" ? { code } : {}),
      message: error instanceof Error ? error.message : String(error),
      ...(typeof details === "string" && details ? { details } : {}),
    });
  };

  const advanceHarnessSwitchUnderLock = async (sessionId: string, retryFailed: boolean): Promise<SessionProjection> => {
    let projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    let transition = projection.harnessTransition;
    if (!transition) return projection;
    if (deps.isShuttingDown?.()) return projection;
    if (transition.phase === "failed" && !retryFailed) return projection;
    let oldBinding = projection.runtimeBinding;
    if (!oldBinding) {
      // The canonical row is visible before provider construction/native
      // creation finishes. A submit during that window must not fabricate an
      // old execution to release. Collapse an identical staged route; retain a
      // genuinely different one until creation publishes a releasable binding.
      if (transition.phase === "requested" && !projection.backendSessionId) {
        if (
          sameHarnessSelection(projection.harness ?? { mode: "auto" }, transition.selection)
          && launchAlreadySelected(projection, transition.launch)
        ) {
          await commitHarnessIntent(sessionId, { harnessTransition: undefined }, "harness/switch-cancelled", {
            transitionId: transition.id,
            targetHarnessId: transition.targetHarnessId,
            reason: "route-already-selected-before-runtime-binding",
          });
          return (await store.projection(sessionId))!;
        }
        return projection;
      }
      throw Object.assign(new Error("runtime binding unavailable"), { code: "unsupported" });
    }
    if (!runtimes.forSession) throw Object.assign(new Error("runtime binding unavailable"), { code: "unsupported" });
    const project = await projects.get(projection.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const cwd = await executionCwd(projection, project);
    if (transition.phase === "requested") {
      if (transition.timing === "after-turn" && turnActive(sessionId)) return projection;
      let old: AgentRuntime | undefined;
      let epochPendingError: unknown;
      // An idle chat whose old harness is no longer running here has nothing to
      // reconcile. Starting that harness only to stop it would add its whole
      // launch to the switch, so release its authority directly when possible.
      let released: MutationOutcome<ExecutionReleaseProof> | undefined = await releaseIdleDetachedExecution(sessionId, projection, transition);
      if (!released) try {
        old = await runtimeFor(projection, cwd);
        if (transition.timing === "stop-now") {
          await abortTurnUnderLock(sessionId, "user", "Stopped to change harness", "harness-switch");
        }
        else {
          await ensureWired(sessionId, projection);
          await reconcileSession(sessionId, projection, old, "harness-switch");
          projection = (await store.projection(sessionId))!;
          if (turnActive(sessionId) || projection.status === "working" || projection.status === "waiting") return projection;
          if ((await durable.operations(sessionId)).some(operation =>
            isRuntimeOperationBlocking(operation) && operation.state !== "unknown")) {
            throw Object.assign(new Error("Reconcile the previous operation before switching"), { code: "outcome-unknown" });
          }
          // An uncertain prior call is never replayed. The exact release below
          // may fence it through the subsequent durable epoch transaction.
        }
      } catch (error) {
        if ((error as { code?: unknown }).code !== "epoch-pending") throw error;
        epochPendingError = error;
      }
      oldBinding = (await store.projection(sessionId))!.runtimeBinding!;
      if (!oldBinding.backendSessionId) {
        throw Object.assign(new Error("Old execution identity is missing"), { code: "outcome-unknown" });
      }
      const releaseBinding: RuntimeSessionBinding = {
        canonicalSessionId: sessionId,
        backendSessionId: oldBinding.backendSessionId,
        authorityId: oldBinding.authorityId,
        generation: oldBinding.generation,
        continuity: oldBinding.continuity,
        location: oldBinding.location,
      };
      if (released) {
        // Proven above, without a runtime.
      } else if (epochPendingError) {
        // A same-harness transition only asks for a fresh native leg on the
        // harness already in use. When the retired epoch cannot be released
        // for this session alone, the owned-epoch recovery a send uses gives
        // exactly that leg without a release: withdraw the redundant intent
        // and recover, instead of failing every later send on it. A route
        // change, a new launch selection or a rewind keeps the strict path.
        const unreleasable = async (): Promise<SessionProjection> => {
          const current = (await store.projection(sessionId))!;
          if (
            transition!.targetHarnessId !== current.resolvedHarnessId
            || !launchAlreadySelected(current, transition!.launch)
            || current.status !== "epoch-pending"
            || current.runtimeControl !== "owned"
            || activeRewind(await store.events(sessionId))
          ) {
            throw epochPendingError;
          }
          await commitHarnessIntent(sessionId, { harnessTransition: undefined }, "harness/switch-cancelled", {
            transitionId: transition!.id,
            targetHarnessId: transition!.targetHarnessId,
            reason: "replaced-by-runtime-epoch-recovery",
          });
          return (await recoverFreshRuntimeEpochUnderLock(sessionId)).projection;
        };
        // The provider's durable authority path does not need to reattach the
        // retired native epoch. Process-wide release is only safe without a
        // different canonical reference to this authority or workspace route.
        const sourceHarnessId = projection.resolvedHarnessId;
        const shared = (await store.projections()).some(other => other.id !== sessionId
          && (other.runtimeBinding?.authorityId === releaseBinding.authorityId
            || (other.runtimeBinding?.location.directory === releaseBinding.location.directory
              && other.resolvedHarnessId === sourceHarnessId)));
        if (shared) return unreleasable();
        released = await boundedRuntimeAwait(Promise.resolve(
          runtimes.releaseSessionExecution?.(projection, releaseBinding, transition.id),
        ), transition.id);
        if (!released) return unreleasable();
      } else {
        if (!old?.releaseExecution) {
          const sourceHarnessId = projection.resolvedHarnessId ?? old?.harnessId;
          const name = (sourceHarnessId && deps.harnesses?.displayName?.(sourceHarnessId)) || sourceHarnessId;
          throw Object.assign(new Error(name
            ? `${name} cannot prove its run has stopped here, so the chat stays on ${name}`
            : "This harness cannot prove its run has stopped here, so the chat stays on it"), { code: "unsupported" });
        }
        released = await boundedRuntimeAwait(old.releaseExecution(releaseBinding, transition.id), transition.id);
      }
      if (released.kind !== "confirmed") throw outcomeError(released);
      if (
        released.value.authorityId !== oldBinding.authorityId
        || released.value.generation !== oldBinding.generation
        || released.value.backendSessionId !== oldBinding.backendSessionId
      ) {
        throw Object.assign(new Error("release proof does not match the old execution incarnation"), { code: "stale-evidence" });
      }
      transition = { ...transition, phase: "released", released: released.value };
      await commitHarnessIntent(sessionId, { harnessTransition: transition }, "harness/execution-released", { transitionId: transition.id, ...released.value });
      await unwire(sessionId);
      lastTurnId.delete(sessionId);
      admitting.delete(sessionId);
      if (runtimes.retireSession) await runtimes.retireSession(sessionId);
      else runtimes.forgetSession?.(sessionId);
      const releasedHarnessId = projection.resolvedHarnessId ?? old?.harnessId;
      if (releasedHarnessId) {
        await deps.onHarnessTargetReleased?.({
          sessionId,
          projectId: projection.projectId,
          cwd,
          harnessId: releasedHarnessId,
        });
      }
      projection = (await store.projection(sessionId))!;
    }
    const persisted = transition.released as Partial<ExecutionReleaseProof> | undefined;
    if (!persisted) {
      throw Object.assign(new Error("harness release proof is missing"), { code: "stale-evidence" });
    }
    if (!persisted.backendSessionId) {
      // Before execution releases became session-scoped, a confirmed switch
      // killed the complete owned generation and persisted only its authority
      // and generation. Those records remain stronger than an idle-session
      // proof, but opening the session after an upgrade could reattach the old
      // native id and advance only the projection's generation. Recover the
      // exact pre-upgrade binding from the canonical release event; never
      // accept a merely malformed transition object as authority evidence.
      const releaseEvent = (await store.events(sessionId)).findLast((event) => {
        if (event.type !== "harness/execution-released") return false;
        const data = event.data as {
          authorityId?: unknown;
          generation?: unknown;
          backendSessionId?: unknown;
        };
        return data.authorityId === persisted.authorityId
          && data.generation === persisted.generation
          && data.backendSessionId === undefined;
      });
      if (
        !releaseEvent
        || !projection.backendSessionId
        || projection.backendSessionId !== oldBinding.backendSessionId
        || typeof persisted.authorityId !== "string"
        || persisted.authorityId !== oldBinding.authorityId
        || typeof persisted.generation !== "number"
        || !Number.isSafeInteger(persisted.generation)
        || persisted.generation < 0
        || persisted.generation > oldBinding.generation
      ) {
        throw Object.assign(new Error("legacy harness release proof does not match the persisted execution"), {
          code: "stale-evidence",
        });
      }
      const released: ExecutionReleaseProof = {
        authorityId: persisted.authorityId,
        generation: persisted.generation,
        backendSessionId: oldBinding.backendSessionId,
      };
      oldBinding = { ...oldBinding, generation: released.generation };
      transition = { ...transition, released };
      await commitHarnessIntent(sessionId, {
        runtimeBinding: oldBinding,
        harnessTransition: transition,
      }, "harness/execution-released", {
        transitionId: transition.id,
        ...released,
        recoveredLegacyProof: true,
      });
      projection = (await store.projection(sessionId))!;
    }
    if (deps.isShuttingDown?.()) return (await store.projection(sessionId))!;
    let stage: "starting-target" | "creating-native-session" | "publishing-route" = "starting-target";
    // The selection the target leg was created with. Starts as the stated
    // submit-time intent and is replaced by what the adapter actually launched.
    let launch: RuntimeLaunchSelection | undefined = transition.launch;
    let copiedPrefix: RuntimeNativePrefix | undefined;
    try {
      // The old execution incarnation is durably released BEFORE a target
      // runtime can exist. A failed target remains recoverable from this proof.
      // A different harness cannot interpret the source harness's persisted
      // model identity. Build the prospective target runtime with the same
      // route state that the atomic publication below will expose. Otherwise
      // launch-time adapters (Antigravity among them) reject the fresh native
      // session before the transaction gets a chance to clear the stale model.
      const targetProjection = transition.targetHarnessId === projection.resolvedHarnessId
        ? projection
        : { ...projection, model: undefined };
      const target = await runtimeFor(targetProjection, cwd, transition.targetHarnessId);
      // A same-harness replacement must use reset: OpenCode's create seam
      // can reuse its canonical mapping, leaving the old backend receipt and
      // making the epoch transition look unconfirmed. A different harness
      // has no native history to reset and uses the fresh create seam.
      const sameHarness = transition.targetHarnessId === (projection.resolvedHarnessId ?? target.harnessId);
      stage = "creating-native-session";
      const events = await eventsOfTypeList(sessionId, ["harness/native-create-requested"]);
      const intent = events.findLast((event) => event.type === "harness/native-create-requested" && event.data.transitionId === transition!.id);
      let operation = intent ? (await durable.operations(sessionId)).find((op) => op.ownerEventSeq === intent.seq) : undefined;
      // A rejected create is settled: the target gave a definitive
      // non-application answer, so a retry claims a fresh operation. A
      // same-harness confirmed receipt equal to the old binding is a
      // create-seam reuse; it is safe to replace because it did not create a
      // fresh native session. Unknown outcomes remain fenced and are never
      // replayed here.
      if (
        operation?.state === "rejected"
        || (sameHarness && operation?.state === "confirmed"
          && (!operation.receipt || operation.receipt === projection.backendSessionId))
      ) operation = undefined;
      if (!operation) {
        operation = (await broadcastTail(sessionId, () => durable.prepareOperation({
          sessionId,
          mutationKind: "session-reset",
          intentEvent: { type: "harness/native-create-requested", data: { transitionId: transition!.id, harnessId: transition!.targetHarnessId }, ignorable: true },
        }))).operation;
      }
      if (operation.state === "prepared") {
        const request = {
          projectId: projection.projectId, sessionId, title: projection.title, titleSource: projection.titleSource, cwd,
          // Launch-locked runtimes (Antigravity among them) freeze model/effort/
          // agent when the native session is created. A submit-time route change
          // states the selection its own first turn will use, so create the leg
          // with it instead of the provider default and a guaranteed rejection.
          ...(transition.launch?.model ? { model: transition.launch.model } : {}),
          ...(transition.launch?.agent ? { agent: transition.launch.agent } : {}),
        };
        const outcome = await runPreparedOperation<{ backendSessionId: string; launch?: RuntimeLaunchSelection; history?: "copied" }, string>(operation,
          (id) => freshBackendSessionOperation(target, request, id, sameHarness ? "epoch" : "switch", sameHarness ? transition!.nativePrefix : undefined),
          (backendSessionId) => ({ backendSessionId }),
          async (result, unknownCode) => {
            await settleOperation(operation!, result.kind === "confirmed" ? { ...result, receipt: result.value.backendSessionId } : result, unknownCode);
          });
        if (outcome.kind !== "confirmed") throw outcomeError(outcome);
        // The adapter wins: it may have resolved a provider default Polyth did
        // not state. A lost create response recovers the receipt only, so the
        // stated intent remains the best available answer there.
        launch = outcome.value.launch ?? transition.launch;
        // Known only from the live answer. A create recovered from its receipt
        // alone is published as an empty leg: retelling a dialogue the native
        // session already holds repeats context, claiming a copy that is not
        // there would lose it.
        copiedPrefix = outcome.value.history === "copied" ? transition.nativePrefix : undefined;
        operation = (await durable.operation(operation.operationId))!;
      }
      if (operation.state !== "confirmed" || !operation.receipt) {
        // A lost create response is recovered ONLY by a stable operation receipt.
        const matches = (await target.sessions()).filter((item) => item.operationId === operation!.operationId);
        if (operation.state === "unknown" && matches.length === 1) {
          await broadcastTail(sessionId, () => durable.settleOperation(operation!.operationId, { kind: "confirmed", receipt: matches[0]!.id }));
          operation = (await durable.operation(operation.operationId))!;
        } else throw Object.assign(new Error("Target session creation is unresolved; no request was replayed"), { code: "outcome-unknown" });
      }
      const profile = projection.agentProfileId ? await deps.profiles?.profileGet(projection.agentProfileId) : undefined;
      const agentIntent = profile ? [profile.name, profile.notes].filter(Boolean).join(": ") : projection.runtimeLeg?.agentIntent ?? projection.agent;
      stage = "publishing-route";
      await transitionRuntimeEpochUnderLock(sessionId, target, {
        resetOperationId: operation.operationId,
        reason: "harness-switch",
        authorityDisposition: { kind: "session-execution-released", ...transition.released },
        ...(copiedPrefix ? { historyBaseline: "copied" as const } : {}),
        harness: {
          transitionId: transition.id,
          selection: transition.selection,
          leg: copiedPrefix
            ? { id: transition.id, harnessId: transition.targetHarnessId, nativeSessionId: operation.receipt!, startedAt: Date.now(), canonicalThroughSeq: copiedPrefix.canonicalThroughSeq, bootstrap: "native-resume", ...(agentIntent ? { agentIntent } : {}) }
            : { id: transition.id, harnessId: transition.targetHarnessId, nativeSessionId: operation.receipt!, startedAt: Date.now(), canonicalThroughSeq: 0, bootstrap: "continuity", ...(agentIntent ? { agentIntent } : {}) },
          ...(launch ? { launch } : {}),
        },
      });
      projection = (await store.projection(sessionId))!;
      return establishFreshRuntimeEpochUnderLock(sessionId, projection, target, operation.operationId);
    } catch (error) {
      const current = await store.projection(sessionId);
      const active = current?.harnessTransition;
      if (active?.id === transition.id && active.phase !== "requested") {
        const failed: HarnessTransition = {
          ...active,
          phase: "failed",
          attempt: (active.attempt ?? 0) + 1,
          lastAttemptAt: Date.now(),
          error: {
            stage,
            ...((error as { code?: unknown }).code ? { code: String((error as { code?: unknown }).code) } : {}),
            message: error instanceof Error ? error.message : String(error),
          },
        };
        await commitHarnessIntent(sessionId, { harnessTransition: failed }, "harness/switch-failed", {
          transitionId: transition.id,
          targetHarnessId: transition.targetHarnessId,
          stage,
          attempt: failed.attempt!,
          ...(failed.error?.code ? { code: failed.error.code } : {}),
          message: failed.error!.message,
        });
      }
      throw error;
    }
  };

  /** Restart the current harness: the same release → epoch → fresh-leg
   * transaction a harness switch runs, targeting the harness already in use.
   * Nothing is replaced without exact release proof; an unproven release
   * withdraws the intent so the old runtime keeps authority and no uncertain
   * mutation is replayed. A pending transition is continued, never doubled. */
  const restartRuntimeUnderLock = async (
    sessionId: string,
    source: "user" | "send-recovery",
    /** What the replacement leg must launch with. A launch-locked runtime
     *  ignores a per-turn change, so the new leg is created with it instead. */
    launch?: RuntimeLaunchSelection,
  ): Promise<SessionProjection> => {
    const projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    assertHasAgent(projection);
    assertIsolationExecutable(projection);
    if (projection.status === "archived") {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    if (deps.isShuttingDown?.()) {
      throw Object.assign(new Error("runtime restart is fenced for shutdown"), { code: "shutting_down" });
    }
    const pending = projection.harnessTransition;
    if (pending) return finishHarnessSwitchUnderLock(sessionId, pending.phase !== "requested");
    const harnessId = projection.resolvedHarnessId;
    if (!harnessId || !projection.runtimeBinding?.backendSessionId) {
      throw Object.assign(new Error("This conversation has no runtime to restart yet"), { code: "unsupported" });
    }
    if (source === "user") await clearResume(sessionId, "user");
    const selection = projection.harness ?? { mode: "auto" as const };
    const transition: HarnessTransition = {
      id: randomUUID(), selection, targetHarnessId: harnessId, timing: "stop-now", phase: "requested",
      ...(launch?.model || launch?.agent ? { launch } : {}),
    };
    await commitHarnessIntent(sessionId, { harnessTransition: transition }, "harness/switch-requested", {
      transitionId: transition.id,
      targetHarnessId: harnessId,
      timing: transition.timing,
      reason: "runtime-restart",
      source,
      selection: { ...selection },
    });
    try {
      return await finishHarnessSwitchUnderLock(sessionId, false, "runtime-restart-unproven");
    } catch (error) {
      // The shared withdrawal keeps a shutdown's intent; a restart never does.
      const current = (await store.projection(sessionId))?.harnessTransition;
      if (current?.id === transition.id && current.phase === "requested") {
        await commitHarnessIntent(sessionId, { harnessTransition: undefined }, "harness/switch-cancelled", {
          transitionId: transition.id,
          targetHarnessId: harnessId,
          reason: "runtime-restart-unproven",
        });
      }
      throw error;
    }
  };


  /** A launch-locked runtime freezes model/effort/agent when its native session
   * is created. A changed selection is next-leg intent, not a refused turn:
   * release the current leg and create its successor with that selection.
   * Never stops running work; `undefined` means nothing has to change. */
  const alignLaunchSelectionUnderLock = async (
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    model: ModelRef | undefined,
    agent: string | undefined,
  ): Promise<{ projection: SessionProjection; runtime: AgentRuntime } | undefined> => {
    if (!runtime.launchSelection || !projection.runtimeBinding?.backendSessionId) return undefined;
    if (projection.status === "archived" || projection.harnessTransition) return undefined;
    if (turnActive(sessionId) || admitting.has(sessionId)) return undefined;
    const capabilities = await cachedCapabilities(runtime).catch(() => undefined);
    if (capabilities?.launchLocked !== true) return undefined;
    const launch = runtime.launchSelection();
    if (!launch || launchSelectionMatches(launch, model, agent)) return undefined;
    const next = await restartRuntimeUnderLock(sessionId, "user", {
      ...(model ? { model } : {}),
      ...(agent !== undefined ? { agent } : {}),
    });
    return { projection: next, runtime: await ensureWired(sessionId, next) };
  };

  const commitHarnessIntent = async (sessionId: string, patch: Partial<SessionProjection>, type: string, data: JsonObject) => {
    if (!store.appendBatch) throw Object.assign(new Error("atomic session publication unavailable"), { code: "unsupported" });
    const projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    const events = await store.appendBatch(sessionId, [{ type, data, ignorable: true }], {
      projection: { ...projection, ...patch }, expectedSeq: await store.latestSeq(sessionId),
    });
    events.forEach((event) => broadcast.event(event));
    publishProjection((await store.projection(sessionId))!);
  };

  /** When exact native branching is unavailable, reuse the
   * normal release/create/epoch transaction so the old execution is proven
   * released, the new leg is fenced by a durable epoch, and the next prompt
   * receives canonical continuity. The same-harness route is retained by the
   * epoch projector; only its native session leg changes. */
  async function replaceRewoundRuntimeWithFreshRuntimeEpochUnderLock(
    sessionId: string,
    projection: SessionProjection,
    runtime: AgentRuntime,
    /** `false` replaces the leg and leaves the marker for the send to commit
     *  (see prepareRewoundRuntime). */
    commit = true,
  ): Promise<SessionProjection> {
    const events = await store.events(sessionId);
    const rewind = activeRewind(events);
    let current = (await store.projection(sessionId)) ?? projection;
    if (!rewind) return current;
    if (turnActive(sessionId)) {
      throw Object.assign(new Error("cannot replace rewound history while a turn is running"), { code: "conflict" });
    }
    if (current.harnessTransition) {
      throw Object.assign(new Error("rewind replacement is waiting for a harness transition"), { code: "outcome-unknown" });
    }
    const targetHarnessId = current.resolvedHarnessId ?? runtime.harnessId;
    if (!targetHarnessId) {
      throw Object.assign(new Error("rewind replacement requires a resolved harness"), { code: "unsupported" });
    }
    if (!runtime.resetSessionOperation && !runtime.resetSession && !runtime.createSessionOperation) {
      throw Object.assign(new Error("runtime cannot create a fresh session for rewound history"), { code: "unsupported" });
    }
    const selection: HarnessSelection = current.harness
      && (current.harness.mode === "auto" || current.harness.harnessId === targetHarnessId)
      ? current.harness
      : { mode: "pinned", harnessId: targetHarnessId };
    const nativePrefix = await rewoundNativePrefix(sessionId, current, events, rewind);
    const transition: HarnessTransition = {
      id: randomUUID(),
      selection,
      targetHarnessId,
      timing: "after-turn",
      phase: "requested",
      ...(nativePrefix ? { nativePrefix } : {}),
    };
    await appendAndBroadcast(sessionId, "session/replacement-intended", {
      rewindSeq: rewind.markerSeq,
      atSeq: rewind.atSeq,
      strategy: "fresh-runtime-epoch",
      harnessId: targetHarnessId,
      transitionId: transition.id,
      ...(commit ? {} : { prepared: true }),
    }, { ignorable: true });
    await commitHarnessIntent(sessionId, { harnessTransition: transition }, "harness/switch-requested", {
      transitionId: transition.id,
      targetHarnessId,
      timing: transition.timing,
      reason: "rewind replacement requires a fresh runtime epoch",
      selection: { ...selection },
    });
    current = await finishHarnessSwitchUnderLock(sessionId);
    if (current.harnessTransition) {
      throw Object.assign(new Error("rewind replacement harness transition is still pending"), { code: "outcome-unknown" });
    }
    if (!commit) return current;
    await appendAndBroadcast(sessionId, "session/rewind-cleared", {
      rewindSeq: rewind.markerSeq,
      replaced: true,
      strategy: "fresh-runtime-epoch",
    });
    return (await store.projection(sessionId)) ?? current;
  }


  /** Fork that leaves every runtime alone. The child gets the exact canonical
   *  prefix and no native session yet; its own runtime creates one on first
   *  use. A prefix with dialogue is published like a Snapshot import
   *  (`session/snapshot-imported`, `mode: "fork"`), so that leg's first prompt
   *  carries the prefix as canonical continuity; an empty one has nothing to
   *  carry and starts like a new chat. Nothing is mutated on the source or its
   *  runtime, so there is no outcome to reconcile, and the source may be
   *  mid-turn or recovering: whatever the prefix leaves open is closed in the
   *  child. The caller holds the source lock. */
  async function publishContinuityFork(input: {
    sessionId: string;
    proj: SessionProjection;
    forkId: string;
    title: string;
    prefix: readonly SessionEvent[];
    /** Model-visible dialogue in `prefix`; none means no continuity marker. */
    carriesDialogue: boolean;
    copiedThroughSeq: number;
    draft: ForkDraft | undefined;
    atSeq: number | undefined;
  }): Promise<ForkResult> {
    const { sessionId, proj, forkId, title, prefix, carriesDialogue, copiedThroughSeq, draft, atSeq } = input;
    const now = Date.now();
    // The child has no native leg yet, so nothing bound to the source's leg
    // comes along either.
    const {
      backendSessionId: _backendSessionId, runtimeBinding: _runtimeBinding, runtimeLeg: _runtimeLeg,
      runtimeObservationSeq: _runtimeObservationSeq, contextWindow: _contextWindow,
      ...forkable
    } = forkableProjection(proj);
    const projection: SessionProjection = {
      ...forkable, id: forkId, parentId: sessionId, forkOf: sessionId, title,
      status: "idle",
      createdAt: now,
      updatedAt: now,
    };
    const closing = forkClosingEvents(prefix);
    const continuity = carriesDialogue
      ? [{
          type: "session/snapshot-imported",
          data: { mode: "fork", fromSessionId: sessionId, copiedThroughSeq } as JsonObject,
          ignorable: true as const,
        }]
      : [];
    const markerData: SessionForkedData = {
      fromSessionId: sessionId,
      ...(atSeq !== undefined ? { sourceAtSeq: atSeq } : {}),
      copiedThroughSeq,
      ...(draft ? { draft } : {}),
    };
    let published: ChildSnapshotResult;
    if (store.publishChildSession) {
      published = await store.publishChildSession({
        childSessionId: forkId,
        events: [
          ...prefix.map((ev) => ({
            time: ev.time, type: ev.type, data: ev.data,
            ...(ev.ignorable ? { ignorable: true as const } : {}),
            ...(ev.surfaceOp ? { surfaceOp: ev.surfaceOp } : {}),
            ...(ev.producerPlugin ? { producerPlugin: ev.producerPlugin } : {}),
            sourceSeq: ev.seq,
          })),
          ...closing.map((event) => ({ time: now, ...event })),
          ...continuity.map((event) => ({ time: now, ...event })),
        ],
        projection,
        marker: { type: "session/forked", data: markerData as unknown as JsonObject, ignorable: true },
      });
    } else {
      const copied: SessionEvent[] = [];
      for (const ev of prefix) {
        copied.push(await store.append(forkId, ev.type, ev.data, {
          ...(ev.ignorable ? { ignorable: true } : {}),
          ...(ev.surfaceOp ? { surfaceOp: ev.surfaceOp } : {}),
          sourceEventSeqs: [ev.seq],
        }));
      }
      for (const event of closing) {
        copied.push(await store.append(forkId, event.type, event.data, { ignorable: true }));
      }
      for (const event of continuity) {
        copied.push(await store.append(forkId, event.type, event.data, { ignorable: true }));
      }
      await store.upsertProjection(projection);
      const marker = await store.append(
        forkId, "session/forked", markerData as unknown as JsonObject, { ignorable: true },
      );
      published = { events: copied, marker };
    }
    for (const ev of published.events) broadcast.event(ev);
    broadcast.event(published.marker);
    publishProjection(projection);
    return {
      id: forkId,
      fromSessionId: sessionId,
      ...(atSeq !== undefined ? { sourceAtSeq: atSeq } : {}),
      ...(draft ? { draft } : {}),
    };
  }

  /** An archived or unknown session that never reached a native session: no
   *  runtime binding, no backend id, no live runtime and no turn. Its checkout
   *  can move without an execution release or a new epoch. An unresolved
   *  create outcome stays recorded; relocation never replays it. */
  const isUnmaterializedRelocatable = (projection: SessionProjection): boolean =>
    (projection.status === "archived" || projection.status === "unknown")
    && !projection.runtimeBinding && !projection.backendSessionId
    && !sessionRuntime.get(projection.id)
    && !turnActive(projection.id) && !admitting.has(projection.id);

  /** An archived session with no attached runtime, turn or admission. Only
   *  metadata about checkouts it no longer has may change: dropping its
   *  isolation record moves no execution and starts no runtime. */
  const isArchivedAtRest = (projection: SessionProjection): boolean =>
    projection.status === "archived"
    && !sessionRuntime.get(projection.id)
    && !turnActive(projection.id) && !admitting.has(projection.id);

  /** Moves without an execution release: a session that never ran, or an
   *  archived one at rest whose checkout is gone, as when the Cleanup settings
   *  released the checkout it shared. Nothing can run in a directory that no
   *  longer exists, and the next epoch replaces the old binding. */
  const isRelocatableAsMetadata = (projection: SessionProjection): boolean => {
    if (isUnmaterializedRelocatable(projection)) return true;
    const directory = projection.runtimeBinding?.location.directory ?? projection.worktreePath;
    return isArchivedAtRest(projection) && directory !== undefined && !existsSync(directory);
  };

  /** Archived, or waiting for a runtime epoch that has not started: in both no
   *  runtime is attached and the next execution starts from a fresh native
   *  session in whatever checkout the workspace names. */
  const isAtRestForVanishedRelease = (projection: SessionProjection): boolean =>
    (projection.status === "archived" || projection.status === "epoch-pending")
    && !sessionRuntime.get(projection.id)
    && !turnActive(projection.id) && !admitting.has(projection.id);



  /** Dropping the record of an isolated checkout that no longer exists (its
   *  worktree was removed outside Polyth) also moves the session's execution
   *  to the isolation's target checkout. Left in place, the workspace keeps
   *  naming the deleted path and every runtime start there fails. Only for a
   *  session at rest; the old binding is still replaced by the next epoch. */
  const vanishedIsolationRelease = async (current: SessionProjection): Promise<{
    workspace: SessionWorkspace | undefined;
    scalar: Parameters<WorkspaceMutationScope["commit"]>[1];
  } | undefined> => {
    const executionRow = current.workspace?.repositories
      .find((row) => row.repositoryId === current.workspace?.executionRepositoryId);
    const isolation = current.isolation ?? executionRow?.isolation;
    if (isolation?.kind !== "git-worktree" || !isAtRestForVanishedRelease(current)) return undefined;
    if (existsSync(isolation.worktreePath) || !isolation.targetPath) return undefined;
    const source = resolve(isolation.worktreePath);
    const executesThere = executionRow
      ? resolve(executionRow.path) === source
      : current.worktreePath !== undefined && resolve(current.worktreePath) === source;
    if (!executesThere) return undefined;
    const project = await projects.get(current.projectId);
    if (!project || project.remote) return undefined;
    const destination = isolation.targetPath;
    const branch = releasedTargetBranch(isolation);
    const workspace = current.workspace && cloneWorkspace(current.workspace);
    if (workspace) {
      workspace.repositories = workspace.repositories.map((row) => row.repositoryId === workspace.executionRepositoryId
        ? { ...row, path: destination, state: "ready" as const, isolation: undefined, branch: branch ?? undefined }
        : releaseVanishedRow(row));
      workspace.revision = (workspace.revision ?? 0) + 1;
      // The destination must be a registered checkout of this project.
      await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, workspace);
    }
    return {
      workspace,
      scalar: {
        isolation: null,
        worktreePath: resolve(destination) === resolve(project.path) ? null : destination,
        branch,
      },
    };
  };

  const assertWorkspaceMutationSafe = async (projection: SessionProjection): Promise<void> => {
    // A status name is not an execution fence: a stopped turn leaves idle,
    // finished, failed or archived behind while the runtime stays attached.
    // Share the predicate the git isolation layer and rebind already use; the
    // real fences stay the admitted turn and the pending mutation below.
    if (turnActive(projection.id) || isolationBlocksUserMutation(projection.status)) {
      throw Object.assign(new Error("cannot change repository membership during active execution"), { code: "conflict" });
    }
    if (await blockingOperation(projection.id)) {
      throw Object.assign(new Error("reconcile the pending session mutation before changing repository membership"), { code: "outcome-unknown" });
    }
  };

  const commitWorkspaceUnderLock = async (
    sessionId: string,
    workspace: SessionWorkspace | undefined,
    scalar?: Parameters<WorkspaceMutationScope["commit"]>[1],
    /** Metadata-only relocation of a session that never ran (see rebind), the
     *  release of an archived session's isolation record, or the release of a
     *  vanished isolation of a session at rest (see vanishedIsolationRelease). */
    metadataOnly: false | true | "archived-release" | "vanished-release" = false,
  ): Promise<SessionProjection> => {
    if (!store.appendBatch) throw Object.assign(new Error("atomic workspace publication unavailable"), { code: "unsupported" });
    const current = await store.projection(sessionId);
    if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
    if (metadataOnly === "archived-release") {
      if (!isArchivedAtRest(current) || scalar?.isolation !== null || scalar.worktreePath !== undefined || scalar.branch !== undefined) {
        throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
      }
    } else if (metadataOnly === "vanished-release") {
      if (!isAtRestForVanishedRelease(current) || scalar?.isolation !== null) {
        throw Object.assign(new Error("cannot release isolation during active execution"), { code: "conflict" });
      }
    } else if (!metadataOnly) await assertWorkspaceMutationSafe(current);
    else if (!isRelocatableAsMetadata(current)) {
      throw Object.assign(new Error("cannot relocate a session with a runtime execution"), { code: "conflict" });
    }
    const next: SessionProjection = { ...current, workspace, updatedAt: Date.now() };
    if (scalar?.worktreePath === null) {
      delete next.worktreePath;
      delete next.worktreeId;
      delete next.worktreeState;
    } else if (scalar?.worktreePath !== undefined) {
      next.worktreePath = scalar.worktreePath;
      next.worktreeId = scalar.worktreePath;
      next.worktreeState = "ready";
    }
    if (scalar?.branch === null) delete next.branch;
    else if (scalar?.branch !== undefined) next.branch = scalar.branch;
    if (scalar?.isolation === null) delete next.isolation;
    else if (scalar?.isolation !== undefined) next.isolation = scalar.isolation;
    // The merge receipt is the navigator's durable "merged" marker: record it
    // once publication is proven so it survives cleanup releasing the
    // isolation record; a fresh isolation starts a new lifecycle.
    const merged = publishedIsolationMerge(next.isolation);
    if (merged && next.isolationMerge?.commit !== merged.commit) next.isolationMerge = { ...merged, at: Date.now() };
    else if (next.isolation && !current.isolation) delete next.isolationMerge;
    const events = await store.appendBatch(sessionId, [{
      type: "session/workspace-updated",
      data: { ...(workspace ? { workspace: workspace as unknown as JsonObject } : {}), ...(scalar ? { scalar: scalar as unknown as JsonObject } : {}) },
      ignorable: true,
    }], { projection: next, expectedSeq: await store.latestSeq(sessionId) });
    events.forEach((event) => broadcast.event(event));
    const committed = await store.projection(sessionId);
    if (!committed) throw Object.assign(new Error("session disappeared after workspace publication"), { code: "recovery-required" });
    publishProjection(committed);
    return committed;
  };

  const rebindWorkspaceUnderLock = async (
    sessionId: string,
    input: Parameters<NonNullable<SessionService["rebindWorkspace"]>>[1],
    afterRelease?: () => Promise<void>,
  ): Promise<SessionProjection> => {
    let projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    assertHasAgent(projection);
    const normalized = projection.isolation && normalizeIsolation(projection.isolation);
    if (normalized?.state === "corrupt" && !isDeepStrictEqual(normalized, projection.isolation)) {
      throw Object.assign(new Error("Corrupt isolation evidence requires explicit repair"), { code: "conflict" });
    }
    const unmaterializedRelocation = input.relocateManagedCheckout === true && !afterRelease
      && isRelocatableAsMetadata(projection);
    if (projection.status === "archived" && !unmaterializedRelocation) {
      throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
    }
    if (turnActive(sessionId) || (isolationBlocksUserMutation(projection.status) && !unmaterializedRelocation)) {
      throw Object.assign(new Error("cannot rebind a running session"), { code: "conflict" });
    }
    const project = await projects.get(projection.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const currentWorkspaceRevision = projection.workspace?.revision ?? 0;
    if (input.expectedWorkspaceRevision !== undefined
      && input.expectedWorkspaceRevision !== currentWorkspaceRevision) {
      throw Object.assign(new Error(`workspace revision is stale; expected ${input.expectedWorkspaceRevision}, current ${currentWorkspaceRevision}`), { code: "conflict" });
    }
    let requestedWorkspace = input.workspace ? cloneWorkspace(input.workspace) : projection.workspace;
    if (requestedWorkspace && !afterRelease) {
      validateWorkspaceAgainstProject(project, requestedWorkspace);
      await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, requestedWorkspace);
    }
    let requestedExecutionRepositoryId = input.executionRepositoryId ?? requestedWorkspace?.executionRepositoryId;
    if (requestedExecutionRepositoryId !== undefined
      && !requestedWorkspace?.repositories.some((row) => row.repositoryId === requestedExecutionRepositoryId)) {
      throw Object.assign(new Error("workspace execution repository is not a member"), { code: "invalid-input" });
    }
    // Runtime binding location is authoritative while a prior rebind is
    // incomplete. The projection cwd may already have moved before an
    // epoch reset failed, and retry must still release the old execution.
    const previousCwd = projection.runtimeBinding?.location.directory
      ?? projection.worktreePath
      ?? project?.path;
    const requestedTarget = requestedWorkspace?.repositories.find((row) => row.repositoryId === requestedExecutionRepositoryId);
    const registeredTarget = projectRepositories(project).find((row) => row.id === requestedExecutionRepositoryId);
    const destCwd = input.worktreePath === null
      ? (input.workspace ? requestedTarget?.path : registeredTarget?.path ?? project.path) ?? previousCwd
      : typeof input.worktreePath === "string"
        ? input.worktreePath
        : requestedTarget?.path ?? previousCwd;
    const patchWorkspace = (current: SessionProjection): SessionProjection => {
      const patched: SessionProjection = {
        ...current,
        updatedAt: Date.now(),
        ...(input.branch !== undefined
          ? (input.branch ? { branch: input.branch } : { branch: undefined })
          : {}),
      };
      if (requestedWorkspace) {
        patched.workspace = {
          ...requestedWorkspace,
          executionRepositoryId: requestedExecutionRepositoryId ?? requestedWorkspace.executionRepositoryId,
        };
      } else if (requestedExecutionRepositoryId !== undefined && patched.workspace) {
        patched.workspace = { ...patched.workspace, executionRepositoryId: requestedExecutionRepositoryId };
      }
      if (input.worktreePath === null) {
        delete patched.worktreePath;
        delete patched.worktreeId;
        delete patched.worktreeState;
      } else if (typeof input.worktreePath === "string") {
        patched.worktreePath = input.worktreePath;
        patched.worktreeId = input.worktreePath;
        patched.worktreeState = "ready";
      }
      if (input.branch === null) delete patched.branch;
      // Rebind is the explicit, safe path for changing the scalar runtime
      // checkout. Keep the durable workspace row aligned with that proof;
      // otherwise workspaceExecutionPath would reject the next runtime
      // materialization as a legacy path conflict.
      if (patched.workspace) {
        const destination = patched.worktreePath
          ?? (input.worktreePath === null && !input.workspace
            ? projectRepositories(project).find((row) => row.id === patched.workspace?.executionRepositoryId)?.path ?? project.path
            : patched.workspace.repositories.find((row) => row.repositoryId === patched.workspace?.executionRepositoryId)?.path)
          ?? previousCwd;
        const anchorId = patched.workspace.executionRepositoryId
          ?? patched.workspace.repositories.find((row) => resolve(row.path) === resolve(previousCwd ?? ""))?.repositoryId;
        if (destination && anchorId) {
          patched.workspace = {
            ...patched.workspace,
            repositories: patched.workspace.repositories.map((row) => row.repositoryId === anchorId
              ? {
                  ...row,
                  path: destination,
                  state: "ready" as const,
                  ...(input.branch !== undefined ? { branch: input.branch ?? undefined } : {}),
                  ...(input.isolation ? { isolation: input.isolation } : {}),
                }
              : row),
          };
        }
      }
      return patched;
    };
    const preflight = afterRelease ? projection : patchWorkspace(projection);
    if (preflight.workspace) await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, preflight.workspace);
    if (unmaterializedRelocation) {
      // No native session ever existed: nothing to release and no epoch to
      // establish, and a session that never ran must not start a runtime.
      if (preflight.workspace && !isDeepStrictEqual(preflight.workspace, projection.workspace)) {
        preflight.workspace = { ...preflight.workspace, revision: (projection.workspace?.revision ?? 0) + 1 };
      }
      return commitWorkspaceUnderLock(sessionId, preflight.workspace, {
        worktreePath: preflight.worktreePath ?? null,
        branch: preflight.branch ?? null,
        ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
      }, true);
    }
    const runtimeWorkspace = (workspace: SessionWorkspace | undefined) => workspace && ({
      executionRepositoryId: workspace.executionRepositoryId,
      repositories: workspace.repositories.map((row) => ({ repositoryId: row.repositoryId, path: row.path, state: row.state ?? "ready" })),
    });
    const workspaceChanges = !isDeepStrictEqual(runtimeWorkspace(preflight.workspace), runtimeWorkspace(projection.workspace));
    const alreadyAtDest = !afterRelease && !workspaceChanges && !!previousCwd && !!destCwd && resolve(previousCwd) === resolve(destCwd);
    let released: ExecutionReleaseProof | undefined;
    let releasedRuntimeHarnessId: string | undefined;
    if (!alreadyAtDest && previousCwd) {
      if (!projection.runtimeBinding && sessionRuntime.get(sessionId)?.endpoint) {
        throw Object.assign(new Error("workspace mutation requires the current runtime authority binding"), { code: "stale-evidence" });
      }
      if (projection.runtimeBinding) {
        const binding: RuntimeSessionBinding = {
          canonicalSessionId: sessionId,
          backendSessionId: projection.runtimeBinding.backendSessionId,
          authorityId: projection.runtimeBinding.authorityId,
          generation: projection.runtimeBinding.generation,
          continuity: projection.runtimeBinding.continuity,
          location: projection.runtimeBinding.location,
        };
        const operationId = [
          "workspace-rebind",
          sessionId,
          binding.authorityId,
          String(binding.generation),
          binding.backendSessionId,
          resolve(destCwd ?? previousCwd),
        ].join(":");
        let oldRuntime = sessionRuntime.get(sessionId);
        releasedRuntimeHarnessId = oldRuntime?.harnessId;
        // Authority-wide durable release is safe only for the exact
        // isolation worktree. That workspace is exclusive by construction:
        // ordinary session creation and forks are rejected there. Generic
        // rebinds on shared workspaces must use session-scoped release.
        const siblingUsesSource = (await workspaceDependents(
          binding.location.directory,
          sessionId,
        )).length > 0;
        let exclusiveIsolationSource = projection.isolation?.kind === "git-worktree"
          && resolve(projection.isolation.worktreePath) === resolve(binding.location.directory)
          && !siblingUsesSource;
        if (!exclusiveIsolationSource && !siblingUsesSource && deps.worktrees) {
          // An idle descendant can be the final reference to an ancestor's
          // checkout after that owner rebound. Release its exact provider
          // ledger without recreating a native session in the old checkout.
          // An arbitrary registered worktree is not an isolation authority.
          const owner = await isolationOwnerAt(binding.location.directory, sessionId);
          const ancestors = await sessionAncestors(projection.parentId);
          const sourceWorkspace = projection.workspace;
          const inheritedRow = sourceWorkspace?.repositories.find(row =>
            row.repositoryId === sourceWorkspace.executionRepositoryId
            && resolve(row.path) === resolve(binding.location.directory));
          const repository = inheritedRow && projectRepositories(project)
            .find(row => row.id === inheritedRow.repositoryId);
          if (owner?.projectId === projection.projectId && ancestors.has(owner.id)
            && repository && owner.isolation?.kind === "git-worktree"
            && resolve(owner.isolation.worktreePath) === resolve(binding.location.directory)) {
            exclusiveIsolationSource = (await deps.worktrees.list(repository.path)).some(row =>
              resolve(row.path) === resolve(binding.location.directory)
              && row.branch === owner.isolation!.worktreeBranch
              && isManagedIsolationBranch(row.branch));
          }
        }
        let outcome = exclusiveIsolationSource
          ? await runtimes.releaseSessionExecution?.(projection, binding, operationId)
          : undefined;
        if (outcome?.kind === "rejected"
          && (outcome.code === "unsupported" || outcome.code === "not-found")) {
          outcome = undefined;
        }
        if (!outcome) {
          const attached = await runtimeAttachedForRelease(sessionId, projection, previousCwd);
          oldRuntime = attached.runtime;
          releasedRuntimeHarnessId = oldRuntime.harnessId;
          projection = attached.projection;
          if (!oldRuntime.releaseExecution) {
            throw Object.assign(new Error("the current harness cannot prove workspace release"), { code: "unsupported" });
          }
          outcome = await boundedRuntimeAwait(
            oldRuntime.releaseExecution(binding, operationId),
            operationId,
          );
        }
        if (outcome.kind !== "confirmed") throw outcomeError(outcome);
        if (
          outcome.value.authorityId !== binding.authorityId
          || outcome.value.generation !== binding.generation
          || outcome.value.backendSessionId !== binding.backendSessionId
        ) {
          throw Object.assign(new Error("workspace release proof does not match the current execution"), {
            code: "stale-evidence",
          });
        }
        released = outcome.value;
        await appendAndBroadcast(sessionId, "session/workspace-execution-released", {
          ...released, operationId,
        }, { ignorable: true });
      }
      await unwire(sessionId);
      if (runtimes.retireSession) await runtimes.retireSession(sessionId);
      else runtimes.forgetSession?.(sessionId);
      const releasedHarnessId = projection.resolvedHarnessId ?? releasedRuntimeHarnessId;
      if (releasedHarnessId) {
        await deps.onHarnessTargetReleased?.({
          sessionId,
          projectId: projection.projectId,
          cwd: previousCwd,
          harnessId: releasedHarnessId,
        });
      }
    }
    let mutationFailure: unknown;
    if (afterRelease) {
      try { await afterRelease(); }
      catch (error) { mutationFailure = error; }
      // The callback holds this same canonical lock. It can durably advance
      // package-owned lifecycle evidence, but cannot admit another turn.
      projection = (await store.projection(sessionId))!;
      requestedWorkspace = projection.workspace ? cloneWorkspace(projection.workspace) : undefined;
      requestedExecutionRepositoryId = requestedWorkspace?.executionRepositoryId;
      input = {
        workspace: requestedWorkspace,
        executionRepositoryId: requestedExecutionRepositoryId,
        worktreePath: projection.worktreePath ?? null,
        branch: projection.branch ?? null,
        isolation: projection.isolation ?? null,
      };
    }
    const planned = patchWorkspace(projection);
    if (planned.workspace) {
      if (!isDeepStrictEqual(planned.workspace, projection.workspace)) {
        planned.workspace = { ...planned.workspace, revision: (projection.workspace?.revision ?? 0) + 1 };
      }
      await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, planned.workspace);
    }
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    const cwd = workspaceExecutionPath(project, planned);
    if (alreadyAtDest && input.isolation === undefined) {
      // Metadata-only publication at the confirmed destination must not
      // acquire a provider or repeat execution release.
      return commitWorkspaceUnderLock(sessionId, planned.workspace, {
        worktreePath: planned.worktreePath ?? null,
        branch: planned.branch ?? null,
      });
    }
    // Runtime setup can read canonical session context. After source release,
    // publish the destination before acquiring its runtime so those reads and
    // the acquisition cwd agree. Isolation remains pending until epoch reset.
    const next = await commitWorkspaceUnderLock(sessionId, planned.workspace, {
      worktreePath: planned.worktreePath ?? null,
      branch: planned.branch ?? null,
    });
    const runtime = await runtimeFor(next, cwd);
    if (
      !alreadyAtDest
      && planned.runtimeBinding
      && planned.backendSessionId
      && !runtime.resetSessionOperation
      && !runtime.resetSession
    ) {
      throw Object.assign(new Error("the target harness cannot establish a fresh workspace epoch"), { code: "unsupported" });
    }
    if (!alreadyAtDest && next.runtimeBinding && next.backendSessionId && (runtime.resetSessionOperation || runtime.resetSession)) {
      try {
        const endpoint = await (runtime as ReliabilityRuntime).endpoint?.();
        if (runtime.endpoint && (!endpoint || resolve(endpoint.location.directory) !== resolve(cwd))) {
          throw Object.assign(new Error("Runtime endpoint does not match the destination workspace"), { code: "binding-mismatch" });
        }
        if (endpoint) {
          const reset = await prepareFreshEpochResetUnderLock(sessionId, next, runtime, endpoint, cwd);
          await transitionRuntimeEpochUnderLock(sessionId, runtime, {
            resetOperationId: reset.operationId,
            reason: "session workspace rebound; restoring confirmed canonical history",
            authorityDisposition: released
              ? { kind: "session-execution-released", ...released }
              : { kind: "unknown-session-replaced" },
          });
          const rebound = (await store.projection(sessionId))!;
          await establishFreshRuntimeEpochUnderLock(sessionId, rebound, runtime, reset.operationId);
        }
      } catch (error) {
        console.error(`[polyth] isolation session-rebind epoch failed for ${sessionId}`, error);
        throw error;
      }
    }
    // Lifecycle advancement proves the complete runtime epoch transition,
    // not merely the projection cwd update. A failure above therefore
    // remains explicitly rebind-pending and preserves the source resource.
    const latest = (await store.projection(sessionId))!;
    const finalizedWorkspace = latest.workspace && input.isolation !== undefined
      ? { ...latest.workspace, repositories: latest.workspace.repositories.map((row) => row.repositoryId === latest.workspace?.executionRepositoryId
        ? { ...row, isolation: input.isolation ?? undefined }
        : row) }
      : latest.workspace;
    const finalWorkspaceChanged = !isDeepStrictEqual(finalizedWorkspace, latest.workspace);
    if (finalizedWorkspace && finalWorkspaceChanged) finalizedWorkspace.revision = (latest.workspace?.revision ?? 0) + 1;
    const finalized = finalWorkspaceChanged || (input.isolation !== undefined && !isDeepStrictEqual(latest.isolation ?? null, input.isolation))
      ? await commitWorkspaceUnderLock(sessionId, finalizedWorkspace, { isolation: input.isolation })
      : latest;
    if (mutationFailure !== undefined) throw mutationFailure;
    return finalized ?? (await store.projection(sessionId)) ?? next;
  };

  const loadSessionMove = async (sessionId: string, input: SessionMoveInput) => {
    const root = await store.projection(sessionId);
    if (!root) throw Object.assign(new Error("session not found"), { code: "not-found" });
    if (input.expectedProjectId !== undefined && input.expectedProjectId !== root.projectId && input.projectId !== root.projectId) {
      throw Object.assign(new Error("This chat is no longer in that project"), { code: "conflict" });
    }
    const target = await projects.get(input.projectId);
    // Same answer as an unknown id: another Space's project is not to be named.
    if (!target || (root.spaceId !== undefined && target.spaceId !== root.spaceId)) {
      throw Object.assign(new Error("project not found"), { code: "not-found" });
    }
    const source = await projects.get(root.projectId);
    if (!source) throw Object.assign(new Error("project not found"), { code: "not-found" });
    return { root, source, target };
  };

  /** A chat and the work delegated from it, top first. A fork also has a parent
   *  but is a chat of its own, with its own owner, so it stays where it is. */
  const sessionMoveFamily = async (root: SessionProjection): Promise<SessionProjection[]> => {
    const children = new Map<string, SessionProjection[]>();
    for (const row of await store.projections(root.projectId)) {
      if (row.parentId) children.set(row.parentId, [...(children.get(row.parentId) ?? []), row]);
    }
    const family = [root];
    const seen = new Set([root.id]);
    for (let index = 0; index < family.length && family.length <= SESSION_MOVE_FAMILY_LIMIT; index += 1) {
      for (const child of children.get(family[index]!.id) ?? []) {
        if (seen.has(child.id)) continue;
        // A fork carries `forkOf`; a legacy fork has only its marker event.
        if (child.forkOf || await sessionEventExists(child.id, "session/forked")) continue;
        seen.add(child.id);
        family.push(child);
      }
    }
    return family;
  };

  const sessionEventExists = async (sessionId: string, type: string): Promise<boolean> => store.hasEventOfType
    ? store.hasEventOfType(sessionId, type)
    : (await store.events(sessionId)).some((event) => event.type === type);

  /** Why this family cannot leave its project now; undefined when it can. Only
   *  reads, so a preview and the move itself give the same answer. */
  const sessionMoveBlock = async (
    root: SessionProjection,
    family: readonly SessionProjection[],
    source: Project,
    target: Project,
  ): Promise<SessionMoveBlock | undefined> => {
    if (source.remote || target.remote) {
      return { reason: "other-machine", message: "A chat can't move to or from a project on another machine" };
    }
    if (source.parentProjectId || target.parentProjectId) {
      return { reason: "private", message: "A chat in Only me stays there. Share a note from My notes instead." };
    }
    if (source.people || target.people) {
      return { reason: "private", message: "A chat with people that belongs to no project stays that way" };
    }
    if (root.status === "archived") return { reason: "archived", message: "Restore this chat before moving it" };
    if (root.parentId && !root.forkOf && await store.projection(root.parentId) && !await sessionEventExists(root.id, "session/forked")) {
      return { reason: "delegated", message: "Move the chat that started this subagent instead" };
    }
    if (family.length > SESSION_MOVE_FAMILY_LIMIT) {
      return { reason: "too-large", message: "This chat has too many subagents to move" };
    }
    const busy: SessionMoveBlock = { reason: "busy", message: "Wait until this chat and its subagents have stopped working" };
    for (const row of family) {
      if (row.purpose || row.origin || await sessionEventExists(row.id, "workflow/run-started")) {
        return { reason: "package-owned", message: "This chat belongs to a feature that keeps it in its project" };
      }
      if (row.isolation || row.workspace?.repositories.some((repository) => repository.isolation)) {
        return { reason: "isolated", message: "Merge or discard this chat's isolated workspace before moving it" };
      }
      if (turnActive(row.id) || admitting.has(row.id)) return busy;
      if (row.status === "archived") {
        if (sessionRuntime.has(row.id)) return busy;
        continue;
      }
      if (row.status === "working" || row.status === "waiting" || row.status === "reconciling" || row.status === "unknown"
        || row.harnessTransition || row.paused || row.resume) return busy;
      // A native session without a durable identity has to be opened once, so
      // the fresh leg of the move has a binding to replace.
      if (row.backendSessionId && !row.runtimeBinding) return busy;
      if (await historyImportPending(row) || await blockingOperation(row.id)) return busy;
      const reconciliation = await durable.reconciliation(row.id);
      if (reconciliation?.state === "reconciling" || reconciliation?.state === "blocked") return busy;
      if (openRequestTotal(await logFacts(row.id)) > 0) return busy;
      if ((await deps.queue?.queueList(row.id))?.length) {
        return { reason: "queued", message: "Send or remove the queued messages before moving this chat" };
      }
      const wired = sessionRuntime.get(row.id);
      if (wired && row.runtimeBinding && !wired.releaseExecution && !releasedExecutionOf(row)) {
        return { reason: "unsupported", message: "This chat's harness can't prove its work has stopped, so the chat can't move" };
      }
    }
    return undefined;
  };

  /** Prove a wired native leg stopped, or stop short: nothing is attached, so
   *  there is nothing to prove and the commit records the chat as at rest. A
   *  released leg is durable at once, so a move that fails later leaves a chat
   *  that recovers in its old project the same way it would in the new one. */
  const releaseSessionForMoveUnderLock = async (sessionId: string, destination: string): Promise<void> => {
    const projection = await store.projection(sessionId);
    if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
    const wired = sessionRuntime.get(sessionId);
    if (!wired) return;
    const persisted = projection.runtimeBinding;
    if (!persisted) {
      if (wired.endpoint) {
        throw Object.assign(new Error("moving a chat requires its current runtime authority binding"), { code: "stale-evidence" });
      }
    } else if (!releasedExecutionOf(projection)) {
      if (!wired.releaseExecution) {
        throw Object.assign(new Error("the current harness cannot prove workspace release"), { code: "unsupported" });
      }
      const operationId = [
        "project-move", sessionId, persisted.authorityId, String(persisted.generation), persisted.backendSessionId, resolve(destination),
      ].join(":");
      const outcome = await boundedRuntimeAwait(wired.releaseExecution({
        canonicalSessionId: sessionId,
        backendSessionId: persisted.backendSessionId,
        authorityId: persisted.authorityId,
        generation: persisted.generation,
        continuity: persisted.continuity,
        location: persisted.location,
      }, operationId), operationId);
      if (outcome.kind !== "confirmed") throw outcomeError(outcome);
      const released = outcome.value;
      if (released.authorityId !== persisted.authorityId
        || released.generation !== persisted.generation
        || released.backendSessionId !== persisted.backendSessionId) {
        throw Object.assign(new Error("workspace release proof does not match the current execution"), { code: "stale-evidence" });
      }
      if (!store.appendBatch) throw Object.assign(new Error("atomic session publication unavailable"), { code: "unsupported" });
      const next: SessionProjection = {
        ...projection,
        releasedExecution: { ...released, proof: "released" },
        ...(projection.status === "archived" ? {} : { status: "epoch-pending" as const, runtimeControl: "owned" as const }),
      };
      const events = await store.appendBatch(sessionId, [{
        type: "session/workspace-execution-released",
        data: { ...released, operationId },
        ignorable: true,
      }], { projection: next, expectedSeq: await store.latestSeq(sessionId) });
      events.forEach((event) => broadcast.event(event));
      publishProjection(next);
    }
    const harnessId = projection.resolvedHarnessId ?? wired.harnessId;
    await unwire(sessionId);
    if (runtimes.retireSession) await runtimes.retireSession(sessionId);
    else runtimes.forgetSession?.(sessionId);
    if (harnessId && persisted) {
      await deps.onHarnessTargetReleased?.({ sessionId, projectId: projection.projectId, cwd: persisted.location.directory, harnessId });
    }
  };

  /** The files of a conversation whose session works in another project (a
   *  chat with no project): copy them there before anything is created. Only
   *  Polyth's own uploads follow, and out of the people room only that
   *  conversation's own. Any other path was written about the conversation's
   *  folder and would pick a file of the chosen project. */
  const carryUploads = async (
    input: unknown, conversation: SessionProjection, toProjectId: string,
  ): Promise<AttachmentRef[]> => {
    const refs = sanitizeAttachments(input, { projectId: toProjectId });
    const files = refs.filter((ref) => ref.kind !== "browser-context" && ref.path);
    if (files.length === 0) return refs;
    const from = await projects.get(conversation.projectId);
    const to = await projects.get(toProjectId);
    const materialize = deps.attachments?.materialize;
    const refused = (ref: AttachmentRef): Error =>
      Object.assign(new Error(`attachment could not be prepared: ${ref.name}`), { code: "invalid-input" });
    // Out of the people room, the source is that conversation's own folder.
    const ownFolder = from?.people ? roomChatFolder(from, conversation.id) : undefined;
    // Every path is proven before anything is copied.
    const outside = files.find((ref) => !from || !to || !materialize
      || !(from.people
        ? ownFolder !== undefined && isChatInboxPath(ref.path!, conversation.id)
        : ref.path!.startsWith("_inbox/")));
    if (outside) throw refused(outside);
    const copies = new Map<string, string>();
    for (const ref of files) {
      const rel = ref.path!;
      let copy = copies.get(rel);
      if (copy === undefined) {
        // Out of a chat's own folder the copy is an ordinary upload of the
        // chosen project, under a new name so nothing there is overwritten.
        copy = from!.people
          ? `_inbox/${randomUUID()}-${rel.slice(rel.lastIndexOf("/") + 1).replace(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-/i, "")}`
          : rel;
        try {
          await materialize!({
            projectId: to!.id, execRoot: to!.path,
            ...(ownFolder !== undefined
              ? { projectRoot: ownFolder, rel: basename(rel), toRel: copy }
              : { projectRoot: from!.path, rel }),
          });
        } catch {
          throw refused(ref);
        }
        copies.set(rel, copy);
      }
      ref.path = copy;
      // A repository id names a checkout of the conversation's folder.
      delete ref.repositoryId;
    }
    return refs;
  };

  /** Keep what a moved chat's history shows. `_inbox` is Polyth's own staging
   *  area; anything else is copied only where the target's Git ignores it, so a
   *  move never leaves new untracked files in someone's repository. */
  const preserveMovedSessionMedia = async (
    family: readonly SessionProjection[],
    source: Project,
    destination: string,
  ): Promise<void> => {
    const media = deps.sessionMedia;
    if (!media) return;
    const sourceRoots = new Set([resolve(source.path)]);
    for (const row of family) {
      const directory = row.runtimeBinding?.location.directory ?? row.worktreePath;
      if (directory) sourceRoots.add(resolve(directory));
    }
    const allowed = async (paths: readonly string[]): Promise<readonly string[]> => {
      const inbox = paths.filter((rel) => rel.startsWith("_inbox/"));
      const others = paths.filter((rel) => !rel.startsWith("_inbox/"));
      const ignored = others.length && media.ignored
        ? await media.ignored(destination, others).catch(() => [] as readonly string[])
        : [];
      return [...inbox, ...ignored];
    };
    for (const sourceRoot of sourceRoots) {
      await media.preserve({
        sessionIds: family.map((row) => row.id),
        projectId: source.id,
        sourceRoot,
        destinationRoot: destination,
        ignored: allowed,
      }).catch((error: unknown) => {
        console.warn(`[polyth] moved chat media were not copied from ${sourceRoot}`, error);
      });
    }
  };

  /** Prove nothing still executes in a checkout before it is removed: the exact
   *  persisted binding's authority confirms its release. Undefined when the
   *  session has no execution to release. `shared` skips the sole-user check for
   *  a caller that already proved everyone else on this checkout is leaving too;
   *  `optional` accepts a harness with nothing to say about this binding. */
  const proveCheckoutExecutionReleased = async (input: {
    projection: SessionProjection;
    runtime: AgentRuntime | undefined;
    cwd: string;
    operation: string;
    shared?: boolean;
    optional?: boolean;
  }): Promise<{ cwd: string; harnessId: string | undefined } | undefined> => {
    const { projection: proj, runtime: rt } = input;
    const sessionId = proj.id;
    const persisted = proj.runtimeBinding;
    if (!persisted) {
      if (rt) {
        throw Object.assign(new Error("runtime identity is missing; workspace release cannot be proven"), {
          code: "outcome-unknown",
        });
      }
      return undefined;
    }
    const ownedPaths = [persisted.location.directory, proj.isolation?.worktreePath,
      ...(proj.workspace?.repositories.map((row) => row.isolation?.worktreePath) ?? [])];
    if (!ownedPaths.some((path) => path && resolve(path) === resolve(input.cwd))) {
      throw Object.assign(new Error("checkout release is outside the session workspace"), { code: "invalid-input" });
    }
    const binding: RuntimeSessionBinding = {
      canonicalSessionId: sessionId,
      backendSessionId: persisted.backendSessionId,
      authorityId: persisted.authorityId,
      generation: persisted.generation,
      continuity: persisted.continuity,
      location: persisted.location,
    };
    const operationId = [
      input.operation,
      sessionId,
      binding.authorityId,
      String(binding.generation),
      binding.backendSessionId,
    ].join(":");
    const exclusive = input.shared || ([proj.isolation, ...(proj.workspace?.repositories.map((row) => row.isolation) ?? [])]
      .some((isolation) => isolation?.kind === "git-worktree" && resolve(isolation.worktreePath) === resolve(binding.location.directory))
      && (await workspaceDependents(binding.location.directory, sessionId)).length === 0);
    let outcome = exclusive ? await runtimes.releaseSessionExecution?.(proj, binding, operationId) : undefined;
    if (outcome?.kind === "rejected"
      && (outcome.code === "unsupported" || outcome.code === "not-found")) {
      outcome = undefined;
    }
    if (!outcome && rt?.releaseExecution) {
      outcome = await boundedRuntimeAwait(rt.releaseExecution(binding, operationId), operationId);
    }
    if (!outcome) {
      if (input.optional) return undefined;
      throw Object.assign(new Error("the current harness cannot prove workspace release"), {
        code: "unsupported",
      });
    }
    if (outcome.kind !== "confirmed") throw outcomeError(outcome);
    if (
      outcome.value.authorityId !== binding.authorityId
      || outcome.value.generation !== binding.generation
      || outcome.value.backendSessionId !== binding.backendSessionId
    ) {
      throw Object.assign(new Error("workspace release proof does not match the deleted session"), {
        code: "stale-evidence",
      });
    }
    return { cwd: binding.location.directory, harnessId: proj.resolvedHarnessId ?? rt?.harnessId };
  };

  /** Only for an archived session at rest: its runtime lease was retired with
   *  the archive, and no later turn can start while it stays archived. */
  const releaseArchivedExecution = (sessionId: string, cwd: string, options: { sharer?: boolean } = {}): Promise<void> =>
    withSessionLock(sessionId, async () => {
      const projection = await store.projection(sessionId);
      if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (!isArchivedAtRest(projection)) {
        throw Object.assign(new Error("the session is not at rest in the archive"), { code: "conflict" });
      }
      // `shared` releases a whole authority, which a project checkout's other
      // sessions may be using. Only the isolated checkout being removed qualifies.
      const project = await projects.get(projection.projectId);
      if (project && projectRepositories(project).some((row) => resolve(row.path) === resolve(cwd))) {
        throw Object.assign(new Error("a project checkout is never released as an isolated one"), { code: "invalid-input" });
      }
      const released = await proveCheckoutExecutionReleased({
        projection,
        runtime: undefined,
        cwd,
        operation: "session-archive-workspace-release",
        shared: true,
        ...(options.sharer ? { optional: true } : {}),
      });
      if (!released) return;
      try {
        if (released.harnessId) {
          await deps.onHarnessTargetReleased?.({ sessionId, projectId: projection.projectId, cwd: released.cwd, harnessId: released.harnessId });
        }
        await deps.onSessionReleased?.({ sessionId, projectId: projection.projectId, cwd: released.cwd });
      } catch {
        // Volatile provisioning cleanup cannot undo a proven execution release.
      }
    });

  let serviceDisposed = false;

  const idlePolicy: IdleSessionRuntimePolicy = {
    ...DEFAULT_IDLE_SESSION_RUNTIME_POLICY,
    ...deps.idleSessionRuntimes,
  };
  /** Server-owned waits on work in a session's process tree (holdRuntime). */
  const runtimeHolds = new Map<string, Map<string, number>>();
  const runtimeHeld = (sessionId: string): boolean => {
    const holds = runtimeHolds.get(sessionId);
    if (!holds) return false;
    const now = Date.now();
    for (const [holdId, until] of holds) if (until <= now) holds.delete(holdId);
    if (!holds.size) runtimeHolds.delete(sessionId);
    return Boolean(holds.size);
  };
  /** Why this session's runtime must stay, or undefined when it is safe-idle. */
  const idleRuntimeReleaseBlocker = async (sessionId: string): Promise<string | undefined> => {
    if (turnActive(sessionId) || admitting.has(sessionId)) return "turn";
    if (
      materializationFlights.has(sessionId)
      || reconcileFlights.has(sessionId)
      || ownedEpochRecoveryFlights.has(sessionId)
    ) return "lifecycle";
    const projection = await store.projection(sessionId);
    if (!projection || projection.harnessTransition) return "transition";
    if (projection.status !== "idle" && projection.status !== "archived") return projection.status;
    // Same gate as send admission: an `unknown` outcome that a later confirmed
    // epoch reset or restart recovery superseded must not pin a process forever.
    if (await sendAdmissionBlocking(sessionId)) return "operation";
    // An archived session runs no further turn, so a request awaiting a person
    // or a queued prompt cannot be served by keeping its process alive; restore
    // re-materializes the runtime lazily and the epoch transition expires stale
    // requests.
    if (projection.status === "archived") return undefined;
    if (runtimeHeld(sessionId)) return "wait";
    // Background work reports back only through the process that runs it.
    const background = projection.nativeBackgroundTasks;
    if (background?.tasks?.length && background.orphanedAt === undefined
      && Date.now() - (background.since ?? 0) < idlePolicy.backgroundHoldMs) return "background-task";
    if (openRequestTotal(await logFacts(sessionId)) > 0) return "request";
    const queue = deps.queue ? await deps.queue.queueList(sessionId) : [];
    if (queue.some((item) => !item.heldForReview)) return "queue";
    return undefined;
  };
  /** Whether opening this session to read it has lifecycle work only a
   *  runtime can finish. A quiet idle session has none: starting its native
   *  process (~0.3 GB) just because someone looked at it is waste, and the
   *  next send, or an explicit warm, wires it on demand. */
  const openNeedsRuntime = async (sessionId: string): Promise<boolean> => {
    const projection = await store.projection(sessionId);
    if (!projection) return false;
    if (projection.status !== "idle" || projection.harnessTransition) return true;
    if (needsDelegatedSettlement(projection) || await historyImportPending(projection)) return true;
    const reconciliation = await durable.reconciliation(sessionId);
    if (reconciliation && reconciliation.state !== "ready") return true;
    if (await sendAdmissionBlocking(sessionId)) return true;
    if (openRequestTotal(await logFacts(sessionId)) > 0) return true;
    const queue = deps.queue ? await deps.queue.queueList(sessionId) : [];
    return queue.some((item) => !item.heldForReview);
  };
  /** Release the archived session's isolated checkouts that hold no work, with
   *  everything the Cleanup release removes. Never throws: the archive stands. */
  const releaseEmptyArchivedCheckouts = async (sessionId: string): Promise<void> => {
    if (!deps.releaseArchivedCheckouts) return;
    try {
      const proj = await store.projection(sessionId);
      if (!proj || (!proj.isolation && !proj.workspace?.repositories.some((row) => row.isolation))) return;
      await deps.releaseArchivedCheckouts({ sessionId, releaseExecution: releaseArchivedExecution, onlyEmpty: true });
    } catch (error) {
      console.warn(`[polyth] archived empty checkout release failed for ${sessionId}`, error);
    }
  };
  /** Archive owns no further turns: release its session-lifetime runtime now
   *  instead of leaving an unwired process to the shutdown sweep. */
  const retireArchivedSessionRuntime = async (sessionId: string): Promise<void> => {
    if (!runtimes.retireSession || !runtimes.isSessionScoped) return;
    if (isConversation(await store.projection(sessionId))) return;
    await Promise.allSettled([
      materializationFlights.get(sessionId),
      reconcileFlights.get(sessionId),
      ownedEpochRecoveryFlights.get(sessionId),
    ]);
    if ((await store.projection(sessionId))?.status !== "archived") return;
    if (turnActive(sessionId) || admitting.has(sessionId) || !runtimes.isSessionScoped(sessionId)) return;
    try {
      await runtimes.retireSession(sessionId);
      console.log(`[polyth] released archived session runtime for ${sessionId}`);
    } catch (error) {
      console.warn(`[polyth] archived session runtime release failed for ${sessionId}`, error);
    }
  };
  /** The archive and the stop of a turn that outlived it can both find the chat
   *  at rest; they share one release. */
  const archivedReleases = new Map<string, Promise<void>>();
  const releaseArchivedResources = (sessionId: string): Promise<void> => {
    let flight = archivedReleases.get(sessionId);
    if (!flight) {
      flight = retireArchivedSessionRuntime(sessionId)
        // An archived chat at rest keeps no checkout that holds nothing. The
        // archive is the person's intent: a failure here never undoes it, and
        // the cleanup timer retries what stays.
        .then(() => releaseEmptyArchivedCheckouts(sessionId))
        .finally(() => { archivedReleases.delete(sessionId); });
      archivedReleases.set(sessionId, flight);
    }
    return flight;
  };
  /** What an archived chat whose turn just stopped still holds. Rechecked under
   *  the session lock: a restore may already have started the next turn. */
  const releaseRuntimeAfterArchivedTurn = async (sessionId: string): Promise<void> => {
    const release = await withSessionLock(sessionId, async () => {
      if (serviceDisposed || turnActive(sessionId)) return false;
      if ((await store.projection(sessionId))?.status !== "archived") return false;
      await unwire(sessionId);
      return true;
    });
    if (release) await releaseArchivedResources(sessionId);
  };
  /** Nobody can answer an archived chat (replies and Stop are refused there),
   *  so a turn waiting on a person would hold its runtime for good. Stop it;
   *  its terminal stop releases the runtime. */
  const stopArchivedTurnWaitingOnPerson = async (sessionId: string): Promise<void> => {
    const stuck = async (): Promise<boolean> =>
      !serviceDisposed && !deps.isShuttingDown?.() && turnActive(sessionId)
      && (await store.projection(sessionId))?.status === "archived"
      && blockingRequestTotal(await logFacts(sessionId)) > 0;
    // Checked first without the lock: nearly every call has nothing to stop.
    if (!await stuck()) return;
    await withSessionLock(sessionId, async () => {
      if (!await stuck()) return;
      await abortTurnUnderLock(sessionId, "user", "Stopped because the chat was archived.", "archive");
    });
  };
  /** Idle age below which the session's runtime is never released, and the
   *  age at which it is released regardless of the idle budget. A runtime
   *  that has run no turn since it was wired only had a warm start to offer,
   *  so it uses the shorter `unusedIdleMs` for both. */
  const idleReleaseAges = (sessionId: string): { floorMs: number; expiryMs: number } => (
    sessionRuntimeTurned.has(sessionId)
      ? { floorMs: idlePolicy.minIdleMs, expiryMs: idlePolicy.ttlMs }
      : {
          floorMs: Math.min(idlePolicy.minIdleMs, idlePolicy.unusedIdleMs),
          expiryMs: Math.min(idlePolicy.ttlMs, idlePolicy.unusedIdleMs),
        }
  );
  const releaseIdleSessionRuntime = (sessionId: string, idleMs: number): Promise<boolean> =>
    withSessionLock(sessionId, async () => {
      const runtime = sessionRuntime.get(sessionId);
      if (!runtime || !runtimes.retireSession || !runtimes.isSessionScoped?.(sessionId)) return false;
      const unused = !sessionRuntimeTurned.has(sessionId);
      if (Date.now() - (sessionLastActivity.get(sessionId) ?? Date.now()) < idleReleaseAges(sessionId).floorMs) return false;
      if (await idleRuntimeReleaseBlocker(sessionId)) return false;
      await unwire(sessionId);
      await runtimes.retireSession(sessionId);
      console.log(
        `[polyth] released idle ${runtime.harnessId ?? "session"} runtime for ${sessionId} `
          + `(idle ${Math.round(idleMs / 60_000)} min${unused ? ", no turn since start" : ""})`,
      );
      return true;
    });
  let idleSweep: Promise<void> | undefined;
  const sweepIdleSessionRuntimes = (): Promise<void> => idleSweep ??= (async () => {
    if (!runtimes.retireSession || !runtimes.isSessionScoped) return;
    const now = Date.now();
    const idle: Array<{ sessionId: string; idleMs: number; expired: boolean }> = [];
    for (const sessionId of [...sessionRuntime.keys()]) {
      if (serviceDisposed || deps.isShuttingDown?.() || deps.admission?.fenced()) return;
      if (!runtimes.isSessionScoped(sessionId)) continue;
      const idleMs = now - (sessionLastActivity.get(sessionId) ?? now);
      const ages = idleReleaseAges(sessionId);
      if (idleMs < ages.floorMs) continue;
      if (await idleRuntimeReleaseBlocker(sessionId)) continue;
      idle.push({ sessionId, idleMs, expired: idleMs >= ages.expiryMs });
    }
    // Oldest first: past its expiry age, or beyond the idle budget.
    idle.sort((a, b) => b.idleMs - a.idleMs);
    let excess = idle.length - idlePolicy.maxIdle;
    for (const candidate of idle) {
      if (!candidate.expired && excess <= 0) continue;
      if (serviceDisposed || deps.isShuttingDown?.() || deps.admission?.fenced()) return;
      try {
        if (await releaseIdleSessionRuntime(candidate.sessionId, candidate.idleMs)) excess -= 1;
      } catch (error) {
        console.warn(`[polyth] idle runtime release failed for ${candidate.sessionId}`, error);
      }
    }
  })().finally(() => { idleSweep = undefined; });
  const idleSweepTimer = idlePolicy.sweepMs > 0
    ? setInterval(() => {
        void sweepIdleSessionRuntimes().catch((error) => {
          console.warn("[polyth] idle runtime sweep failed", error);
        });
        void sweepBackgroundTasks().catch((error) => {
          console.warn("[polyth] background task sweep failed", error);
        });
      }, idlePolicy.sweepMs)
    : undefined;
  idleSweepTimer?.unref?.();

  const sessionJobs = createSessionJobs(async (sessionId, signal) => {
    let projection = await store.projection(sessionId);
    if (!projection || signal.aborted) return;
    // Runtime-less by design: there is no native session to wire, reconcile,
    // import into or dispatch a queue for.
    if (isConversation(projection)) return;
    if (needsDelegatedSettlement(projection) && await settleDelegatedChild(sessionId)) return;
    const imported = projection.backendSessionId && (projection.historyImport !== undefined
      || await store.hasEventOfType?.(sessionId, "session/imported"));
    const complete = imported && await store.hasEventOfType?.(sessionId, "session/history-imported");
    try {
      if (complete && projection.historyImport?.state !== "complete") {
        await applyProjection(sessionId, (p) => ({ ...p, historyImport: { ...p.historyImport, state: "complete", count: p.historyImport?.count ?? 0 } }));
      }
      if (imported && !complete) {
        await applyProjection(sessionId, (p) => ({ ...p, historyImport: { ...p.historyImport, state: "in-progress", count: p.historyImport?.count ?? 0 } }));
      }
      if (signal.aborted || sourceExecutionReleased(projection)) return;
      const runtime = await ensureWired(sessionId, projection);
      if (signal.aborted) return;
      // First-wire reconciliation finalizes an adopted (non-child) import
      // itself by appending session/history-imported. The `complete` read
      // above predates that wire, so re-read it: fetching and verifying the
      // native history against the messages the wire just ingested would fail
      // a finished import (or append a second history-imported marker).
      const finalizedByWire = imported && !complete
        && await store.hasEventOfType?.(sessionId, "session/history-imported");
      if (finalizedByWire) {
        await applyProjection(sessionId, (p) => ({ ...p, historyImport: { ...p.historyImport, state: "complete", count: p.historyImport?.count ?? 0 } }));
      }
      if (imported && !complete && !finalizedByWire) {
        if (!store.appendBatch) throw Object.assign(new Error("atomic import unavailable"), { code: "unsupported" });
        const messages = await runtime.history(projection.backendSessionId!);
        if (signal.aborted) return;
        projection = (await store.projection(sessionId))!;
        let offset = projection.historyImport?.count ?? 0;
        // Older versions could persist a prefix before failing without an
        // import checkpoint. Verify that prefix rather than append it twice.
        if (offset === 0 && store.eventsOfTypes) {
          const through = await store.latestSeq(sessionId);
          let cursor = 0;
          const digest = createHash("sha256");
          for (;;) {
            const page = await store.eventsOfTypes(sessionId, ["user/message", "assistant/message"], cursor, through);
            if (!page.length) break;
            for (const event of page) {
              const expected = messages[offset];
              if (!expected || event.type !== `${expected.role}/message` || event.data.text !== expected.text
                || (event.data.reasoning ?? "") !== (expected.reasoning ?? "")) {
                throw Object.assign(new Error("existing import prefix does not match native history"), { code: "history-mismatch" });
              }
              digest.update(JSON.stringify(expected));
              offset++;
              cursor = event.seq;
            }
            if (signal.aborted) return;
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
          if (offset) {
            const next: SessionProjection = { ...projection, historyImport: { state: "in-progress", count: offset, digest: digest.digest("hex") } };
            await store.appendBatch(sessionId, [], { projection: next, expectedSeq: through });
            projection = next;
            publishProjection(next);
          }
        }
        if (offset > messages.length) throw Object.assign(new Error("native import prefix changed"), { code: "history-mismatch" });
        const digest = createHash("sha256");
        for (let i = 0; i < offset; i++) digest.update(JSON.stringify(messages[i]));
        if (offset && digest.copy().digest("hex") !== projection.historyImport?.digest) {
          throw Object.assign(new Error("native import prefix changed"), { code: "history-mismatch" });
        }
        while (offset < messages.length && !signal.aborted) {
          const end = Math.min(messages.length, offset + 100);
          const inputs: CanonicalEventInput[] = [];
          for (let i = offset; i < end; i++) {
            const message = messages[i]!;
            digest.update(JSON.stringify(message));
            inputs.push({ type: message.role === "user" ? "user/message" : "assistant/message", data: {
              partId: `import_${i}`, text: message.text, ...(message.reasoning ? { reasoning: message.reasoning } : {}),
            } });
          }
          const checkpoint = digest.copy().digest("hex");
          await withSessionLock(sessionId, async () => {
            const current = await store.projection(sessionId);
            if (!current || signal.aborted) return;
            if ((current.historyImport?.count ?? 0) !== offset) throw Object.assign(new Error("import changed concurrently"), { code: "conflict" });
            const next: SessionProjection = { ...current, historyImport: { state: "in-progress", count: end, digest: checkpoint } };
            const events = await store.appendBatch!(sessionId, inputs, { projection: next, expectedSeq: await store.latestSeq(sessionId) });
            for (const event of events) broadcast.event(event);
            publishProjection(next);
          });
          offset = end;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        if (signal.aborted) return;
        await appendAndBroadcast(sessionId, "session/history-imported", {}, { ignorable: true });
        await applyProjection(sessionId, (p) => ({ ...p, historyImport: { ...p.historyImport, state: "complete", count: offset } }));
      }
      if (!signal.aborted && deps.queue && !turnActive(sessionId)) await dispatchQueue(sessionId);
    } catch (error) {
      if (!signal.aborted && imported && !complete) {
        await applyProjection(sessionId, (p) => ({ ...p, historyImport: {
          ...p.historyImport, state: "failed", count: p.historyImport?.count ?? 0,
          code: typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "internal",
        } }));
      }
      throw error;
    }
  });

  let recoveryWork: Promise<void> | undefined;
  // The first runtime acquisition is the stage, wherever a create takes it.
  const acquireSpawnRuntime = async (sessionId: string, target: SessionProjection, cwd: string): Promise<AgentRuntime> => {
    const runtime = await spawnTelemetry.time(sessionId, "runtimeAcquireMs", () => runtimeForWithReadinessRetry(target, cwd));
    let info: ReturnType<NonNullable<RuntimePool["acquisitionInfo"]>>;
    try { info = runtimes.acquisitionInfo?.(runtime, target.id); } catch { info = undefined; }
    spawnTelemetry.update(sessionId, {
      ...(info ?? {}),
      ...(runtime.harnessId ? { harnessId: runtime.harnessId } : {}),
    });
    return runtime;
  };

  // ------------------------------------------------------------ session start
  // A start writes the row, queues its first turn and replies; this flight
  // then provisions the runtime and the idle dispatcher delivers the turn.
  // `session/created` carries the durable marker, so a restart resumes a
  // provisioning whose create never ran, and a failure hands back the turn.
  const startFirstTurns = new Map<string, StartMarker>();
  const startFlights = new Map<string, Promise<boolean>>();
  // While a start admits its own first turn, a reconciling row queues it as
  // "session-starting" rather than "session-reconciling".
  const startAdmitting = new Set<string>();

  const readStartMarker = async (sessionId: string): Promise<StartMarker | undefined> => {
    const cached = startFirstTurns.get(sessionId);
    if (cached) return cached;
    const created = (await store.events(sessionId)).find((event) => event.type === "session/created");
    const raw = (created?.data as { start?: unknown } | undefined)?.start;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const { firstTurnQueueId, autoTitle } = raw as { firstTurnQueueId?: unknown; autoTitle?: unknown };
    return {
      ...(typeof firstTurnQueueId === "string" ? { firstTurnQueueId } : {}),
      ...(autoTitle === true ? { autoTitle: true } : {}),
    };
  };

  /** A started chat that cannot run: its first turn leaves the queue for its
   *  author's draft, and `SESSION_START_FAILED_EVENT` says why. `pending` is a
   *  first turn that never reached the queue. */
  const failStart = async (
    sessionId: string,
    error: unknown,
    pending?: { text: string; attachments?: AttachmentRef[]; author?: SessionPerson },
  ): Promise<void> => {
    const code = typeof (error as { code?: unknown })?.code === "string" && (error as { code: string }).code
      ? (error as { code: string }).code
      : "start-failed";
    // An uncertain outcome's message is a stable contract line; its `details`
    // (already redacted and capped by `outcomeError`) say what happened.
    const details = (error as { details?: unknown } | null)?.details;
    const message = typeof details === "string" && details.trim()
      ? details.trim()
      : error instanceof Error && error.message.trim() ? error.message : "The chat could not start";
    const marker = await readStartMarker(sessionId);
    startFirstTurns.delete(sessionId);
    let turn = pending;
    if (marker?.firstTurnQueueId && deps.queue) {
      const item = (await deps.queue.queueList(sessionId)).find((row) => row.id === marker.firstTurnQueueId);
      if (item && await deps.queue.queueRemove(sessionId, item.id)) {
        await appendAndBroadcast(sessionId, "queue/removed", { queueId: item.id }, { ignorable: true });
        turn = {
          text: item.text,
          ...(item.attachments?.length ? { attachments: item.attachments } : {}),
          ...(item.author ? { author: item.author } : {}),
        };
      }
    }
    if (turn?.text.trim()) {
      // Never over newer typing: only an empty draft takes the text back.
      const personId = turn.author?.userId;
      const own = personId ? store.personStates?.([sessionId], personId)[sessionId]?.draft : undefined;
      const legacy = personId && store.personStates ? undefined : (await store.projection(sessionId))?.draft;
      if (!(own ?? legacy)?.trim()) {
        await service.saveDraft?.(sessionId, turn.text, undefined, personId ? { userId: personId } : undefined)
          .catch((cause: unknown) => console.warn(`[polyth] start draft restore failed for ${sessionId}`, cause));
      }
    }
    const current = await store.projection(sessionId);
    if (current?.status === "reconciling") await updateProjection(sessionId, { status: "failed" });
    const data: SessionStartFailedData = {
      code, message,
      ...(turn?.text ? { text: turn.text } : {}),
      ...(turn?.attachments?.length ? { attachments: turn.attachments } : {}),
      ...(turn?.author ? { author: turn.author } : {}),
    };
    await appendAndBroadcast(sessionId, SESSION_START_FAILED_EVENT, data as unknown as JsonObject, { ignorable: true });
    deps.notify?.startFailed?.(sessionId);
  };

  /** A chat whose native create ended uncertain: the runtime threw or timed
   *  out, or Polyth restarted while it ran. It has no native session and that
   *  create is never re-run, so the chat takes no turn until a send starts it
   *  again with a fresh create (`resumeStartProvisioning`). This holds for a
   *  chat created without a start too (an automation's or API's direct
   *  create); requiring a start left those to answer "backend session creation
   *  outcome is unknown" on every open (2026-11-27). `reported` is whether
   *  `SESSION_START_FAILED_EVENT` already says so. */
  const uncertainStart = async (
    projection: SessionProjection,
  ): Promise<{ operation: DurableOperation; reported: boolean } | undefined> => {
    if (projection.status !== "unknown" || projection.backendSessionId || projection.runtimeBinding) return undefined;
    if (startFlights.has(projection.id)) return undefined;
    const operation = (await durable.operations(projection.id)).filter((op) => op.mutationKind === "session-create").at(-1);
    if (operation?.state !== "unknown") return undefined;
    // Never-bound chats have a short log; this is not a hot path.
    const events = await store.events(projection.id);
    return { operation, reported: events.some((event) => event.type === SESSION_START_FAILED_EVENT) };
  };

  /** A chat whose latest native create was refused (the harness could not run
   *  it): nothing is uncertain, and nothing runs until a send provisions it
   *  with a fresh create. */
  const refusedStart = async (projection: SessionProjection): Promise<boolean> => {
    if (projection.backendSessionId || projection.runtimeBinding || startFlights.has(projection.id)) return false;
    const operation = (await durable.operations(projection.id)).filter((op) => op.mutationKind === "session-create").at(-1);
    return operation?.state === "rejected";
  };

  /** A retried start's create confirmed: the earlier creates whose outcome
   *  stayed `unknown` are fenced. Their outcome is still unknown and they are
   *  never re-sent; the chat is bound to `confirmed`'s native session, so they
   *  no longer gate its turns, rewinds or runtime release. */
  const settleSupersededCreates = async (sessionId: string, confirmed: DurableOperation): Promise<void> => {
    const superseded = (await durable.operations(sessionId)).filter((operation) =>
      operation.mutationKind === "session-create"
      && operation.state === "unknown"
      && operation.ordinal < confirmed.ordinal);
    for (const operation of superseded) {
      await broadcastTail(sessionId, () => durable.settleOperation(operation.operationId, {
        kind: "fenced",
        code: "superseded-by-create",
        message: "outcome unknown — the chat was started again with a new native session; the request was not re-sent",
      }));
    }
  };

  /** Run a start's provisioning once per chat; its failure is a start failure. */
  const launchStartFlight = (sessionId: string, plan: () => Promise<CreatedSessionRow | undefined>): Promise<boolean> => {
    const existing = startFlights.get(sessionId);
    if (existing) return existing;
    let settle!: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolveReady) => { settle = resolveReady; });
    startFlights.set(sessionId, ready);
    void (async () => {
      let row: CreatedSessionRow | undefined;
      try {
        row = await plan();
        // Nothing to provision: no flight exists by the time callers hear so.
        if (!row && startFlights.get(sessionId) === ready) startFlights.delete(sessionId);
        settle(Boolean(row));
        if (row) await provisionCreatedSession(row);
      } catch (error) {
        settle(Boolean(row));
        if (row) await failStart(sessionId, error);
        else console.warn(`[polyth] start provisioning for ${sessionId} could not resume`, error);
      }
    })().catch((error: unknown) => console.error(`[polyth] start failure for ${sessionId} was not recorded`, error))
      .finally(() => { if (startFlights.get(sessionId) === ready) startFlights.delete(sessionId); });
    return ready;
  };

  /** Provision a chat that has no native session: a started chat after a
   *  restart (its create still `prepared`), or any chat on a later send after
   *  its start failed (`retry`). The retry prepares a fresh create; it never
   *  re-runs the failed one. After a `rejected` create nothing is uncertain.
   *  After an `unknown` one the person's send is the decision to start again:
   *  the uncertain create stays `unknown` (only its exact receipt or a later
   *  confirmed create settles it, see `settleSupersededCreates`), and at worst
   *  it left an empty native session that no turn ever reached. An
   *  `executing` create is never raced. Resolves true once the row is
   *  `reconciling` with a flight running. */
  const resumeStartProvisioning = (sessionId: string, options: { retry: boolean }): Promise<boolean> =>
    launchStartFlight(sessionId, async () => {
      const projection = await store.projection(sessionId);
      if (!projection || projection.backendSessionId || projection.runtimeBinding
        || projection.status === "archived" || isConversation(projection)) return undefined;
      // Indexed operation rows first; the marker read is the rare part.
      const latest = (await durable.operations(sessionId)).filter((op) => op.mutationKind === "session-create").at(-1);
      if (!latest || (latest.state !== "prepared"
        && !(options.retry && (latest.state === "rejected" || latest.state === "unknown")))) return undefined;
      const marker = await readStartMarker(sessionId);
      // A chat created without a start (an automation's, an API's) had its
      // create run by its caller; only a person's or agent's send retries it.
      if (!marker && !options.retry) return undefined;
      // An imported or forked chat creates its native session from its own
      // history on first use; a fresh empty create would lose that history.
      if (options.retry && (await store.events(sessionId)).some((event) =>
        event.type === "session/snapshot-imported" || event.type === "session/forked")) return undefined;
      let operation = latest.state === "prepared" ? latest : undefined;
      if (!operation) {
        operation = (await broadcastTail(sessionId, () => durable.prepareOperation({
          sessionId, mutationKind: "session-create",
          intentEvent: { type: "session/native-create-requested", data: {}, ignorable: true },
        }))).operation;
      }
      if (!operation) return undefined;
      const project = await projects.get(projection.projectId);
      if (!project) return undefined;
      const cwd = await executionCwd(projection, project);
      if (marker?.firstTurnQueueId) startFirstTurns.set(sessionId, marker);
      await updateProjection(sessionId, { status: "reconciling" });
      spawnTelemetry.begin(sessionId);
      const input: CreateSessionInput = {
        projectId: projection.projectId,
        title: projection.title,
        ...(projection.harness ? { harness: projection.harness } : {}),
        ...(projection.model ? { model: projection.model } : {}),
        ...(projection.agent ? { agent: projection.agent } : {}),
        ...(projection.worktreePath ? { worktreePath: projection.worktreePath } : {}),
        ...(projection.workspace ? { workspace: projection.workspace } : {}),
        ...(projection.isolation ? { isolation: projection.isolation } : {}),
        ...(projection.parentId ? { parentId: projection.parentId } : {}),
        ...(projection.purpose ? { purpose: projection.purpose } : {}),
      };
      return {
        sessionId, input, cwd, operation, started: true,
        projection: (await store.projection(sessionId)) ?? projection,
        checkLaunchModel: Boolean(projection.agent && !projection.model),
      };
    });

  /** The synchronous part of a create: validation, then the canonical row
   *  (status `reconciling`) with its prepared session-create operation. */
  /** `actor` is the person creating the chat through an authenticated Space
   *  context. It is recorded on the row before any runtime exists so per-person
   *  harness selection (a Relay's member accounts) can act for them even while
   *  the first turn is still queued. */
  // A process kept ready belongs to the session id it was started for. Only
  // an ordinary new chat on a pinned harness may take that id: nothing that
  // names a parent, a native session or another checkout, and no id of its
  // own unless that id only stands for a client's create key (`idAlias`) and
  // no chat exists under it. The pool checks everything else, and the chat's
  // first runtime acquisition checks again from the row written under the id.
  const standbySessionId = async (input: CreateSessionInput, actor: SessionPerson | undefined): Promise<string | undefined> => {
    if (!runtimes.claimStandby || (input.id && !input.idAlias) || input.parentId || input.delegated || input.backendSessionId
      || input.worktreePath || input.worktreeId || input.workspace || input.isolation || input.repositoryIds
      || input.harness?.mode !== "pinned") return undefined;
    let reserved: string | undefined;
    try {
      // A resend of a create that already made its chat takes nothing.
      if (input.id && await store.projection(input.id.trim())) return undefined;
      reserved = await runtimes.claimStandby({
        projectId: input.projectId,
        harnessId: input.harness.harnessId,
        ...(actor?.userId ? { actorUserId: actor.userId } : {}),
      });
      // The key means the reserved id from now on, durably, before any row.
      if (reserved) await input.idAlias?.(reserved);
      return reserved;
    } catch {
      if (reserved) await runtimes.abandonStandby?.(reserved).catch(() => undefined);
      return undefined;
    }
  };
  const createSessionRow = async (request: CreateSessionInput, start?: SessionRowStart, actor?: SessionPerson): Promise<CreatedSessionRow> => {
    const reserved = await standbySessionId(request, actor);
    const { idAlias: _idAlias, ...input } = request;
    if (!reserved) return createSessionRowUnder(input, start, actor);
    try {
      return await createSessionRowUnder({ ...input, id: reserved }, start, actor);
    } catch (error) {
      // No row was written under the id: the process it names has no chat.
      if (!(await store.projection(reserved).catch(() => undefined))) await runtimes.abandonStandby?.(reserved).catch(() => undefined);
      throw error;
    }
  };
  const createSessionRowUnder = async (input: CreateSessionInput, start?: SessionRowStart, actor?: SessionPerson): Promise<CreatedSessionRow> => {
    if (input.purpose !== undefined && (typeof input.purpose !== "string" || !SESSION_PURPOSE_ID.test(input.purpose))) {
      throw Object.assign(new Error("purpose must be a short lowercase id"), { code: "invalid-input" });
    }
    const origin = input.origin === undefined ? undefined : normalizeSessionOrigin(input.origin);
    if (origin === null) {
      throw Object.assign(new Error("origin needs a package id, a known wake and a label"), { code: "invalid-input" });
    }
    const project = await projects.get(input.projectId);
    if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
    if (input.folderId !== undefined) {
      // Same rule as organize: the folder must belong to this project. Absent
      // and cross-project ids answer identically so neither leaks existence.
      if (!deps.org) throw Object.assign(new Error("folders unavailable"), { code: "unsupported" });
      const folderId = input.folderId;
      const folders = await deps.org.folderList(project.id);
      if (!folders.some((folder) => folder.id === folderId)) {
        throw Object.assign(new Error("folder not found in this project"), { code: "invalid-input" });
      }
    }
    const projectProfileId = project.defaults?.agentProfileId ?? undefined;
    const projectProfile = projectProfileId ? await deps.profiles?.profileGet(projectProfileId) : undefined;
    // Stored profiles from before harness qualification retain a NULL
    // harness. Their original catalog was OpenCode-owned, so preserve that
    // compatibility without rewriting the row until the user edits it.
    const projectProfileHarnessId = projectProfile ? projectProfile.harnessId ?? "opencode" : undefined;
    const requestedHarness = input.harness;
    // A supplied selection is user intent, including an explicit Auto. The
    // project profile is only a default when the caller omitted harness.
    const harness = requestedHarness
      ?? (projectProfileHarnessId
        ? { mode: "pinned" as const, harnessId: projectProfileHarnessId }
        : project.defaults?.harness ?? { mode: "auto" as const });
    const compatibleProjectProfile = projectProfile && (harness.mode === "auto"
      || projectProfileHarnessId === harness.harnessId)
      ? projectProfile
      : undefined;
    // A caller that names no model/agent (agent-facing handoffs such as the
    // git conflict resolver) inherits the project's configured defaults.
    // Without this the runtime falls back to its own native default and a
    // session can silently run on a model the user never chose. Mirror the
    // composer rule: a stored model is only a default while the project
    // remembers model selection, and only when the caller did not pin a
    // harness — defaults are harness-qualified, an explicit override is not.
    const remembersModel = project.defaults?.rememberModelSelection ?? project.defaults?.model != null;
    const defaultModel = remembersModel && !requestedHarness
      ? project.defaults?.model ?? undefined
      : undefined;
    input = {
      ...input,
      harness,
      ...(!input.model && defaultModel ? { model: defaultModel } : {}),
      ...(!input.agent && !requestedHarness && project.defaults?.agent ? { agent: project.defaults.agent } : {}),
    };
    const sessionId = input.id?.trim() || randomUUID();
    if (input.id) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) {
        throw Object.assign(new Error("session id is invalid"), { code: "invalid-input" });
      }
      if (await store.projection(sessionId)) {
        throw Object.assign(new Error("session already exists"), { code: "conflict" });
      }
    }
    let parent: SessionProjection | undefined;
    let ancestorIds: Set<string> | undefined;
    if (input.parentId) {
      ancestorIds = await sessionAncestors(input.parentId);
      parent = await store.projection(input.parentId);
      if (parent && parent.projectId === input.projectId) {
        if (input.worktreePath === undefined && parent.worktreePath) {
          input = {
            ...input,
            worktreePath: parent.worktreePath,
          };
        }
        if (input.workspace === undefined && parent.workspace) {
          input = {
            ...input,
            workspace: cloneWorkspaceForChild(parent.workspace),
          };
        }
      }
    }
    let worktree: { path: string; branch: string | null } | undefined;
    if (input.worktreePath && deps.worktrees) {
      const requested = resolve(input.worktreePath);
      const executionId = input.workspace?.executionRepositoryId;
      const checkoutRoot = executionId === undefined ? project.path
        : projectRepositories(project).find((row) => row.id === executionId)?.path;
      if (!checkoutRoot) throw Object.assign(new Error("workspace execution repository is not registered"), { code: "not-found" });
      worktree = (await deps.worktrees.list(checkoutRoot))
        .find((candidate) => resolve(candidate.path) === requested);
      if (!worktree) {
        throw Object.assign(new Error("worktree does not belong to this project"), { code: "invalid-input" });
      }
      if (isManagedIsolationBranch(worktree.branch) && !input.isolation) {
        const owner = await isolationOwnerAt(worktree.path, sessionId);
        const isDescendant = Boolean(owner && ancestorIds?.has(owner.id));
        if (!isDescendant) {
          throw Object.assign(new Error("Managed isolation workspaces belong to their canonical session"), { code: "conflict" });
        }
      }
      input = { ...input, worktreePath: worktree.path };
    }
    const sessionWorkspace = createSessionWorkspace(project, {
      repositoryIds: input.repositoryIds,
      workspace: input.workspace,
      worktreePath: input.worktreePath,
      isolated: Boolean(input.isolation || input.worktreePath),
    });
    if (input.workspace) await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, sessionWorkspace);
    const requestedCwd = workspaceExecutionPath(project, {
      id: sessionId,
      projectId: project.id,
      workspace: sessionWorkspace,
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
    });
    for (const row of sessionWorkspace.repositories) {
      const owner = await isolationOwnerAt(row.path, sessionId);
      if (owner && !ancestorIds?.has(owner.id)) {
        throw Object.assign(new Error("an active isolation reserves this workspace"), { code: "invalid-input" });
      }
    }
    if (worktree?.branch?.startsWith("polyth/isolate/")) {
      const owner = await isolationOwnerAt(worktree.path, sessionId);
      const isDescendant = Boolean(owner && ancestorIds?.has(owner.id));
      if (!isDescendant) {
        const isolation = input.isolation;
        if (!isolation
          || isolation.kind !== "git-worktree"
          || resolve(isolation.worktreePath) !== resolve(worktree.path)
          || isolation.worktreeBranch !== worktree.branch) {
          throw Object.assign(new Error("managed isolation worktrees cannot host ordinary sessions"), {
            code: "invalid-input",
          });
        }
      }
    }
    const cwd = requestedCwd;
    if (start) {
      // Validated before anything is written, like the checks above.
      if ((start.autoAccept === "on" || start.autoAccept === "all") && deps.guardedSpace?.(project.spaceId)) {
        throw Object.assign(new Error(GUARDED_SPACE_AUTO_APPROVE_MESSAGE), { code: "forbidden" });
      }
      if (typeof start.agentProfileId === "string" && !(await deps.profiles?.profileGet(start.agentProfileId))) {
        throw Object.assign(new Error("agent profile not found"), { code: "not-found" });
      }
    }
    spawnTelemetry.begin(sessionId);
    const now = Date.now();
    let rt: AgentRuntime | undefined;
    // A start replies before any runtime exists: its provisioning flight makes
    // this check instead (`checkLaunchModel`).
    if (input.agent && !input.model && !start) {
      const acquire = () => acquireSpawnRuntime(sessionId, { id: sessionId, projectId: project.id, title: input.title ?? "New session", status: "idle", createdAt: now, updatedAt: now, harness: input.harness }, cwd);
      rt = await (input.delegated && input.parentId ? whileCreatingWorker(sessionId, acquire) : acquire());
      await requireLaunchModelForAutoAgent(rt, input.agent, input.model);
    }
    // A subagent/fork child starts under the nearest parent's policy,
    // else its project's approval default — the indicator must be honest
    // from the first projection broadcast.
    const inheritedAutoAccept: AutoAcceptLevel = await chainAutoAcceptLevel(input.parentId, project.spaceId, project.id);
    const startAutoAccept = start?.autoAccept && start.autoAccept !== "inherit" ? start.autoAccept : undefined;
    const startProfile = start && start.agentProfileId !== undefined
      ? (start.agentProfileId === null ? {} : { agentProfileId: start.agentProfileId })
      : undefined;
    const projection: SessionProjection = {
      id: sessionId, projectId: project.id,
      workspace: sessionWorkspace,
      harness: input.harness ?? { mode: "auto" },
      // Tenancy is inherited from the owning project — the one place a
      // session's Space is decided. No caller can pass it in.
      ...(project.spaceId ? { spaceId: project.spaceId } : {}),
      ...(input.parentId ? { parentId: input.parentId, ...(input.delegated === true ? { delegated: true as const } : {}) } : {}),
      // Delegated work acts for whoever ran the parent's turn when it was
      // spawned, not for whoever writes to the parent later.
      ...(parent?.actor ? { actor: { ...parent.actor, via: "delegation" as const } }
        : actor ? { actor } : {}),
      ...(input.purpose ? { purpose: input.purpose } : {}),
      ...(input.folderId ? { folderId: input.folderId } : {}),
      ...(origin ? { origin } : {}),
      ...(input.openedBy && !input.parentId ? { openedBy: input.openedBy } : {}),
      ...(startAutoAccept
        ? { autoAcceptSetting: startAutoAccept, ...autoAcceptFlags(startAutoAccept === "on" ? "routine" : startAutoAccept) }
        : inheritedAutoAccept !== "off" ? autoAcceptFlags(inheritedAutoAccept) : {}),
      title: input.title || "New session",
      titleSource: input.title && !isPlaceholderTitle(input.title, sessionId) ? "manual" : "placeholder",
      ...(input.worktreePath ? {
        worktreePath: input.worktreePath,
        worktreeId: input.worktreePath,
        worktreeState: "ready" as const,
        ...(worktree?.branch ? { branch: worktree.branch } : parent?.branch ? { branch: parent.branch } : {}),
      } : {}),
      ...(input.isolation ? { isolation: input.isolation } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.agent ? { agent: input.agent } : {}),
      ...(startProfile ?? (compatibleProjectProfile ? { agentProfileId: compatibleProjectProfile.id } : {})),
      createdAt: now, updatedAt: now,
      status: "reconciling",
    };
    const prepared = await broadcastTail(sessionId, () => durable.prepareSessionCreate({
      projection,
      createdEvent: {
        type: "session/created",
        data: {
          title: projection.title, projectId: project.id,
          harness: harness as unknown as JsonObject,
          ...(input.purpose ? { purpose: input.purpose } : {}),
          ...(origin ? { origin: origin as unknown as JsonObject } : {}),
          ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
          workspace: sessionWorkspace as unknown as JsonObject,
          ...(input.isolation ? { isolation: input.isolation as unknown as JsonObject } : {}),
          ...(input.model ? { model: input.model as unknown as JsonObject } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          // Durable proof that the server owns this chat's start: restart
          // resumes its provisioning and a failure hands back its first turn.
          ...(start ? { start: start.marker as unknown as JsonObject } : {}),
        },
        ignorable: true,
      },
    }));
    publishProjection(projection);
    return {
      sessionId, input, cwd, projection, operation: prepared.operation,
      ...(rt ? { rt } : {}),
      ...(start ? { started: true, checkLaunchModel: Boolean(input.agent && !input.model) } : {}),
    };
  };

  /** The rest of a create: runtime, native create, binding and reconcile.
   *  `create` awaits it; a start runs it as a background flight. */
  const provisionCreatedSession = async (plan: CreatedSessionRow): Promise<void> => {
    const { sessionId, input, cwd, projection } = plan;
    let rt = plan.rt;
    const prepared = { operation: plan.operation };
    // A started chat keeps its first turn's words; failed-startup cleanup
    // never takes it. Every other create keeps its existing cleanup.
    const discard = plan.started ? async (): Promise<void> => {} : async (): Promise<void> => { await discardEmptyDelegatedChild(sessionId, "failed"); };
    // The browser may need to clean up this exact canonical row after a
    // confirmed creation failure. Keep the identifier on the error only;
    // it is never forwarded to the runtime or persisted as model data.
    const attachSessionId = (error: unknown): Error => {
      const target = error instanceof Error ? error : new Error(String(error));
      return Object.assign(target, { sessionId });
    };
    try {
      rt ??= await acquireSpawnRuntime(sessionId, projection, cwd);
      if (plan.checkLaunchModel) await requireLaunchModelForAutoAgent(rt, input.agent, input.model);
    } catch (error) {
      // Preserve what actually refused the runtime: a diagnostic that always
      // reads "runtime-unavailable" hides the fence/readiness cause an
      // operator needs. Only the thrown error is masked at the HTTP boundary.
      const settleCode = typeof (error as { code?: unknown })?.code === "string" && (error as { code: string }).code
        ? (error as { code: string }).code
        : "runtime-unavailable";
      const settleMessage = error instanceof Error && error.message.trim()
        ? error.message
        : "runtime could not be started before session creation";
      await broadcastTail(sessionId, () => durable.settleOperation(prepared.operation.operationId, {
        kind: "rejected",
        code: settleCode,
        message: settleMessage,
      }));
      await updateProjection(sessionId, { status: "failed" });
      await discard();
      // The ledger settled this create as rejected; say so instead of "outcome unknown".
      const failure = attachSessionId(error);
      if (!readErrorDiagnostics(failure).mutationOutcome) Object.assign(failure, { mutationOutcome: "rejected" });
      throw failure;
    }
    try {
      // A runtime acquired before the row existed could not record privacy.
      if (rt.harnessId || rt.privateSession) {
        await updateProjection(sessionId, {
          ...(rt.harnessId ? { resolvedHarnessId: rt.harnessId } : {}),
          ...(rt.privateSession ? { privateSession: true as const } : {}),
        });
      }
    } catch (error) {
      await discard();
      throw error;
    }
    let outcome: MutationOutcome<{ backendSessionId: string }>;
    try {
      outcome = await runPreparedOperation<{ backendSessionId: string }, string>(
        prepared.operation,
        (operationId) => {
          const request = { ...input, sessionId, cwd, titleSource: projection.titleSource };
          return spawnTelemetry.time<MutationOutcome<{ backendSessionId: string }> | string>(sessionId, "nativeSessionCreateMs", () => rt.createSessionOperation
            ? rt.createSessionOperation(request, operationId)
            : rt.ensureSession(request));
        },
        (backendSessionId) => ({ backendSessionId }),
        undefined,
        // A new chat's native create starts the native process when the
        // runtime is cold. A timeout here is an unknown create that is never
        // run again, so the chat could never start.
        RUNTIME_STARTUP_AWAIT_MS,
      );
    } catch (error) {
      await updateProjection(sessionId, { status: "failed" });
      await discard();
      throw attachSessionId(error);
    }
    if (outcome.kind !== "confirmed") {
      await updateProjection(sessionId, {
        status: outcome.kind === "unknown" ? "unknown" : "failed",
      });
      await discard();
      throw attachSessionId(outcomeError(outcome));
    }
    try {
      await settleSupersededCreates(sessionId, prepared.operation);
      const binding = await newRuntimeBinding(
        rt,
        outcome.value.backendSessionId,
        cwd,
        "empty",
      );
      // Creation can overlap a first send after the durable row is
      // broadcast. Patch the latest projection so its queued route intent
      // (and any other concurrently persisted metadata) is not replaced by
      // the stale pre-runtime snapshot captured above.
      const completed = await applyProjection(sessionId, (current) => ({
        ...current,
        ...(rt.privateSession ? { privateSession: true as const } : {}),
        ...(rt.harnessId ? {
          resolvedHarnessId: rt.harnessId,
          runtimeLeg: { id: randomUUID(), harnessId: rt.harnessId, nativeSessionId: outcome.value.backendSessionId, startedAt: Date.now(), canonicalThroughSeq: 0, bootstrap: "empty" as const },
        } : {}),
        backendSessionId: outcome.value.backendSessionId,
        runtimeBinding: binding,
        status: "reconciling",
        updatedAt: Date.now(),
      }));
      if (!completed) throw Object.assign(new Error("session not found"), { code: "not-found" });
      wire(sessionId, rt);
      if (typeof (rt as ReliabilityRuntime).reconcile === "function") {
        await reconcileSession(
          sessionId,
          completed,
          rt,
          "session-created",
          prepared.operation.operationId,
        );
      } else if (typeof (rt as ReliabilityRuntime).endpoint !== "function") {
        // Provider-neutral test/compatibility runtimes predate endpoint
        // evidence. A confirmed create remains their admission boundary;
        // managed OpenCode runtimes always expose endpoint + reconcile and
        // cannot take this compatibility path.
        await updateProjection(sessionId, { status: "idle" });
        // A send that overlapped creation was queued as "session-reconciling";
        // reaching idle must deliver it, as reconciliation's idle does.
        void dispatchQueue(sessionId);
      } else {
        await updateProjection(sessionId, { status: "unknown" });
      }
    } catch (error) {
      await discard();
      throw error;
    }
  };

  /** A Relay chat runs on the member its provider wants now. Idle, no pending
   *  transition, a member already resolved: ask the registry; a different
   *  member becomes an ordinary after-turn switch annotated with `relay`.
   *  Throws the registry's `runtime-unavailable` when every member is out.
   *  Never called with a turn active. Returns the (possibly switched)
   *  projection, or undefined when nothing moved. */
  const relayHandOver = async (
    sessionId: string,
    cause: HarnessRelayCause,
    refillsAt?: number,
    refuse?: { harnessId: string; until?: number },
  ): Promise<SessionProjection | undefined> => {
    const projection = await store.projection(sessionId);
    const selection = projection?.harness;
    if (!projection || !selection || selection.mode !== "pinned" || !projection.resolvedHarnessId
      || projection.harnessTransition || !runtimes.resolve || !service.switchHarness) return undefined;
    const policy = deps.harnesses?.relay?.(selection.harnessId);
    if (!policy) return undefined;
    if (refuse) policy.refused(refuse.harnessId, refuse.until);
    const project = await projects.get(projection.projectId);
    if (!project) return undefined;
    const cwd = await executionCwd(projection, project);
    const target = await runtimes.resolve(projection, cwd, selection);
    if (target === projection.resolvedHarnessId) return undefined;
    // Still registered? `displayName` answers for every registered harness;
    // `staticFeatures` is optional per provider and would misreport. Without
    // the lookup, assume the member is still there.
    const displayName = deps.harnesses?.displayName;
    const memberUsable = !displayName || displayName(projection.resolvedHarnessId) !== undefined;
    return service.switchHarness!(sessionId, selection, "after-turn", undefined, {
      relayId: selection.harnessId,
      cause: cause === "limit" && !memberUsable ? "unavailable" : cause,
      ...(refillsAt !== undefined ? { refillsAt } : {}),
    });
  };

  const listTurn = createEventLoopQueue();
  const service: RuntimeEpochSessionService = {
    async summaries(input) {
      if (!store.summaries) throw Object.assign(new Error("session summaries unavailable"), { code: "unsupported" });
      const page = await store.summaries(input);
      const hydrated = await effectiveListSettings(page.sessions);
      const counts = await deps.org?.attentionFor(hydrated.map((row) => row.id));
      return { ...page, sessions: hydrated.map((row) => ({ ...row, ...(counts?.[row.id] ? { attention: { ...counts[row.id]! } } : {}) })) };
    },
    async said(query: SaidQuery): Promise<SaidPage> {
      if (!store.said) throw Object.assign(new Error("session said unavailable"), { code: "unsupported" });
      const spaceId = (query as SaidQuery & { spaceId?: unknown }).spaceId;
      if (typeof spaceId !== "string" || !spaceId) throw Object.assign(new Error("spaceId is required"), { code: "invalid-input" });
      return store.said({ ...query, spaceId });
    },
    async searchSaid(query: SaidSearchQuery): Promise<SaidSearchPage> {
      if (!store.searchSaid) throw Object.assign(new Error("session said search unavailable"), { code: "unsupported" });
      const spaceId = (query as SaidSearchQuery & { spaceId?: unknown }).spaceId;
      if (typeof spaceId !== "string" || !spaceId) throw Object.assign(new Error("spaceId is required"), { code: "invalid-input" });
      return store.searchSaid({ ...query, spaceId });
    },
    async saidDays(query: SaidDaysQuery): Promise<SaidDay[]> {
      if (!store.saidDays) throw Object.assign(new Error("session said days unavailable"), { code: "unsupported" });
      const spaceId = (query as SaidDaysQuery & { spaceId?: unknown }).spaceId;
      if (typeof spaceId !== "string" || !spaceId) throw Object.assign(new Error("spaceId is required"), { code: "invalid-input" });
      return store.saidDays({ ...query, spaceId });
    },
    async activate(sessionId, options) {
      const projection = await store.projection(sessionId);
      // Opening a conversation is a pure read: it has no runtime to warm.
      if (isConversation(projection)) return;
      // An archived chat runs no further turn: reading it needs no runtime,
      // and restore re-materializes one lazily. Wiring it anyway met a runtime
      // authority gone since the archive, and the epoch transition that
      // archived status never takes answered `epoch-pending` to a plain open.
      if (projection?.status === "archived") return;
      // A chat that is starting is already getting its runtime; opening it
      // (the client does, as soon as the start replies) has nothing to warm,
      // nor does the start's own first send before its flight exists.
      if (startFlights.has(sessionId) || startAdmitting.has(sessionId)) return;
      // A chat that never got a native session has nothing to warm,
      // and the chat already says why. A refused or uncertain create
      // provisions afresh on its next send, never here. Wiring either only
      // answered "backend session creation outcome is unknown" (2026-11-27).
      if (projection && (await refusedStart(projection) || await uncertainStart(projection))) return;
      if (options?.intent === "open" && !await openNeedsRuntime(sessionId)) return;
      try {
        await sessionJobs.enqueue(sessionId);
        // A session still wired when its runtime identity broke stays
        // epoch-pending without an error here; dormant ones are not recovered
        // eagerly, so opening it is what starts the replacement.
        if (
          recoverableOwnedEpochs.has(sessionId)
          && (await store.projection(sessionId))?.status === "epoch-pending"
        ) {
          await recoverOwnedEpochIfPending(sessionId);
        }
      } catch (error) {
        // A session that was dormant across a restart finds its owned runtime
        // authority gone: wiring marks the epoch pending, then reports
        // `epoch-pending`. Opening such a session is recover-on-use, not a
        // conflict, so start (or join) that recovery and finish the lifecycle
        // pass on the replacement. Without a recoverable owned epoch (borrowed
        // endpoint, runtime that cannot reset) or when recovery fails, the
        // durable pending state is still the honest answer.
        if ((error as { code?: unknown } | null)?.code !== "epoch-pending") throw error;
        if (!ownedEpochRecoveryFlights.has(sessionId) && !recoverableOwnedEpochs.has(sessionId)) throw error;
        await recoverOwnedEpochIfPending(sessionId);
        if ((await store.projection(sessionId))?.status === "epoch-pending") throw error;
        await sessionJobs.enqueue(sessionId);
      }
    },
    recoverPendingWork() {
      return recoveryWork ??= (async () => {
        // Startup-owned and sequential: a list/history request never runs this.
        let since = performance.now();
        for (const projection of await store.projections()) {
          // The server answers people by now, and there are thousands of chats,
          // each a few reads from a disk that may be cold.
          if (performance.now() - since > 20) {
            await new Promise<void>((resume) => setImmediate(resume));
            since = performance.now();
          }
          if (serviceDisposed || deps.isShuttingDown?.()) break;
          if (isConversation(projection)) continue;
          const queued = deps.queue ? await deps.queue.queueList(projection.id) : [];
          // A started chat whose create never ran resumes it; its idle
          // dispatch then delivers the queued first turn.
          if (!projection.backendSessionId && (projection.status === "unknown" || projection.status === "reconciling")
            && await resumeStartProvisioning(projection.id, { retry: false })) continue;
          // A create that was running when Polyth stopped is not re-run. Its
          // first turn would wait in the queue forever: hand it back instead.
          const uncertain = await uncertainStart(projection);
          if (uncertain && !uncertain.reported) {
            const interrupted = uncertain.operation.code === "process-restarted";
            await failStart(projection.id, Object.assign(
              new Error(interrupted
                ? "Polyth restarted while this chat was starting."
                : uncertain.operation.message ?? "The chat could not start"),
              { code: uncertain.operation.code ?? "outcome-unknown" },
            )).catch((cause: unknown) => console.error(`[polyth] start failure for ${projection.id} was not recorded`, cause));
            continue;
          }
          // A turn Polyth's restart cut off waits for nobody: wiring finds its
          // owned runtime gone, and the owned-epoch recovery that queues closes
          // the turn and continues it on a fresh runtime (or, when the runtime
          // outlived the restart, reattaches and reconciles it). Without this
          // it sat until the tool watchdog closed it as a plain stop.
          const cutTurn = await turnCutByRestart(projection);
          if (!cutTurn && !needsDelegatedSettlement(projection) && !queued.length && !await historyImportPending(projection)) continue;
          try { await sessionJobs.enqueue(projection.id); }
          catch (error) {
            // Durable queue/import state is retained for explicit recovery;
            // say why this boot could not do it. `epoch-pending` is the
            // ordinary way to a restart-cut turn's recovery, which follows.
            const code = (error as { code?: unknown } | null)?.code;
            if (code !== "epoch-pending") console.warn(`[polyth] boot recovery of ${projection.id} deferred: ${typeof code === "string" ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`);
          }
          // One recovery at a time at boot: each may start a native process.
          if (cutTurn && recoverableOwnedEpochs.has(projection.id)) {
            await recoverOwnedEpochIfWorkPending(projection.id);
          } else if (cutTurn) {
            // Not an owned epoch the boot can replace: the cut turn waits for
            // the next use of the session (a send, an open) or the watchdog.
            const now = await store.projection(projection.id);
            console.warn(`[polyth] restart-cut turn of ${projection.id} not recovered at boot: status ${now?.status ?? "missing"}, runtime ${now?.runtimeControl ?? "unknown"}`);
          }
        }
      })().finally(() => { recoveryWork = undefined; });
    },
    async flushPendingStreams() {
      const ids = new Set([...legacyStreamPending.keys(), ...observationStreamPending.keys()]);
      await Promise.all([...ids].map(async (sessionId) => {
        try {
          // Timers are cleared by the take helpers, so none can double-flush.
          const legacy = takeLegacyStreamBatch(sessionId);
          const observations = takeObservationStreamBatch(sessionId);
          if (legacy.length === 0 && observations.length === 0) return;
          await withSessionLock(sessionId, async () => {
            if (legacy.length > 0) {
              const turnAdmitted = await runtimeTurnAdmitted(sessionId);
              const admitted = admitRuntimeBatch(sessionId, legacy, turnAdmitted)
                .filter(isLegacyStreamEvent);
              await persistLegacyStreamBatch(sessionId, admitted);
            }
            await ingestStreamingRuntimeObservationBatch(sessionId, observations);
          });
        } catch (err) {
          console.error(`[polyth] stream flush failed for ${sessionId}`, err);
        }
      }));
    },
    // Callers must await flushPendingStreams() first: dispose() drops buffered deltas.
    dispose() {
      serviceDisposed = true;
      for (const pending of pendingAgentToolPermissions.values()) takeBackHold(pending.outgoing?.hold);
      stopApprovalDefaults?.();
      stopApprovalDefaults = undefined;
      if (idleSweepTimer) clearInterval(idleSweepTimer);
      for (const timer of backgroundTaskChecks.values()) clearTimeout(timer);
      backgroundTaskChecks.clear();
      for (const timer of rewindPreparations) clearTimeout(timer);
      rewindPreparations.clear();
      sessionJobs.dispose();
      spawnTelemetry.clear();
      for (const timer of toolWatchdogs.values()) clearTimeout(timer);
      toolWatchdogs.clear();
      pausedToolWatchdogs.clear();
      deferredToolTimeoutContinues.clear();
      for (const sessionId of [...reconcileRetries.keys()]) clearReconcileRetry(sessionId);
      for (const timer of quietTurnChecks.values()) clearTimeout(timer);
      quietTurnChecks.clear();
      for (const timer of unansweredTimers.values()) clearTimeout(timer);
      unansweredTimers.clear();
      for (const timer of titleFallbackTimers.values()) clearTimeout(timer);
      titleFallbackTimers.clear();
      for (const timer of draftTitleTimers.values()) clearTimeout(timer);
      draftTitleTimers.clear();
      for (const timer of titleRefreshTimers.values()) clearTimeout(timer);
      titleRefreshTimers.clear();
      titleRefreshInFlight.clear();
      autoTitleRequested.clear();
      autoTitlePrompt.clear();
      for (const pending of legacyStreamPending.values()) {
        if (pending.timer) clearTimeout(pending.timer);
      }
      legacyStreamPending.clear();
      for (const pending of observationStreamPending.values()) {
        if (pending.timer) clearTimeout(pending.timer);
      }
      observationStreamPending.clear();
    },
    async resolveAgentToolSession(input) {
      return (await activeAgentToolSession(input))?.id;
    },
    async clientMutationStatus(sessionId, operationId): Promise<ClientMutationStatusDto> {
      const projection = await store.projection(sessionId);
      if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const operation = await durable.operation(operationId);
      if (operation) {
        // Do not disclose whether a token belongs to another session.
        if (operation.sessionId !== sessionId) return { state: "absent" };
        return {
          state: operation.state,
          mutationKind: operation.mutationKind,
          updatedAt: operation.updatedAt,
          ...(operation.code ? { code: operation.code } : {}),
          ...(operation.message ? { message: operation.message } : {}),
        };
      }
      const queued = deps.queue
        ? (await deps.queue.queueList(sessionId)).find((item) => item.id === operationId)
        : undefined;
      if (queued) return { state: "queued", mutationKind: "queue-admission", updatedAt: queued.createdAt };
      // A queue row is removed when dispatch completes, but its canonical
      // admission/user event remains the durable proof that a lost response
      // must not cause the client to submit the same text again.
      const admitted = (await store.events(sessionId)).find((event) =>
        (event.type === "queue/enqueued" || event.type === "user/message")
        && (event.data as { queueId?: unknown }).queueId === operationId);
      return admitted
        ? { state: "confirmed", mutationKind: "queue-admission", updatedAt: admitted.time }
        : { state: "absent" };
    },
    awaitsRewording: (sessionId, toolName) => askedAgain.get(sessionId)?.tool === toolName,
    async requestAgentToolPermission(input) {
      if (input.signal?.aborted) return "deny";
      const projection = await activeAgentToolSession(input);
      if (!projection) return "permission-required";
      const strict = input.outgoing ? await withinMatter((id) => store.projection(id), projection.id) : false;
      const outgoing: OutgoingCall | undefined = input.outgoing
        && (strict || await holdsOutgoing((id) => store.projection(id), projection.id, deps.holdsOutgoing))
        ? {
            undo: input.outgoing.undo,
            tool: input.toolName,
            shown: shownInput(input.input ?? {}, redactShown),
            ...(input.about ? { read: input.about } : {}),
            ...(input.edit ? { edit: input.edit } : {}),
            revision: 1,
            versions: [],
            current: 0,
          }
        : undefined;
      const wished = outgoing && askedAgain.get(projection.id);
      const revises = wished && wished.tool === input.toolName ? wished : undefined;
      if (outgoing) {
        if (revises) {
          askedAgain.delete(projection.id);
          outgoing.versions = revises.versions;
        }
        addVersion(outgoing, { by: "agent", at: holdClock.now(), ...(revises ? { words: revises.words } : {}) });
      }
      const called = outgoing?.edit?.input();
      const metadata = input.metadata
        ? input.toolId === VAULT_RUN_TOOL_ID
          ? vaultRunMetadata(projection, input.metadata)
          : input.metadata
        : undefined;
      const request: PermissionDecisionInput = {
        permission: "package-tool",
        patterns: [input.toolId],
        tool: input.toolName,
        ...(metadata ? { metadata } : {}),
        // In a matter, and where a person has just asked for another wording,
        // it is always theirs to answer.
        ...(strict || revises ? { outgoing: true } : {}),
      };
      let scopeOutcome: ScopeCheckOutcome | undefined;
      const automatic = await automaticPermissionResolution(projection.id, request, { onOutcome: (outcome) => { scopeOutcome = outcome; } });
      if (automatic) return automatic.reply === "reject" ? "deny" : "allow";

      const requestId = `pkg_${randomUUID()}`;
      return new Promise<"allow" | "deny" | OutgoingAnswer>((resolveDecision) => {
        const finish = (decision: "allow" | "deny") => {
          outgoing?.hold?.disarm?.();
          input.signal?.removeEventListener("abort", abort);
          const sent = outgoing?.edit?.input();
          const changed = called && sent ? changedFields(called, sent) : [];
          resolveDecision(decision === "allow" && changed.length ? { verdict: "allow", input: sent!, changed }
            : decision === "deny" && outgoing?.revise ? { verdict: "deny", words: outgoing.revise }
              : decision);
        };
        const abort = () => {
          if (!pendingAgentToolPermissions.delete(requestId)) return;
          finish("deny");
          void withSessionLock(projection.id, async () => {
            const facts = await logFacts(projection.id);
            if (!facts.openPermissions.has(requestId)) return;
            await appendAndBroadcast(projection.id, "permission/expired", { requestId }, { ignorable: true });
            await settleAfterLastRequest(projection.id);
            await closeParentRequestMirror(projection.id, requestId, "permission", { reply: "reject" });
          }).catch(() => undefined);
        };
        pendingAgentToolPermissions.set(requestId, {
          sessionId: projection.id,
          resolve: finish,
          close: abort,
          ...(outgoing ? { outgoing } : {}),
          ...(input.change ? { make: input.change.make } : {}),
        });
        input.signal?.addEventListener("abort", abort, { once: true });
        if (input.signal?.aborted) abort();
        void withSessionLock(projection.id, async () => {
          if (input.signal?.aborted || (outgoing && !pendingAgentToolPermissions.has(requestId))) return;
          // Policy can change while this request waits behind another session
          // transition. Re-evaluate before publishing a human-needed prompt.
          const resolution = await automaticPermissionResolution(projection.id, request, scopeOutcome ? { outcome: scopeOutcome } : {});
          if (resolution) {
            pendingAgentToolPermissions.delete(requestId);
            finish(resolution.reply === "reject" ? "deny" : "allow");
            return;
          }
          const event = await appendAndBroadcast(projection.id, "permission/requested", {
            requestId,
            permission: "package-tool",
            patterns: [input.toolId],
            tool: input.toolName,
            preview: (input.change ? settingsChangePreview(input.change.card) : withScopeCheckReason(buildPermissionPreview({
              ...request,
              always: vaultRunKeysLine(request),
              workspaceRoots: await permissionWorkspaceRoots(await store.projection(projection.id)),
            }), scopeOutcome)) as unknown as JsonObject,
            // A Vault run card is answered once. It reaches a person only
            // when its keys' levels left it, so `manual` keeps clients from
            // hiding it as if their auto-accept flags would answer it. The
            // keys travel with it, so a later policy change can re-judge it.
            // A global-instructions change is answered once by a person too.
            ...(outgoing
              ? { allowedScopes: ["once"], manual: true, outgoing: { undo: outgoing.undo }, ...(revises ? { revises: revises.requestId } : {}) }
              : vaultRunPermission(request)
              ? { allowedScopes: ["once"], manual: true, ...(metadata ? { metadata } : {}) }
              : personApprovedToolOf(request.patterns)
                ? { allowedScopes: ["once"], manual: true, ...(input.change ? { change: input.change.card as unknown as JsonObject } : {}) }
                : { allowedScopes: [...PERMISSION_ALLOWED_SCOPES] }),
          }, { ignorable: true, producerPlugin: input.owner });
          await syncToolWatchdogsForRequests(projection.id);
          const current = await store.projection(projection.id);
          if (current?.status !== "unknown") {
            await updateProjection(projection.id, { status: "waiting" });
          }
          deps.notify?.attention(projection.id, "permission", requestId);
          // Policy re-checked above under the session lock: no automatic answer.
          deps.notify?.permissionWaiting?.(projection.id, requestId);
          if (projection.parentId && !personApprovedToolOf([input.toolId])) {
            await appendAndBroadcast(projection.parentId, "permission/requested", {
              ...event.data,
              sourceSessionId: projection.id,
            }, { ignorable: true });
            await updateProjection(projection.parentId, { status: "waiting" });
          }
        }).catch(() => {
          if (!pendingAgentToolPermissions.delete(requestId)) return;
          finish("deny");
        });
      });
    },
    async requestAgentToolSecret(sessionId, request, tool, signal) {
      if (!deps.secureSafe) {
        throw Object.assign(new Error("Credential Vault unavailable"), { code: "unsupported" });
      }
      const handle = request.handle.trim();
      const label = request.label.trim();
      const purpose = request.purpose?.trim();
      if (!handle || !label) {
        throw Object.assign(new Error("handle and label are required"), { code: "invalid-input" });
      }
      const requestId = `vault_${randomUUID()}`;
      const dismissed: SecretResolvedData = { requestId, action: "dismissed", handle };
      if (signal?.aborted) return dismissed;
      if (!await store.projection(sessionId)) {
        throw Object.assign(new Error("session not found"), { code: "not-found" });
      }
      return new Promise<SecretResolvedData>((resolveResult, rejectResult) => {
        const abort = () => {
          if (!pendingAgentToolSecrets.delete(requestId)) return;
          resolveResult(dismissed);
          void withSessionLock(sessionId, async () => {
            const facts = await logFacts(sessionId);
            if (!facts.openSecrets.has(requestId)) return;
            await appendAndBroadcast(sessionId, "secret/expired", { requestId }, { ignorable: true });
            await settleAfterLastRequest(sessionId);
          }).catch(() => undefined);
        };
        pendingAgentToolSecrets.set(requestId, {
          sessionId,
          resolve: (result) => {
            signal?.removeEventListener("abort", abort);
            resolveResult(result);
          },
        });
        signal?.addEventListener("abort", abort, { once: true });
        void withSessionLock(sessionId, async () => {
          if (signal?.aborted) return;
          const data: SecretRequestData = {
            requestId,
            handle,
            label,
            ...(purpose ? { purpose } : {}),
            ...(request.kind ? { kind: request.kind } : {}),
            existing: deps.secureSafe?.hasHandle(handle) ?? false,
            origin: "agent-tool",
            tool: tool.name,
          };
          await appendAndBroadcast(sessionId, "secret/requested", data as unknown as JsonObject, {
            ignorable: true,
            producerPlugin: tool.owner,
          });
          // Waiting on a person is not tool execution time.
          await syncToolWatchdogsForRequests(sessionId);
          const current = await store.projection(sessionId);
          if (current?.status !== "unknown") await updateProjection(sessionId, { status: "waiting" });
          deps.notify?.attention(sessionId, "question");
        }).catch((error: unknown) => {
          if (!pendingAgentToolSecrets.delete(requestId)) return;
          signal?.removeEventListener("abort", abort);
          rejectResult(error);
        });
      });
    },
    async switchHarness(sessionId, selection, timing = "after-turn", launch, relay) {
      return withSessionLock(sessionId, async () => {
        let projection = await store.projection(sessionId);
        if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
        assertHasAgent(projection);
        assertIsolationExecutable(projection);
        if (deps.isShuttingDown?.() && !projection.harnessTransition) {
          throw Object.assign(new Error("harness switching is fenced for shutdown"), {
            code: "shutting_down",
          });
        }
        if (!runtimes.resolve) throw Object.assign(new Error("harness selection unavailable"), { code: "unsupported" });
        if (selection.mode !== "auto" && (selection.mode !== "pinned" || !/^[a-z][a-z0-9-]*$/.test(selection.harnessId))) throw Object.assign(new Error("invalid harness selection"), { code: "invalid-input" });
        if (projection.harnessTransition) {
          const pending = projection.harnessTransition;
          const changedTarget = JSON.stringify(pending.selection) !== JSON.stringify(selection);
          const changedLaunch = launch !== undefined && JSON.stringify(pending.launch) !== JSON.stringify(launch);
          if (changedTarget || changedLaunch) {
            const project = await projects.get(projection.projectId);
            if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
            const cwd = await executionCwd(projection, project);
            const targetHarnessId = await runtimes.resolve(projection, cwd, selection);
            if (pending.phase === "requested") {
              if (targetHarnessId === projection.resolvedHarnessId) {
                await commitHarnessIntent(sessionId, { harness: selection, harnessTransition: undefined }, "harness/switch-cancelled", {
                  transitionId: pending.id,
                  targetHarnessId,
                  reason: "retargeted-to-current-harness",
                  selection: { ...selection },
                });
                return (await store.projection(sessionId))!;
              } else {
                // A retarget belongs to a different target harness: the previous
                // launch intent cannot be inherited. Use the new one, or none.
                const retargeted: HarnessTransition = { ...pending, selection, targetHarnessId, timing, launch, relay };
                await commitHarnessIntent(sessionId, { harnessTransition: retargeted }, "harness/switch-retargeted", {
                  transitionId: pending.id,
                  targetHarnessId,
                  timing,
                  selection: { ...selection },
                  ...(launch ? { launch: launch as JsonObject } : {}),
                  ...(relay ? { relay: relay as unknown as JsonObject } : {}),
                });
              }
            } else {
              // Previous authority remains released. A fresh transition id
              // gives the target (retry with new launch or alternate target)
              // its own non-replayable create operation while retaining the exact release proof.
              const retargeted: HarnessTransition = {
                id: randomUUID(),
                selection,
                targetHarnessId,
                timing,
                launch,
                phase: "released",
                released: pending.released,
                relay,
              };
              await commitHarnessIntent(sessionId, { harnessTransition: retargeted }, "harness/switch-retargeted", {
                previousTransitionId: pending.id,
                transitionId: retargeted.id,
                targetHarnessId,
                selection: { ...selection },
                previousAuthorityReleased: true,
                ...(retargeted.launch ? { launch: retargeted.launch as JsonObject } : {}),
                ...(relay ? { relay: relay as unknown as JsonObject } : {}),
              });
            }
          } else if (timing === "stop-now" && pending.phase === "requested" && pending.timing !== timing) {
            const updated: HarnessTransition = { ...pending, timing, launch: launch ?? pending.launch };
            await commitHarnessIntent(sessionId, { harnessTransition: updated }, "harness/switch-updated", { transitionId: pending.id, timing });
          }
          return finishHarnessSwitchUnderLock(sessionId, pending.phase !== "requested");
        }
        // Session creation publishes its route before provider construction.
        // Re-submitting that same route with the first prompt is idempotent;
        // admission below will queue behind the still-prepared create.
        if (
          !projection.runtimeBinding
          && !projection.backendSessionId
          && sameHarnessSelection(projection.harness ?? { mode: "auto" }, selection)
          && launchAlreadySelected(projection, launch)
        ) {
          return projection;
        }
        const project = await projects.get(projection.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const cwd = await executionCwd(projection, project);
        const targetHarnessId = await runtimes.resolve(projection, cwd, selection);
        if (targetHarnessId === projection.resolvedHarnessId) {
          await commitHarnessIntent(sessionId, { harness: selection }, "harness/selection-changed", { selection: { ...selection }, resolvedHarnessId: targetHarnessId });
          return (await store.projection(sessionId))!;
        }
        // A Relay hand-over for a rate limit keeps the pending resume: the same
        // turn retries on the new member as soon as the switch completes.
        if (relay?.cause !== "rate-limited") await clearResume(sessionId, "user");
        await commitHarnessIntent(sessionId, {
          harnessTransition: { id: randomUUID(), selection, targetHarnessId, timing, launch, phase: "requested", ...(relay ? { relay } : {}) },
        }, "harness/switch-requested", { targetHarnessId, timing, selection: { ...selection }, ...(launch ? { launch: launch as JsonObject } : {}), ...(relay ? { relay: relay as unknown as JsonObject } : {}) });
        return finishHarnessSwitchUnderLock(sessionId);
      });
    },

    async restartRuntime(sessionId) {
      await assertAgentSession(sessionId);
      return withSessionLock(sessionId, () => restartRuntimeUnderLock(sessionId, "user"));
    },

    holdRuntime(sessionId, holdId, untilMs) {
      if (!sessionId || !holdId || !Number.isFinite(untilMs)) return;
      const until = Math.min(untilMs, Date.now() + idlePolicy.backgroundHoldMs);
      if (until <= Date.now()) return;
      const holds = runtimeHolds.get(sessionId) ?? new Map<string, number>();
      holds.set(holdId, until);
      runtimeHolds.set(sessionId, holds);
    },

    releaseRuntimeHold(sessionId, holdId) {
      const holds = runtimeHolds.get(sessionId);
      holds?.delete(holdId);
      if (holds && !holds.size) runtimeHolds.delete(sessionId);
    },

    async recordWait(sessionId, change) {
      await onWaitTail(sessionId, () => recordWaitNow(sessionId, change));
    },

    async cancelWait(sessionId, waitId, options) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      // It fired or was cancelled meanwhile: nothing is left to cancel.
      if (!proj.waits?.some((wait) => wait.id === waitId)) return;
      const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
      // Whoever armed it lets go first, so the chat never stops showing a wait
      // that may still wake it. One nobody holds any more cannot.
      if (spaceId) await deps.releaseWait?.({ spaceId, sessionId, id: waitId });
      const userId = typeof options?.userId === "string" && options.userId && !options.userId.startsWith("system:")
        ? options.userId
        : undefined;
      await onWaitTail(sessionId, () => recordWaitNow(
        sessionId,
        { op: "ended", id: waitId, outcome: "cancelled" },
        { by: "person", ...(userId ? { byUserId: userId } : {}) },
      ));
      // Only now: the turn this may start is the one that is told of it.
      deps.notify?.waitCancelled?.(sessionId);
    },

    releaseRuntimeIfIdle(sessionId) {
      return withSessionLock(sessionId, async () => {
        if (isConversation(await store.projection(sessionId))) return { released: false };
        if (!runtimes.retireSession || !runtimes.isSessionScoped?.(sessionId)) return { released: false };
        const blocker = await idleRuntimeReleaseBlocker(sessionId);
        if (blocker) return { released: false, blocker };
        await unwire(sessionId);
        await runtimes.retireSession(sessionId);
        return { released: true };
      });
    },

    async runtimeReleasable(sessionId) {
      if (isConversation(await store.projection(sessionId))) return false;
      if (!runtimes.retireSession || !runtimes.isSessionScoped?.(sessionId)) return false;
      return !(await idleRuntimeReleaseBlocker(sessionId));
    },

    async cancelHarnessSwitch(sessionId) {
      return withSessionLock(sessionId, async () => {
        const projection = await store.projection(sessionId);
        if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const transition = projection.harnessTransition;
        if (!transition) return projection;
        if (transition.phase !== "requested") {
          throw Object.assign(new Error("The previous harness has already stopped; choose a target to continue"), { code: "already-released" });
        }
        await commitHarnessIntent(sessionId, { harnessTransition: undefined }, "harness/switch-cancelled", {
          transitionId: transition.id,
          targetHarnessId: transition.targetHarnessId,
        });
        return (await store.projection(sessionId))!;
      });
    },

    async transitionRuntimeEpoch(sessionId, runtime, options) {
      return withSessionLock(sessionId, () =>
        transitionRuntimeEpochUnderLock(sessionId, runtime, options));
    },

    async confirmBorrowedRuntimeEpoch(sessionId) {
      return withSessionLock(sessionId, () =>
        confirmBorrowedRuntimeEpochUnderLock(sessionId));
    },

    async reconcileForRuntimeRestart(sessionId, runtime, expected) {
      const endpointOf = async (): Promise<RuntimeEndpoint | undefined> =>
        await (runtime as ReliabilityRuntime).endpoint?.().catch(() => undefined);
      const matchesExpected = (endpoint: RuntimeEndpoint | undefined): boolean =>
        endpoint?.authorityId === expected.authorityId
        && endpoint.generation === expected.generation;

      if (!matchesExpected(await endpointOf())) {
        return {
          safe: false,
          reason: `session ${sessionId} endpoint generation changed before safe-idle reconciliation`,
        };
      }
      const projection = await store.projection(sessionId);
      if (!projection) {
        return { safe: false, reason: `session ${sessionId} projection is unavailable` };
      }
      const binding = projection.runtimeBinding;
      if (
        !binding
        || binding.authorityId !== expected.authorityId
        || binding.generation !== expected.generation
      ) {
        // Not bound to this runtime generation. Reconciling against it would
        // record a false binding mismatch (epoch-pending, then a native reset)
        // or, without a binding, a false `unknown`. Only unsettled local
        // admission state can still make the restart unsafe.
        if (turnActive(sessionId)) {
          return { safe: false, reason: `session ${sessionId} has an active or admitting turn` };
        }
        // A projection with no persisted backend id and no attached runtime
        // owns no execution Polyth can reach: it never materialized, or its
        // execution was already released. Its durable operations are
        // historical evidence, not in-flight work on this runtime, so they
        // must not defer every config restart for the project — the user's
        // "keep failed startup sessions" choice retains those rows forever.
        // A session with an attached runtime (create/reconcile in flight) or a
        // persisted backend id keeps the operation gate below.
        if (!projection.backendSessionId && !sessionRuntime.get(sessionId)) {
          return { safe: true };
        }
        const operation = await blockingOperation(sessionId);
        return operation
          ? { safe: false, reason: `session ${sessionId} has ${operation.state} operation ${operation.operationId}` }
          : { safe: true };
      }

      await reconcileUnderLock(
        sessionId,
        projection,
        runtime,
        "config-restart-safe-idle",
      );

      if (!matchesExpected(await endpointOf())) {
        return {
          safe: false,
          reason: `session ${sessionId} endpoint generation changed during safe-idle reconciliation`,
        };
      }
      const current = await store.projection(sessionId);
      if (turnActive(sessionId) || current?.status !== "idle") {
        return {
          safe: false,
          reason: `session ${sessionId} is ${current?.status ?? "unknown"} after authoritative reconciliation`,
        };
      }
      const operation = await blockingOperation(sessionId);
      if (operation) {
        return {
          safe: false,
          reason: `session ${sessionId} has ${operation.state} operation ${operation.operationId}`,
        };
      }
      return { safe: true };
    },
    async canEvictRuntime(runtime, inspectionRuntime, expected, liveStreamSessionIds) {
      if (liveStreamSessionIds.length > 0) {
        return {
          safe: false,
          reason: `runtime has a live stream for ${liveStreamSessionIds[0]}`,
        };
      }
      const sessionIds = [...sessionRuntime]
        .filter(([, wired]) => wired === runtime)
        .map(([sessionId]) => sessionId);
      const activity = async (sessionId: string): Promise<string | undefined> => {
        if (turnActive(sessionId)) return `session ${sessionId} has an active or admitting turn`;
        const operation = await blockingOperation(sessionId);
        if (operation) {
          return `session ${sessionId} has ${operation.state} operation ${operation.operationId}`;
        }
        if (openRequestTotal(await logFacts(sessionId)) > 0) {
          return `session ${sessionId} has an open runtime request`;
        }
        const queue = deps.queue ? await deps.queue.queueList(sessionId) : [];
        if (queue.some((item) => !item.heldForReview)) {
          return `session ${sessionId} has a queued message waiting`;
        }
        return undefined;
      };
      const dormantActivity = async (): Promise<string | undefined> => {
        // A metadata lookup can reconnect an exact owned authority before
        // any canonical session is wired after boot. No in-memory binding
        // does not prove that its persisted execution is idle.
        for (const projection of await store.projections()) {
          const binding = projection.runtimeBinding;
          if (!binding || binding.authorityId !== expected.authorityId
            || binding.generation !== expected.generation
            || sessionIds.includes(projection.id)) continue;
          if (projection.status === "working" || projection.status === "unknown" || projection.status === "reconciling") {
            return `unwired session ${projection.id} requires execution reconciliation`;
          }
          const reason = await activity(projection.id);
          if (reason) return reason;
        }
        return undefined;
      };

      for (const sessionId of sessionIds) {
        const reason = await activity(sessionId);
        if (reason) return { safe: false, reason };
      }
      const dormantBefore = await dormantActivity();
      if (dormantBefore) return { safe: false, reason: dormantBefore };
      for (const sessionId of sessionIds) {
        const safety = await service.reconcileForRuntimeRestart(
          sessionId,
          inspectionRuntime,
          expected,
        );
        if (!safety.safe) return safety;
      }
      // Runtime callbacks may append requests or settle operations while the
      // authoritative reads run. Re-check durable and in-memory gates before
      // the pool atomically enters its eviction fence.
      for (const sessionId of sessionIds) {
        const reason = await activity(sessionId);
        if (reason) return { safe: false, reason };
      }
      const dormantAfter = await dormantActivity();
      if (dormantAfter) return { safe: false, reason: dormantAfter };
      return { safe: true };
    },
    reserveSessionId: (input: CreateSessionInput, admission?: TurnAdmission) =>
      standbySessionId(input, normalizeSessionPerson(admission?.author)),
    async releaseReservedSessionId(sessionId: string): Promise<void> {
      // Only an id no row was written under: a chat's runtime is its own.
      if (!(await store.projection(sessionId).catch(() => undefined))) await runtimes.abandonStandby?.(sessionId).catch(() => undefined);
    },

    async create(input: CreateSessionInput, admission?: TurnAdmission): Promise<SessionRef> {
      // The creator is the server's admission fact, never request input. It is
      // durable before the runtime is acquired, so a Relay can pick this
      // person's member account rather than an anonymous system identity.
      const row = await createSessionRow(input, undefined, normalizeSessionPerson(admission?.author));
      await provisionCreatedSession(row);
      return { id: row.sessionId };
    },

    async start(request: StartSessionInput, admission?: TurnAdmission): Promise<StartSessionResult> {
      const invalid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });
      const { start, clientOperationId, idAlias, ...input } = request;
      validateStartRequest(start);
      if (clientOperationId !== undefined && (typeof clientOperationId !== "string" || !clientOperationId.trim())) {
        throw invalid("clientOperationId must be a non-empty string");
      }
      // The author is the server's admission fact, as for `send`. The key
      // arrives account-scoped; it is never scoped again here.
      const author = normalizeSessionPerson(admission?.author);
      const firstTurn = start.firstTurn;
      const turnKey = firstTurn ? clientOperationId ?? randomUUID() : undefined;
      // An ordinary new chat may take the id of a process kept ready for it.
      const reserved = await standbySessionId({ ...input, ...(idAlias ? { idAlias } : {}) }, author);
      const sessionId = reserved ?? (input.id?.trim() || randomUUID());
      const steps: Array<{ step: SessionStartStep; payload: JsonObject }> = [];
      for (const [id, payload] of Object.entries(start.extensions ?? {})) {
        const step = deps.startSteps?.get(id);
        if (!step) throw invalid(`unknown start extension: ${id}`);
        steps.push({ step, payload });
      }
      const stepContext = {
        projectId: input.projectId,
        ...(firstTurn?.text ? { firstTurnText: firstTurn.text } : {}),
        ...(author ? { author } : {}),
      };
      for (const { step, payload } of steps) await step.validate?.(payload, stepContext);
      if (firstTurn?.attachments?.length) {
        sanitizeAttachments(firstTurn.attachments, {
          projectId: input.projectId,
          sessionId,
        });
      }
      // A resend under the same id reuses the row: no second row, no second
      // native create, and the first turn dedupes by its key.
      const existing = input.id && !reserved ? await store.projection(sessionId) : undefined;
      if (existing && existing.projectId !== input.projectId) {
        throw Object.assign(new Error("session already exists"), { code: "conflict" });
      }
      const marker: StartMarker = {
        ...(turnKey ? { firstTurnQueueId: turnKey } : {}),
        ...(firstTurn?.autoTitle === true ? { autoTitle: true as const } : {}),
      };
      // The first turn is authored by the authenticated person even though it
      // is only queued here: record that actor on the row so the provisioning
      // flight (which acquires the runtime before the queue is drained) resolves
      // per-person harness settings such as a Relay for the right person.
      const row = existing ? undefined : await createSessionRow({ ...input, id: sessionId }, {
        ...(start.autoAccept !== undefined ? { autoAccept: start.autoAccept } : {}),
        ...(start.agentProfileId !== undefined ? { agentProfileId: start.agentProfileId } : {}),
        marker,
      }, author);
      if (row && turnKey) startFirstTurns.set(sessionId, marker);
      const pending = firstTurn ? {
        text: firstTurn.text,
        ...(firstTurn.attachments?.length ? { attachments: firstTurn.attachments } : {}),
        ...(author ? { author } : {}),
      } : undefined;
      // Before the provisioning flight exists, a new row's create is still
      // `prepared`: settle it so a restart cannot resume a start that failed.
      const failNewRow = async (error: unknown): Promise<void> => {
        if (!row) return;
        const code = typeof (error as { code?: unknown })?.code === "string" ? (error as { code: string }).code : "start-failed";
        const message = error instanceof Error && error.message.trim() ? error.message : "The chat could not start";
        await broadcastTail(sessionId, () => durable.settleOperation(row.operation.operationId, { kind: "rejected", code, message }))
          .catch(() => undefined);
        await failStart(sessionId, error, pending).catch((cause: unknown) => {
          console.error(`[polyth] start failure for ${sessionId} was not recorded`, cause);
        });
      };
      try {
        for (const { step, payload } of steps) {
          const session = await store.projection(sessionId);
          if (!session) throw Object.assign(new Error("session not found"), { code: "not-found" });
          await step.run(payload, { ...stepContext, session });
        }
      } catch (error) {
        await failNewRow(error);
        throw error;
      }
      // The message the chat starts from is on record before its first turn,
      // once: a resend under the same id finds it there.
      const seed = normalizeSessionSeed(start.seed);
      if (seed && firstTurn) {
        try {
          const recorded = !row && (await store.events(sessionId)).some((event) => event.type === SESSION_SEED_EVENT);
          if (!recorded) {
            const data: SessionSeedData = { ...seed, ...(author ? { carriedBy: author } : {}) };
            await appendAndBroadcast(sessionId, SESSION_SEED_EVENT, data as unknown as JsonObject, { ignorable: true });
          }
        } catch (error) {
          await failNewRow(error);
          throw error;
        }
      }
      let result: StartSessionResult = { id: sessionId };
      if (firstTurn && turnKey) {
        startAdmitting.add(sessionId);
        try {
          const sent = await service.send(sessionId, {
            ...(seed
              ? { text: sessionSeedPrompt(seed, firstTurn.text), displayText: firstTurn.text }
              : { text: firstTurn.text }),
            ...(firstTurn.attachments?.length ? { attachments: firstTurn.attachments } : {}),
            ...(firstTurn.command ? { command: firstTurn.command } : {}),
            ...(firstTurn.autoTitle === true ? { autoTitle: true } : {}),
            clientOperationId: turnKey,
          }, { ...(author ? { author } : {}), ...(admission?.bySessionId ? { bySessionId: admission.bySessionId } : {}) });
          result = sent.turnId ? { id: sessionId, turnId: sent.turnId } : { id: sessionId, queueId: sent.queueId ?? turnKey };
        } catch (error) {
          await failNewRow(error);
          throw error;
        } finally {
          startAdmitting.delete(sessionId);
        }
      }
      // Provisioning starts only once the first turn is durable, so its idle
      // dispatch always finds it. A resend resumes only a never-run create.
      if (row) void launchStartFlight(sessionId, async () => row);
      else void resumeStartProvisioning(sessionId, { retry: false });
      spawnTelemetry.mark(sessionId, "startReplyMs");
      return result;
    },

    async updateWorkspace(sessionId, selection) {
      let pendingRebind: { workspace: SessionWorkspace; expectedRevision: number; worktreePath: string; branch?: string | null } | undefined;
      let isolatedSelection: SessionWorkspaceSelection | undefined;
      const result = await withSessionLock(sessionId, async () => {
        const current = await store.projection(sessionId);
        if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const project = await projects.get(current.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const currentContext = resolveWorkspaceContext(project, current);
        const currentAnchor = current.workspace?.executionRepositoryId;
        const anchorMissing = currentAnchor !== undefined
          && currentContext.repositories.find((repository) => repository.repositoryId === currentAnchor)?.state === "missing";
        const requestedIds = selection.repositoryIds === undefined ? undefined : new Set(selection.repositoryIds);
        const removesMissingAnchor = anchorMissing && requestedIds !== undefined && !requestedIds.has(currentAnchor);
        const workspace = workspaceSelection(project, current, selection, { allowMissingExecutionAnchor: removesMissingAnchor });
        if (current.isolation || current.workspace?.repositories.some((row) => row.isolation)) {
          await assertWorkspaceMutationSafe(current);
          if (!deps.updateIsolatedWorkspace) throw Object.assign(new Error("isolated workspace membership updates unavailable"), { code: "unsupported" });
          isolatedSelection = { ...selection, expectedRevision: current.workspace?.revision ?? 0 };
          return current;
        }
        await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, workspace);
        {
          await assertWorkspaceMutationSafe(current);
          const target = workspace.repositories.find((row) => row.repositoryId === workspace.executionRepositoryId);
          if (!target) throw Object.assign(new Error("workspace execution repository is not a member"), { code: "invalid-input" });
          pendingRebind = {
            workspace,
            expectedRevision: current.workspace?.revision ?? 0,
            worktreePath: target.path,
            ...(selection.relocateRepositoryIds?.includes(target.repositoryId)
              ? { branch: target.branch ?? null }
              : {}),
          };
          return current;
        }
      });
      if (isolatedSelection) return deps.updateIsolatedWorkspace!(sessionId, isolatedSelection);
      if (pendingRebind) {
        return service.rebindWorkspace!(sessionId, {
          executionRepositoryId: pendingRebind.workspace.executionRepositoryId,
          workspace: pendingRebind.workspace,
          expectedWorkspaceRevision: pendingRebind.expectedRevision,
          worktreePath: pendingRebind.worktreePath,
          ...(pendingRebind.branch !== undefined ? { branch: pendingRebind.branch } : {}),
        });
      }
      return result;
    },

    async withWorkspaceMutation<T>(sessionId: string, expectedRevision: number, mutate: (scope: WorkspaceMutationScope) => Promise<T>): Promise<T> {
      return withSessionLock(sessionId, async () => {
        const initial = await store.projection(sessionId);
        if (!initial) throw Object.assign(new Error("session not found"), { code: "not-found" });
        await assertWorkspaceMutationSafe(initial);
        if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== (initial.workspace?.revision ?? 0)) {
          throw Object.assign(new Error("workspace changed before its checkout mutation"), { code: "conflict" });
        }
        const project = await projects.get(initial.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        let value!: T;
        let open = true;
        const assertOpen = () => {
          if (!open) throw Object.assign(new Error("workspace mutation scope has expired"), { code: "conflict" });
        };
        try {
          await rebindWorkspaceUnderLock(sessionId, {
            workspace: initial.workspace,
            executionRepositoryId: initial.workspace?.executionRepositoryId,
            expectedWorkspaceRevision: expectedRevision,
          }, async () => {
            try {
              value = await mutate({
                snapshot: async () => {
                  assertOpen();
                  return (await store.projection(sessionId))!;
                },
                commit: async (workspace, scalar) => {
                  assertOpen();
                  const current = (await store.projection(sessionId))!;
                  const next = cloneWorkspace(workspace);
                  next.revision = (current.workspace?.revision ?? 0) + 1;
                  await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, next);
                  assertOpen();
                  return commitWorkspaceUnderLock(sessionId, next, scalar);
                },
              });
            } finally { open = false; }
          });
          return value;
        } finally { open = false; }
      });
    },

    async patchWorkspace(sessionId, workspace, expectedRevision) {
      return withSessionLock(sessionId, async () => {
        const current = await store.projection(sessionId);
        if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const project = await projects.get(current.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const revision = current.workspace?.revision ?? 0;
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw Object.assign(new Error(`workspace revision is stale; expected ${expectedRevision}, current ${revision}`), { code: "conflict" });
        }
        await validateWorkspacePaths({ projects, worktrees: deps.worktrees }, project, workspace);
        const currentPath = await executionCwd(current, project);
        const nextPath = workspaceExecutionPath(project, { ...current, workspace });
        if (current.runtimeBinding && resolve(currentPath) !== resolve(nextPath)) {
          throw Object.assign(new Error("workspace execution repository changed; rebind the runtime before patching membership"), { code: "conflict" });
        }
        const next = { ...workspace, revision: revision + 1, executionRepositoryId: workspace.executionRepositoryId ?? current.workspace?.executionRepositoryId };
        return rebindWorkspaceUnderLock(sessionId, { workspace: next, expectedWorkspaceRevision: revision });
      });
    },

    async send(sessionId, input: UserTurnInput, admission?: TurnAdmission): Promise<SendResult> {
      // The author and the sending agent chat are the server's admission
      // facts, never caller input. The latter (session.send) also means an
      // interrupt it causes is its own stop, not news to report back to it,
      // and stamps the prompt so navigation can tell it from a person's.
      const sentBySessionId = typeof admission?.bySessionId === "string" && admission.bySessionId
        && admission.bySessionId !== sessionId && admission.bySessionId.length <= 128
        ? admission.bySessionId
        : undefined;
      {
        const { author: _callerAuthor, sentBySessionId: _callerSentBy, ...rest } = input;
        const author = normalizeSessionPerson(admission?.author);
        input = { ...rest, ...(author ? { author } : {}), ...(sentBySessionId ? { sentBySessionId } : {}) };
        if (input.delivery === "notice") input.hiddenUserMessage = true;
      }
      const execute = async (): Promise<SendResult> => {
      const validatedMemory = validateMemoryNarrowing(input.memory);
      if (validatedMemory !== input.memory) {
        input = { ...input };
        if (validatedMemory) input.memory = validatedMemory;
        else delete input.memory;
      }
      const hiddenUserMessage = input.hiddenUserMessage === true || input.autoResume === true || input.keepAlive === true;
      const clientRequestFingerprint = input.clientOperationId
        ? fingerprintClientAdmission(input)
        : undefined;
      if (input.clientOperationId) {
        const prior = await durable.operation(input.clientOperationId);
        if (prior) {
          const prepared = (await store.events(prior.sessionId)).find((event) =>
            event.type === "mutation/prepared"
            && (event.data as { operationId?: unknown }).operationId === prior.operationId);
          const priorFingerprint = (prepared?.data as { clientRequestFingerprint?: unknown } | undefined)
            ?.clientRequestFingerprint;
          if (prior.sessionId !== sessionId
            || prior.mutationKind !== "turn-submit"
            || priorFingerprint !== clientRequestFingerprint) {
            throw Object.assign(new Error("client operation id is already bound to another mutation"), {
              code: "client-operation-conflict",
            });
          }
          if (prior.state === "confirmed") return {};
          if (prior.state === "prepared" || prior.state === "executing" || prior.state === "unknown") {
            throw outcomeError({
              kind: "unknown",
              operationId: prior.operationId,
              message: prior.message ?? "admission outcome is unresolved",
            });
          }
          throw Object.assign(new Error(prior.message ?? `prior admission is ${prior.state}`), {
            code: prior.code ?? `client-operation-${prior.state}`,
          });
        }
      }
      let proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      assertHasAgent(proj);
      // An archived session runs no further turn. The composer blocks behind
      // an explicit restore; agents, API clients and old shells reach here
      // directly, and a turn admitted now would run under a projection that
      // stays `archived`. Refuse every delivery mode; restore unarchives.
      if (proj.status === "archived") {
        throw Object.assign(new Error("unavailable while the session is archived; restore it first"), {
          code: "conflict", component: "validation", mutationOutcome: "not-started",
        });
      }
      // A chat whose native create was refused (`failed`) or ended uncertain
      // (`unknown`) starts again with a fresh create; this send then queues
      // behind it and is admitted. A keep-alive never starts a chat.
      if (input.keepAlive !== true && !proj.backendSessionId && !startAdmitting.has(sessionId)
        && (proj.status === "failed" || await uncertainStart(proj))
        && await resumeStartProvisioning(sessionId, { retry: true })) {
        proj = (await store.projection(sessionId)) ?? proj;
      }
      // Queueing is for a barrier that lifts. Nothing lifts this one: the chat
      // has no native session to reconcile and it cannot be created again here
      // (an imported or forked chat, or a keep-alive).
      if (await uncertainStart(proj)) {
        throw Object.assign(new Error("This chat could not start, so it cannot take messages. Send your message from a new chat."), {
          code: "conflict", component: "validation", mutationOutcome: "not-started",
        });
      }
      if (await historyImportPending(proj)) throw Object.assign(new Error("history import is not complete"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
      assertIsolationExecutable(proj);
      // A keep-alive is worth sending only into an idle session, and it must
      // never wait in the queue to land later as an ordinary turn.
      if (input.keepAlive === true && (proj.status !== "idle" || compactions.has(sessionId))) {
        throw Object.assign(new Error("a keep-alive needs an idle session"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
      }
      // A chat answered before its provider limit stopped it is idle with a
      // resend still planned; the keep-alive's turn would settle that plan.
      if (input.keepAlive === true && proj.resume) {
        throw Object.assign(new Error("a session waiting out a limit takes no keep-alive"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
      }
      // Merging its isolated work back finished the chat: nothing will reuse
      // that cache until a person writes again, and their turn re-warms it.
      if (input.keepAlive === true && sessionFinishedByMerge(proj)) {
        throw Object.assign(new Error("a session finished by its merge takes no keep-alive"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
      }
      // Its turn would lift the held queue of a session a person paused.
      if (input.keepAlive === true && proj.paused) {
        throw Object.assign(new Error("a paused session takes no keep-alive"), { code: "conflict", component: "validation", mutationOutcome: "not-started" });
      }
      // Automatic hidden work (a harness's background wake, a delegated
      // request, a session-watch wake) must not continue a person's pause: it
      // waits in the held queue until they continue or stop it. Continue's own
      // turn is the auto-resume one.
      if (proj.paused && input.hiddenUserMessage === true && input.autoResume !== true && deps.queue) {
        return enqueueMessage(
          sessionId,
          input.text,
          waitingDelivery(input.delivery),
          "paused",
          input.attachments,
          input.command,
          undefined,
          input.clientOperationId,
          clientRequestFingerprint,
          hiddenUserMessage,
          input.memory,
          input.author,
          input.displayText,
        );
      }
      const effectiveMemory = mergeMemoryNarrowing(
        storedMemoryNarrowing(proj.memoryPolicy),
        input.memory,
      );
      if (effectiveMemory !== input.memory) {
        input = { ...input };
        if (effectiveMemory) input.memory = effectiveMemory;
        else delete input.memory;
      }
      if (input.autoResume !== true) await clearResume(sessionId, "user");
      let stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
      let delivery: DeliveryMode = input.delivery ?? "normal";
      // Queue admission can bind this same client UUID to its durable queue
      // row. Steer/interrupt are live/destructive and therefore never replay.
      if (input.clientOperationId && (delivery === "steer" || delivery === "interrupt")) {
        throw Object.assign(new Error("client operation identity cannot replay steer or interrupt"), { code: "invalid-input" });
      }
      if (input.clientOperationId) {
        const priorQueueAdmission = (await eventsOfTypeList(sessionId, ["queue/enqueued"])).findLast((event) =>
          (event.data as { queueId?: unknown }).queueId === input.clientOperationId);
        if (priorQueueAdmission) {
          const priorFingerprint = (priorQueueAdmission.data as { clientRequestFingerprint?: unknown })
            .clientRequestFingerprint;
          if (priorFingerprint !== clientRequestFingerprint) {
            throw Object.assign(new Error("client operation id is already bound to another queue admission"), {
              code: "client-operation-conflict",
            });
          }
          return { queueId: input.clientOperationId, queued: true };
        }
      }
      // Attachments are prepared (existence-checked, `_inbox/*` materialized
      // into the session's execution root) before any state changes (rewind
      // reset, queueing, admission) so a bad ref can never dirty the durable
      // log.
      if (input.attachments !== undefined) {
        // Compatibility first: an attachment this engine cannot deliver is
        // refused here, before any `_inbox/*` bytes are copied into the
        // execution root and before the turn can be queued.
        const shaped = sanitizeAttachments(input.attachments, {
          projectId: proj.projectId,
          sessionId,
        });
        await assertAttachmentsDeliverable(proj, shaped);
        const prepared = await prepareAttachments(proj, input.attachments, sessionId);
        input = { ...input };
        if (prepared) input.attachments = prepared;
        else delete input.attachments;
      }
      // ACP may claim a submit before its first update confirms admission, so
      // the durable operation can be executing while the projection (and the
      // composer) still looks idle. A second user intent is distinct work:
      // preserve it behind that mutation instead of returning a misleading
      // conflict and dropping the follow-up.
      const queueBehindBlockingOperation = (
        operation: DurableOperation,
      ): Promise<SendResult> => {
        if (!deps.queue) {
          throw Object.assign(
            new Error(`cannot send while operation ${operation.operationId} is ${operation.state}`),
            { code: "conflict" },
          );
        }
        return enqueueMessage(
          sessionId,
          input.text,
          queuedDelivery(delivery),
          "mutation-active",
          input.attachments,
          input.command,
          undefined,
          input.clientOperationId,
          clientRequestFingerprint,
          hiddenUserMessage,
          input.memory,
          input.author,
          input.displayText,
        );
      };
      // An automatic resume resends a stopped turn: queued, a `failed`
      // session would never dispatch it. Wait for the compacted context.
      if (compactions.has(sessionId) && input.autoResume === true) {
        await compactionSettled(sessionId);
        proj = (await store.projection(sessionId)) ?? proj;
      }
      // The next turn may run on another model or harness than the one the
      // occupancy was measured on (a picker change before sending), so the
      // check reads that route's window instead of the previous leg's.
      const nextTurnRoute = {
        harnessId: input.harness?.mode === "pinned" ? input.harness.harnessId : proj.resolvedHarnessId,
        model: input.model ?? proj.model,
      };
      let pendingQueuedModel: ModelRef | undefined;
      if (input.keepAlive !== true && input.autoResume !== true && !input.command) {
        const toCompact = await compactionDueBeforeTurn(sessionId, proj, nextTurnRoute);
        // The compaction itself runs on the measured model (`toCompact.model`);
        // `proj.model` is left alone so it summarizes the history on a window
        // that can still hold it. The chosen model travels with the queued
        // message instead.
        if (toCompact && startCompactionBeforeTurn(sessionId, proj, toCompact.fraction, toCompact.model)) {
          if (nextTurnRoute.model && modelRouteKey(nextTurnRoute.model) !== modelRouteKey(proj.model)) {
            pendingQueuedModel = nextTurnRoute.model;
          }
        }
      }
      // A compaction is replacing the context: the message waits for the
      // compacted context, then dispatches from the queue.
      if (compactions.has(sessionId) && deps.queue) {
        const queuedResult = await enqueueMessage(
          sessionId,
          input.text,
          waitingDelivery(delivery),
          "compaction",
          input.attachments,
          input.command,
          undefined,
          input.clientOperationId,
          clientRequestFingerprint,
          hiddenUserMessage,
          input.memory,
          input.author,
          input.displayText,
        );
        if (pendingQueuedModel && queuedResult.queueId) {
          queuedTurnModels.set(sessionId, { queueId: queuedResult.queueId, model: pendingQueuedModel });
        }
        return queuedResult;
      }
      if (!input.harness && input.keepAlive !== true && proj.status === "idle" && !proj.harnessTransition
        && !turnActive(sessionId) && deps.harnesses?.relay) {
        proj = (await relayHandOver(sessionId, "limit")) ?? proj;
      }
      if (input.harness) {
        const selection = input.harness;
        const switchHarness = service.switchHarness;
        if (!switchHarness) {
          throw Object.assign(new Error("harness selection unavailable"), { code: "unsupported" });
        }
        // A submit-time route is an atomic "run this turn there" intent. Finish
        // the existing safe switch transaction before model checks or
        // user-message persistence, so no part of this turn can reach the old
        // harness. Picker-only changes never call this path. The stated
        // model/agent belong to the target leg: a launch-locked runtime must be
        // created with them or its first turn is rejected by its own default.
        const launch: RuntimeLaunchSelection = {
          ...(input.model ? { model: input.model } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
        };
        input = { ...input };
        delete input.harness;
        // A message queued (or sent normally) behind a running turn asks for
        // the next turn on that harness, not for this one to stop: the switch
        // waits for the turn and the message waits in the queue below. Only
        // steer/interrupt ask to stop the running turn.
        const behindRunningTurn = Boolean(deps.queue) && turnActive(sessionId)
          && (delivery === "queue" || delivery === "normal");
        proj = await switchHarness(
          sessionId,
          selection,
          behindRunningTurn ? "after-turn" : "stop-now",
          launch.model || launch.agent ? launch : undefined,
        );
      }
      if (proj.harnessTransition) {
        if (proj.harnessTransition.phase === "failed" && service.switchHarness) {
          const launch: RuntimeLaunchSelection = {
            ...(input.model ? { model: input.model } : {}),
            ...(input.agent ? { agent: input.agent } : {}),
          };
          const changedLaunch = (launch.model || launch.agent)
            ? JSON.stringify(proj.harnessTransition.launch) !== JSON.stringify(launch)
            : false;
          if (changedLaunch) {
            proj = await service.switchHarness(
              sessionId,
              proj.harnessTransition.selection,
              "stop-now",
              launch,
            );
          } else {
            proj = await withSessionLock(sessionId, () => finishHarnessSwitchUnderLock(sessionId));
          }
        } else {
          proj = await withSessionLock(sessionId, () => finishHarnessSwitchUnderLock(sessionId));
        }
        if (proj.harnessTransition) {
          return enqueueMessage(
            sessionId,
            input.text,
            waitingDelivery(input.delivery),
            "harness-switch",
            input.attachments,
            input.command,
            undefined,
            input.clientOperationId,
            clientRequestFingerprint,
            hiddenUserMessage,
            input.memory,
            input.author,
            input.displayText,
          );
        }
      }
      // A pending rewind shortens the effective dialogue below the leg's
      // checkpoint by design. The rewind replacement further down owns that
      // leg change (an exact native branch, or a fresh epoch where branching
      // is unavailable); a generic stale-leg reset here would add a second,
      // same-harness leg and leave nothing for the branch to fork from.
      if (!proj.harnessTransition && proj.runtimeLeg && proj.status === "idle" && !turnActive(sessionId)
        && (await logFacts(sessionId)).rewind === null
        && !await blockingOperation(sessionId) && proj.runtimeLeg.bootstrap !== "continuity"
        && await runtimeLegIsStale(sessionId, proj.runtimeLeg.canonicalThroughSeq)) {
        proj = await withSessionLock(sessionId, async () => {
          await commitHarnessIntent(sessionId, { harnessTransition: { id: randomUUID(), selection: proj!.harness ?? { mode: "auto" }, targetHarnessId: proj!.resolvedHarnessId!, timing: "after-turn", phase: "requested" } }, "harness/switch-requested", { reason: "native history is stale", targetHarnessId: proj!.resolvedHarnessId! });
          return finishHarnessSwitchUnderLock(sessionId);
        });
      }
      const initialBlockingOperation = await sendAdmissionBlocking(sessionId);
      let recoverEpoch = proj.status === "epoch-pending";
      let replaceUnknown = false;
      let candidateRuntime: AgentRuntime | undefined;
      let candidateCanRebind = false;
      let candidateOwned = false;
      if (
        proj.runtimeBinding
        && (
          proj.status === "unknown"
          || initialBlockingOperation?.state === "prepared"
          || initialBlockingOperation?.state === "unknown"
        )
      ) {
        const project = await projects.get(proj.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const cwd = await executionCwd(proj, project);
        candidateRuntime = await runtimeFor(proj, cwd);
        const endpoint = await (candidateRuntime as ReliabilityRuntime).endpoint?.().catch(() => undefined);
        candidateOwned = endpoint?.control.kind === "owned";
        if (endpoint && proj.backendSessionId) {
          const protocol = await (candidateRuntime as ReliabilityRuntime).protocol?.()
            ?? proj.runtimeBinding.protocol;
          candidateCanRebind = canRebindPersistedSession(proj.runtimeBinding, {
            backendSessionId: proj.backendSessionId,
            endpoint,
            protocol,
          });
        }
        recoverEpoch = endpoint?.control.kind === "owned"
          && endpoint.authorityId !== proj.runtimeBinding.authorityId;
      }
      // Warm restart: an in-flight turn interrupted by a Polyth restart leaves
      // its operation `unknown` and forces the session status to `unknown` at
      // boot, even though the SAME owned backend session is still alive. The
      // runtime identity has not changed, so this is a rebind — not an epoch.
      // Reconcile in place: it re-verifies the backend and, when alive, records
      // a `runtime/restart-recovered` marker that lifts the crash-orphaned turn
      // out of the send-admission barrier so this send continues on the same
      // backend session with its full context. If the backend cannot be
      // verified the status stays `unknown` and the conflict below still fires.
      if (
        (proj.status === "unknown" || (candidateOwned && initialBlockingOperation?.state === "unknown"))
        && !recoverEpoch
        && proj.runtimeBinding
        && candidateRuntime
        && typeof (candidateRuntime as ReliabilityRuntime).reconcile === "function"
      ) {
        await reconcileUnderLock(sessionId, proj, candidateRuntime, "send-after-restart");
        proj = (await store.projection(sessionId)) ?? proj;
        stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
      }
      // A steer/interrupt is new intent, not proof that an unknown turn ended.
      // Preserve it in the queue until reconciliation establishes safe admission;
      // a fabricated local stop would admit direct sends but strand queued ones.
      if (
        proj.status === "unknown"
        && !recoverEpoch
        && (!stoppedTurnRecorded || initialBlockingOperation?.state === "unknown")
        && delivery === "normal"
        && candidateRuntime
        && candidateCanRebind
        && candidateOwned
      ) {
        // A stopped turn does not acknowledge an uncertain request reply.
        // New explicit intent may reset the unusable native context; the old
        // outcome stays uncertain and belongs to the retired epoch, never replayed.
        replaceUnknown = true;
      }
      const admissionBarrier = await durable.reconciliation(sessionId);
      // Send admission is never a dead end. A blocked/reconciling/uncertain
      // barrier, a `reconciling` session and a crash-orphaned `unknown` turn
      // all mean the previous runtime outcome is still uncertain, so that turn
      // must not be resent — but they must never make the user's new message
      // disappear either, which is exactly what throwing here used to do. The
      // text goes to the durable queue instead, and `dispatchQueue` delivers
      // it once the session is idle and the barrier releases, so a steer, an
      // interrupt or a plain nudge can always reach a session from any state.
      // The web composer may label the same follow-up as steer or interrupt
      // while its last projection still says working, so the decision is based
      // on the authoritative barrier, not on the requested delivery mode. Only
      // a deployment without a queue still reports the conflict.
      const admissionBlock = (
        projection: SessionProjection,
        barrier: Awaited<ReturnType<typeof durable.reconciliation>>,
      ): string | undefined => {
        if (barrier?.state === "blocked") return "reconciliation-blocked";
        if (barrier?.state === "reconciling") return "reconciliation-active";
        if (barrier?.state === "unknown" && !stoppedTurnRecorded) return "reconciliation-unknown";
        if (projection.status === "reconciling") {
          return startAdmitting.has(sessionId) ? SESSION_STARTING_QUEUE_REASON : "session-reconciling";
        }
        if (projection.status === "epoch-pending") return "session-epoch-pending";
        if (projection.status === "unknown" && !stoppedTurnRecorded) return "session-unknown";
        return undefined;
      };
      const queueUntilAdmissible = async (reason: string): Promise<SendResult> => {
        const queued = await enqueueMessage(
          sessionId,
          input.text,
          queuedDelivery(delivery),
          reason,
          input.attachments,
          input.command,
          undefined,
          input.clientOperationId,
          clientRequestFingerprint,
          hiddenUserMessage,
          input.memory,
          input.author,
          input.displayText,
        );
        // The queue delivers once the barrier releases, and for a dormant
        // session nothing releases it by itself: a stop that found the
        // runtime gone leaves the session idle behind a blocked barrier, and
        // only opening the chat used to start the replacement. A sender
        // nobody watches (a scheduled agent, a delegated worker) has no one
        // to open it, so its message waited until a person happened to
        // (2026-11-18: a nightly wake sat two hours). Sending is use: start
        // the same recover-on-use pass opening runs. It takes the session
        // lock itself, after this send has released it. Never for the
        // server's own resumes, which must not start a recovery of their own.
        if (input.autoResume !== true && !deps.isShuttingDown?.()) {
          queueMicrotask(() => {
            void service.activate!(sessionId).catch((error: unknown) => {
              if ((error as { code?: unknown } | null)?.code === "epoch-pending") return;
              console.warn(`[polyth] recovery for a message queued in ${sessionId} (${reason}) did not complete`, error);
            });
          });
        }
        return queued;
      };
      // When the session stays uncertain after in-place recovery, a new user
      // message runs the same release → epoch → fresh-leg transaction a
      // harness switch does, on the current harness. Only an owned runtime
      // qualifies (a borrowed one needs explicit confirmation), at most once
      // per send, and never for automatic resumes or queue dispatch. Without
      // exact release proof nothing is replaced and the message queues.
      let restartAttempted = false;
      let restarted = false;
      const restartEligible = async (): Promise<boolean> => {
        if (restartAttempted || input.autoResume === true || deps.isShuttingDown?.()) return false;
        const current = (await store.projection(sessionId)) ?? proj!;
        if (!current.runtimeBinding?.backendSessionId || !current.resolvedHarnessId) return false;
        // Ownership is decided by the live endpoint only: the projection's
        // runtimeControl is written when an epoch break is detected and can be
        // stale for the endpoint answering now.
        if (candidateOwned) return true;
        try {
          const project = await projects.get(current.projectId);
          if (!project) return false;
          const runtime = await runtimeFor(current, await executionCwd(current, project));
          const endpoint = await (runtime as ReliabilityRuntime).endpoint?.().catch(() => undefined);
          return endpoint?.control.kind === "owned";
        } catch {
          return false;
        }
      };
      const restartForSend = async (blocked: string): Promise<boolean> => {
        if (!await restartEligible()) return false;
        restartAttempted = true;
        try {
          proj = await withSessionLock(sessionId, () => restartRuntimeUnderLock(sessionId, "send-recovery"));
        } catch (error) {
          console.warn(`[polyth] runtime restart for ${sessionId} (${blocked}) was not proven`, error);
          proj = (await store.projection(sessionId)) ?? proj;
          return false;
        }
        stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
        restarted = !proj!.harnessTransition && proj!.status === "idle";
        return restarted;
      };
      const restartableBlocks = new Set([
        "reconciliation-unknown", "session-epoch-pending", "session-unknown",
      ]);
      let blockedReason = recoverEpoch || replaceUnknown
        ? undefined
        : admissionBlock(proj, admissionBarrier);
      if (blockedReason && restartableBlocks.has(blockedReason) && await restartForSend(blockedReason)) {
        blockedReason = undefined;
      }
      if (blockedReason) {
        if (deps.queue) return queueUntilAdmissible(blockedReason);
        throw Object.assign(new Error(`cannot send while the session is ${proj.status}`), {
          code: "conflict",
        });
      }
      let admitRuntime: AgentRuntime | undefined;
      if (!restarted && (recoverEpoch || replaceUnknown)) {
        try {
          ({ projection: proj, runtime: admitRuntime } = await withSessionLock(
            sessionId,
            () => recoverFreshRuntimeEpochUnderLock(
              sessionId,
              replaceUnknown ? "unknown" : "epoch",
            ),
          ));
        } catch (error) {
          // Recovery can refuse: the runtime cannot reset, a turn is still
          // active, the fresh epoch did not settle. That is "not admissible
          // yet", not a reason to drop the text — queue it like any other
          // barrier. Identity failures still throw, because the user has to
          // approve replacing a runtime Polyth does not own.
          const identity = EPOCH_IDENTITY_ERRORS.has(String((error as { code?: unknown }).code));
          if (!await restartForSend("runtime-recovery-unavailable")) {
            if (!deps.queue || identity) throw error;
            return queueUntilAdmissible("runtime-recovery-unavailable");
          }
        }
      }
      if (!admitRuntime) {
        // The barrier was already resolved above: blocked/reconciling/unknown
        // never reaches this branch, it queues.
        let existingOperation = await sendAdmissionBlocking(sessionId);
        if (existingOperation?.state === "unknown" && await restartForSend("operation-unknown")) {
          existingOperation = await sendAdmissionBlocking(sessionId);
        }
        if (existingOperation) {
          return queueBehindBlockingOperation(existingOperation);
        }
        try {
          admitRuntime = await ensureWired(sessionId, proj);
        } catch (error) {
          if ((error as { code?: unknown }).code !== "epoch-pending") throw error;
          ({ projection: proj, runtime: admitRuntime } = await withSessionLock(
            sessionId,
            () => recoverFreshRuntimeEpochUnderLock(sessionId),
          ));
        }
      }
      proj = (await store.projection(sessionId)) ?? proj;
      stoppedTurnRecorded = await stoppedTurnPersisted(sessionId);
      let readyReconciliation = await durable.reconciliation(sessionId);
      // Wiring or epoch recovery can re-block admission before the turn is
      // admitted. Nothing has reached the runtime yet, so preserve the message
      // the same way instead of rejecting it at this second gate.
      let readyBlock = admissionBlock(proj, readyReconciliation);
      if (readyBlock && restartableBlocks.has(readyBlock) && await restartForSend(readyBlock)) {
        admitRuntime = await ensureWired(sessionId, proj);
        proj = (await store.projection(sessionId)) ?? proj;
        readyReconciliation = await durable.reconciliation(sessionId);
        readyBlock = admissionBlock(proj, readyReconciliation);
      }
      if (readyBlock) {
        if (deps.queue) return queueUntilAdmissible(readyBlock);
        throw Object.assign(new Error(`cannot send while the session is ${proj.status}`), {
          code: proj.status === "epoch-pending" ? "epoch-pending" : "conflict",
        });
      }
      const readyOperation = await sendAdmissionBlocking(sessionId);
      if (readyOperation) {
        return queueBehindBlockingOperation(readyOperation);
      }
      if (!admitRuntime) throw Object.assign(new Error("runtime unavailable"), { code: "unsupported" });
      let rt: AgentRuntime = admitRuntime;

      const userSelectedModel = input.model;
      const userSelectedAgent = input.agent;

      // Atomic profile application: resolve to explicit model/agent up front so
      // no intermediate invalid combination can reach the runtime. Explicit
      // per-send model/agent still win over the profile's bundle.
      // A string selects a profile, explicit null clears the
      // session's stored profile, and an omitted field inherits it.
      const requestedProfile = input.agentProfileId; // string | null | undefined
      const effectiveProfileId = requestedProfile === undefined
        ? proj.agentProfileId
        : requestedProfile ?? undefined;
      let profileModel: { providerID: string; modelID: string } | undefined;
      let profileAgent: string | undefined;
      if (effectiveProfileId && deps.profiles) {
        const profile = await deps.profiles.profileGet(effectiveProfileId);
        // An explicitly requested profile must exist; a stored (inherited)
        // profile that was deleted degrades to the projection's persisted
        // resolved model/agent rather than failing every later send.
        if (!profile && requestedProfile !== undefined) {
          throw Object.assign(new Error("agent profile not found"), { code: "not-found" });
        }
        if (profile) {
          const activeHarnessId = rt.harnessId ?? proj.resolvedHarnessId;
          const profileHarnessId = profile.harnessId ?? "opencode";
          if (activeHarnessId && profileHarnessId !== activeHarnessId) {
            throw Object.assign(
              new Error(`Profile ${profile.name} requires ${profileHarnessId}; this conversation is using ${activeHarnessId}`),
              { code: "profile-harness-mismatch", requiredHarnessId: profileHarnessId },
            );
          }
          profileModel = { providerID: profile.providerID, modelID: profile.modelID };
          profileAgent = profile.agent;
          input = {
            ...input,
            // the durable user/message records the actually applied profile id
            agentProfileId: effectiveProfileId,
            model: input.model ?? profileModel,
            ...(input.agent ?? profile.agent ? { agent: input.agent ?? profile.agent } : {}),
          };
        }
      }
      // Persist the explicit selection or clear after resolution succeeded, so
      // an unknown profile id can never be recorded.
      if (requestedProfile !== undefined && (proj.agentProfileId ?? undefined) !== (requestedProfile ?? undefined)) {
        await setProjectionProfile(sessionId, requestedProfile ?? undefined);
      }
      await requireLaunchModelForAutoAgent(rt, input.agent ?? proj.agent, input.model ?? proj.model);
      // Persist only explicit user choices, not turn-local profile defaults.
      const stickModel = userSelectedModel
        ?? (typeof requestedProfile === "string" ? profileModel : undefined);
      const stickAgent = userSelectedAgent
        ?? (typeof requestedProfile === "string" ? profileAgent : undefined);
      if (stickModel || stickAgent) {
        await updateProjection(sessionId, {
          ...(stickModel ? { model: stickModel } : {}),
          ...(stickAgent ? { agent: stickAgent } : {}),
        });
        proj = (await store.projection(sessionId)) ?? proj;
      }
      // Send-time arbitration first: resolution events precede queue/user events.
      // A request left open behind a standing revert belongs to the tail the
      // edited prompt replaces, so that send dismisses it too.
      const rewindFacts = await logFacts(sessionId);
      if (input.dismissPending || (rewindFacts.rewind !== null && blockingRequestTotal(rewindFacts) > 0)) {
        await dismissPendingRequests(sessionId, rt);
      }

      if (lastTurnId.has(sessionId)) await releaseRecordedStoppedTurn(sessionId);
      const active = turnActive(sessionId);
      const rewindPending = (await logFacts(sessionId)).rewind !== null;
      if (rewindPending) {
        if (active) {
          if (!deps.queue) {
            throw Object.assign(new Error("rewound replacement requires the delivery queue while a turn is running"), {
              code: "unsupported",
            });
          }
          // Revert itself never stops work. Submitting the edited draft is the
          // commit point, so it always uses the proven interrupt path: enqueue
          // first, request abort second, replace only after turn/stopped.
          delivery = "interrupt";
        } else {
          proj = await withSessionLock(sessionId, () =>
            replaceRewoundRuntimeUnderLock(sessionId, proj!, rt));
          // The fallback replacement deliberately retires and rewires the
          // runtime. Refresh the local facade before admitting the edited turn.
          rt = await ensureWired(sessionId, proj);
        }
      }

      if (active && deps.queue) {
        if (delivery === "queue" || delivery === "normal" || delivery === "notice") {
          return enqueueMessage(
            sessionId,
            input.text,
            waitingDelivery(delivery),
            // idle race: the turn started between the client's check and admission
            delivery === "normal" ? "turn-active" : undefined,
            input.attachments,
            input.command,
            undefined,
            input.clientOperationId,
            clientRequestFingerprint,
            hiddenUserMessage,
            input.memory,
            input.author,
            input.displayText,
          );
        }
        if (delivery === "steer") {
          // Native commands are discrete backend admissions, not text that can
          // join an already-running provider turn.
          if (input.command) {
            return enqueueMessage(
              sessionId,
              input.text,
              "steer",
              "native-command-next-turn",
              input.attachments,
              input.command,
              undefined,
              undefined,
              undefined,
              hiddenUserMessage,
              input.memory,
              input.author,
              input.displayText,
            );
          }
          const caps = await rt.capabilities().catch(() => null);
          if (!caps?.steering || !rt.steer) {
            // The runtime has no mid-turn injection primitive at all (e.g. ACP
            // v1's session/prompt has no concurrent-request slot), so waiting
            // for the active turn to finish would silently defeat "steer now".
            // Stop the turn and admit this text as the next one instead.
            delivery = "interrupt";
          } else {
            // Steering is text-only in the runtime seam; attachments would be
            // silently dropped mid-turn, so they queue for the next turn instead.
            if (input.attachments?.length) {
              return enqueueMessage(
                sessionId,
                input.text,
                "steer",
                "steer-attachments",
                input.attachments,
                input.command,
                undefined,
                undefined,
                undefined,
                hiddenUserMessage,
                input.memory,
                input.author,
                input.displayText,
              );
            }
            // A person steering into a keep-alive makes it their turn.
            keepAliveTurns.delete(sessionId);
            // Someone else's words joining this turn say whose they are, recorded
            // before delivery like any fact the model sees.
            const steerSpaceId = proj!.spaceId ?? (await projects.get(proj!.projectId))?.spaceId;
            const steerPeople = input.author && input.author.userId !== proj!.actor?.userId && steerSpaceId
              ? steerPeopleLine(steerSpaceId, sessionId, input.author)
              : undefined;
            const steerText = steerPeople ? `${steerPeople}\n\n${input.text}` : input.text;
            const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
              sessionId,
              mutationKind: "turn-steer",
              intentEvent: {
                type: "user/message",
                data: {
                  text: input.text,
                  delivery: "steer",
                  ...(input.author ? { author: input.author as unknown as JsonObject } : {}),
                  ...(input.sentBySessionId ? { sentBySessionId: input.sentBySessionId } : {}),
                  ...(hiddenUserMessage ? { hiddenUserMessage: true } : {}),
                },
              },
            }));
            if (steerPeople) {
              await appendAndBroadcast(sessionId, "context/people-prepared", {
                operationId: prepared.operation.operationId,
                modelVisibleText: steerPeople,
                speaker: input.author as unknown as JsonObject,
              }, { ignorable: true });
            }
            const outcome = await runPreparedOperation<Record<string, never>, boolean>(
              prepared.operation,
              async (operationId) => {
                try {
                  const value = await (rt.steerOperation
                    ? rt.steerOperation(sessionId, steerText, operationId, input.model, input.agent)
                    : rt.steer!(sessionId, steerText, input.model, input.agent));
                  if (isMutationOutcome<Record<string, never>>(value)) return value;
                  return value
                    ? { kind: "confirmed" as const, value: {} }
                    : {
                        kind: "rejected" as const,
                        code: "steer-not-admitted",
                        message: "runtime rejected live steering",
                      };
                } catch (error) {
                  throw error;
                }
              },
              () => ({}),
            );
            if (outcome.kind === "rejected") {
              return enqueueMessage(
                sessionId,
                input.text,
                "steer",
                "steer-rejected",
                undefined,
                input.command,
                prepared.operation.operationId,
                undefined,
                undefined,
                hiddenUserMessage,
                input.memory,
                input.author,
                input.displayText,
              );
            }
            if (outcome.kind === "unknown") {
              await updateProjection(sessionId, { status: "unknown" });
              scheduleReconciliation(sessionId, proj!, rt, "steer-outcome-unknown");
              throw outcomeError(outcome);
            }
            if (input.model || input.agent) {
              await updateProjection(sessionId, {
                ...(input.model ? { model: input.model } : {}),
                ...(input.agent ? { agent: input.agent } : {}),
              });
            }
            await appendAndBroadcast(sessionId, "delivery/steered", {
              text: input.text,
              ...(input.author ? { author: input.author as unknown as JsonObject } : {}),
            }, { ignorable: true });
            return { turnId: lastTurnId.get(sessionId) ?? randomUUID() };
          }
        }
        if (delivery === "interrupt") {
          // enqueue at the head, then abort; turn/stopped(aborted) dispatches it
          const admission = await deps.queue.enqueue(
            sessionId,
            input.text,
            "interrupt",
            input.attachments,
            undefined,
            input.command,
            hiddenUserMessage,
            input.memory,
          );
          const item = admission.item;
          const rest = await deps.queue.queueList(sessionId);
          const ids = [item.id, ...rest.filter((i) => i.id !== item.id).map((i) => i.id)];
          if (ids.length > 1) await deps.queue.queueReorder(sessionId, ids);
          await appendAndBroadcast(sessionId, "queue/enqueued", {
            queueId: item.id, text: input.text, delivery,
            ...(input.attachments?.length ? { attachments: input.attachments as unknown as JsonObject[] } : {}),
            ...(input.command ? { command: input.command as unknown as JsonObject } : {}),
            ...(input.memory ? { memory: input.memory as unknown as JsonObject } : {}),
            ...(hiddenUserMessage ? { hiddenUserMessage: true } : {}),
          }, { ignorable: true });
          const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
            sessionId,
            mutationKind: "turn-abort",
            intentEvent: {
              type: "turn/abort-requested",
              data: {
                reason: "interrupt",
                queueId: item.id,
                ...(sentBySessionId ? { bySessionId: sentBySessionId } : {}),
              },
              ignorable: true,
            },
          }));
          const outcome = await runPreparedOperation<Record<string, never>, void>(
            prepared.operation,
            (operationId) => rt.abortOperation
              ? rt.abortOperation(sessionId, operationId)
              : rt.abort(sessionId),
            () => ({}),
            undefined,
            ABORT_AWAIT_MS,
          );
          if (outcome.kind === "unknown") {
            await updateProjection(sessionId, { status: "unknown" });
            scheduleReconciliation(sessionId, proj!, rt, "abort-outcome-unknown");
          } else if (outcome.kind === "rejected") {
            throw outcomeError(outcome);
          }
          return { queueId: item.id, queued: true, interrupting: true };
        }
      }

      // A stopped turn lifts the unknown admission barrier, but a session left
      // `unknown` — or `failed` with messages already waiting — can neither
      // admit nor dispatch its queue. Same restart rule.
      const stuckStatus = proj.status === "unknown"
        || (proj.status === "failed" && Boolean(deps.queue)
          && (await deps.queue!.queueList(sessionId)).some((item) => !item.heldForReview));
      if (!active && stuckStatus && await restartForSend(`session-${proj.status}`)) {
        proj = (await store.projection(sessionId)) ?? proj;
        rt = await ensureWired(sessionId, proj);
      }

      // Idle with older queued items: preserve FIFO — this message joins the
      // queue and the head dispatches now. This also orders a message sent
      // right after a runtime restart behind the ones that were waiting.
      // The edited prompt of a revert goes first: what was queued before the
      // revert was held for it (see dispatchQueue) and follows it.
      if (!active && deps.queue && delivery !== "interrupt" && !rewindPending) {
        const pendingQueue = await deps.queue.queueList(sessionId);
        // Held epoch drafts are review state, not delivery work. They remain
        // editable but do not prevent an explicit new request from continuing
        // on the fresh runtime.
        // A rate-limit resend retries the stopped turn, which precedes what
        // was queued behind it; once it runs, the idle session drains the rest.
        const retriesStoppedTurn = input.autoResume === true && proj.status === "failed";
        if (!retriesStoppedTurn && pendingQueue.some((item) => !item.heldForReview)) {
          // A failed/unknown session can never dispatch its queue; silently
          // enqueueing would strand this message, and the steer button (which
          // removes the old item after a "successful" send) would spin an
          // endless re-queue loop. Surface the state instead.
          if (proj.status !== "idle" && proj.status !== "waiting" && proj.status !== "reconciling") {
            throw Object.assign(
              new Error(`session is ${proj.status}; queued messages cannot dispatch until it is idle`),
              { code: "session-not-idle" },
            );
          }
          const res = await enqueueMessage(
            sessionId,
            input.text,
            queuedDelivery(delivery),
            undefined,
            input.attachments,
            input.command,
            undefined,
            input.clientOperationId,
            clientRequestFingerprint,
            hiddenUserMessage,
            input.memory,
            input.author,
            input.displayText,
          );
          void dispatchQueue(sessionId);
          return res;
        }
      }

      return admitTurn(sessionId, proj, rt, input, undefined, clientRequestFingerprint);
      };
      const result = await (input.clientOperationId
        ? withClientAdmissionLock(input.clientOperationId, execute)
        : execute());
      // A promoted queue row leaves the queue with the accepted send itself; a
      // separate client removal request can be lost to a reconnect, and the
      // row would then stay visible and later dispatch a second time.
      const consumedQueueId = input.consumesQueueId;
      if (consumedQueueId && deps.queue && await deps.queue.queueRemove(sessionId, consumedQueueId)) {
        await appendAndBroadcast(sessionId, "queue/removed", { queueId: consumedQueueId }, { ignorable: true });
        releaseQueueEditHold(sessionId, consumedQueueId);
      }
      return result;
    },

    async queueList(sessionId) {
      if (!deps.queue) return [];
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      assertHasAgent(proj);
      return deps.queue.queueList(sessionId);
    },
    async queueEditStart(sessionId, queueId) {
      await assertAgentSession(sessionId);
      return withSessionLock(sessionId, async () => {
        if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
        const item = (await deps.queue.queueList(sessionId)).find((candidate) => candidate.id === queueId);
        if (!item) throw Object.assign(new Error("queued message has already started"), { code: "conflict" });
        for (const operation of await durable.operations(sessionId)) {
          if (!isRuntimeOperationBlocking(operation)) continue;
          const reservation = await durable.queueReservation(operation.operationId);
          if (reservation?.queueItem.id === queueId) {
            throw Object.assign(new Error("queued message admission is already reserved"), { code: "conflict" });
          }
        }
        if (queueEditHeld(sessionId, queueId)) {
          throw Object.assign(new Error("queued message is already being edited"), { code: "conflict" });
        }
        const holds = queueEditHolds.get(sessionId) ?? new Map<string, number>();
        holds.set(queueId, Date.now() + QUEUE_EDIT_HOLD_MS);
        queueEditHolds.set(sessionId, holds);
        return item;
      });
    },
    async queueEdit(sessionId, queueId, text) {
      if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      assertHasAgent(proj);
      const nextText = text.trim();
      if (!nextText) throw Object.assign(new Error("queued message text is required"), { code: "invalid-input" });
      const item = await deps.queue.queueEdit(sessionId, queueId, nextText);
      if (!item) throw Object.assign(new Error("queue item not found"), { code: "not-found" });
      await appendAndBroadcast(sessionId, "queue/edited", { queueId, text: nextText }, { ignorable: true });
      releaseQueueEditHold(sessionId, queueId);
      void dispatchQueue(sessionId);
      return item;
    },
    async queueSendNow(sessionId, queueId, text) {
      if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
      await assertAgentSession(sessionId);
      const nextText = text.trim();
      if (!nextText) throw Object.assign(new Error("queued message text is required"), { code: "invalid-input" });
      const item = (await deps.queue.queueList(sessionId)).find((candidate) => candidate.id === queueId);
      if (!item) throw Object.assign(new Error("queue item not found"), { code: "not-found" });
      const removed = await deps.queue.queueRemove(sessionId, queueId);
      if (!removed) {
        throw Object.assign(new Error("queued message has already started"), { code: "conflict" });
      }
      await appendAndBroadcast(sessionId, "queue/removed", { queueId }, { ignorable: true });
      releaseQueueEditHold(sessionId, queueId);
      return service.send(sessionId, {
        text: nextText,
        ...(item.attachments?.length ? { attachments: item.attachments } : {}),
        ...(item.command && nextText === item.text ? { command: item.command } : {}),
        ...(item.hiddenUserMessage && nextText === item.text ? { hiddenUserMessage: true } : {}),
        ...(item.memory ? { memory: item.memory } : {}),
        delivery: "interrupt",
        dismissPending: true,
      });
    },
    async queueEditCancel(sessionId, queueId) {
      await assertAgentSession(sessionId);
      releaseQueueEditHold(sessionId, queueId);
      void dispatchQueue(sessionId);
    },
    async queueReorder(sessionId, ids) {
      if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      assertHasAgent(proj);
      const items = await deps.queue.queueReorder(sessionId, ids);
      await appendAndBroadcast(sessionId, "queue/reordered", { ids }, { ignorable: true });
      return items;
    },
    async queueRemove(sessionId, queueId) {
      if (!deps.queue) throw Object.assign(new Error("delivery queue unavailable"), { code: "unsupported" });
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      assertHasAgent(proj);
      const removed = await deps.queue.queueRemove(sessionId, queueId);
      if (!removed) throw Object.assign(new Error("queue item not found"), { code: "not-found" });
      await appendAndBroadcast(sessionId, "queue/removed", { queueId }, { ignorable: true });
    },
    async takeNotices(sessionId, via) {
      if (!deps.queue?.takeNotices || !lastTurnId.has(sessionId)) return undefined;
      // Asked at every step of a turn, and almost always there is none.
      if (!(await deps.queue.queueList(sessionId)).some((item) => item.delivery === "notice")) return undefined;
      if (via === "tool") {
        const capabilities = await sessionRuntime.get(sessionId)?.capabilities().catch(() => undefined);
        if (capabilities?.turnNotices) return undefined;
      }
      const person = (await store.projection(sessionId))?.actor?.userId;
      return broadcastTail(sessionId, () => deps.queue!.takeNotices!(sessionId, person));
    },

    async pinContext(sessionId, sourceEventSeq) {
      return withSessionLock(sessionId, async () => {
        if (!Number.isSafeInteger(sourceEventSeq) || sourceEventSeq <= 0) {
          throw Object.assign(new Error("sourceEventSeq must be a positive event sequence"), { code: "invalid-input" });
        }
        if (!(await store.projection(sessionId))) {
          throw Object.assign(new Error("session not found"), { code: "not-found" });
        }
        const source = await eventAt(sessionId, sourceEventSeq);
        if (source?.type !== "user/message" && source?.type !== "assistant/message") {
          throw Object.assign(new Error("pin target must be a user or assistant message"), { code: "invalid-input" });
        }
        return appendAndBroadcast(
          sessionId,
          "context/pinned",
          { sourceEventSeq },
          { ignorable: true },
        );
      });
    },

    async unpinContext(sessionId, sourceEventSeq) {
      return withSessionLock(sessionId, async () => {
        if (!Number.isSafeInteger(sourceEventSeq) || sourceEventSeq <= 0) {
          throw Object.assign(new Error("sourceEventSeq must be a positive event sequence"), { code: "invalid-input" });
        }
        if (!(await store.projection(sessionId))) {
          throw Object.assign(new Error("session not found"), { code: "not-found" });
        }
        const source = await eventAt(sessionId, sourceEventSeq);
        if (source?.type !== "user/message" && source?.type !== "assistant/message") {
          throw Object.assign(new Error("pin target must be a user or assistant message"), { code: "invalid-input" });
        }
        return appendAndBroadcast(
          sessionId,
          "context/unpinned",
          { sourceEventSeq },
          { ignorable: true },
        );
      });
    },

    async abort(sessionId, options) {
      // Latch first, before the per-session lock: turn preparation holds that
      // lock, so a Stop queued behind it would only be seen after dispatch.
      // Admission checks the latch at its pre-dispatch gates; the locked abort
      // below still runs as it would for any idle session.
      turnPhases.get(sessionId)?.requestEarlyAbort();
      takeBackHoldsOf(sessionId);
      const source = typeof options?.source === "string" && options.source.trim()
        ? options.source.trim().slice(0, 64)
        : undefined;
      const bySessionId = typeof options?.bySessionId === "string" && options.bySessionId
        && options.bySessionId !== sessionId && options.bySessionId.length <= 128
        ? options.bySessionId
        : undefined;
      const endedPause = await withSessionLock(sessionId, async () => {
        // Stop ends a wait for a provider limit too: the countdown would
        // otherwise resend the last message after the person stopped the work.
        await clearResume(sessionId, "user");
        // Stop on a paused session ends the pause: the work is over.
        if ((await store.projection(sessionId))?.paused && !turnActive(sessionId)) {
          return endPause(sessionId, "stopped", source, bySessionId);
        }
        await abortTurnUnderLock(
          sessionId, "user", bySessionId ? "Command stopped by another chat." : "Command stopped by user.", source,
          undefined, false, false, bySessionId,
        );
        return false;
      });
      // What waited behind the pause is now as after any Stop: follow-ups
      // queued before it stay held; automatic work held by it may run.
      if (endedPause) void dispatchQueue(sessionId);
    },

    async keepToolRunning(sessionId, callId, options) {
      const userId = typeof options?.userId === "string" && options.userId && !options.userId.startsWith("system:")
        ? options.userId
        : undefined;
      // A judge keeps a call only when nobody answered; the event says so, so
      // a reader never mistakes it for a person's click.
      const judge = options?.via === "judge";
      const useId = judge && typeof options?.useId === "string" && options.useId.trim()
        ? options.useId.trim().slice(0, 96)
        : undefined;
      await withSessionLock(sessionId, async () => {
        if (!(await store.projection(sessionId))) {
          throw Object.assign(new Error("session not found"), { code: "not-found" });
        }
        if (!(await currentTurnActiveTools(sessionId)).has(callId)) {
          throw Object.assign(new Error("that call is not running in the current turn"), { code: "conflict" });
        }
        const key = toolWatchdogKey(sessionId, callId);
        if (keptToolCalls.has(key)) return;
        await appendAndBroadcast(sessionId, TOOL_KEEP_RUNNING_EVENT, {
          callId,
          ...(userId ? { byUserId: userId } : {}),
          ...(judge ? { via: "judge", ...(useId ? { useId } : {}) } : {}),
        }, { ignorable: true });
        keptToolCalls.add(key);
        // A waiting timer carries the old silence deadline; re-arm it against
        // the ceiling. A paused call re-arms itself on resume.
        const clock = toolWatchdogClocks.get(key);
        if (clock && toolWatchdogs.has(key)) armToolWatchdog(sessionId, callId, clock.startedAt, clock.lastActivityAt);
      });
    },

    async pause(sessionId, options) {
      const source = typeof options?.source === "string" && options.source.trim()
        ? options.source.trim().slice(0, 64)
        : undefined;
      // No early-abort latch: a turn still being prepared is paused once it
      // is under way, behind the lock its preparation holds.
      takeBackHoldsOf(sessionId);
      await withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (proj.paused) return;
        if (!turnActive(sessionId) && proj.status !== "working" && proj.status !== "waiting") {
          throw Object.assign(new Error("nothing is running to pause"), { code: "conflict" });
        }
        await abortTurnUnderLock(
          sessionId,
          "user",
          "Command stopped because the session was paused.",
          source,
          undefined,
          true,
        );
      });
    },

    async continuePaused(sessionId) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (!proj.paused) throw Object.assign(new Error("the session is not paused"), { code: "conflict" });
      // Admission ends the pause (endPause) once the continuation is durable;
      // a send that fails first leaves the session paused. The pause held
      // what was queued before it (like Stop): the continuation runs ahead of
      // it, or it would wait behind the held queue forever; the queue drains
      // after the continued turn.
      if (turnActive(sessionId)) {
        throw Object.assign(new Error("a turn is already running"), { code: "conflict" });
      }
      return service.send(sessionId, { text: PAUSE_CONTINUE_PROMPT, autoResume: true, delivery: "interrupt" });
    },

    async compact(sessionId) {
      await assertAgentSession(sessionId);
      // A Polyth-owned compaction lasts as long as its summary, past a proxy's
      // read timeout: it answers once under way, and the context gauge and the
      // timeline carry its progress and outcome, as for a harness compaction.
      if (compactions.has(sessionId)) {
        throw Object.assign(new Error("the conversation is already being compacted"), { code: "conflict" });
      }
      await withSessionLock(sessionId, () => compactLocked(sessionId, { background: true, fallback: true }));
    },

    async cancelResume(sessionId) {
      await withSessionLock(sessionId, () => clearResume(sessionId, "user"));
    },

    async setResumeCompact(sessionId, compact) {
      await withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (!proj.resume) throw Object.assign(new Error("no pending resume"), { code: "no-resume" });
        if (Boolean(proj.resume.compactFirst) === compact) return;
        await applyProjection(sessionId, (current) => {
          if (!current.resume) return current;
          const resume = { ...current.resume };
          if (compact) resume.compactFirst = true;
          else delete resume.compactFirst;
          return { ...current, resume };
        });
      });
    },

    async resumeNow(sessionId, input): Promise<SendResult> {
      const options = normalizeResumeOptions(input);
      const prepared = await withSessionLock(sessionId, async (): Promise<
        { plan: { text: string; attachments?: AttachmentRef[]; model?: ModelRef; harness?: HarnessSelection }; compact: boolean }
      > => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        assertHasAgent(proj);
        if (!proj.resume) {
          // A failure that must never auto-resume (the provider refused the
          // selected model) carries no durable plan. An explicit route/model
          // switch still continues THIS session with the same last prompt —
          // Polyth never picks the replacement model itself.
          const failed = proj.status === "failed" && (options.model || options.harness);
          const last = failed ? await latestUserMessage(sessionId) : undefined;
          if (!last?.text.trim()) {
            throw Object.assign(new Error("no pending resume"), { code: "no-resume" });
          }
          return {
            plan: {
              text: last.text,
              ...(last.attachments
                ? { attachments: last.attachments as unknown as AttachmentRef[] }
                : {}),
              ...(last.memory ? { memory: last.memory } : {}),
              ...(options.model ? { model: options.model } : {}),
              ...(options.harness ? { harness: options.harness } : {}),
            },
            // A harness switch continues on another runtime's context.
            compact: options.compact === true && !options.harness,
          };
        }
        const last = await latestUserMessage(sessionId);
        if (!last || last.seq !== proj.resume.userMessageSeq || !last.text.trim()) {
          await clearResume(sessionId, "user");
          throw Object.assign(new Error("resume target is stale"), { code: "no-resume" });
        }
        const compact = (options.compact ?? proj.resume.compactFirst === true) && !options.harness;
        await clearResume(sessionId, options.model || options.harness ? "model-switch" : "resumed");
        return {
          plan: {
            text: last.text,
            ...(last.attachments
              ? { attachments: last.attachments as unknown as AttachmentRef[] }
              : {}),
            ...(last.memory ? { memory: last.memory } : {}),
            // A chosen route without a chosen model intentionally lets its
            // adapter resolve its own default. Never carry the old harness's
            // model across a route boundary and have it fail post-switch.
            ...(options.model ?? (options.harness ? undefined : proj.model)
              ? { model: options.model ?? proj.model }
              : {}),
            ...(options.harness ? { harness: options.harness } : {}),
          },
          // A harness switch continues on another runtime's context.
          compact,
        };
      });
      const { plan, compact } = prepared;
      if (compact) {
        // A native compaction can outlast the proxy's read timeout. The
        // timeline's "Compacting…" row carries its progress; the resend follows.
        void compactBeforeResume(sessionId, plan.model)
          .then(() => service.send(sessionId, { ...plan, autoResume: true }))
          .catch((error: unknown) => {
            console.error(`[polyth] resume after compaction failed for ${sessionId}`, error);
          });
        return { queued: true };
      }
      return service.send(sessionId, { ...plan, autoResume: true });
    },

    // Fork: backend branch is prepared FIRST; the canonical
    // child (prefix + projection + one lineage marker) publishes in a single
    // store transaction only after the backend id is verified. Failure at any
    // stage leaves the source selected and creates no optimistic child.
    async fork(sessionId, atSeq): Promise<ForkResult> {
      return withSessionLock(sessionId, async () => {
        const existing = await store.projection(sessionId);
        if (existing?.isolation || existing?.workspace?.repositories.some((row) => row.isolation)) {
          throw Object.assign(new Error("isolated sessions cannot be forked"), { code: "conflict" });
        }
        const { proj, events, settled } = await forkSource(sessionId);
        assertHasAgent(proj);
        if (proj.isolation) throw Object.assign(new Error("Merge or discard isolation before forking its workspace"), { code: "conflict" });
        const eff = effectiveHistory(events);
        let draft: ForkDraft | undefined;
        let prefix: SessionEvent[];
        if (atSeq !== undefined) {
          // Per-message fork: the child prefix ends strictly BEFORE the target
          // user message; the excluded prompt returns only as an editable draft.
          if (!Number.isSafeInteger(atSeq) || atSeq <= 0) {
            throw Object.assign(new Error("atSeq must be a positive event sequence"), { code: "invalid-input" });
          }
          if (eff.rewind) {
            throw Object.assign(new Error("restore or replace the current rewind first"), { code: "conflict" });
          }
          const target = eff.events.find((ev) => ev.seq === atSeq);
          if (!target) throw Object.assign(new Error("fork event not found"), { code: "not-found" });
          if (target.type !== "user/message") {
            throw Object.assign(new Error("fork target must be a user message"), { code: "invalid-input" });
          }
          const d = target.data as { raw?: unknown; text?: unknown; attachments?: unknown; memory?: unknown };
          draft = {
            text: typeof d.raw === "string" ? d.raw : typeof d.text === "string" ? d.text : "",
            ...(Array.isArray(d.attachments) && d.attachments.length
              ? { attachments: d.attachments as AttachmentRef[] }
              : {}),
            ...(d.memory !== undefined ? { memory: storedMemoryNarrowing(d.memory) } : {}),
          };
          prefix = eff.events.filter((ev) => ev.seq < atSeq);
        } else {
          // Whole-session fork: the complete effective history at the locked
          // source tail; no draft.
          prefix = eff.events;
        }
        const copiedThroughSeq = prefix.length > 0 ? prefix[prefix.length - 1]!.seq : 0;
        const history = deriveMessages(prefix);

        const forkId = randomUUID();
        const project = await projects.get(proj.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        const forkCwd = await executionCwd(proj, project);
        if (await isolationOwnerAt(forkCwd, sessionId)) {
          throw Object.assign(new Error("an active isolation reserves this workspace"), { code: "conflict" });
        }
        // ensureWired (not a bare runtime lookup): after a server restart the
        // adapter has no canonical→backend mapping yet, and branchSession must
        // resolve the SOURCE session's backend id to fork from it.
        // A busy or recovering source is never wired or branched: its
        // runtime is in use or unproven. A runtime that cannot be reached at
        // all is no reason to refuse either; the child starts its own. An
        // empty prefix has nothing to branch, so the source's runtime is not
        // even started for it.
        const rt = settled && history.length > 0
          ? await ensureWired(sessionId, proj).catch((error: unknown) => {
              console.warn(`[polyth] fork of ${sessionId} continues without its runtime: ${materializationLogText(error instanceof Error ? error.message : error)}`);
              return undefined;
            })
          : undefined;
        const title = `${proj.title} (fork)`;
        const target: CreateSessionInput & { sessionId: string; cwd: string } = {
          projectId: proj.projectId, title, titleSource: "manual", sessionId: forkId, cwd: forkCwd,
          ...(proj.workspace ? { workspace: proj.workspace } : {}),
          ...(proj.model ? { model: proj.model } : {}),
          ...(proj.agent ? { agent: proj.agent } : {}),
        };
        // A runtime that can branch natively gets an exact native copy. Every
        // other runtime (Claude Code, Pi, ACP…) — and a native branch that
        // refuses because its history no longer matches Polyth's — gets a
        // continuity fork: the canonical prefix is published exactly, and the
        // child's first prompt hands it to a fresh native session, as a
        // Snapshot import or harness switch does. The native session is never
        // told it holds history it does not. The same fork serves a source
        // that is busy, recovering or without a reachable runtime.
        //
        // An empty prefix (Fork and edit on the first prompt) asks no runtime
        // for anything: the child is a new chat whose own runtime creates its
        // native session on first send. Creating it here would run on the
        // SOURCE's runtime, and a runtime that holds one native session per
        // chat (every ACP harness) would then point the source's next prompt
        // at the child's conversation and share one agent between both chats.
        const nativeBranch = rt !== undefined && history.length > 0
          && Boolean(rt.branchSession || rt.branchSessionOperation)
          && (await Promise.resolve(rt.capabilities?.()).catch(() => undefined))?.fork !== false;
        if (!rt || !nativeBranch) {
          return publishContinuityFork({
            sessionId, proj, forkId, title, prefix, carriesDialogue: history.length > 0, copiedThroughSeq, draft, atSeq,
          });
        }
        const prepared = await broadcastTail(sessionId, () => durable.prepareOperation({
          sessionId,
          mutationKind: "session-fork",
          intentEvent: {
            type: "session/fork-intended",
            data: {
              childSessionId: forkId,
              copiedThroughSeq,
              ...(atSeq !== undefined ? { sourceAtSeq: atSeq } : {}),
            },
            ignorable: true,
          },
        }));
        const outcome = await runPreparedOperation<{ backendSessionId: string }, string>(
          prepared.operation,
          (operationId) => rt.branchSessionOperation
            ? rt.branchSessionOperation({
                sourceSessionId: sessionId,
                target,
                history,
              }, operationId)
            : rt.branchSession!({
                sourceSessionId: sessionId,
                target,
                history,
              }),
          (backendSessionId) => ({ backendSessionId }),
        );
        // A definitive refusal made no branch, so the continuity fork is
        // still exact for Polyth's history. An unknown outcome must reconcile
        // and never triggers a second mutation.
        if (
          outcome.kind === "rejected"
          && (outcome.code === "history-mismatch" || outcome.code === "unsupported" || outcome.code === "capability-unsupported")
        ) {
          return publishContinuityFork({
            sessionId, proj, forkId, title, prefix, carriesDialogue: true, copiedThroughSeq, draft, atSeq,
          });
        }
        if (outcome.kind !== "confirmed") {
          if (outcome.kind === "unknown") {
            await updateProjection(sessionId, { status: "unknown" });
            scheduleReconciliation(sessionId, proj, rt, "fork-outcome-unknown");
          }
          throw outcomeError(outcome);
        }
        const backendSessionId = outcome.value.backendSessionId;

        const now = Date.now();
        // A fork belongs to whoever forked it, and the source's running work
        // stays with the source (`forkableProjection`).
        const projection: SessionProjection = {
          ...forkableProjection(proj), id: forkId, parentId: sessionId, forkOf: sessionId, title,
          status: "reconciling",
          createdAt: now,
          updatedAt: now,
          backendSessionId,
          runtimeBinding: await newRuntimeBinding(rt, backendSessionId, forkCwd, "copied"),
        };
        const markerData: SessionForkedData = {
          fromSessionId: sessionId,
          ...(atSeq !== undefined ? { sourceAtSeq: atSeq } : {}),
          copiedThroughSeq,
          ...(draft ? { draft } : {}),
        };
        let published: ChildSnapshotResult;
        try {
          if (store.publishChildSession) {
            published = await store.publishChildSession({
              childSessionId: forkId,
              events: prefix.map((ev) => ({
                time: ev.time, type: ev.type, data: ev.data,
                ...(ev.ignorable ? { ignorable: true as const } : {}),
                ...(ev.surfaceOp ? { surfaceOp: ev.surfaceOp } : {}),
                ...(ev.producerPlugin ? { producerPlugin: ev.producerPlugin } : {}),
                sourceSeq: ev.seq,
              })),
              projection,
              marker: { type: "session/forked", data: markerData as unknown as JsonObject, ignorable: true },
            });
          } else {
            // Fallback for stores without the atomic child-snapshot seam:
            // same content, same provenance, without single-transaction wrap.
            const copied: SessionEvent[] = [];
            for (const ev of prefix) {
              copied.push(await store.append(forkId, ev.type, ev.data, {
                ...(ev.ignorable ? { ignorable: true } : {}),
                ...(ev.surfaceOp ? { surfaceOp: ev.surfaceOp } : {}),
                sourceEventSeqs: [ev.seq],
              }));
            }
            await store.upsertProjection(projection);
            const marker = await store.append(
              forkId, "session/forked", markerData as unknown as JsonObject, { ignorable: true },
            );
            published = { events: copied, marker };
          }
        } catch (err) {
          // The branch mutation is confirmed and durably identified. Do not
          // issue an unowned best-effort delete outside the outcome machine.
          throw err;
        }
        wire(forkId, rt);
        // append-before-broadcast: nothing above was visible; everything below
        // reflects only the committed transaction.
        for (const ev of published.events) broadcast.event(ev);
        broadcast.event(published.marker);
        publishProjection(projection);
        if (typeof (rt as ReliabilityRuntime).reconcile === "function") {
          await reconcileSession(
            forkId,
            projection,
            rt,
            "session-forked",
          );
        } else if (typeof (rt as ReliabilityRuntime).endpoint !== "function") {
          await updateProjection(forkId, { status: "idle" });
        } else {
          await updateProjection(forkId, { status: "unknown" });
        }
        return {
          id: forkId,
          fromSessionId: sessionId,
          ...(atSeq !== undefined ? { sourceAtSeq: atSeq } : {}),
          ...(draft ? { draft } : {}),
        };
      });
    },

    async rewind(sessionId, atSeq, options): Promise<SessionEvent> {
      const marker = await withSessionLock(sessionId, async () => {
        const { proj, events, settled } = await rewindSource(sessionId);
        assertHasAgent(proj);
        if (!Number.isSafeInteger(atSeq) || atSeq <= 0) {
          throw Object.assign(new Error("atSeq must be a positive event sequence"), { code: "invalid-input" });
        }
        const eff = effectiveHistory(events);
        // Repeated clicks (or two browser tabs) can enqueue the same rewind
        // before the first marker reaches the client. Reuse that committed
        // marker instead of turning an already-successful action into a
        // misleading conflict.
        if (eff.rewind?.atSeq === atSeq) {
          const existing = events.find((ev) =>
            ev.seq === eff.rewind!.markerSeq && ev.type === "session/rewound");
          if (existing) return existing;
        }
        // Only a VISIBLE user message or a person's own answer to a question
        // is a valid target — a prompt inside a previously replaced tail no
        // longer exists in effective history.
        const target = eff.events.find((ev) => ev.seq === atSeq);
        if (!target) throw Object.assign(new Error("rewind event not found"), { code: "not-found" });
        if (target.type !== "user/message" && !rewindableAnswer(eff.events, target, sessionId)) {
          throw Object.assign(new Error("rewind target must be a user message or a question answer"), { code: "invalid-input" });
        }
        if (options?.files === "restore") assertFilesWritable(proj, settled);
        // A revert to an earlier message while one stands replaces it: the
        // standing one is restored first (its files put back too), so the new
        // marker hides everything from the earlier message on and its own
        // Restore brings all of it back.
        if (eff.rewind) {
          const standing = rolledBackFiles(events, eff.rewind.markerSeq);
          let restoredFiles: { restored: number; kept: number } | undefined;
          if (standing) {
            assertFilesWritable(proj, settled);
            if (turnActive(sessionId)) {
              throw Object.assign(new Error("stop the running turn before restoring files"), { code: "conflict" });
            }
            const context = await restoreFilesContext(proj, standing);
            if (context) {
              const result = await context.service.applyRestore(context.input);
              restoredFiles = { restored: result.restored, kept: result.kept };
            } else {
              restoredFiles = { restored: 0, kept: standing.paths?.length ?? standing.restored };
            }
          }
          await appendAndBroadcast(sessionId, "session/rewind-cleared", {
            rewindSeq: eff.rewind.markerSeq,
            reason: "rewound-again",
            ...(restoredFiles ? { files: restoredFiles } : {}),
          });
        }
        // The marker carries no prompt copy: the target user/message already
        // owns raw text and attachments, and the draft derives from replay.
        // A harness hint guessed the reply that the rewind just removed.
        // Files first: if putting them back fails, the conversation stays as
        // it was, so the marker never claims a rollback the disk did not get.
        let files: RewindFilesOutcome | undefined;
        if (options?.files === "restore") {
          files = await rollBackFiles(sessionId, proj, atSeq);
        } else if (options?.files === "keep") {
          files = { mode: "kept", restored: 0, kept: 0 };
        }
        clearPromptSuggestion(sessionId);
        return appendAndBroadcast(sessionId, "session/rewound", {
          atSeq,
          ...(files ? { files: files as unknown as JsonObject } : {}),
        });
      });
      prepareRewoundRuntime(sessionId);
      return marker;
    },

    async previewRewindFiles(sessionId, atSeq): Promise<RewindFilesPreview> {
      if (!Number.isSafeInteger(atSeq) || atSeq <= 0) {
        throw Object.assign(new Error("atSeq must be a positive event sequence"), { code: "invalid-input" });
      }
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      let events = await store.events(sessionId);
      const running = turnActive(sessionId);
      const unavailable = (reason: RewindFilesUnavailableReason): RewindFilesPreview =>
        ({ available: false, reason, turnRunning: running, restore: [], keep: [] });
      // A recovering chat may still be executing: its revert leaves files be.
      const reconciliation = await durable.reconciliation(sessionId);
      if (proj.status === "reconciling" || proj.status === "epoch-pending" || proj.status === "unknown"
        || reconciliation?.state === "reconciling" || reconciliation?.state === "blocked"
        || await blockingOperation(sessionId)) {
        return unavailable("mid-turn");
      }
      // A revert to an earlier message restores the standing one first, so
      // preview the turns as they will be then.
      const standing = activeRewind(events);
      if (standing && standing.atSeq !== atSeq) {
        const last = events.at(-1)!;
        events = [...events, {
          ...last,
          id: randomUUID(),
          seq: last.seq + 1,
          type: "session/rewind-cleared",
          data: { rewindSeq: standing.markerSeq },
          ignorable: true,
        }];
      }
      const context = await rewindFilesContext(proj, events, atSeq);
      if (!context.ok) return unavailable(context.reason);
      let turns = context.turns;
      if (context.runningPromptSeq !== undefined) {
        // The running turn has no `after` yet: preview against the files as
        // they are now. Its real `after` replaces this ref when it stops.
        const provisional = await context.service.capture({
          cwd: context.cwd,
          sessionId,
          promptSeq: context.runningPromptSeq,
          phase: "after",
          budgetMs: CHECKPOINT_AFTER_BUDGET_MS,
        });
        if (!("commit" in provisional)) return unavailable("no-snapshot");
        turns = turns.map((turn) => turn.promptSeq === context.runningPromptSeq ? { ...turn, after: provisional.commit } : turn);
      }
      const plan = await context.service.previewRewind({ cwd: context.cwd, sessionId, turns });
      return { ...plan, turnRunning: running };
    },

    async clearRewind(sessionId): Promise<SessionEvent> {
      const cleared = await withSessionLock(sessionId, async () => {
        const { proj, events, settled } = await rewindSource(sessionId);
        const rewind = activeRewind(events);
        if (!rewind) throw Object.assign(new Error("session has no active rewind"), { code: "conflict" });
        const rolled = rolledBackFiles(events, rewind.markerSeq);
        let files: { restored: number; kept: number } | undefined;
        if (rolled) {
          assertFilesWritable(proj, settled);
          if (turnActive(sessionId)) {
            throw Object.assign(new Error("stop the running turn before restoring files"), { code: "conflict" });
          }
          const context = await restoreFilesContext(proj, rolled);
          if (context) {
            const result = await context.service.applyRestore(context.input);
            files = { restored: result.restored, kept: result.kept };
          } else {
            files = { restored: 0, kept: rolled.paths?.length ?? rolled.restored };
          }
        }
        return appendAndBroadcast(sessionId, "session/rewind-cleared", {
          rewindSeq: rewind.markerSeq,
          ...(files ? { files } : {}),
        });
      });
      // Messages queued before the revert waited behind its marker.
      void dispatchQueue(sessionId);
      return cleared;
    },

    async previewRewindRestore(sessionId): Promise<RewindRestorePreview> {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const events = await store.events(sessionId);
      const rewind = activeRewind(events);
      if (!rewind) throw Object.assign(new Error("session has no active rewind"), { code: "conflict" });
      const rolled = rolledBackFiles(events, rewind.markerSeq);
      if (!rolled) return { restore: 0, keep: [] };
      const context = await restoreFilesContext(proj, rolled);
      if (!context) return { restore: 0, keep: (rolled.paths ?? []).map((path) => ({ path, reason: "unsupported" as const })) };
      return context.service.previewRestore(context.input);
    },

    async runVaultCommand(input) {
      // Validate under the session lock, but run outside it: the command may
      // take minutes, and Stop/abort and the turn's own events need the lock.
      // ponytail: Stop does not kill the command; it ends at its own timeout.
      const { proj, project, cmd, envRefs, shellName, space } = await withSessionLock(input.sessionId, async () => {
        if (agentBetaEnabled()) {
          throw Object.assign(new Error(AGENT_BETA_READ_ONLY_MESSAGE), { code: "forbidden" });
        }
        const proj = await store.projection(input.sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        assertIsolationExecutable(proj);
        if (!deps.shell) throw Object.assign(new Error("composer shell unavailable"), { code: "unsupported" });
        // A guarded account has no shell access on any boundary (the session
        // facade refuses runShell the same way).
        if (input.actorUserId && guardrailsForUser(input.actorUserId)) {
          throw Object.assign(new Error("Shell commands are not available for this account"), { code: "forbidden" });
        }
        const cmd = input.command.trim();
        if (!cmd || cmd.length > 8_000 || cmd.includes("\0")) {
          throw Object.assign(new Error("shell command required (\u22648000 chars)"), { code: "invalid-input" });
        }
        // The same union the approval card showed and was judged by.
        const envRefs = vaultRunRefs(cmd, input.refs);
        const shellName = vaultRunShell(input.shell, deps.shell.platform);
        if (envRefs.length === 0) {
          throw Object.assign(new Error("no Vault env refs; run it in your own shell"), { code: "invalid-input" });
        }
        if (permissions.evaluate("shell", [cmd], proj.projectId, proj.id) === "deny") {
          throw Object.assign(new Error("Command denied by the shell permission policy."), { code: "forbidden" });
        }
        const project = await projects.get(proj.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        // No HTTP request carries a Space here (the composer shell gets one
        // from the scoped facade). Enter the session's own Space as the
        // acting person, so the routed Vault resolves and redacts the same
        // entries the composer shell would, never the legacy root store.
        const space = deps.vaultSpace?.({
          spaceId: proj.spaceId ?? project.spaceId,
          ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
        });
        return { proj, project, cmd, envRefs, shellName, space };
      });
      const run = () => runBoundedShellCommand({
        proj,
        project,
        command: cmd,
        envRefs,
        ...(shellName ? { shellName } : {}),
        ...(input.actorUserId ? { actorUserId: input.actorUserId } : {}),
        timeoutMs: input.timeoutMs,
      });
      return space ? runWithSecureSafeSpace(space, run) : run();
    },

    async runShell(sessionId, command, person) {
      return withSessionLock(sessionId, async () => {
        if (agentBetaEnabled()) {
          throw Object.assign(new Error(AGENT_BETA_READ_ONLY_MESSAGE), { code: "forbidden" });
        }
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        assertHasAgent(proj);
        assertIsolationExecutable(proj);
        if (!deps.shell) throw Object.assign(new Error("composer shell unavailable"), { code: "unsupported" });
        if (turnActive(sessionId) || proj.status === "working" || proj.status === "waiting") {
          throw Object.assign(new Error("cannot run a composer shell command during an active turn"), { code: "conflict" });
        }
        const cmd = command.trim();
        if (!cmd || cmd.length > 8_000 || cmd.includes("\0")) {
          throw Object.assign(new Error("shell command required (≤8000 chars)"), { code: "invalid-input" });
        }
        const callId = `shell_${randomUUID()}`;
        // The person typed and sent this command; that send is the consent, so
        // an `ask` verdict runs it without a second confirmation. An explicit
        // deny rule still wins. Accounts without shell access are refused
        // before reaching here (accountGuardrails). Logs written before this
        // change may still hold a pending composer-shell request; its reply
        // path in replyPermission stays.
        const verdict = permissions.evaluate("shell", [cmd], proj.projectId, sessionId);
        if (verdict === "deny") {
          await finishShell(sessionId, proj, cmd, callId, true);
          return { callId, status: "rejected" };
        }
        await finishShell(sessionId, proj, cmd, callId, false, person?.userId);
        return { callId, status: "completed" };
      });
    },

    async archive(sessionId) {
      takeBackHoldsOf(sessionId);
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (proj.status === "archived") return; // idempotent: no duplicate events
      const { bySessionId, cleanup, held } = sessionArchives.getStore() ?? {};
      const unfinished = turnActive(sessionId) || proj.status === "working" || proj.status === "waiting" || !!proj.paused;
      await appendAndBroadcast(
        sessionId,
        "session/archived",
        {
          ...(cleanup ? { by: "system" } : bySessionId ? { bySessionId } : { by: "person" }),
          ...(unfinished ? { unfinished } : {}),
        },
        { ignorable: true },
      );
      // Release the dispatch slot when idle so the archived projection
      // broadcast overlays empty live occupancy/commands. A mid-turn archive
      // stays wired: model-visible content must keep landing in the log until
      // the turn stops; ensureWired re-wires lazily after a restore.
      const releaseNow = !turnActive(sessionId);
      if (releaseNow) await unwire(sessionId);
      await updateProjection(sessionId, { status: "archived" });
      // Outside this archive's context: what a watcher does next is its own.
      const tell = () => sessionArchives.exit(() => deps.notify?.archived?.(sessionId));
      if (held) held.push(tell);
      else tell();
      // A pending provider-limit resume goes with the archive, as with Stop.
      await clearResume(sessionId, "user");
      // An archived session runs no further turns, so its cached tool output can
      // only ever be released by the TTL. Release it with the archive.
      deps.outputCache?.clear(sessionId);
      // Unwiring alone leaves a session-lifetime process (Claude, Pi, Codex…)
      // running until shutdown: it is no longer in the idle sweep's view.
      // A turn still running keeps it until its stop; one that stopped while
      // the status was being written is released here.
      if (releaseNow || !turnActive(sessionId)) {
        if (!releaseNow) await unwire(sessionId);
        await releaseArchivedResources(sessionId);
      } else {
        await stopArchivedTurnWaitingOnPerson(sessionId);
      }
    },
    async restore(sessionId) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (proj.status !== "archived") return; // idempotent
      await appendAndBroadcast(sessionId, "session/restored", {}, { ignorable: true });
      await applyProjection(sessionId, (current) => ({ ...current, status: "idle", updatedAt: Date.now() }), { unarchive: true });
    },

    // Hard delete: destructive intent is confirmed
    // upstream (the UI confirms running/pending sessions before calling this).
    // Runs under the per-session lock so it can never interleave with a turn
    // callback; an attached running turn is aborted before the log is removed.
    async delete(sessionId, options) {
      takeBackHoldsOf(sessionId);
      await withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (options?.expectedLastEventSeq !== undefined) {
          const latestSeq = await store.latestSeq(sessionId);
          if (latestSeq !== options.expectedLastEventSeq) {
            throw Object.assign(new Error("session changed before deletion"), { code: "conflict" });
          }
        }
        if (options?.expectedUpdatedAt !== undefined && proj.updatedAt !== options.expectedUpdatedAt) {
          throw Object.assign(new Error("session metadata changed before deletion"), { code: "conflict" });
        }
        const active = turnActive(sessionId);
        const project = await projects.get(proj.projectId);
        if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
        // Deletion must remain available when a checkout vanished. Retain
        // exact canonical authority evidence; never substitute another root.
        const executionRow = proj.workspace?.repositories.find((row) => row.repositoryId === proj.workspace?.executionRepositoryId);
        const cwd = executionRow?.state === "missing" || proj.worktreeState === "missing"
          ? proj.runtimeBinding?.location.directory ?? executionRow?.path ?? proj.worktreePath ?? project.path
          : await executionCwd(proj, project);
        // Explicit hard-delete is a canonical operation, not runtime
        // recovery. Use an already attached runtime for best-effort abort and
        // upstream deletion, but never construct/rebind one solely to obtain
        // a release receipt. The tombstone below fences late observations
        // from an executor whose release remains unknown.
        const rt = sessionRuntime.get(sessionId);
        let runtimeRetired = false;
        let workspaceExecutionReleased = false;
        let releasedWorkspaceCwd: string | undefined;
        let releasedWorkspaceHarnessId: string | undefined;
        const retireReleasedWorkspace = async () => {
          if (!workspaceExecutionReleased || runtimeRetired) return;
          await unwire(sessionId);
          lastTurnId.delete(sessionId);
          admitting.delete(sessionId);
          if (runtimes.retireSession) await runtimes.retireSession(sessionId);
          else runtimes.forgetSession?.(sessionId);
          runtimeRetired = true;
          if (releasedWorkspaceCwd && releasedWorkspaceHarnessId) {
            try {
              await deps.onHarnessTargetReleased?.({
                sessionId,
                projectId: proj.projectId,
                cwd: releasedWorkspaceCwd,
                harnessId: releasedWorkspaceHarnessId,
              });
            } catch {
              // Volatile provisioning cleanup cannot undo a proven execution
              // release or make the owned directory unsafe to remove.
            }
          }
        };
        if (proj.isolation || proj.workspace?.repositories.some((row) => row.isolation)) {
          if (!deps.cleanupSessionResources) {
            throw Object.assign(new Error("isolated workspace cleanup is unavailable"), {
              code: "unsupported",
            });
          }
          let releaseCompleted = false;
          try {
            await deps.cleanupSessionResources({
              projection: proj,
              releaseExecution: async (releaseCwd) => {
                if (releaseCompleted) return;
                const released = await proveCheckoutExecutionReleased({
                  projection: proj,
                  runtime: rt,
                  cwd: releaseCwd,
                  operation: "session-delete-workspace-release",
                });
                if (released) {
                  workspaceExecutionReleased = true;
                  releasedWorkspaceCwd = released.cwd;
                  releasedWorkspaceHarnessId = released.harnessId;
                }
                releaseCompleted = true;
              },
            });
          } catch (error) {
            // Once a provider proved release, keeping its facade wired would
            // misrepresent a dead execution even if later Git cleanup failed.
            // The durable session remains and a retry can resume cleanup from
            // the exact same ownership checks and release operation id.
            if (workspaceExecutionReleased) {
              try { await retireReleasedWorkspace(); } catch (retireError) {
                console.error(`[polyth] released isolation runtime retirement failed for ${sessionId}`, retireError);
              }
            }
            throw error;
          }
        }
        if (active && rt && !workspaceExecutionReleased) {
          const abortPrepared = await broadcastTail(sessionId, () => durable.prepareOperation({
            sessionId,
            mutationKind: "turn-abort",
            intentEvent: {
              type: "turn/abort-requested",
              data: { reason: "session-delete" },
              ignorable: true,
            },
          }));
          await runPreparedOperation<Record<string, never>, void>(
            abortPrepared.operation,
            (operationId) => rt.abortOperation
              ? rt.abortOperation(sessionId, operationId)
              : rt.abort(sessionId),
            () => ({}),
          );
        }
        // Drop callbacks only after package cleanup admission succeeds. A
        // rejected ownership check therefore leaves the surviving session
        // wired. Any synchronous abort callback queued behind this lock is
        // invalidated before it can append to the soon-tombstoned log.
        await unwire(sessionId);
        lastTurnId.delete(sessionId);
        admitting.delete(sessionId);
        await retireReleasedWorkspace();
        let binding: RuntimeSessionBinding | undefined;
        let upstreamDeletionAllowed = !workspaceExecutionReleased;
        if (rt && !workspaceExecutionReleased) {
          try {
            binding = await runtimeBinding(rt, proj, cwd);
          } catch (error) {
            if ((error as { code?: string }).code !== "binding-mismatch") throw error;
            // The runtime may now identify a different backend. Delete this
            // canonical record, but never send its old backend ID there.
            upstreamDeletionAllowed = false;
          }
        }
        const deletionBinding = binding ?? (proj.runtimeBinding && proj.backendSessionId
          ? {
              canonicalSessionId: sessionId,
              backendSessionId: proj.backendSessionId,
              authorityId: proj.runtimeBinding.authorityId,
              generation: proj.runtimeBinding.generation,
              location: proj.runtimeBinding.location,
            }
          : proj.backendSessionId
            ? {
                canonicalSessionId: sessionId,
                backendSessionId: proj.backendSessionId,
                authorityId: `legacy:${proj.projectId}:${cwd}`,
                generation: 0,
                location: { directory: cwd },
              }
            : undefined);
        const deletion = await durable.prepareSessionDeletion({
          binding: {
            canonicalSessionId: sessionId,
            authorityId: deletionBinding?.authorityId ?? `legacy:${proj.projectId}:${cwd}`,
            generation: deletionBinding?.generation ?? 0,
            location: deletionBinding?.location ?? { directory: cwd },
            // An unknown create has no protocol-proven backend id. Retaining
            // the canonical id still prevents canonical resurrection; Agent F
            // must supply operation lookup to bind an unknown backend child.
            backendSessionId: deletionBinding?.backendSessionId ?? `unknown:${sessionId}`,
          },
        });
        factsCache.delete(sessionId);
        turnToolsCache.delete(sessionId);
        publishDelegatedChildRemoved(proj);
        // A chat with no project keeps its files in a folder of its own, which
        // goes with it. A leftover is unreadable: no chat names it any more.
        const chatDirectory = project?.people ? roomChatFolder(project, sessionId) : undefined;
        if (chatDirectory) {
          await rm(chatDirectory, { recursive: true, force: true })
            .catch((error: unknown) => console.warn(`[polyth] attachments of deleted chat ${sessionId} were not removed`, error));
        }
        await claimOperation(deletion.operation);
        let outcome: MutationOutcome<Record<string, never>>;
        if (
          !upstreamDeletionAllowed
          || (!rt?.discardSession && !rt?.discardSessionOperation)
          || !proj.backendSessionId
        ) {
          outcome = {
            kind: "unknown",
            operationId: deletion.operation.operationId,
            message: workspaceExecutionReleased
              ? "runtime execution was released before upstream session deletion"
              : upstreamDeletionAllowed
                ? "runtime cannot prove upstream session deletion"
                : "runtime identity changed; upstream session deletion was not attempted",
          };
        } else {
          try {
            const value = await boundedRuntimeAwait<
              void | MutationOutcome<Record<string, never>>
            >(
              rt.discardSessionOperation
                ? rt.discardSessionOperation(sessionId, deletion.operation.operationId)
                : rt.discardSession!(sessionId),
              deletion.operation.operationId,
            );
            outcome = isMutationOutcome<Record<string, never>>(value)
              ? value
              : {
                  kind: "unknown",
                  operationId: deletion.operation.operationId,
                  message: "legacy best-effort deletion has no authoritative receipt",
                };
          } catch {
            outcome = {
              kind: "unknown",
              operationId: deletion.operation.operationId,
              message: "runtime did not provide a definitive deletion outcome",
            };
          }
        }
        await settleOperation(deletion.operation, outcome);
        spawnTelemetry.forget(sessionId);
        clearPromptSuggestion(sessionId);
        // A closed session can never page its cached outputs again; release the
        // memory with it rather than waiting out the turn TTL.
        deps.outputCache?.clear(sessionId);
        if (!runtimeRetired) {
          if (runtimes.retireSession) await runtimes.retireSession(sessionId);
          else runtimes.forgetSession?.(sessionId);
        }
        if (outcome.kind === "confirmed") {
          await durable.retireDeletionTombstone(sessionId, { kind: "confirmed" });
        }
        try {
          await deps.onSessionReleased?.({ sessionId, projectId: proj.projectId, cwd });
        } catch {
          // Provisioning cleanup must not revive a deleted session.
        }
        try {
          await deps.onSessionDeleted?.(sessionId, proj);
        } catch {
          // Bookkeeping left behind is only stale; the session is gone either way.
        }
      });
      // No event can tell a deleted chat's call that it is over.
      for (const [requestId, pending] of pendingAgentToolPermissions) {
        if (!pending.outgoing || pending.sessionId !== sessionId) continue;
        pendingAgentToolPermissions.delete(requestId);
        pending.resolve("deny");
      }
    },

    async rename(sessionId, title) {
      return withSessionLock(sessionId, async () => {
        const t = title.trim();
        if (!t || t.length > 200) throw Object.assign(new Error("title required (≤200 chars)"), { code: "invalid-input" });
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        // A manual rename settles the naming intent: a later (or delayed)
        // OpenCode title event must not overwrite the user's explicit choice.
        clearAutomaticTitleTracking(sessionId);
        await appendAndBroadcast(sessionId, "session/metadata-changed", { title: t }, { ignorable: true });
        await updateProjection(sessionId, { title: t, titleSource: "manual" });
      });
    },

    async requestAutomaticTitle(sessionId, request) {
      if (!request.trim()) return;
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (!isPlaceholderTitle(proj.title, sessionId) || autoTitleRequested.has(sessionId)) return;
      const policy = await resolveAutomaticTitlePolicy(sessionId);
      const current = await store.projection(sessionId);
      if (!current || !isPlaceholderTitle(current.title, sessionId) || autoTitleRequested.has(sessionId)) return;
      autoTitleRequested.add(sessionId);
      autoTitlePrompt.set(sessionId, request);
      // No conversational turn names this session, so there is no native
      // title to wait for: the package (or the prompt fallback) owns it now.
      titleFallbackClaimed.add(sessionId);
      await applyPromptTitleFallback(sessionId, policy !== undefined);
    },

    async organize(sessionId, patch: SessionOrganizePatch, person?: SessionPersonScope) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const next: Partial<SessionProjection> = {};
      // A person's pin is their own; folders and labels stay shared.
      const personalPin = person && store.setPersonPin && patch.pinned !== undefined;
      if (patch.folderId !== undefined) {
        if (patch.folderId === null) {
          next.folderId = undefined;
        } else {
          if (!deps.org) throw Object.assign(new Error("folders unavailable"), { code: "unsupported" });
          const folders = await deps.org.folderList(proj.projectId);
          if (!folders.some((f) => f.id === patch.folderId)) {
            // absent or cross-project — both are rejected the same way
            throw Object.assign(new Error("folder not found in this project"), { code: "invalid-input" });
          }
          next.folderId = patch.folderId;
        }
      }
      if (patch.labelIds !== undefined) next.labelIds = patch.labelIds;
      if (patch.pinned !== undefined) {
        if (patch.pinned === null) {
          next.pinned = undefined;
        } else {
          const position = patch.pinned.position;
          if (!Number.isSafeInteger(position) || position < 0 || position > 100_000) {
            throw Object.assign(new Error("pin position must be an integer from 0 to 100000"), { code: "invalid-input" });
          }
          next.pinned = { position };
        }
      }
      if (personalPin) {
        await store.setPersonPin!(sessionId, person!.userId, next.pinned ?? null);
        delete next.pinned;
      }
      // Pin state is organization metadata, not model-visible session history.
      if (patch.folderId !== undefined || patch.labelIds !== undefined) {
        await appendAndBroadcast(sessionId, "session/metadata-changed", {
          ...(patch.folderId !== undefined ? { folderId: patch.folderId } : {}),
          ...(patch.labelIds !== undefined ? { labelIds: patch.labelIds } : {}),
        }, { ignorable: true });
      }
      // folderId: undefined must actually clear the stored key
      const current = await store.projection(sessionId);
      if (!current) return;
      const merged = { ...current, ...next };
      if (patch.folderId === null) delete merged.folderId;
      if (patch.pinned === null && !personalPin) delete merged.pinned;
      await store.upsertProjection(merged);
      publishProjection(merged);
    },

    async refileFolder(projectId, fromFolderId, toFolderId) {
      let moved = 0;
      for (const proj of await store.projections(projectId)) {
        if (proj.folderId !== fromFolderId) continue;
        // Same two writes as organize: a model-invisible metadata event, then
        // the projection. The store's project projections are the authority,
        // so this also moves chats this caller cannot see.
        await appendAndBroadcast(proj.id, "session/metadata-changed",
          toFolderId === undefined ? { folderId: null } : { folderId: toFolderId },
          { ignorable: true });
        const current = await store.projection(proj.id);
        if (!current) continue;
        const merged = { ...current, ...(toFolderId === undefined ? {} : { folderId: toFolderId }) };
        if (toFolderId === undefined) delete merged.folderId;
        await store.upsertProjection(merged);
        publishProjection(merged);
        moved++;
      }
      return moved;
    },

    async markWorktreeMissing(projectId, worktreePath) {
      // TODO(attachment-cleanup-ownership): _inbox staged copies are
      // session-lifetime; remove on worktree deletion (this is the hook).
      const missingPath = resolve(worktreePath);
      for (const projection of await store.projections(projectId)) {
        const hasPath = (current: SessionProjection) => current.worktreePath && resolve(current.worktreePath) === missingPath
          || current.workspace?.repositories.some((row) => resolve(row.path) === missingPath && row.state !== "missing");
        if (!hasPath(projection)) continue;
        await withSessionLock(projection.id, async () => {
          const current = await store.projection(projection.id);
          if (!current || !hasPath(current)) return;
          const workspace = current.workspace ? cloneWorkspace(current.workspace) : undefined;
          if (workspace) {
            workspace.revision = (workspace.revision ?? 0) + 1;
            workspace.repositories = workspace.repositories.map((row) => resolve(row.path) === missingPath ? { ...row, state: "missing" } : row);
          }
          const next: SessionProjection = {
            ...current,
            ...(workspace ? { workspace } : {}),
            ...(current.worktreePath && resolve(current.worktreePath) === missingPath ? { worktreeState: "missing" as const } : {}),
            updatedAt: Date.now(),
          };
          if (!store.appendBatch) throw Object.assign(new Error("atomic workspace publication unavailable"), { code: "unsupported" });
          const events = await store.appendBatch(current.id, [{
            type: "session/workspace-unavailable", data: { path: worktreePath, ...(workspace ? { workspace: workspace as unknown as JsonObject } : {}) }, ignorable: true,
          }], { projection: next, expectedSeq: await store.latestSeq(current.id) });
          events.forEach((event) => broadcast.event(event));
          publishProjection(next);
        });
      }
    },

    async renameWorktreeBranch(sessionId, input) {
      return withSessionLock(sessionId, async () => {
        const current = await store.projection(sessionId);
        if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
        // An absent `worktreePath` names a chat on the project's own checkout.
        const sameCheckout = input.worktreePath === undefined
          ? !current.worktreePath
          : !!current.worktreePath && resolve(current.worktreePath) === resolve(input.worktreePath);
        if (!sameCheckout) {
          throw Object.assign(new Error("session worktree changed before branch rename"), { code: "conflict" });
        }
        if (current.branch === input.to) return current;
        if (current.branch !== input.from) {
          throw Object.assign(new Error("session branch changed before branch rename"), { code: "conflict" });
        }
        if (!input.to.trim() || input.to.length > 200) {
          throw Object.assign(new Error("renamed branch is invalid"), { code: "invalid-input" });
        }
        await appendAndBroadcast(sessionId, "session/worktree-branch-renamed", {
          ...(current.worktreePath ? { worktreePath: current.worktreePath } : {}),
          from: input.from,
          to: input.to,
        }, { ignorable: true, producerPlugin: "git" });
        const updated = await applyProjection(sessionId, (projection) => ({
          ...projection,
          branch: input.to,
          updatedAt: Date.now(),
        }));
        if (!updated) throw Object.assign(new Error("session not found"), { code: "not-found" });
        return updated;
      });
    },

    async releaseArchivedCheckouts(sessionId, options) {
      if (!deps.releaseArchivedCheckouts) {
        throw Object.assign(new Error("isolated workspace cleanup is unavailable"), { code: "unsupported" });
      }
      await deps.releaseArchivedCheckouts({
        sessionId,
        releaseExecution: releaseArchivedExecution,
        ...(options?.onlyEmpty ? { onlyEmpty: true } : {}),
      });
    },

    async patchIsolation(sessionId, isolation) {
      return withSessionLock(sessionId, async () => {
        const current = await store.projection(sessionId);
        if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const normalized = current.isolation && normalizeIsolation(current.isolation);
        if (normalized?.state === "corrupt" && !isDeepStrictEqual(normalized, current.isolation)
          && !isDeepStrictEqual(current.isolation, isolation)) {
          throw Object.assign(new Error("Corrupt isolation evidence requires explicit repair"), { code: "conflict" });
        }
        if (isolation && isolationNeedsRecovery(isolation.state)
          && !isolationNeedsRecovery(current.isolation?.state ?? "active")
          && (turnActive(sessionId) || isolationBlocksUserMutation(current.status))) {
          throw Object.assign(new Error("cannot start isolation transition during an active session"), { code: "conflict" });
        }
        if (isolation === null) {
          const vanished = await vanishedIsolationRelease(current);
          if (vanished) return commitWorkspaceUnderLock(sessionId, vanished.workspace, vanished.scalar, "vanished-release");
        }
        // Isolation cleanup may drop the record of an archived session whose
        // checkout is gone; anything else stays active-only.
        const archivedRelease = isolation === null && current.status === "archived";
        const workspace = current.workspace && cloneWorkspace(current.workspace);
        if (workspace) {
          workspace.repositories = workspace.repositories.map((row) => row.repositoryId === workspace.executionRepositoryId
            ? { ...row, isolation: isolation ?? undefined }
            : archivedRelease ? releaseVanishedRow(row) : row);
          workspace.revision = (workspace.revision ?? 0) + 1;
        }
        return commitWorkspaceUnderLock(sessionId, workspace, { isolation }, archivedRelease ? "archived-release" : false);
      });
    },

    async rebindWorkspace(sessionId, input) {
      return withSessionLock(sessionId, () => rebindWorkspaceUnderLock(sessionId, input));
    },

    async previewMoveToProject(sessionId, input) {
      const { root, source, target } = await loadSessionMove(sessionId, input);
      if (root.projectId === target.id) {
        return { sessionId, fromProjectId: root.projectId, toProjectId: target.id, sessionIds: [], restartsAgent: false, gains: [], loses: [] };
      }
      const family = await sessionMoveFamily(root);
      const blocked = await sessionMoveBlock(root, family, source, target);
      return {
        sessionId,
        fromProjectId: root.projectId,
        toProjectId: target.id,
        sessionIds: family.map((row) => row.id),
        restartsAgent: family.some((row) => row.status !== "archived" && row.runtimeBinding),
        gains: [],
        loses: [],
        ...(blocked ? { blocked } : {}),
      };
    },

    async moveToProject(sessionId, input, moveHooks) {
      if (!store.appendBatches) throw Object.assign(new Error("atomic session publication unavailable"), { code: "unsupported" });
      const initial = await loadSessionMove(sessionId, input);
      if (initial.root.projectId === initial.target.id) return { session: initial.root, sessionIds: [] };
      const blocked = async (state: Awaited<ReturnType<typeof loadSessionMove>>, family: readonly SessionProjection[]) => {
        const block = await sessionMoveBlock(state.root, family, state.source, state.target);
        if (block) throw Object.assign(new Error(block.message), { code: "conflict", reason: block.reason });
      };
      const destination = workspaceExecutionPath(initial.target, {
        id: sessionId, projectId: initial.target.id, workspace: createSessionWorkspace(initial.target, {}),
      });
      const initialFamily = await sessionMoveFamily(initial.root);
      await blocked(initial, initialFamily);
      // Subagents first, each under its own lock and never inside the parent's:
      // work elsewhere takes a child's lock and then its parent's. A subagent
      // released here and left behind by a later failure recovers on its next use.
      for (const row of initialFamily.slice(1).reverse()) {
        if (row.status !== "archived") await withSessionLock(row.id, () => releaseSessionForMoveUnderLock(row.id, destination));
      }
      return withSessionLock(sessionId, async () => {
        const state = await loadSessionMove(sessionId, input);
        if (state.root.projectId === state.target.id) return { session: state.root, sessionIds: [] };
        await blocked(state, await sessionMoveFamily(state.root));
        await releaseSessionForMoveUnderLock(sessionId, destination);
        const root = (await store.projection(sessionId))!;
        const family = await sessionMoveFamily(root);
        await blocked({ ...state, root }, family);
        await preserveMovedSessionMedia(family, state.source, destination);

        const move: SessionProjectMove = {
          fromProjectId: root.projectId,
          toProjectId: state.target.id,
          at: Date.now(),
          operationId: randomUUID(),
        };
        const marker: SessionProjectMovedData = {
          fromProjectId: move.fromProjectId,
          toProjectId: move.toProjectId,
          ...(state.source.name ? { fromProjectName: state.source.name } : {}),
          ...(state.target.name ? { toProjectName: state.target.name } : {}),
          rootSessionId: sessionId,
          operationId: move.operationId,
        };
        const entries: Parameters<NonNullable<typeof store.appendBatches>>[0][number][] = [];
        for (const row of family) {
          // A subagent wired again since its release: the parent's lock can't
          // stop that, so refuse instead of moving a live leg's chat.
          if (sessionRuntime.has(row.id)) {
            throw Object.assign(new Error("A subagent started working again; try once it has stopped"), { code: "conflict", reason: "busy" });
          }
          const level = await chainAutoAcceptLevel(row.id, row.spaceId, move.toProjectId, row);
          entries.push({
            sessionId: row.id,
            expectedSeq: await store.latestSeq(row.id),
            events: [{ type: SESSION_PROJECT_MOVED_EVENT, data: marker as unknown as JsonObject, ignorable: true }],
            patch: (current) => {
              const {
                folderId: _folderId, worktreePath: _worktreePath, worktreeId: _worktreeId, worktreeState: _worktreeState,
                branch: _branch, isolationMerge: _isolationMerge, promptSuggestion: _promptSuggestion,
                autoAccept: _autoAccept, autoAcceptAll: _autoAcceptAll, ...kept
              } = current;
              const binding = current.runtimeBinding;
              const execution = binding && (releasedExecutionOf(current) ?? {
                authorityId: binding.authorityId,
                generation: binding.generation,
                backendSessionId: binding.backendSessionId,
                proof: "at-rest" as const,
              });
              return {
                ...kept,
                projectId: move.toProjectId,
                workspace: { ...createSessionWorkspace(state.target, {}), revision: (current.workspace?.revision ?? 0) + 1 },
                projectMove: move,
                ...(level !== "off" ? autoAcceptFlags(level) : {}),
                ...(execution ? { releasedExecution: execution } : {}),
                ...(execution && current.status !== "archived"
                  ? { status: "epoch-pending" as const, runtimeControl: "owned" as const }
                  : {}),
                updatedAt: move.at,
              };
            },
          });
        }
        const committed = await store.appendBatches!(entries);
        try {
          moveHooks?.afterCommit?.(move, entries.map((entry) => entry.sessionId));
        } catch (error) {
          // The move is durable; the next read of each chat finishes this.
          console.error(`[polyth] resource registry did not follow the move of ${sessionId}`, error);
        }
        for (const { events, projection } of committed) {
          events.forEach((event) => broadcast.event(event));
          clearPromptSuggestion(projection.id);
          if (projection.status === "epoch-pending") recoverableOwnedEpochs.add(projection.id);
        }
        const hydrated = await Promise.all(committed.map(({ projection }) => hydrateProjection(projection)));
        // Subagents follow their parent chat, so they had its readers too.
        const readers = moveHooks?.formerReaders?.get(sessionId);
        if (broadcast.sessionAccessChanged) {
          broadcast.sessionAccessChanged(hydrated, readers ? new Map(hydrated.map((projection) => [projection.id, readers])) : undefined);
        } else {
          hydrated.forEach((projection) => broadcast.projection(projection));
        }
        return { session: hydrated[0]!, sessionIds: entries.map((entry) => entry.sessionId), operationId: move.operationId };
      });
    },

    async markRead(sessionId, seq, person?: SessionPersonScope) {
      // A person's cursor is their own; another reader's bold stays put.
      const advanced = person && store.setPersonReadCursor
        ? await store.setPersonReadCursor(sessionId, person.userId, seq)
        : store.setReadCursor ? await store.setReadCursor(sessionId, seq) : false;
      if (!advanced) return;
      const projection = await store.projection(sessionId);
      if (!projection) return;
      publishProjection(projection);
    },

    async postPersonMessage(sessionId, input, admission): Promise<PersonMessageResult> {
      const author = normalizeSessionPerson(admission?.author);
      if (!author?.userId) {
        throw Object.assign(new Error("a person message needs an author"), { code: "invalid-input" });
      }
      const text = typeof input?.text === "string" ? input.text.trim() : "";
      if (input?.chatRequest !== undefined && !isPersonChatRequestAction(input.chatRequest)) {
        throw Object.assign(new Error("chatRequest must be archive or delete"), { code: "invalid-input" });
      }
      const chatRequestAction = input?.chatRequest;
      // An attachment-only message is still a message, and so is a request
      // whose words are an optional note: text alone is not required once
      // something travels with it.
      const carriesAttachments = Array.isArray(input?.attachments) && input.attachments.length > 0;
      if (!text && !carriesAttachments && !chatRequestAction) {
        throw Object.assign(new Error("message text or an attachment is required"), { code: "invalid-input" });
      }
      if (text.length > PERSON_MESSAGE_MAX_CHARS) {
        throw Object.assign(new Error(`message text must be at most ${PERSON_MESSAGE_MAX_CHARS} characters`), { code: "invalid-input" });
      }
      const carryToAgent = input.carryToAgent === true;
      const replyToSeq = input.replyToSeq;
      const clientOperationId = typeof input.clientOperationId === "string" && input.clientOperationId.trim()
        ? input.clientOperationId.trim()
        : undefined;
      if (replyToSeq !== undefined && (!Number.isSafeInteger(replyToSeq) || replyToSeq <= 0)) {
        throw Object.assign(new Error("replyToSeq must be a positive event sequence"), { code: "invalid-input" });
      }
      const wanted: string[] = [];
      const seenMentions = new Set<string>();
      for (const raw of Array.isArray(input.mentions) ? input.mentions : []) {
        if (typeof raw !== "string" || !raw.trim() || raw === author.userId) continue;
        if (seenMentions.has(raw)) continue;
        seenMentions.add(raw);
        wanted.push(raw);
      }
      if (seenMentions.size > PERSON_MESSAGE_MAX_MENTIONS) {
        throw Object.assign(
          new Error(`a message may mention at most ${PERSON_MESSAGE_MAX_MENTIONS} people`),
          { code: "invalid-input" },
        );
      }
      const shareWith = personMessageShares(input.shareWith, author.userId);
      const requestAccessFor = [...new Set((Array.isArray(input.requestAccessFor) ? input.requestAccessFor : [])
        .filter((id) => typeof id === "string" && id.trim() && id !== author.userId))];
      if (shareWith.length > PERSON_MESSAGE_MAX_MENTIONS || requestAccessFor.length > PERSON_MESSAGE_MAX_MENTIONS) {
        throw Object.assign(
          new Error(`a message may name at most ${PERSON_MESSAGE_MAX_MENTIONS} people`),
          { code: "invalid-input" },
        );
      }
      const resultFromEvent = (event: SessionEvent): PersonMessageResult => {
        const data = event.data as { mentions?: unknown };
        const mentionIds = Array.isArray(data.mentions)
          ? data.mentions.flatMap((mention) => {
              const person = mention as { userId?: unknown } | undefined;
              return typeof person?.userId === "string" ? [person.userId] : [];
            })
          : [];
        const requested = personAccessRequestOf(event)?.people.map((person) => person.userId);
        return { seq: event.seq, mentions: mentionIds, ...(requested ? { requested } : {}) };
      };
      const findPrior = async (): Promise<SessionEvent | undefined> => {
        if (!clientOperationId) return undefined;
        if (personStateStore.personMessageByOperation) {
          return personStateStore.personMessageByOperation(sessionId, clientOperationId);
        }
        // Fallback for stores without the bounded lookup: a small window of
        // person messages is enough for an immediate retry.
        const through = await store.latestSeq(sessionId).catch(() => 0);
        const events = store.eventsOfTypes
          ? await store.eventsOfTypes(sessionId, [PERSON_MESSAGE_EVENT], 0, through, 500)
          : (await store.events(sessionId)).filter((event) => event.type === PERSON_MESSAGE_EVENT);
        for (let index = events.length - 1; index >= 0; index -= 1) {
          const event = events[index]!;
          if ((event.data as { clientOperationId?: unknown }).clientOperationId === clientOperationId) return event;
        }
        return undefined;
      };

      return withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (proj.status === "archived") {
          throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
        }
        // A retry with the same client operation id returns the first result;
        // this is the durable idempotency key, not a fresh message.
        const prior = await findPrior();
        if (prior) return resultFromEvent(prior);
        if (replyToSeq !== undefined) {
          const target = await eventAt(sessionId, replyToSeq);
          if (target?.type !== PERSON_MESSAGE_EVENT) {
            throw Object.assign(new Error("reply target must be a person message in this session"), { code: "invalid-input" });
          }
        }
        const chatRequest = chatRequestAction
          ? await admitChatRequest(sessionId, proj, author, chatRequestAction)
          : undefined;
        const attachments = await prepareAttachments(proj, input.attachments, sessionId);
        // Everything that can refuse the message has run, so a chat never
        // opens for a message that then fails; and it opens before the mention
        // is decided, so nobody is told about a chat they cannot open. A
        // refusal here records nothing.
        if (shareWith.length > 0) {
          if (!admission?.openChatTo) {
            throw Object.assign(new Error("sharing is unavailable"), { code: "unsupported" });
          }
          await admission.openChatTo(shareWith);
        }
        // Only people who can open this session may be mentioned or notified.
        // On a single-person install there is no access decision to make, so
        // mention ids are kept as given (never a foreign-tenant list).
        const audience = proj.spaceId && canonicalSecurity()
          ? sessionAudience(proj.spaceId, sessionId)
          : [];
        const canOpen = proj.spaceId && canonicalSecurity()
          ? (userId: string) => audience.some((member) => member.userId === userId)
          : () => true;
        const nameById = new Map(audience.map((member) => [member.userId, member.name] as const));
        const mentions: SessionPerson[] = [];
        for (const userId of wanted) {
          if (!canOpen(userId)) continue;
          const name = nameById.get(userId);
          mentions.push({ userId, ...(name ? { name } : {}) });
        }
        // A request only stands for people outside the chat, and only when
        // someone can answer it; anything else is dropped without a trace.
        let accessRequest: PersonAccessRequest | undefined;
        if (requestAccessFor.length > 0 && proj.spaceId && canonicalSecurity()) {
          const outside = new Map(sessionOutsiders(proj.spaceId, sessionId, author.userId).map((person) => [person.userId, person] as const));
          const people = requestAccessFor.flatMap((id) => {
            const person = outside.get(id);
            return person ? [person] : [];
          });
          const approver = people.length > 0 ? sessionShareApprover(proj.spaceId, sessionId, author.userId) : undefined;
          if (approver) accessRequest = { people, approver };
        }
        const data: JsonObject = {
          text,
          ...(attachments?.length ? { attachments: attachments as unknown as JsonObject[] } : {}),
          author: { ...author },
          mentions: mentions.map((mention) => ({ ...mention })),
          ...(carryToAgent ? { carryToAgent: true } : {}),
          ...(replyToSeq !== undefined ? { replyToSeq } : {}),
          ...(accessRequest ? { accessRequest: accessRequest as unknown as JsonObject } : {}),
          ...(chatRequest ? { chatRequest: chatRequest as unknown as JsonObject } : {}),
          ...(clientOperationId ? { clientOperationId } : {}),
        };
        const message = await appendAndBroadcast(sessionId, PERSON_MESSAGE_EVENT, data);
        // Written in the same composer as a prompt and consumed the same way:
        // a reload or another device must not offer the sent words again.
        try {
          await consumeAdmittedDraft(sessionId, author, [text], attachments ?? []);
        } catch (error) {
          console.warn("[polyth] person message draft consume failed", error);
        }
        // A chat whose first words went to a person has no prompt to name it. A
        // conversation with no title of its own reads as its people's names.
        if (proj.purpose !== SESSION_PURPOSE_CONVERSATION && isPlaceholderTitle(proj.title, sessionId)) {
          const title = titleFromPrompt(text);
          if (title && !isPlaceholderTitle(title, sessionId)) {
            try {
              await appendAndBroadcast(sessionId, "session/metadata-changed", { title, source: "polyth" }, { ignorable: true });
              await applyProjection(sessionId, (current) => (isPlaceholderTitle(current.title, sessionId)
                ? { ...current, title, titleSource: "polyth" as const }
                : current));
            } catch (error) {
              console.warn("[polyth] person message title failed", error);
            }
          }
        }
        // An approver has something to do here, so the chat wears the same
        // mark as a mention until they read it.
        const approvers = [accessRequest?.approver, chatRequest?.approver]
          .filter((person): person is SessionPerson => person !== undefined);
        for (const mention of [...mentions, ...approvers]) {
          try {
            await personStateStore.setPersonMentionSeq?.(sessionId, mention.userId, message.seq);
          } catch (error) {
            console.warn("[polyth] person mention cursor failed", error);
          }
        }
        // A conversation notifies every other participant (kind `message`)
        // except the author, the people already named for `mention`, and
        // anyone who muted the conversation.
        let messageAudience: SessionPerson[] = [];
        if (proj.purpose === SESSION_PURPOSE_CONVERSATION && audience.length > 0) {
          const mentioned = new Set([...mentions, ...approvers].map((mention) => mention.userId));
          messageAudience = audience
            .filter((member) => member.userId !== author.userId && !mentioned.has(member.userId))
            .filter((member) => {
              const state = store.personStates?.([sessionId], member.userId)[sessionId];
              return state?.muted !== true;
            })
            .map(({ userId, name }) => ({ userId, ...(name ? { name } : {}) }));
        }
        // Whoever this message is addressed to finds the chat again if they
        // had archived it for themselves: everyone it names, and in a
        // conversation everyone it notifies (a muted one stays put). So does
        // its author, who is plainly back in it, unless all they did was ask
        // for the chat to go away.
        for (const person of [...(chatRequest ? [] : [author]), ...mentions, ...approvers, ...messageAudience]) {
          try {
            await personStateStore.setPersonArchived?.(sessionId, person.userId, null);
          } catch (error) {
            console.warn("[polyth] person archive restore failed", error);
          }
        }
        // A message is activity: the chat moves up every participant's
        // navigator, and the per-reader fan-out (after the mention cursors
        // and archive restores above) carries each person's fresh unread and
        // mention counts. Without it, people only learned of a new message by
        // opening the chat.
        try {
          await applyProjection(sessionId, (current) => ({
            ...current,
            updatedAt: Math.max(current.updatedAt ?? 0, message.time),
          }));
        } catch (error) {
          console.warn("[polyth] person message projection refresh failed", error);
        }
        const approverIds = new Set(approvers.map((person) => person.userId));
        try {
          deps.notify?.personMessage?.({
            sessionId,
            seq: message.seq,
            author: { ...author },
            // An attachment-only message still says what arrived.
            text: text || (attachments ?? []).map((attachment) => attachment.name).join(", "),
            // An approver hears about the message once, as the request.
            mentions: mentions.filter((mention) => !approverIds.has(mention.userId)),
            audience: messageAudience,
            ...(accessRequest ? { accessRequest } : {}),
            ...(chatRequest ? { chatRequest } : {}),
          });
        } catch (error) {
          console.warn("[polyth] person message notification failed", error);
        }
        return resultFromEvent(message);
      });
    },

    async decidePersonAccess(sessionId, messageSeq, input, admission): Promise<PersonAccessDecisionResult> {
      const by = normalizeSessionPerson(admission?.author);
      if (!by?.userId) {
        throw Object.assign(new Error("an answer needs a person"), { code: "invalid-input" });
      }
      const decision = input?.decision;
      if (decision !== "share" && decision !== "decline") {
        throw Object.assign(new Error("decision must be share or decline"), { code: "invalid-input" });
      }
      const access = input.access ?? "view";
      if (!isSessionAccessLevel(access)) {
        throw Object.assign(new Error("access must be an access level"), { code: "invalid-input" });
      }
      return withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (proj.status === "archived") {
          throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
        }
        const target = await eventAt(sessionId, messageSeq);
        const request = target?.type === PERSON_MESSAGE_EVENT ? personAccessRequestOf(target) : undefined;
        if (!target || !request) {
          throw Object.assign(new Error("that message asks for no access"), { code: "not-found" });
        }
        // Whoever answers first decides; a repeat gets that answer back.
        const through = await store.latestSeq(sessionId).catch(() => 0);
        const answers = store.eventsOfTypes
          ? await store.eventsOfTypes(sessionId, [PERSON_ACCESS_RESOLVED_EVENT], messageSeq, through, 500)
          : (await store.events(sessionId, messageSeq)).filter((event) => event.type === PERSON_ACCESS_RESOLVED_EVENT);
        const prior = answers.find((event) => (event.data as { messageSeq?: unknown }).messageSeq === messageSeq);
        if (prior) {
          const data = prior.data as unknown as PersonAccessResolvedData;
          return { outcome: data.outcome, people: data.people.map((person) => person.userId) };
        }
        if (decision === "share") {
          if (!admission?.openChatTo) {
            throw Object.assign(new Error("sharing is unavailable"), { code: "unsupported" });
          }
          await admission.openChatTo(request.people.map((person) => ({ userId: person.userId, access })));
        }
        const audience = proj.spaceId && canonicalSecurity() ? sessionAudience(proj.spaceId, sessionId) : [];
        const people = decision === "share"
          ? request.people.filter((person) => audience.some((member) => member.userId === person.userId))
          : request.people;
        const outcome: PersonAccessOutcome = decision === "share" ? "shared" : "declined";
        const data: PersonAccessResolvedData = {
          messageSeq,
          outcome,
          by: { ...by },
          people: people.map((person) => ({ ...person })),
        };
        const answer = await appendAndBroadcast(sessionId, PERSON_ACCESS_RESOLVED_EVENT, data as unknown as JsonObject);
        if (outcome === "shared") {
          // The mention they missed reaches them now, as if just written.
          for (const person of people) {
            try {
              await personStateStore.setPersonMentionSeq?.(sessionId, person.userId, messageSeq);
            } catch (error) {
              console.warn("[polyth] person mention cursor failed", error);
            }
          }
          try {
            await applyProjection(sessionId, (current) => ({
              ...current,
              updatedAt: Math.max(current.updatedAt ?? 0, answer.time),
            }));
          } catch (error) {
            console.warn("[polyth] person message projection refresh failed", error);
          }
          const message = target.data as { author?: unknown; text?: unknown; attachments?: unknown };
          const author = normalizeSessionPerson(message.author);
          if (author?.userId) {
            try {
              deps.notify?.personMessage?.({
                sessionId,
                seq: messageSeq,
                author: { ...author },
                text: (typeof message.text === "string" && message.text)
                  || (Array.isArray(message.attachments) ? message.attachments : [])
                    .map((attachment) => (attachment as { name?: unknown }).name)
                    .filter((name) => typeof name === "string")
                    .join(", "),
                mentions: people,
                audience: [],
              });
            } catch (error) {
              console.warn("[polyth] person message notification failed", error);
            }
          }
        }
        return { outcome, people: people.map((person) => person.userId) };
      });
    },

    async conversationForClientOperation(clientOperationId: string): Promise<string | undefined> {
      const id = typeof clientOperationId === "string" ? clientOperationId.trim() : "";
      return id ? personStateStore.conversationByClientOperation?.(id) : undefined;
    },

    async directConversationForKey(directKey: string): Promise<string | undefined> {
      const key = typeof directKey === "string" ? directKey.trim() : "";
      return key ? personStateStore.directConversation?.(key) : undefined;
    },

    conversationSessionStart(conversationId, clientOperationId) {
      return conversationStartFor(conversationId, clientOperationId);
    },

    async createConversation(
      input: CreateConversationInput,
      admission?: TurnAdmission,
      options: { id?: string; deferOpeningMessage?: boolean } = {},
    ): Promise<SessionRef> {
      const author = normalizeSessionPerson(admission?.author);
      if (!author?.userId) {
        throw Object.assign(new Error("a conversation needs a creator"), { code: "invalid-input" });
      }
      if (!input || typeof input !== "object" || typeof input.projectId !== "string" || !input.projectId) {
        throw Object.assign(new Error("projectId is required"), { code: "invalid-input" });
      }
      const project = await projects.get(input.projectId);
      if (!project) throw Object.assign(new Error("project not found"), { code: "not-found" });
      const text = typeof input.text === "string" ? input.text.trim() : "";
      if (!text) throw Object.assign(new Error("message text is required"), { code: "invalid-input" });
      if (text.length > PERSON_MESSAGE_MAX_CHARS) {
        throw Object.assign(new Error(`message text must be at most ${PERSON_MESSAGE_MAX_CHARS} characters`), { code: "invalid-input" });
      }
      if (!Array.isArray(input.participants)) {
        throw Object.assign(new Error("participants must be a list of people"), { code: "invalid-input" });
      }
      const participants: string[] = [];
      const seen = new Set<string>([author.userId]);
      for (const raw of input.participants) {
        if (typeof raw !== "string" || !raw.trim()) {
          throw Object.assign(new Error("participants must be a list of people"), { code: "invalid-input" });
        }
        if (seen.has(raw)) continue;
        seen.add(raw);
        participants.push(raw);
      }
      if (participants.length === 0) {
        throw Object.assign(new Error("a conversation needs at least one other participant"), { code: "invalid-input" });
      }
      // One generic refusal: naming the rejected ids would turn this into a
      // membership oracle for the Space.
      const members = activeSpaceMemberIds(project.spaceId);
      if (members && participants.some((id) => !members.has(id))) {
        throw Object.assign(new Error("participants must be members of this Space"), { code: "invalid-input" });
      }
      // A direct chat is the pair's one chat: two people, no project, and a
      // key that finds it again whoever of the two asks.
      const direct = input.direct === true;
      if (direct && participants.length !== 1) {
        throw Object.assign(new Error("a direct chat is between two people"), { code: "invalid-input" });
      }
      if (direct && !project.people) {
        throw Object.assign(new Error("a direct chat belongs to no project"), { code: "invalid-input" });
      }
      const directPeople = direct ? directPeoplePair(author.userId, participants[0]!) : undefined;
      const directKey = directPeople ? directConversationKey(project.spaceId, directPeople[0], directPeople[1]) : undefined;
      const requestedTitle = typeof input.title === "string" ? input.title.trim() : "";
      if (requestedTitle.length > 200) {
        throw Object.assign(new Error("title must be at most 200 characters"), { code: "invalid-input" });
      }
      // Both names: each reader shows the other person, and anything that only
      // has the stored title (search, an older client) still reads sensibly.
      const title = direct
        ? [author.userId, participants[0]!].map((id) => personName(id) ?? id).join(", ").slice(0, 200)
        : requestedTitle || participants.map((id) => personName(id) ?? id).join(", ").slice(0, 200);
      const clientOperationId = typeof input.clientOperationId === "string" && input.clientOperationId.trim()
        ? input.clientOperationId.trim()
        : undefined;
      const run = async (): Promise<SessionRef> => {
        if (clientOperationId) {
          const prior = await personStateStore.conversationByClientOperation?.(clientOperationId);
          if (prior) return { id: prior };
        }
        if (directKey) {
          const existing = await personStateStore.directConversation?.(directKey);
          if (existing) {
            if (!options.deferOpeningMessage) {
              await service.postPersonMessage!(existing, {
                text,
                ...(clientOperationId ? { clientOperationId } : {}),
              }, admission);
            }
            return { id: existing };
          }
        }
        const sessionId = options.id?.trim() || randomUUID();
        if (await store.projection(sessionId)) {
          throw Object.assign(new Error("session already exists"), { code: "conflict" });
        }
        const now = Date.now();
        const workspace = createSessionWorkspace(project, {});
        const projection: SessionProjection = {
          id: sessionId,
          projectId: project.id,
          workspace,
          harness: { mode: "auto" },
          ...(project.spaceId ? { spaceId: project.spaceId } : {}),
          purpose: SESSION_PURPOSE_CONVERSATION,
          ...(directPeople ? { directPeople } : {}),
          title,
          titleSource: "manual",
          createdAt: now,
          updatedAt: now,
          status: "idle",
        };
        const prepared = await broadcastTail(sessionId, () => durable.prepareSessionCreate({
          projection,
          createdEvent: {
            type: "session/created",
            data: {
              title,
              projectId: project.id,
              harness: { mode: "auto" },
              purpose: SESSION_PURPOSE_CONVERSATION,
              workspace: workspace as unknown as JsonObject,
              ...(clientOperationId ? { clientOperationId } : {}),
              ...(directPeople && directKey ? { directPeople, directKey } : {}),
            },
            ignorable: true,
          },
        }));
        publishProjection(projection);
        // A conversation has no native session to create: its prepared
        // operation is claimed and settled confirmed as soon as the durable
        // row exists (settle only accepts an executing operation).
        await claimOperation(prepared.operation);
        await broadcastTail(sessionId, () => durable.settleOperation(prepared.operation.operationId, {
          kind: "confirmed",
          receipt: sessionId,
        }));
        if (!options.deferOpeningMessage) {
          await service.postPersonMessage!(sessionId, {
            text,
            mentions: participants,
            ...(clientOperationId ? { clientOperationId } : {}),
          }, admission);
        }
        return { id: sessionId };
      };
      // The pair key comes first: two first messages from either side must
      // not open two chats.
      const lock = directKey ?? clientOperationId;
      return lock ? withClientAdmissionLock(lock, run) : run();
    },

    async startSessionFromConversation(
      conversationId: string,
      input: StartSessionFromConversationInput,
      admission?: TurnAdmission,
      // `projectId`: where the session works when the conversation has no
      // project of its own; the resource authority checked the caller may.
      options: { id?: string; projectId?: string } = {},
    ): Promise<StartSessionFromConversationResult> {
      const author = normalizeSessionPerson(admission?.author);
      if (!author?.userId) {
        throw Object.assign(new Error("starting a session needs a person"), { code: "invalid-input" });
      }
      const conversation = await store.projection(conversationId);
      if (!conversation) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (conversation.purpose !== SESSION_PURPOSE_CONVERSATION) {
        throw Object.assign(new Error("this session is not a conversation"), { code: "invalid-input" });
      }
      if (conversation.status === "archived") {
        throw Object.assign(new Error("unavailable while the session is archived"), { code: "conflict" });
      }
      const sourceSeqs = Array.isArray(input?.sourceSeqs) ? input.sourceSeqs : [];
      if (sourceSeqs.length === 0 || sourceSeqs.length > 200) {
        throw Object.assign(new Error("choose between 1 and 200 conversation messages"), { code: "invalid-input" });
      }
      const wanted = new Set<number>();
      for (const seq of sourceSeqs) {
        if (!Number.isSafeInteger(seq) || seq <= 0) {
          throw Object.assign(new Error("sourceSeqs must be positive event sequences"), { code: "invalid-input" });
        }
        if (wanted.has(seq)) {
          throw Object.assign(new Error("sourceSeqs must be distinct"), { code: "invalid-input" });
        }
        wanted.add(seq);
      }
      const events = await store.events(conversationId);
      const bySeq = new Map(events.map((event) => [event.seq, event] as const));
      const messages: Array<{ author: SessionPerson; time: number; text: string }> = [];
      const selectedAttachments: AttachmentRef[] = [];
      for (const seq of [...wanted].sort((left, right) => left - right)) {
        const event = bySeq.get(seq);
        if (event?.type !== PERSON_MESSAGE_EVENT) {
          throw Object.assign(new Error("selected messages must be conversation messages"), { code: "invalid-input" });
        }
        const data = event.data as { text?: unknown; author?: unknown; attachments?: unknown };
        const messageAuthor = normalizeSessionPerson(data.author as SessionPerson | undefined);
        if (!messageAuthor?.userId || typeof data.text !== "string") {
          throw Object.assign(new Error("selected messages must be conversation messages"), { code: "invalid-input" });
        }
        messages.push({ author: messageAuthor, time: event.time, text: data.text });
        // The new agent chat carries the selected messages' attachments as
        // prompt attachments, so handing a conversation over delivers what
        // people sent with it, not only the words.
        if (Array.isArray(data.attachments)) {
          for (const raw of data.attachments) {
            if (typeof raw !== "object" || raw === null) continue;
            const attachment = raw as Partial<AttachmentRef>;
            if (typeof attachment.id !== "string" || typeof attachment.name !== "string"
              || typeof attachment.mime !== "string" || !Number.isSafeInteger(attachment.size)) continue;
            selectedAttachments.push(attachment as AttachmentRef);
          }
        }
      }
      const selectedAttachmentInput = mergeAttachmentInputs([], selectedAttachments);
      if (Array.isArray(selectedAttachmentInput) && selectedAttachmentInput.length > MAX_TURN_ATTACHMENTS) {
        throw Object.assign(
          new Error(`the selected messages carry ${selectedAttachmentInput.length} attachments (max ${MAX_TURN_ATTACHMENTS})`),
          { code: "invalid-input" },
        );
      }
      const participants: Array<{ userId: string; access: "view" | "collaborate" | "manage" }> = [];
      const seenParticipants = new Set<string>([author.userId]);
      for (const raw of Array.isArray(input.participants) ? input.participants : []) {
        if (!raw || typeof raw.userId !== "string" || !raw.userId.trim() || !isSessionAccessLevel(raw.access)) {
          throw Object.assign(new Error("participants must name a person and a valid access level"), { code: "invalid-input" });
        }
        if (seenParticipants.has(raw.userId)) continue;
        seenParticipants.add(raw.userId);
        participants.push({ userId: raw.userId, access: raw.access as "view" | "collaborate" | "manage" });
      }
      const members = activeSpaceMemberIds(conversation.spaceId);
      if (members && participants.some((participant) => !members.has(participant.userId))) {
        throw Object.assign(new Error("participants must be members of this Space"), { code: "invalid-input" });
      }
      const clientOperationId = typeof input.clientOperationId === "string" && input.clientOperationId.trim()
        ? input.clientOperationId.trim()
        : undefined;
      if (clientOperationId) {
        const prior = await conversationStartFor(conversationId, clientOperationId);
        if (prior) return prior;
      }
      const requestedTitle = typeof input.title === "string" ? input.title.trim() : "";
      if (requestedTitle.length > 200) {
        throw Object.assign(new Error("title must be at most 200 characters"), { code: "invalid-input" });
      }
      const title = requestedTitle || conversation.title;
      const projectId = options.projectId ?? conversation.projectId;
      const attachments = projectId === conversation.projectId
        ? selectedAttachmentInput as AttachmentRef[] | undefined
        : await carryUploads(selectedAttachmentInput, conversation, projectId);
      const created = await service.create({
        projectId,
        title,
        ...(options.id ? { id: options.id } : {}),
        ...(input.harness ? { harness: input.harness } : {}),
        ...(input.model ? { model: input.model } : {}),
      });
      const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
      const contextPrompt = conversationContextBlock(conversation.title, messages)
        + (prompt ? `\n\n${prompt}` : "");
      await service.send(created.id, {
        text: contextPrompt,
        ...(Array.isArray(attachments) && attachments.length > 0 ? { attachments } : {}),
      }, { author });
      const data: JsonObject = {
        sessionId: created.id,
        title: (await store.projection(created.id))?.title ?? title,
        sourceSeqs: [...wanted].sort((left, right) => left - right),
        startedBy: { ...author } as unknown as JsonObject,
        ...(clientOperationId ? { clientOperationId } : {}),
      };
      const card = await appendAndBroadcast(conversationId, CONVERSATION_SESSION_STARTED_EVENT, data);
      return { sessionId: created.id, cardSeq: card.seq };
    },

    async mentionCandidates(sessionId, person?: SessionPersonScope): Promise<SessionMentionCandidateDto[]> {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (!proj.spaceId) return [];
      return sessionMentionCandidates(proj.spaceId, sessionId, person?.userId);
    },

    async chatMentionCandidates(sessionId, person?: SessionPersonScope): Promise<ChatMentionCandidateDto[]> {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const spaceId = proj.spaceId ?? (await projects.get(proj.projectId))?.spaceId;
      if (!spaceId) return [];
      const rows = (await store.projections(proj.projectId)).filter((row): row is SessionProjection => Boolean(row));
      return chatMentionCandidates(spaceId, proj, rows, person?.userId);
    },

    async setPersonMute(sessionId, muted, person?: SessionPersonScope): Promise<void> {
      if (!person?.userId) {
        throw Object.assign(new Error("mute needs a person"), { code: "invalid-input" });
      }
      if (!personStateStore.setPersonMute) {
        throw Object.assign(new Error("per-person state is unavailable"), { code: "unsupported" });
      }
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      await personStateStore.setPersonMute(sessionId, person.userId, muted === true);
      publishProjection(proj);
    },

    async setPersonArchived(sessionId, archived, person?: SessionPersonScope): Promise<void> {
      if (!person?.userId) {
        throw Object.assign(new Error("archiving for oneself needs a person"), { code: "invalid-input" });
      }
      if (typeof archived !== "boolean") {
        throw Object.assign(new Error("archived must be a boolean"), { code: "invalid-input" });
      }
      if (!personStateStore.setPersonArchived) {
        throw Object.assign(new Error("per-person state is unavailable"), { code: "unsupported" });
      }
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      // A delegated subagent is listed under its parent chat, never on its own.
      if (archived && proj.parentId && !proj.forkOf) {
        throw Object.assign(new Error("Archive the chat this one was delegated from"), { code: "invalid-input" });
      }
      const changed = await personStateStore.setPersonArchived(sessionId, person.userId, archived ? Date.now() : null);
      // Each reader's own view goes out; only this person's differs.
      if (changed) publishProjection(proj);
    },

    async leave(sessionId, admission?: PersonMessageAdmission): Promise<void> {
      const person = normalizeSessionPerson(admission?.author);
      if (!person?.userId) {
        throw Object.assign(new Error("leaving needs a person"), { code: "invalid-input" });
      }
      if (!admission?.leaveChat) {
        throw Object.assign(new Error("leaving is unavailable"), { code: "unsupported" });
      }
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      await admission.leaveChat();
      // The people still inside read who left. The access change above already
      // told the person who left that the chat is gone.
      try {
        await withSessionLock(sessionId, () => appendAndBroadcast(
          sessionId, PERSON_LEFT_EVENT, { person: { ...person } } satisfies PersonLeftData as unknown as JsonObject,
        ));
      } catch (error) {
        console.warn("[polyth] person left record failed", error);
      }
      // Added again later, they find the chat in their list.
      try {
        await personStateStore.setPersonArchived?.(sessionId, person.userId, null);
      } catch (error) {
        console.warn("[polyth] person archive reset failed", error);
      }
    },

    async decideChatRequest(sessionId, messageSeq, input, admission?: PersonMessageAdmission): Promise<PersonChatRequestDecisionResult> {
      const by = normalizeSessionPerson(admission?.author);
      if (!by?.userId) {
        throw Object.assign(new Error("an answer needs a person"), { code: "invalid-input" });
      }
      const decision = input?.decision;
      if (decision !== "archive" && decision !== "delete" && decision !== "decline") {
        throw Object.assign(new Error("decision must be archive, delete or decline"), { code: "invalid-input" });
      }
      const read = async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const target = await eventAt(sessionId, messageSeq);
        const request = target?.type === PERSON_MESSAGE_EVENT ? personChatRequestOf(target) : undefined;
        if (!request) throw Object.assign(new Error("that message asks for nothing"), { code: "not-found" });
        const through = await store.latestSeq(sessionId).catch(() => 0);
        const answers = store.eventsOfTypes
          ? await store.eventsOfTypes(sessionId, [PERSON_CHAT_REQUEST_RESOLVED_EVENT], messageSeq, through, 500)
          : (await store.events(sessionId, messageSeq)).filter((event) => event.type === PERSON_CHAT_REQUEST_RESOLVED_EVENT);
        const prior = answers.find((event) => (event.data as { messageSeq?: unknown }).messageSeq === messageSeq);
        return { proj, prior: prior ? (prior.data as unknown as PersonChatRequestResolvedData) : undefined };
      };
      // Whoever answers first decides; a repeat gets that answer back.
      const first = await withSessionLock(sessionId, read);
      if (first.prior) return { outcome: first.prior.outcome };
      // Archive and delete take the chat's lock and walk its subagents, so
      // they run outside it, as the person answering; the answer is recorded
      // once the chat is archived. A deleted chat keeps no record.
      if (decision === "delete") {
        if (!admission?.deleteChat) throw Object.assign(new Error("deleting is unavailable"), { code: "unsupported" });
        await admission.deleteChat();
        return { outcome: "deleted" };
      }
      if (decision === "archive") {
        if (first.proj.directPeople) {
          throw Object.assign(new Error("A direct chat can't be archived"), { code: "conflict", reason: "direct-chat" });
        }
        if (!admission?.archiveChat) throw Object.assign(new Error("archiving is unavailable"), { code: "unsupported" });
        await admission.archiveChat();
      }
      return withSessionLock(sessionId, async () => {
        const again = await read();
        if (again.prior) return { outcome: again.prior.outcome };
        const data: PersonChatRequestResolvedData = {
          messageSeq,
          outcome: decision === "archive" ? "archived" : "declined",
          by: { ...by },
        };
        await appendAndBroadcast(sessionId, PERSON_CHAT_REQUEST_RESOLVED_EVENT, data as unknown as JsonObject);
        return { outcome: data.outcome };
      });
    },

    async list(projectId) {
      await listTurn();
      const projections = await store.projections(projectId);
      // Hide a blank startup remnant: no parent, no imported history, no turn.
      // A row that still owns a draft, a checkout or a package lifecycle is not
      // one (the startup sweep refuses to delete those too), and the owning
      // account's "Delete failed startup sessions" choice is authoritative here
      // as it is for every automatic removal: with the choice off, the row stays
      // listed with its error instead of vanishing from every client. Imports
      // remain visible with their explicit failure/pending state; reads never
      // settle children.
      const rows = projections.filter((p): p is SessionProjection => Boolean(p));
      // A row holding nothing else may still be one somebody pinned: a pin keeps
      // it visible (and the sweeps never delete it), so hiding it would strand it.
      const pinnedByPerson = store.pinnedSessionIds?.(rows.map((row) => row.id));
      const blank = rows.filter((p) => isBlankStartupRow(p) && !ownsStartupWork(p) && !pinnedByPerson?.has(p.id));
      const hidden = new Set<string>();
      for (const row of blank) {
        const allowed = deps.failedStartupCleanupAllowed
          ? await deps.failedStartupCleanupAllowed(row)
          : true;
        if (allowed) hidden.add(row.id);
      }
      const alive = rows.filter((p) => !hidden.has(p.id));
      const hydrated = await effectiveListSettings(alive);
      if (!deps.org || hydrated.length === 0) return hydrated.map(overlayProjection);
      // Attention badges derive from durable events on every read.
      const counts = await deps.org.attentionFor(hydrated.map((p) => p.id)).catch(() => ({} as Record<string, { questions: number; permissions: number; unread: number }>));
      return hydrated.map((p) => {
        const c = counts[p.id];
        const withAttention = c
          ? { ...p, attention: {
              questions: c.questions,
              permissions: c.permissions,
              unread: c.unread,
            } }
          : p;
        return overlayProjection(withAttention);
      });
    },
    async sync(projectId) {
      // Bulk adopt-everything, kept for programmatic use. Session import
      // in the product runs through @polyth/session-import, which browses
      // harness sources and publishes selected conversations as snapshots.
      const { items } = await backendSessionScan(projectId);
      if (items.length > 0) {
        await this.importBackendSessions!(projectId, items.map((r) => r.id));
      }
      return (await store.projections(projectId)).map(overlayProjection);
    },
    async backendSessions(projectId) {
      const { items, total } = await backendSessionScan(projectId);
      return { items, total };
    },
    async importBackendSessions(projectId, backendIds) {
      return withSessionLock(`import:${projectId}`, async () => {
      const { project, runtime, items } = await backendSessionScan(projectId);
      const wanted = new Set(backendIds);
      const out: SessionProjection[] = [];
      for (const remote of items) {
        if (!wanted.has(remote.id)) continue;
        const id = randomUUID();
        const projection: SessionProjection = {
          id,
          projectId,
          ...(project.spaceId ? { spaceId: project.spaceId } : {}),
          title: remote.title,
          status: "reconciling",
          backendSessionId: remote.id,
          historyImport: { state: "pending", count: 0 },
          runtimeBinding: await newRuntimeBinding(runtime, remote.id, project.path, "import"),
          createdAt: remote.createdAt,
          updatedAt: remote.updatedAt,
        };
        // Explicit import runs through the bounded lifecycle owner. Persisted
        // reads can expose progress immediately without attaching a runtime.
        await store.upsertProjection(projection);
        await appendAndBroadcast(id, "session/imported", { backendSessionId: remote.id }, { ignorable: true });
        publishProjection(projection);
        await sessionJobs.enqueue(id);
        out.push(overlayProjection((await store.projection(id)) ?? projection));
      }
      return out;
      });
    },
    async snapshot(sessionId) {
      const p = await store.projection(sessionId);
      if (!p) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return hydrateProjection(p);
    },
    async runtimeFeatures(sessionId) {
      const p = await store.projection(sessionId);
      if (!p) throw Object.assign(new Error("session not found"), { code: "not-found" });
      // A conversation has no runtime, so it advertises no capability and no
      // native command catalog instead of borrowing a harness default.
      if (isConversation(p)) {
        return {
          capabilities: CONSERVATIVE_CAPABILITIES,
          commands: [],
          telemetry: {
            usage: { status: "unsupported" as const },
            context: { status: "unsupported" as const },
          },
          attachmentSupport: {},
          remote: false,
          materializeAvailable: false,
        };
      }
      return resolveRuntimeFeatures(sessionId, p);
    },
    async contextBreakdown(sessionId) {
      if (!await store.projection(sessionId)) throw Object.assign(new Error("session not found"), { code: "not-found" });
      // The attached runtime only: looking at the card must not start a process.
      const runtime = sessionRuntime.get(sessionId);
      return await runtime?.contextBreakdown?.(sessionId).catch(() => undefined) ?? null;
    },
    async memoryShortened(sessionId) {
      if (!await store.projection(sessionId)) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return memoryShortened(store, sessionId);
    },
    async replayPage(sessionId, afterSeq, highWater) {
      const latest = await store.latestSeq(sessionId);
      const boundary = highWater === undefined ? latest : Math.min(highWater, latest);
      const events = await store.events(sessionId, afterSeq, { direction: "forward", throughSeq: boundary, limit: 500, maxBytes: 256 * 1024 });
      let cursor = afterSeq;
      for (const event of events) {
        if (event.sessionId !== sessionId || event.seq !== cursor + 1) throw Object.assign(new Error("non-contiguous replay"), { code: "conflict" });
        cursor = event.seq;
      }
      if (!events.length && cursor < boundary) throw Object.assign(new Error("replay history is incomplete"), { code: "conflict" });
      return { events, cursor, highWater: boundary, complete: cursor === boundary };
    },
    async events(sessionId, afterSeq, page) {
      return store.events(sessionId, afterSeq, page);
    },

    async debug(sessionId) {
      const projection = await store.projection(sessionId);
      if (!projection) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const facts = await logFacts(sessionId);
      const turnId = lastTurnId.get(sessionId);
      const events = await store.events(sessionId, 0, { limit: 500 });
      const complete = !events.length || events[0]!.seq === 1;
      const operations = await durable.operations(sessionId);
      const queue = deps.queue ? await deps.queue.queueList(sessionId) : [];
      const heldForReview = queue.filter((item) => item.heldForReview).length;
      const attached = sessionRuntime.get(sessionId);
      const endpoint = attached ? attachedEndpoint.get(attached) : undefined;
      const plan = complete ? await runtimeEpochRecoveryPlan(sessionId, events, true, { inspect: true }) : null;
      const restored = events.some((event) => {
        if (event.type !== "user/message") return false;
        const metadata = (event.data as {
          runtimeEpochRecovery?: { markerSeq?: unknown; epoch?: unknown };
        }).runtimeEpochRecovery;
        return Number(metadata?.markerSeq) === plan?.markerSeq
          && Number(metadata?.epoch) === plan?.epoch;
      });
      const observability = sessionDebugObservability({
        events,
        operations,
        heldForReview,
        ...(projection.runtimeBinding ? { binding: projection.runtimeBinding } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(plan ? { recoveryPlan: plan, recoveryRestored: restored } : {}),
      });
      const spawnTiming = spawnTelemetry.get(sessionId);
      return {
        status: projection.status,
        historyWindow: { fromSeq: events[0]?.seq ?? 0, throughSeq: events.at(-1)?.seq ?? 0, complete },
        recoveryPlanStatus: complete ? "computed" : "outside-window",
        eventCount: facts.eventCount,
        latestSeq: facts.lastEvent?.seq ?? 0,
        ...(facts.lastEvent ? { lastEvent: { ...facts.lastEvent } } : {}),
        runtime: {
          attached: Boolean(attached),
          activeTurn: turnActive(sessionId),
          admissionPending: admitting.has(sessionId),
          ...(turnId ? { turnId } : {}),
          ...(projection.backendSessionId ? { backendSessionId: projection.backendSessionId } : {}),
          ...(projection.worktreePath ? { worktreePath: projection.worktreePath } : {}),
        },
        queue,
        pending: {
          permissions: [...facts.openPermissions.keys()],
          questions: [...facts.openQuestions.keys()],
          secrets: [...facts.openSecrets.keys()],
        },
        recentErrors: sessionDebugRecentErrors(events),
        ...observability,
        // In-memory read only; never acquires or wakes a runtime.
        ...(spawnTiming ? { spawnTiming } : {}),
      };
    },

    async replyPermission(sessionId, requestId, reply, scope, person) {
      const asked = pendingAgentToolPermissions.get(requestId);
      if (reply === "reject" && asked?.sessionId === sessionId) takeBackHold(asked.outgoing?.hold);
      if (asked?.sessionId === sessionId && (asked.making || (asked.make && reply !== "reject"))) {
        // Outside the lock: the change may be to this very chat. One press
        // makes it; a second one, and a late refusal, wait for its outcome.
        if (!asked.making) {
          await assertTurnPerson(sessionId, SETTINGS_TOOL_ID, person);
          if (!person?.request) throw Object.assign(new Error("open Polyth to allow this change"), { code: "forbidden" });
        }
        asked.making ??= asked.make!(person!.request!).catch((error: unknown) => {
          asked.making = undefined;
          throw error;
        });
        await asked.making;
        reply = "once";
      }
      await withSessionLock(sessionId, async () => {
        const forwarded = (await logFacts(sessionId)).openPermissions.get(requestId)?.data as
          { sourceSessionId?: unknown; patterns?: unknown } | undefined;
        const target = typeof forwarded?.sourceSessionId === "string" ? forwarded.sourceSessionId : sessionId;
        if (reply === "reject" && asked?.sessionId === target) takeBackHold(asked.outgoing?.hold);
        const personOnly = personApprovedToolOf(forwarded?.patterns);
        if (personOnly && target !== sessionId) throw personApprovedToolError(personOnly);
        if (personOnly && reply !== "reject") {
          // A Vault run resolves the turn person's own entries, and a global
          // instructions change acts with that person's authority, so only
          // that person may approve it in a shared chat. A card click never
          // saves a standing rule: "always" would allow every future call.
          await assertTurnPerson(target, personOnly, person);
          reply = "once";
        }
        if (target !== sessionId && await closeStaleMirror(sessionId, target, requestId, "permission")) {
          throw Object.assign(new Error("permission request already resolved"), { code: "conflict" });
        }
        await replyPermissionCore(target, requestId, reply, scope);
        if (target !== sessionId) await settleAfterLastRequest(sessionId);
      });
    },

    holdPermission,

    permissionInput: readPermissionInput,

    async editPermissionInput(sessionId, requestId, edit, person) {
      await withStandingCall(sessionId, requestId, person, async (target, call, by) => {
        if ("version" in edit) {
          const wording = Number.isInteger(edit.version) ? call.versions[edit.version] : undefined;
          if (!wording) throw Object.assign(new Error("no such version"), { code: "invalid-input" });
          if (edit.version === call.current) return;
          // Whatever that wording did not have is cleared.
          changeOutgoing(call, Object.fromEntries(editableFields(call).map((name) => [name, wording.input[name] ?? null])), redactShown);
          call.current = edit.version;
        } else {
          changeOutgoing(call, edit.input, redactShown);
          addVersion(call, { by: "person", at: holdClock.now() });
        }
        await appendHoldEvent(target, "permission/edited", { requestId, ...by });
      });
      return readPermissionInput(sessionId, requestId, person);
    },

    async revisePermission(sessionId, requestId, words, person) {
      const said = typeof words === "string" ? words.trim() : "";
      if (!said || said.length > OUTGOING_WORDS_MAX) {
        throw Object.assign(new Error(`say what to change in at most ${OUTGOING_WORDS_MAX} characters`), { code: "invalid-input" });
      }
      await withStandingCall(sessionId, requestId, person, async (target, call) => {
        call.revise = said;
        // Known before the agent hears of it: its next call may come at once.
        askedAgain.set(target, { requestId, tool: call.tool, words: said, versions: call.versions });
        try {
          await replyPermissionCore(target, requestId, "reject", undefined, false, undefined, said);
        } catch (error) {
          if (pendingAgentToolPermissions.get(requestId)?.outgoing === call) {
            call.revise = undefined;
            askedAgain.delete(target);
          }
          throw error;
        }
      });
    },

    async delegatePermission(sessionId, requestId) {
      const facts = await logFacts(sessionId);
      const opened = facts.openPermissions.get(requestId);
      if (!opened) {
        if (store.hasRequest ? await store.hasRequest(sessionId, "permission/requested", requestId) : facts.requestedPermissions.has(requestId)) {
          throw Object.assign(new Error("permission request already resolved"), { code: "conflict" });
        }
        throw Object.assign(new Error("permission request not found"), { code: "not-found" });
      }
      const forwarded = (opened.data as { sourceSessionId?: unknown }).sourceSessionId;
      const childId = typeof forwarded === "string" ? forwarded : sessionId;
      const delegation = await withSessionLock(childId, async () => {
        const child = await store.projection(childId);
        if (!child || (childId !== sessionId && child.parentId !== sessionId)) {
          throw Object.assign(new Error("permission request not found"), { code: "not-found" });
        }
        if (!child.parentId) {
          throw Object.assign(new Error("this session has no parent agent to decide its requests"), { code: "invalid-input" });
        }
        // A guarded Space never lets an agent approve; a person decides.
        if (deps.guardedSpace?.(child.spaceId)) {
          throw Object.assign(new Error("approvals in this Space stay with a person"), { code: "forbidden" });
        }
        const childFacts = await logFacts(childId);
        const requested = childFacts.openPermissions.get(requestId);
        if (!requested || typeof requested.data.sourceSessionId === "string") {
          throw Object.assign(new Error("permission request already resolved"), { code: "conflict" });
        }
        if (requested.producerPlugin === "composer-shell") {
          throw Object.assign(new Error("a command you ran yourself cannot be delegated"), { code: "invalid-input" });
        }
        const personOnly = personApprovedToolOf((requested.data as { patterns?: unknown }).patterns);
        // Approved by a person, never by a subagent's parent.
        if (personOnly) throw personApprovedToolError(personOnly);
        if (outgoingOf(requested)) throw Object.assign(new Error("what leaves a matter stays with a person to approve"), { code: "forbidden" });
        const record = childFacts.delegatedPermissions.get(requestId)
          ?? { delegateSessionId: child.parentId, operationId: randomUUID() };
        if (!childFacts.delegatedPermissions.has(requestId)) {
          await appendAndBroadcast(childId, "permission/delegated", {
            requestId,
            ...record,
          } satisfies PermissionDelegatedData as unknown as JsonObject, { ignorable: true });
        }
        const parentFacts = await logFacts(record.delegateSessionId);
        if (parentFacts.openPermissions.has(requestId) && !parentFacts.delegatedMirrors.has(requestId)) {
          await appendAndBroadcast(record.delegateSessionId, "permission/delegated", {
            requestId,
            sourceSessionId: childId,
          } satisfies PermissionDelegatedData as unknown as JsonObject, { ignorable: true });
        }
        return { child, record, data: requested.data as unknown as PermissionRequestData };
      });
      const parentId = delegation.record.delegateSessionId;
      // The card no longer holds the parent for a person, so a parent parked
      // in `waiting` on it becomes admissible for the deciding turn.
      await withSessionLock(parentId, () => settleAfterLastRequest(parentId));
      // The child stands still until its parent answers: a busy one gets this
      // in its running turn. The operation id keeps a repeated delegation from
      // admitting it twice.
      await service.send(parentId, {
        text: delegatedPermissionPrompt(delegation.child, requestId, delegation.data),
        delivery: "notice",
        hiddenUserMessage: true,
        clientOperationId: delegation.record.operationId,
      });
    },

    async replyDelegatedPermission(delegateSessionId, sessionId, requestId, reply) {
      if (reply !== "once" && reply !== "reject") {
        throw Object.assign(new Error("a delegated reply must be once or reject"), { code: "invalid-input" });
      }
      await withSessionLock(sessionId, async () => {
        const child = await store.projection(sessionId);
        if (!child || child.parentId !== delegateSessionId) {
          throw Object.assign(new Error("only the parent agent can answer a subagent's delegated request"), { code: "forbidden" });
        }
        const facts = await logFacts(sessionId);
        const delegated = facts.openPermissions.get(requestId);
        const personOnly = delegated ? personApprovedToolOf((delegated.data as { patterns?: unknown }).patterns) : undefined;
        if (personOnly) throw personApprovedToolError(personOnly);
        // Without a person's delegation the request stays theirs to approve.
        // A resolved request falls through to the ordinary conflict answer.
        if (facts.openPermissions.has(requestId)
          && facts.delegatedPermissions.get(requestId)?.delegateSessionId !== delegateSessionId) {
          throw Object.assign(new Error("the user has not delegated this request to you; approving it is the user's decision"), { code: "forbidden" });
        }
        if (reply === "once" && deps.guardedSpace?.(child.spaceId)) {
          throw Object.assign(new Error("approvals in this Space stay with a person"), { code: "forbidden" });
        }
        await replyPermissionCore(sessionId, requestId, reply);
      });
    },

    async replyQuestion(sessionId, requestId, answers) {
      await withSessionLock(sessionId, async () => {
        const forwarded = (await logFacts(sessionId)).openQuestions.get(requestId)?.data as
          { sourceSessionId?: unknown } | undefined;
        const target = typeof forwarded?.sourceSessionId === "string" ? forwarded.sourceSessionId : sessionId;
        if (target !== sessionId && await closeStaleMirror(sessionId, target, requestId, "question")) {
          throw Object.assign(new Error("question request already answered"), { code: "conflict" });
        }
        await replyQuestionCore(target, requestId, answers);
        if (target !== sessionId) await settleAfterLastRequest(sessionId);
      });
    },

    async replySecret(sessionId, requestId, reply, destination) {
      await withSessionLock(sessionId, async () => {
        const facts = await logFacts(sessionId);
        const requested = facts.openSecrets.get(requestId);
        if (!requested) {
          if (store.hasRequest ? await store.hasRequest(sessionId, "secret/requested", requestId) : facts.requestedSecrets.has(requestId)) {
            throw Object.assign(new Error("secret request already resolved"), { code: "conflict" });
          }
          throw Object.assign(new Error("secret request not found"), { code: "not-found" });
        }

        const data = requested.data as unknown as SecretRequestData;
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        // A tool-opened form answers the waiting tool call, not the runtime.
        const toolOrigin = data.origin === "agent-tool";
        const rt = toolOrigin ? undefined : await ensureWired(sessionId, proj);
        const intentAction = reply.action === "save" ? "save" : "dismiss";
        const expected: JsonObject = { action: intentAction, handle: data.handle };
        const choice = await broadcastTail(sessionId, () => durable.chooseResponseIntent({
          kind: "secret",
          sessionId,
          requestId,
          action: intentAction,
          handle: data.handle,
        }));
        const operation = assertChosenIntent(choice, expected);
        let result: SecretResolvedData;
        if (reply.action === "save") {
          if (!deps.secureSafe) {
            await broadcastTail(sessionId, () => durable.settleResponseIntent(operation.operationId, {
              kind: "rejected",
              code: "unsupported",
              message: "Credential Vault unavailable",
            }));
            throw Object.assign(new Error("Credential Vault unavailable"), { code: "unsupported" });
          }
          if (typeof reply.value !== "string" || !reply.value.trim()) {
            await broadcastTail(sessionId, () => durable.settleResponseIntent(operation.operationId, {
              kind: "rejected",
              code: "invalid-input",
              message: "value is required",
            }));
            throw Object.assign(new Error("value is required"), { code: "invalid-input" });
          }
          // The Space facade decided where it lands; a personal save needs
          // that person's own store in this Space, never someone else's.
          const target = destination?.partition === "personal"
            ? deps.secureSafe.forPerson?.(destination.userId)
            : deps.secureSafe;
          if (!target) {
            await broadcastTail(sessionId, () => durable.settleResponseIntent(operation.operationId, {
              kind: "rejected",
              code: "unsupported",
              message: "personal Credential Vault unavailable",
            }));
            throw Object.assign(new Error("personal Credential Vault unavailable"), { code: "unsupported" });
          }
          let saved: Awaited<ReturnType<SecureSafeService["upsertByHandle"]>>;
          try {
            saved = await target.upsertByHandle({
              handle: data.handle,
              label: data.label,
              ...(data.purpose ? { purpose: data.purpose } : {}),
              ...(data.kind ? { kind: data.kind } : {}),
              value: reply.value,
            });
          } catch (error) {
            await broadcastTail(sessionId, () => durable.settleResponseIntent(operation.operationId, {
              kind: "rejected",
              code: "secure-safe-failed",
              message: "secret could not be saved before the runtime response",
            }));
            throw error;
          }
          result = { requestId, action: "saved", handle: saved.handle };
        } else {
          result = { requestId, action: "dismissed", handle: data.handle };
        }

        const outcome = await runResponseOperation<Record<string, never>, void>(
          operation,
          (operationId) => !rt
            ? Promise.resolve()
            : rt.replySecret
            ? (rt.replySecretOperation
                ? rt.replySecretOperation(sessionId, requestId, result, operationId)
                : rt.replySecret(sessionId, requestId, result))
            : (rt.replyQuestionOperation
                ? rt.replyQuestionOperation(sessionId, requestId, { action: "reject" }, operationId)
                : rt.replyQuestion(sessionId, requestId, { action: "reject" })),
          () => ({}),
          {
            type: "secret/resolved",
            data: result as unknown as JsonObject,
            ignorable: true,
          },
        );
        if (outcome.kind !== "confirmed") {
          if (outcome.kind === "unknown" && rt) {
            await updateProjection(sessionId, { status: "unknown" });
            scheduleReconciliation(sessionId, proj, rt, "secret-outcome-unknown");
          }
          throw outcomeError(outcome);
        }
        if (toolOrigin) settleAgentToolSecret(sessionId, result);
        await settleAfterLastRequest(sessionId);
      });
    },

    markPersonalContext,
    async autoAcceptGet(sessionId) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const level = await effectiveAutoAcceptLevel(sessionId);
      return {
        setting: ownAutoAcceptSetting(sessionId, proj),
        effective: level !== "off",
        level,
        inherited: await inheritedAutoAcceptLevel(proj),
      };
    },

    async autoAcceptSet(sessionId, setting: AutoAcceptSetting) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      if (setting !== "on" && setting !== "all" && setting !== "off" && setting !== "inherit") {
        throw Object.assign(new Error("setting must be on, all, off, or inherit"), { code: "invalid-input" });
      }
      // Saving a level the Space never applies would leave the switch on
      // while every request still asks; say why instead.
      if ((setting === "on" || setting === "all") && deps.guardedSpace?.(proj.spaceId)) {
        throw Object.assign(new Error(GUARDED_SPACE_AUTO_APPROVE_MESSAGE), { code: "forbidden" });
      }
      await withSessionLock(sessionId, async () => {
        await applyProjection(sessionId, (current) => {
          const next = { ...current, updatedAt: Date.now() };
          if (setting === "inherit") delete next.autoAcceptSetting;
          else {
            next.autoAcceptSetting = setting;
            Object.assign(next, autoAcceptFlags(setting === "on" ? "routine" : setting));
          }
          return next;
        });
        // New writes are canonical-session owned. Clear an older JSON entry
        // only after the projection commit; if interrupted, it cannot win.
        deps.autoAccept?.set(sessionId, "inherit");
      });
      // The card that set this policy is waiting on its own request. Answer
      // it before its subagents are refreshed, so the session does not sit
      // `waiting` with nothing left for a person.
      if (setting === "on" || setting === "all") {
        await reconcilePendingPermissions(sessionId).catch((error: unknown) => {
          console.warn(`[polyth] auto-accept pending permissions remain unresolved for ${sessionId}`, error);
        });
      }
      // Only this chat and the subagents inheriting through it can see the
      // change (parent chains never cross a Space).
      await refreshAutoAcceptSubtree(sessionId, proj.spaceId);
      const level = await effectiveAutoAcceptLevel(sessionId);
      return { setting, effective: level !== "off", level, inherited: await inheritedAutoAcceptLevel(proj) };
    },

    async memoryPolicyGet(sessionId) {
      const proj = await store.projection(sessionId);
      if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
      return { setting: storedMemoryNarrowing(proj.memoryPolicy) ?? {} };
    },

    async memoryPolicySet(sessionId, setting) {
      const validated = validateMemoryNarrowing(setting);
      return withSessionLock(sessionId, async () => {
        const current = await store.projection(sessionId);
        if (!current) throw Object.assign(new Error("session not found"), { code: "not-found" });
        await applyProjection(sessionId, (projection) => {
          const next = { ...projection, updatedAt: Date.now() };
          if (validated) next.memoryPolicy = validated;
          else delete next.memoryPolicy;
          return next;
        });
        return { setting: validated ?? {} };
      });
    },

    async setCompactionPreference(sessionId, input) {
      const preference = input === null ? undefined : parseCompactionPreference(input);
      if (input !== null && !preference) {
        throw Object.assign(new Error("invalid compaction preference"), { code: "invalid-input" });
      }
      return withSessionLock(sessionId, async () => {
        // A setting, not activity: the chat keeps its place in the recent list.
        const updated = await applyProjection(sessionId, (projection) => {
          const { compactionPreference: _previous, ...rest } = projection;
          return preference ? { ...rest, compactionPreference: preference } : rest;
        });
        if (!updated) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const runtime = sessionRuntime.get(sessionId);
        if (runtime) syncAutoCompaction(sessionId, updated, runtime);
        return { preference: preference ?? null };
      });
    },

    async saveDraft(sessionId, text, expectedDraftUpdatedAt, person?: SessionPersonScope, rawAttachments?: readonly unknown[]) {
      if (person && store.savePersonDraft && store.personStates) {
        const personId = person.userId;
        return withSessionLock(sessionId, async () => {
          const proj = await store.projection(sessionId);
          if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
          const attachments = rawAttachments === undefined ? undefined : await draftAttachmentsFor(proj, sessionId, rawAttachments);
          // Until a person saves their own draft, the pre-v21 shared draft is
          // the session owner's, so it is the owner's ordering witness too.
          const ownState = store.personStates!([sessionId], personId)[sessionId];
          const own = ownState?.draftUpdatedAt;
          const legacyOwner = own === undefined && ownsLegacySessionState(sessionId, personId);
          const currentStamp = own ?? (legacyOwner ? proj.draftUpdatedAt ?? null : null);
          if (expectedDraftUpdatedAt !== undefined && expectedDraftUpdatedAt !== currentStamp) {
            throw Object.assign(new Error("draft changed on another client"), { code: "draft-conflict" });
          }
          const now = Math.max(Date.now(), (currentStamp ?? 0) + 1);
          // Omitted pills keep the current ones (a server-side text restore).
          const kept = attachments ?? (own !== undefined
            ? ownState?.draftAttachments
            : legacyOwner ? proj.draftAttachments : undefined) ?? [];
          await store.savePersonDraft!(sessionId, personId, text, now, kept);
          if (draftTitleCandidate(proj, sessionId)) scheduleDraftTitle(sessionId, text, personId);
          if (legacyOwner && (proj.draft !== undefined || proj.draftUpdatedAt !== undefined || proj.draftAttachments !== undefined)) {
            // The owner's draft has moved to their own row; drop the shared
            // copy so no other read path can still show it to someone else.
            await applyProjection(sessionId, ({ draft: _draft, draftUpdatedAt: _stamp, draftAttachments: _pills, ...rest }) => rest);
          } else {
            const current = await store.projection(sessionId);
            if (current) publishProjection(current);
          }
          return { draftUpdatedAt: now };
        });
      }
      return withSessionLock(sessionId, async () => {
        const proj = await store.projection(sessionId);
        if (!proj) throw Object.assign(new Error("session not found"), { code: "not-found" });
        const attachments = rawAttachments === undefined ? undefined : await draftAttachmentsFor(proj, sessionId, rawAttachments);
        const currentStamp = proj.draftUpdatedAt ?? null;
        if (expectedDraftUpdatedAt !== undefined && expectedDraftUpdatedAt !== currentStamp) {
          throw Object.assign(new Error("draft changed on another client"), { code: "draft-conflict" });
        }
        const now = Math.max(Date.now(), (currentStamp ?? 0) + 1);
        const next = await applyProjection(sessionId, ({ draftAttachments: currentPills, ...current }) => ({
          ...current,
          draft: text || undefined,
          ...((attachments ?? currentPills)?.length ? { draftAttachments: attachments ?? currentPills } : {}),
          // Retain a clear's timestamp: it is the authoritative ordering
          // witness needed to reject a stale writer after a remote clear.
          draftUpdatedAt: now,
          updatedAt: now,
        }));
        if (!next) throw Object.assign(new Error("session not found"), { code: "not-found" });
        if (draftTitleCandidate(next, sessionId)) scheduleDraftTitle(sessionId, text, undefined);
        return { draftUpdatedAt: next.draftUpdatedAt! };
      });
    },
  };

  const repairRelocatedBranchMetadata = async (): Promise<void> => {
    if (!store.appendBatch || !store.eventsOfTypes) return;
    for (const row of await store.projections()) {
      if (!isManagedIsolationBranch(row.branch)) continue;
      await withSessionLock(row.id, async () => {
        const current = await store.projection(row.id);
        if (!current?.branch || !isManagedIsolationBranch(current.branch) || current.isolation) return;
        const workspace = current.workspace;
        if (!workspace || workspace.repositories.some(repository => repository.isolation)) return;
        const anchor = workspace.repositories.find(repository => repository.repositoryId === workspace.executionRepositoryId);
        if (!anchor || anchor.branch !== undefined || anchor.state === "missing") return;
        const project = await projects.get(current.projectId);
        if (!project || (project.spaceId && current.spaceId !== project.spaceId)) return;
        const registered = projectRepositories(project).find(repository => repository.id === anchor.repositoryId);
        if (!registered || resolve(registered.path) !== resolve(anchor.path)
          || !current.worktreePath || resolve(current.worktreePath) !== resolve(anchor.path)
          || !current.runtimeBinding || resolve(current.runtimeBinding.location.directory) !== resolve(anchor.path)) return;
        const latestSeq = await store.latestSeq(row.id);
        const updates = await store.eventsOfTypes!(row.id, ["session/workspace-updated"], 0, latestSeq);
        const update = updates.at(-1);
        const scalar = update?.data.scalar as { branch?: unknown; worktreePath?: unknown } | undefined;
        if (scalar?.branch !== current.branch || scalar.worktreePath !== anchor.path
          || !isDeepStrictEqual(update?.data.workspace, workspace)) return;
        // The durable rebind and destination binding already agree. Correct
        // only the stale scalar label, including archived/active histories;
        // no execution or request state is touched.
        const next = { ...current, updatedAt: Date.now() };
        delete next.branch;
        const events = await store.appendBatch!(row.id, [{
          type: "session/workspace-updated",
          data: { workspace: workspace as unknown as JsonObject, scalar: { branch: null } },
          ignorable: true,
        }], { projection: next, expectedSeq: latestSeq });
        events.forEach(event => broadcast.event(event));
        publishProjection(next);
      });
    }
  };

  /** Whether the end of the log already shows that no tool was running: no tool
   *  event after the newest turn boundary. */
  const endsWithoutTools = async (sessionId: string): Promise<boolean> => {
    const tail = await store.events(sessionId, 0, { limit: 64 });
    const boundary = tail.findLastIndex(({ type }) => type === "turn/started" || type === "turn/stopped");
    // Without a boundary in it the page says nothing, unless it is the whole log.
    if (boundary < 0 && (tail[0]?.seq ?? 1) > 1) return false;
    return !tail.slice(boundary + 1).some(({ type }) => (TURN_TOOL_EVENT_TYPES as readonly string[]).includes(type));
  };

  const rehydrateToolWatchdogs = async (): Promise<void> => {
    for (const row of await store.projections()) {
      if (row.status === "archived" || row.status === "idle") continue;
      // Nearly all of these ended their turn. The facts below would read every
      // turn they ever had to say the same.
      if (await endsWithoutTools(row.id)) continue;
      const activeTools = await currentTurnActiveTools(row.id);
      if (activeTools.size > 0) {
        // Typed read: boot must not replay a whole long log per working chat.
        for (const event of await eventsOfTypeList(row.id, [TOOL_KEEP_RUNNING_EVENT])) {
          // The process check gives one window, not a pass to the ceiling.
          const kept = event.type === TOOL_KEEP_RUNNING_EVENT && event.data.via !== "activity" ? event.data.callId : undefined;
          if (typeof kept === "string" && activeTools.has(kept)) keptToolCalls.add(toolWatchdogKey(row.id, kept));
        }
      }
      const waits = activeTools.size > 0 ? await currentTurnWaitEvents(row.id) : [];
      if (activeTools.size > 0) await rememberToolSpace(row.id);
      for (const [callId, active] of activeTools) {
        // Activity is not persisted and the runtime may have outlived the
        // restart: the silence window restarts now, the ceiling gets a grace
        // and still excludes the time the call waited for a person.
        const now = Date.now();
        armToolWatchdog(row.id, callId, active.startedAt, now, now + TOOL_REHYDRATE_GRACE_MS, toolPausedMs(row.id, callId, active.tool, active.startedAt, waits));
      }
      await syncToolWatchdogsForRequests(row.id);
    }
  };

  /** Select requests owned by this session for automatic reconciliation;
   *  composer-shell confirmations remain manual. */
  const localPendingPermissionRequests = (sessionId: string, facts: LogFacts): Array<[string, SessionEvent]> =>
    [...facts.openPermissions].filter(([, requested]) => {
      const sourceSessionId = requested.data.sourceSessionId;
      // Parent cards mirror a child's request. Only the child's policy and
      // runtime may answer it; its resolution closes the parent card too.
      return requested.producerPlugin !== "composer-shell"
        && (typeof sourceSessionId !== "string" || sourceSessionId === sessionId);
    });

  /** Shared by policy toggles, live reconnect, and pull reconciliation. */
  const reconcilePendingPermissionsUnderPolicy = async (sessionId: string): Promise<void> => {
    const facts = await logFacts(sessionId);
    for (const [requestId, requested] of localPendingPermissionRequests(sessionId, facts)) {
      const data = requested.data as { permission?: unknown; patterns?: unknown; tool?: unknown; metadata?: unknown };
      const permission = typeof data.permission === "string" ? data.permission : "unknown";
      const patterns = Array.isArray(data.patterns)
        ? data.patterns.filter((value): value is string => typeof value === "string")
        : [];
      const metadata = data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
        ? data.metadata as JsonObject
        : undefined;
      const resolution = await automaticPermissionResolution(sessionId, {
        permission,
        patterns,
        ...(typeof data.tool === "string" ? { tool: data.tool } : {}),
        ...(metadata ? { metadata } : {}),
        ...(outgoingOf(requested) ? { outgoing: true } : {}),
      });
      if (!resolution) continue;
      try {
        await replyPermissionCore(
          sessionId,
          requestId,
          resolution.reply,
          undefined,
          resolution.auto,
        );
      } catch (error) {
        console.warn(
          `[polyth] ${resolution.auto ? "auto-accept" : "policy"} pending permission remains unresolved for ${sessionId}`,
          error,
        );
      }
    }
  };

  const reconcilePendingPermissions = (sessionId: string): Promise<void> =>
    withSessionLock(sessionId, async () => {
      const facts = await logFacts(sessionId);
      if (localPendingPermissionRequests(sessionId, facts).length === 0) return;
      if (!sessionRuntime.has(sessionId)) {
        const projection = await store.projection(sessionId);
        if (!projection || projection.status === "archived") return;
        // Reattachment reconciliation gets first chance to settle the exact
        // native requests. Re-read facts afterward so no request is answered
        // twice when that snapshot path already resolved it.
        try {
          await ensureWired(sessionId, projection);
        } catch (error) {
          // A replaced runtime has no native leg left to answer these. Its
          // fresh-epoch recovery (on use, or eagerly for a cut turn) owns
          // them; answering here would race it.
          if ((error as { code?: unknown } | null)?.code === "epoch-pending") return;
          throw error;
        }
      }
      await reconcilePendingPermissionsUnderPolicy(sessionId);
    });

  const rehydrateAutoAcceptPermissions = async (): Promise<void> => {
    const legacySetting = (projection: SessionProjection | undefined) => projection?.autoAcceptSetting === undefined
      ? explicitAutoAcceptSetting(projection && deps.autoAccept?.get(projection.id))
      : undefined;
    for (const projection of await store.projections()) {
      // The start asks this about every chat; almost none has anything to move.
      if (!legacySetting(projection)) continue;
      await withSessionLock(projection.id, async () => {
        const legacy = legacySetting(await store.projection(projection.id));
        if (!legacy) return;
        await applyProjection(projection.id, (latest) => ({ ...latest, autoAcceptSetting: legacy }));
        deps.autoAccept?.set(projection.id, "inherit");
      });
    }
    const projections = await store.projections();
    const effective = await effectiveListSettings(projections);
    // Hardly a chat has a request open. Learning it from the log of every chat
    // that ever asked read 247,000 rows, and from a cold disk that was 24 s.
    const waiting = await store.sessionsWithOpenRequest?.("permission");
    for (const [index, projection] of projections.entries()) {
      const stale = (flags: Pick<SessionProjection, "autoAccept" | "autoAcceptAll">): boolean =>
        (projection.autoAccept ?? false) !== flags.autoAccept || (projection.autoAcceptAll ?? false) !== flags.autoAcceptAll;
      let flags: Pick<SessionProjection, "autoAccept" | "autoAcceptAll"> = effective[index]!;
      if (stale(flags)) {
        // The rows were read a moment ago: the chat's own answer is written.
        flags = autoAcceptFlags(await effectiveAutoAcceptLevel(projection.id));
        // Boot-time flag repair is not activity (see refreshAutoAcceptFlagsOf).
        if (stale(flags)) await updateProjectionQuietly(projection.id, flags);
      }
      if (projection.status === "archived" || !flags.autoAccept) continue;
      if (waiting && !waiting.has(projection.id)) continue;
      const facts = await logFacts(projection.id);
      if (facts.openPermissions.size === 0) continue;
      await reconcilePendingPermissions(projection.id).catch((error: unknown) => {
        console.warn(`[polyth] auto-accept pending permissions remain unresolved for ${projection.id}`, error);
      });
    }
  };

  /** A restart lost the held calls and their approvals: nothing left. Say so
   *  on the cards; the recovery of the turn closes the requests themselves. */
  const reopenHoldsAfterRestart = async (): Promise<void> => {
    for (const row of await store.projections()) {
      if (row.status === "archived" || row.status === "idle") continue;
      // A purpose is enough: its package may not have come up yet to say that it holds.
      if (!row.purpose && !await withinMatter((id) => store.projection(id), row.id)) continue;
      await withSessionLock(row.id, async () => {
        for (const requestId of [...(await logFacts(row.id)).heldPermissions]) {
          if (serviceDisposed || pendingAgentToolPermissions.has(requestId)) continue;
          await appendAndBroadcast(row.id, "permission/hold-cancelled", { requestId, reason: "server-restarted" }, { ignorable: true });
        }
      });
    }
  };
  void reopenHoldsAfterRestart().catch(
    (err: unknown) => console.error("[polyth] reopening held calls after a restart failed", err),
  );

  // Re-arm rate-limit resume timers for sessions that were waiting when the
  // server last stopped. Fire-and-forget: timers are unref'd and a past
  // resumeAt simply resends on the next tick.
  void rehydrateResume().catch(
    (err: unknown) => console.error("[polyth] rate-limit resume rehydrate failed", err),
  );
  void rehydrateBackgroundTasks().catch(
    (err: unknown) => console.error("[polyth] background task rehydrate failed", err),
  );
  void rehydrateToolWatchdogs().catch(
    (err: unknown) => console.error("[polyth] tool watchdog rehydrate failed", err),
  );
  void rehydrateAutoAcceptPermissions().catch(
    (err: unknown) => console.error("[polyth] auto-accept permission rehydrate failed", err),
  );
  stopApprovalDefaults = deps.approvalDefaults?.subscribe((spaceId) => {
    void refreshAutoAcceptFlags(spaceId).catch(
      (err: unknown) => console.error("[polyth] approval default refresh failed", err),
    );
  });
  void repairRelocatedBranchMetadata().catch(
    (err: unknown) => console.error("[polyth] relocated branch metadata repair failed", err),
  );

  return service;
}
