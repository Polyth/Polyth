// Polyth session log: append-only event store on node:sqlite (WAL).
// Erasable TS only. Local imports use explicit .ts.

import { DatabaseSync, type StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { installWorkspaceReferences, projectionUsesWorkspace, workspaceReferences } from "./workspaceReferences.ts";

import { MODEL_VISIBLE_TYPES, RAIL_STATUS_LIMIT_MAX, RAIL_STATUS_UNREAD_PER_PROJECT, SESSION_FOLDER_NOTE_MAX, SESSION_PURPOSE_CONVERSATION, SESSION_START_FAILED_EVENT, SESSION_SUMMARY_FIELDS, formatBrowserContextForModel, sessionDraftPreview, clampPromptHistoryLimit, normalizeSessionPerson, stripRecoveryContextBlocks } from "@polyth/contracts";
import { createProjectionRows } from "./projectionRows.ts";
import { withImmediateTransaction, type SyncOnly } from "./syncTransaction.ts";
import { REPOSITORY_SCOPE_ID_MAX, sessionRepositoryScope, type SessionRepositoryScope, type SessionWorkspace } from "@polyth/contracts/workspace";
import type {
  AgentProfile,
  AttachmentRef,
  BrowserContext,
  CanonicalEventInput,
  ChildSnapshotInput,
  ChildSnapshotResult,
  DeletionTombstone,
  DeletionTombstoneBinding,
  DeliveryMode,
  DurableOperation,
  DurableReconciliation,
  DurableResponseIntent,
  EventPage,
  SessionSummaryQuery,
  SessionSummaryPage,
  SessionFoundFacts,
  JsonObject,
  ModelMessage,
  MutationOutcome,
  ObservationCheckpoint,
  ObservationEntityKey,
  ObservationIngestionInput,
  ObservationIngestionResult,
  ObservationCursorKey,
  OperationClaimResult,
  OperationSettlement,
  PersistedRuntimeBinding,
  PrepareDeletionTombstoneInput,
  PreparedDeletionTombstoneResult,
  PrepareOperationInput,
  PreparedOperationResult,
  PrepareSessionCreateInput,
  PreparedSessionCreateResult,
  PromptHistoryEntryDto,
  QueueItemDto,
  QueueReservation,
  QueueReservationInput,
  QueueReservationResult,
  ReplayPolicy,
  ResponseIntentChoice,
  ResponseIntentInput,
  ResponseIntentSettlement,
  RuntimeEpochTransitionInput,
  RuntimeEpochTransitionResult,
  RuntimeMutationKind,
  RuntimeRestartRecoveryInput,
  RuntimeRestartRecoveryResult,
  SessionEvent,
  SessionFolderDto,
  SessionPersistence,
  SessionPerson,
  SessionPersonState,
  SessionProjection,
  SessionPromptPageDto,
  SaidCursor,
  SaidDay,
  SaidDaysQuery,
  SaidMessage,
  SaidPage,
  SaidQuery,
  SaidSearchPage,
  SaidSearchQuery,
  MemoryNarrowing,
  HarnessRecoveryLimits,
  SnapshotIngestionInput,
  SnapshotIngestionResult,
  WorkspaceLabel,
} from "@polyth/contracts";
import {
  EPOCH_RECOVERY_MAX_CHARS,
  activeObjectiveFromEvents,
  attachedKnowledge,
  buildRuntimeEpochRecoveryContext,
  compactionSummariesFromEvents,
  dialogueFromMessages,
  personTexts,
  replacedBecause,
  replacedOnSameHarness,
  withQuestionCards,
  workStateFromEvents,
} from "./recovery.ts";
import { effectiveHistory, recoveredUserText } from "./history.ts";
import { isAside } from "./conversationText.ts";
import { createChatRows } from "./chatRows.ts";
import { findWords, foldedText, matchesSearchTerms, plainLine, searchExcerpt, searchTermStem, searchTerms, type FoldedText } from "./searchText.ts";
import { polythCompactionForEpoch } from "./compaction.ts";
import { fittingNotices, joiningNotices, waitedNotices } from "./notices.ts";
import { PACKAGE_CONTEXT_OPEN } from "./packageContext.ts";
import {
  parsePromptHistoryCandidate,
  parseSessionPromptRow,
  rewindVisibility,
  type PromptHistoryCandidateRow,
  type RewindMarkerRow,
} from "./promptHistory.ts";

const PROMPT_HISTORY_CHUNK = 32;
/** Tool calls looked at between two breaths of the event loop. */
const PROMPT_HISTORY_CALLS = 100;
/** Tool calls one Space-wide request looks at for composer-shell commands. */
const PROMPT_HISTORY_CALLS_MAX = 20_000;

export { redactContinuity } from "./continuity.ts";
export type { ContinuityWorkspace } from "./continuity.ts";
export type { SessionPersonState } from "@polyth/contracts";
export { archivedSessionRetentionSummary, isPristineSessionLog, normalizedRetentionDays, sessionOwnsIsolatedCheckout, sessionRetentionSummary, sessionStillInUse } from "./retention.ts";
export type { SessionRetentionOptions, SessionRetentionSummary } from "./retention.ts";

/** Unresolved-request counters derived from durable events (never cached). */
export interface AttentionCounts { questions: number; permissions: number; unread: number }

/** Atomic queue admission result. Callers must publish queue events only when
 * `created` is true; duplicate client tokens return their original row. */
export interface QueueEnqueueResult { item: QueueItemDto; created: boolean }

export interface SearchHit { sessionId: string; field: "message"; snippet: string }

/** One ranked full-text hit on a displayed user/assistant message. */
export interface MessageSearchHit {
  sessionId: string;
  /** Canonical event seq of the matching message (reveal target). */
  seq: number;
  role: "user" | "assistant";
  time: number;
  /** Bounded plain-text excerpt around the best match. */
  snippet: string;
  /** `[start, end)` code-unit ranges inside `snippet` that matched the query. */
  ranges: Array<[number, number]>;
  /** FTS5 bm25 rank (lower is better) for cross-session ordering. */
  rank: number;
  /**
   * How a broadened search found it: `chat` — the words are spread over this
   * chat's messages rather than all in this one; `substring` — a word occurs
   * inside a longer one (`search` in `SessionSearch`). Absent: every word is
   * in this message.
   */
  via?: "chat" | "substring";
}

export interface MessageSearchOptions {
  q: string;
  limit?: number;
  /** Only sessions owned by this Space (projection `spaceId`). */
  spaceId?: string;
  /** Only sessions of one project; implies a projection join. */
  projectId?: string;
  role?: "user" | "assistant";
  /** Only hits from these sessions, at most 200; an empty list finds nothing. */
  sessionIds?: readonly string[];
  /**
   * When the all-words-in-one-message pass finds fewer than `sessions`
   * chats, also find chats whose messages hold the words between them, then
   * words inside longer words among the newest `scanMessages` messages.
   */
  broaden?: { sessions: number; scanMessages: number };
}

/** A stored draft's pills (v26 `draft_attachments`, or a projection's
 *  `draftAttachments`). They were sanitized on write; a damaged value reads as
 *  none rather than failing the row. */
function parseDraftAttachments(raw: unknown): AttachmentRef[] {
  let value = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is AttachmentRef =>
    typeof item === "object" && item !== null
    && typeof (item as AttachmentRef).id === "string" && typeof (item as AttachmentRef).name === "string");
}

/** One folded term as an FTS5 expression: a phrase, or a prefix that also accepts its stem. */
function ftsTermExpression(term: string): string {
  if (term.includes(" ")) return `"${term}"`;
  const stem = searchTermStem(term);
  return stem ? `("${term}"* OR "${stem}"*)` : `"${term}"*`;
}

/**
 * Turn free text into an FTS5 MATCH expression with the shared search-term
 * rules: every word becomes a quoted prefix (joined by AND) that also accepts
 * its stem, so «пошуків» finds «пошук»; a `"quoted phrase"` stays one
 * phrase. Nothing the user types can reach FTS5 operator syntax.
 */
export function toFtsMatchQuery(raw: string): string {
  // Explicit AND: FTS5 accepts implicit AND only between bare phrases.
  return searchTerms(raw).map(ftsTermExpression).join(" AND ");
}

const SNIPPET_MAX_CHARS = 160;
/** Full-text hits with the message each one is, read from indexes alone. */
const FTS_HITS = "events_fts f CROSS JOIN events_fts_keys k ON k.fts_rowid = f.rowid";
/** Messages the substring walk reads before the server answers others. */
const SUBSTRING_SCAN_CHUNK = 100;
/** Lets the server answer everyone else before a long read goes on. */
const nextTurn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
/** Statuses of a chat whose work is under way; any other is at rest. */
const BUSY_SESSION_STATUSES: ReadonlySet<string> = new Set(["working", "reconciling", "waiting", "epoch-pending"]);
/** 1 when a projection row failed, or rests after a turn (or a start) that
 *  ended in an error; 0 otherwise. The newest stop is found walking the
 *  session's log back from its end, so it reads few rows. */
const ERRORED_SESSION_SQL = `json_extract(data, '$.status') = 'failed' OR (json_extract(data, '$.status') NOT IN (${[...BUSY_SESSION_STATUSES].map((status) => `'${status}'`).join(", ")})
  AND COALESCE((SELECT e.type = '${SESSION_START_FAILED_EVENT}' OR json_extract(e.data, '$.reason') = 'error' FROM events e
    WHERE e.session_id = projections.session_id AND e.type IN ('turn/stopped', '${SESSION_START_FAILED_EVENT}') ORDER BY e.seq DESC LIMIT 1), 0) = 1)`;
/** One line of at most 160 characters. */
const shortError = (error: string): string => {
  const line = error.replace(/\s+/g, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
};
const SNIPPET_OPEN = "\u0001";
const SNIPPET_CLOSE = "\u0002";

/** Convert an FTS5 snippet with marker characters into text + ranges, bounded in length. */
export function decodeSnippet(marked: string): { snippet: string; ranges: Array<[number, number]> } {
  const normalized = marked.replace(/\s+/g, " ");
  let text = "";
  const ranges: Array<[number, number]> = [];
  let open = -1;
  for (const ch of normalized) {
    if (ch === SNIPPET_OPEN) { open = text.length; continue; }
    if (ch === SNIPPET_CLOSE) { if (open >= 0 && text.length > open) ranges.push([open, text.length]); open = -1; continue; }
    text += ch;
  }
  if (text.length <= SNIPPET_MAX_CHARS) return { snippet: text, ranges };
  // Window around the first highlight; keep ranges inside the window.
  const anchor = ranges[0]?.[0] ?? 0;
  const half = Math.floor(SNIPPET_MAX_CHARS / 2);
  let start = Math.max(0, Math.min(anchor - half, text.length - SNIPPET_MAX_CHARS));
  let end = Math.min(text.length, start + SNIPPET_MAX_CHARS);
  // Snap to word boundaries where cheap.
  if (start > 0) { const ws = text.indexOf(" ", start); if (ws >= 0 && ws < anchor) start = ws + 1; }
  if (end < text.length) { const ws = text.lastIndexOf(" ", end); if (ws > start && ws > (ranges[0]?.[1] ?? 0)) end = ws; }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < text.length ? "…" : "";
  const windowed = `${prefix}${text.slice(start, end)}${suffix}`;
  const shift = prefix.length - start;
  const kept = ranges
    .filter(([a, b]) => a >= start && b <= end)
    .map(([a, b]) => [a + shift, b + shift] as [number, number]);
  return { snippet: windowed, ranges: kept };
}

export interface PinnedMessageContext {
  sourceEventSeq: number;
  role: "user" | "assistant";
  text: string;
}

/** Fold pin/unpin events against their canonical message source rows. */
export function activePinnedMessages(events: readonly SessionEvent[]): PinnedMessageContext[] {
  const active = new Map<number, boolean>();
  for (const event of events) {
    if (event.type !== "context/pinned" && event.type !== "context/unpinned") continue;
    const seq = Number((event.data as { sourceEventSeq?: unknown }).sourceEventSeq);
    if (Number.isSafeInteger(seq) && seq > 0) active.set(seq, event.type === "context/pinned");
  }
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const out: PinnedMessageContext[] = [];
  for (const [sourceEventSeq, pinned] of active) {
    if (!pinned) continue;
    const source = bySeq.get(sourceEventSeq);
    if (source?.type !== "user/message" && source?.type !== "assistant/message") continue;
    const text = (source.data as { text?: unknown }).text;
    if (typeof text !== "string" || !text.trim()) continue;
    out.push({
      sourceEventSeq,
      role: source.type === "user/message" ? "user" : "assistant",
      text,
    });
  }
  return out.sort((a, b) => a.sourceEventSeq - b.sourceEventSeq);
}

/** Latest upstream compaction not already carried by an admitted user turn. */
export function unrestoredCompactionSeq(events: readonly SessionEvent[]): number | null {
  let latest = 0;
  const restored = new Set<number>();
  for (const event of events) {
    if (event.type === "session/compacted") latest = event.seq;
    if (event.type === "user/message") {
      const seq = Number(
        (event.data as { compactionRecovery?: { compactionSeq?: unknown } })
          .compactionRecovery?.compactionSeq,
      );
      if (Number.isSafeInteger(seq) && seq > 0) restored.add(seq);
    }
  }
  return latest > 0 && !restored.has(latest) ? latest : null;
}

export function compactionRecoveryText(input: {
  compactionSeq: number;
  objective?: string;
  pinned: readonly PinnedMessageContext[];
}): string {
  const lines = [
    `<polyth-compaction-recovery compaction-seq="${input.compactionSeq}">`,
    "The upstream session compacted. Restore the durable context below before handling the new request.",
  ];
  if (input.objective?.trim()) {
    lines.push("", "Active objective:", input.objective.trim());
  }
  if (input.pinned.length > 0) {
    lines.push("", "User-pinned context:");
    for (const pin of input.pinned) {
      lines.push(
        `[${pin.role} message, source event ${pin.sourceEventSeq}]`,
        pin.text,
      );
    }
  }
  lines.push("</polyth-compaction-recovery>");
  return lines.join("\n");
}

/** Context-window occupancy levels at which the next turn suggests delegation. */
export const CONTEXT_PRESSURE_LEVELS = [0.5, 0.75] as const;

/** Highest level `fraction` reached that no user turn since the latest
 * compaction has announced yet, or null.
 * ponytail: only a compaction resets the announced level; a fresh runtime leg
 * that shrinks the window without one is not re-announced. */
export function pendingContextPressure(
  events: readonly SessionEvent[],
  fraction: number | undefined,
): number | null {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const level = CONTEXT_PRESSURE_LEVELS.filter((value) => fraction >= value).at(-1);
  if (level === undefined) return null;
  let announced = 0;
  for (const event of events) {
    if (event.type === "session/compacted") announced = 0;
    if (event.type === "user/message") {
      const seen = Number((event.data as { contextPressure?: { level?: unknown } }).contextPressure?.level);
      if (Number.isFinite(seen)) announced = Math.max(announced, seen);
    }
  }
  return level > announced ? level : null;
}

export function contextPressureText(input: {
  level: number;
  fraction: number;
  usedTokens?: number;
  limitTokens?: number;
}): string {
  const k = (tokens: number) => `${Math.round(tokens / 1000)}k`;
  const size = input.usedTokens !== undefined && input.limitTokens !== undefined
    ? ` (~${k(input.usedTokens)} of ${k(input.limitTokens)} tokens)`
    : "";
  const lines = [
    `<polyth-context-pressure level="${Math.round(input.level * 100)}%">`,
    `The context window is ${Math.round(input.fraction * 100)}% full${size}. From here on, delegate broad search, large file reads and independent workstreams to subagents through the Polyth control tool (agent.spawn) when it is available, and keep only their compact results in this session.`,
  ];
  if (input.level >= 0.75) {
    lines.push("If the remaining work is large, suggest that the user compacts this session or continues in a fresh one with a short summary.");
  }
  lines.push("</polyth-context-pressure>");
  return lines.join("\n");
}

export { effectiveHistory, isContextFreeNativeCommand, recoveredUserText } from "./history.ts";
export {
  PACKAGE_CONTEXT_OPEN,
  PENDING_PACKAGE_CONTEXT_MAX_CHARS,
  pendingPackageContext,
  pendingPackageContextItems,
  pendingPersonMessageAttachments,
  type PendingPackageContextItem,
} from "./packageContext.ts";
export { latestCompletedExchange, type CompletedExchange } from "./nextAction.ts";
export { memoryShortened } from "./memoryShortened.ts";
export { maySayNothing } from "./notices.ts";

export { stripDenseContent } from "./denseContent.ts";

export {
  COMPACTION_SUMMARY_MAX_CHARS,
  COMPACTION_SUMMARY_MAX_OUTPUT_TOKENS,
  COMPACTION_SYSTEM_PROMPT,
  POLYTH_COMPACTION_SOURCE,
  compactionPrompt,
  compactionTranscript,
  compactionTranscriptLine,
  latestCompactionSummary,
  normalizeCompactionSummary,
  polythCompactionForEpoch,
} from "./compaction.ts";
export {
  COMPACTION_RECOVERY_BUDGET_SHARE,
  COMPACTION_RECOVERY_NOTE_LINES,
  EPOCH_RECOVERY_BUDGET_SHARE,
  EPOCH_RECOVERY_CEILING,
  EPOCH_RECOVERY_MAX_CHARS,
  EPOCH_RECOVERY_MAX_MESSAGES,
  EPOCH_RECOVERY_NOTE_LINES,
  activeObjectiveFromEvents,
  attachedKnowledge,
  buildRuntimeEpochRecoveryContext,
  compactionSummariesFromEvents,
  dialogueFromMessages,
  escapeRecoveryText,
  formatRecoveryDialogueLine,
  resolveEpochRecoveryLimits,
  workStateFromEvents,
} from "./recovery.ts";
export type {
  RuntimeEpochRecoveryAttachment,
  RuntimeEpochRecoveryBuild,
  RuntimeEpochRecoveryDialogueLine,
  RuntimeEpochRecoveryInput,
  RuntimeEpochRecoveryKnowledge,
  RuntimeEpochRecoveryPin,
  RuntimeEpochRecoverySectionChars,
} from "./recovery.ts";
export {
  sessionDebugRecentErrors,
  sessionDebugObservability,
  snapshotDebugEndpoint,
  snapshotDebugRuntimeBinding,
} from "./sessionDebug.ts";
export type { SessionDebugObservabilityInput } from "./sessionDebug.ts";

export type DurableSessionWatchReason = "completed" | "error" | "aborted" | "paused";
export type DurableSessionWatchDelivery = "observe" | "wake";

export interface DurableSessionWatch {
  id: string;
  spaceId: string;
  sourceSessionId: string;
  targetSessionId: string;
  events: DurableSessionWatchReason[];
  delivery: DurableSessionWatchDelivery;
  once: boolean;
  /** Its target is told of each end at once, not together with the other
   *  chats it waits for. */
  each?: boolean;
  cursorSeq: number;
  pendingSeq?: number;
  pendingOperationId?: string;
  /** The wake being sent, so that a retry sends the same words. */
  pendingText?: string;
  createdAt: number;
}

export type DurableSessionWatchCreate = DurableSessionWatch;

export interface DurableSessionWatchProgress {
  cursorSeq: number;
  pendingSeq?: number | null;
  pendingOperationId?: string | null;
  pendingText?: string | null;
}

export interface DurableSessionWatchStop {
  seq: number;
  data: JsonObject;
  /** `turn/stopped`, `session/pause-ended` (a stopped one ends paused work)
   *  or `session/start-failed` (a started chat that never ran). Absent from
   *  stores predating pauses: a turn stop. */
  type?: string;
  time?: number;
}

export interface Store extends SessionPersistence {
  /** Conservative host-only cache GC gate; unresolved mutations hold recovery evidence. */
  runtimeStorageReferenced(projectId: string, cwd: string): Promise<boolean>;
  /** Exclude new canonical references while an unreferenced cache is removed. */
  withRuntimeStorageLease(projectId: string, cwd: string, work: () => Promise<void>): Promise<boolean>;
  exportJsonl(sessionId: string): Promise<string>;
  /** Owning Space of one session (undefined when unknown / pre-tenancy). */
  spaceOfSession(sessionId: string): string | undefined;
  /** Boot migration: adopt ownerless projections into the default Space. */
  adoptSessionsIntoSpace(spaceId: string): Promise<number>;
  /** Boot migration: adopt ownerless workspace labels into the default Space. */
  adoptLabelsIntoSpace(spaceId: string): Promise<number>;
  // -- per-person conversation state (v23) --
  /** Monotonic newest `person/message` seq that mentions this person. */
  setPersonMentionSeq(sessionId: string, personId: string, seq: number): Promise<void>;
  /** The newest `person/message` carrying this client idempotency key, if any. */
  personMessageByOperation(sessionId: string, clientOperationId: string): Promise<SessionEvent | undefined>;
  /** The conversation whose `session/created` carried this client operation
   *  id. Globally unique by construction, so a retry can find it before it
   *  knows a canonical session id. */
  conversationByClientOperation(clientOperationId: string): Promise<string | undefined>;
  /** The live direct conversation whose `session/created` carried this
   *  `directKey`; a deleted one no longer counts, so the pair can start again. */
  directConversation(directKey: string): Promise<string | undefined>;
  /** A muted conversation notifies this person only of mentions. */
  setPersonMute(sessionId: string, personId: string, muted: boolean): Promise<void>;
  /** Archive (`at`, ms) or restore (null) a chat for this person alone; true
   *  when their view changed. */
  setPersonArchived(sessionId: string, personId: string, at: number | null): Promise<boolean>;
  // -- durable cross-session terminal watches --
  createSessionWatch(input: DurableSessionWatchCreate): Promise<{ watch: DurableSessionWatch; created: boolean }>;
  sessionWatch(id: string): Promise<DurableSessionWatch | undefined>;
  sessionWatches(filter?: {
    spaceId?: string;
    sourceSessionId?: string;
    targetSessionId?: string;
  }): Promise<DurableSessionWatch[]>;
  sessionWatchStopsAfter(sourceSessionId: string, afterSeq: number, limit?: number): Promise<DurableSessionWatchStop[]>;
  updateSessionWatch(id: string, progress: DurableSessionWatchProgress): Promise<DurableSessionWatch | undefined>;
  deleteSessionWatch(id: string, scope?: { spaceId?: string; targetSessionId?: string }): Promise<boolean>;
  sessionWatchObservationDelivered(targetSessionId: string, watchId: string, sourceStopSeq: number): Promise<boolean>;
  // -- durable runtime operations --
  prepareOperation(input: PrepareOperationInput): Promise<PreparedOperationResult>;
  prepareSessionCreate(input: PrepareSessionCreateInput): Promise<PreparedSessionCreateResult>;
  operation(operationId: string): Promise<DurableOperation | undefined>;
  operations(sessionId: string): Promise<DurableOperation[]>;
  claimOperation(operationId: string): Promise<OperationClaimResult>;
  /** The only unknown -> executing path. The exact pinned contract must match
   * the replay contract captured at preparation. */
  replayUnknownOperation(operationId: string, contract: string): Promise<OperationClaimResult>;
  settleOperation(operationId: string, settlement: OperationSettlement): Promise<DurableOperation>;
  /** Append the epoch marker, swap the binding, interrupt pre-reset prepared
   *  and executing operations, and optionally fence the destroyed authority's
   *  prior unknowns in one SQLite transaction. */
  transitionRuntimeEpoch(input: RuntimeEpochTransitionInput): Promise<RuntimeEpochTransitionResult>;
  /** Startup runs this automatically; the explicit API is useful before
   * handing an already-open database to a recovered scheduler. */
  recoverExecutingOperations(sessionId?: string): Promise<DurableOperation[]>;
  /** The chats with at least one operation whose outcome nobody knows. */
  sessionsWithUnknownOperation(): Promise<ReadonlySet<string>>;
  /** Warm-restart recovery: after reconciliation re-verifies the SAME owned
   *  backend session, lift restart-stranded (`code = 'process-restarted'`)
   *  `turn-submit` / `turn-steer` unknowns out of the send-admission barrier
   *  by writing an ignorable `runtime/restart-recovered` marker, and hold any
   *  reserved queue draft for review. The operations stay `unknown`. Returns
   *  `undefined` when there is nothing to recover. */
  recoverRestartInterruptedTurns(
    input: RuntimeRestartRecoveryInput,
  ): Promise<RuntimeRestartRecoveryResult | undefined>;
  // -- durable delivery queue --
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
  ): Promise<QueueEnqueueResult>;
  queueList(sessionId: string): Promise<QueueItemDto[]>;
  /** Updates text, clears native command/review state and any display text;
   *  delivery, attachments, position, and timestamps stay unchanged. */
  queueEdit(sessionId: string, queueId: string, text: string): Promise<QueueItemDto | undefined>;
  /** Validates ids are an exact permutation for the session; positions update transactionally. */
  queueReorder(sessionId: string, ids: string[]): Promise<QueueItemDto[]>;
  queueRemove(sessionId: string, queueId: string): Promise<boolean>;
  /** Whether a message waits to run next. One being sent counts until its turn
   *  is accepted, one held for review does not. */
  queueWaiting(sessionId: string): Promise<boolean>;
  /** Takes the waiting notices that fit into one step of the running turn out
   *  of the queue and records them as `delivery/steered`. The text for the
   *  model, or nothing. One queued for someone other than `personId`, whom that
   *  turn acts for, stays: a queued message runs as whoever queued it. */
  takeNotices(sessionId: string, personId?: string): Promise<string | undefined>;
  /** Folds the notices behind a notice at the queue head into it, so they run
   *  as one turn. Notices of different people stay apart, as in `takeNotices`. */
  foldNotices(sessionId: string): Promise<void>;
  /** @deprecated Compatibility-only destructive pop. Runtime dispatch must
   * use reserveQueueHead/confirmQueueReservation/releaseQueueReservation. */
  queueShift(sessionId: string): Promise<QueueItemDto | undefined>;
  /** Reserve the FIFO head and create its prepared operation atomically. */
  reserveQueueHead(input: QueueReservationInput): Promise<QueueReservationResult>;
  queueReservation(operationId: string): Promise<QueueReservation | undefined>;
  /** Confirmed admission removes the row and records queue/dispatched in the
   * same transaction as the operation confirmation. */
  confirmQueueReservation(operationId: string, receipt?: string): Promise<QueueItemDto>;
  /** Only a proven rejection-before-admission or not-applied resolution can
   * clear a reservation for a future fresh operation. */
  releaseQueueReservation(
    operationId: string,
    settlement:
      | { kind: "rejected"; code: string; message: string }
      | { kind: "not-applied"; code?: string; message: string },
  ): Promise<QueueItemDto>;
  // -- attention response compare-and-set --
  chooseResponseIntent(input: ResponseIntentInput, replay?: ReplayPolicy): Promise<ResponseIntentChoice>;
  responseIntent(sessionId: string, kind: ResponseIntentInput["kind"], requestId: string): Promise<DurableResponseIntent | undefined>;
  settleResponseIntent(operationId: string, settlement: ResponseIntentSettlement): Promise<DurableOperation>;
  // -- atomic observation ingestion --
  ingestObservation(input: ObservationIngestionInput): Promise<ObservationIngestionResult>;
  ingestSnapshot(input: SnapshotIngestionInput): Promise<SnapshotIngestionResult>;
  observationCheckpoint(key: ObservationEntityKey): Promise<ObservationCheckpoint | undefined>;
  /** Every entity checkpoint durably recorded for one backend session. */
  observationCheckpoints(
    key: Omit<ObservationEntityKey, "artifactKind" | "entityId">,
  ): Promise<ObservationCheckpoint[]>;
  observationCursor(key: ObservationCursorKey): Promise<string | undefined>;
  // -- durable admission barrier --
  startReconciliation(sessionId: string): Promise<DurableReconciliation>;
  reconciliation(sessionId: string): Promise<DurableReconciliation | undefined>;
  settleReconciliation(
    sessionId: string,
    ordinal: number,
    state: "ready" | "blocked" | "unknown",
    reason?: string,
  ): Promise<
    | { kind: "accepted"; reconciliation: DurableReconciliation }
    | { kind: "superseded"; reconciliation: DurableReconciliation }
  >;
  // -- deletion negative state, stored outside session-scoped rows --
  prepareSessionDeletion(input: PrepareDeletionTombstoneInput): Promise<PreparedDeletionTombstoneResult>;
  deletionTombstone(canonicalSessionId: string): Promise<DeletionTombstone | undefined>;
  hasDeletionTombstone(binding: DeletionTombstoneBinding): Promise<boolean>;
  retireDeletionTombstone(
    canonicalSessionId: string,
    retirement: { kind: "confirmed" } | { kind: "purged"; policy: string },
  ): Promise<DeletionTombstone>;
  /** Hard delete: events + projection + queued messages, one transaction. */
  deleteSession(sessionId: string): Promise<void>;
  deleteProjection(sessionId: string): Promise<void>;
  // -- organization: folders + labels --
  folderList(projectId: string): Promise<SessionFolderDto[]>;
  /** Owning project of a folder — the tenancy guard's join point for folder
   *  ids, which carry no Space of their own. */
  folderProject(id: string): string | undefined;
  folderCreate(projectId: string, name: string, parentId?: string): Promise<SessionFolderDto>;
  /** Stale expectedRevision → conflict; parent move validates same-project + acyclic. */
  folderUpdate(id: string, patch: { name?: string; parentId?: string | null; position?: number; note?: string | null }, expectedRevision: number): Promise<SessionFolderDto>;
  /** Children reparent to the removed folder's parent. Returns false when absent. */
  folderRemove(id: string): Promise<boolean>;
  /** `spaceId` scopes the listing to one tenant; callers holding a
   *  SpaceContext must always pass it. */
  labelList(spaceId?: string): Promise<WorkspaceLabel[]>;
  labelCreate(name: string, color: string, spaceId?: string): Promise<WorkspaceLabel>;
  labelUpdate(id: string, patch: { name?: string; color?: string; position?: number }, expectedRevision: number, spaceId?: string): Promise<WorkspaceLabel>;
  labelRemove(id: string, spaceId?: string): Promise<boolean>;
  // -- derived counters + search --
  /** With `personId`, unread counts use that person's own cursor. */
  attentionFor(sessionIds: string[], personId?: string): Promise<Record<string, AttentionCounts>>;
  /** Advance the shared pre-v21 read cursor (highest event seq actually seen).
   *  Returns whether the cursor moved; unread bold derives from it. */
  setReadCursor(sessionId: string, seq: number): Promise<boolean>;
  /** Synchronous per-person unread counts; see `attentionFor`. */
  unreadFor(sessionIds: readonly string[], personId: string): Record<string, number>;
  /** Synchronous: each person's own draft, read cursor and pin (v21). */
  personStates(sessionIds: readonly string[], personId: string): Record<string, SessionPersonState>;
  /** Synchronous: the ids among these that any person pinned. Automatic
   *  cleanup decides for a whole Space, so it cannot scan `personStates` one
   *  member at a time. */
  pinnedSessionIds(sessionIds: readonly string[]): ReadonlySet<string>;
  /** Monotonic; returns whether that person's cursor moved. */
  setPersonReadCursor(sessionId: string, personId: string, seq: number): Promise<boolean>;
  /** An empty text records a clear; the stamp orders concurrent writers. */
  savePersonDraft(sessionId: string, personId: string, text: string, draftUpdatedAt: number, attachments?: readonly AttachmentRef[]): Promise<void>;
  /** `null` records an explicit unpin that hides any pre-v21 shared pin. */
  setPersonPin(sessionId: string, personId: string, pinned: { position: number } | null): Promise<void>;
  /** Compatibility wrapper over `searchMessages`: one bounded snippet per hit,
   *  at most two per session, no scope filter. */
  searchEventText(q: string, limit?: number): Promise<SearchHit[]>;
  /** Ranked FTS5 search over displayed user/assistant message text. Prefix
   *  matching, diacritic folding, bm25 rank; hidden internal prompts are
   *  never indexed. */
  searchMessages(opts: MessageSearchOptions): Promise<MessageSearchHit[]>;
  said(query: SaidQuery & { spaceId: string }): Promise<SaidPage>;
  searchSaid(query: SaidSearchQuery & { spaceId: string }): Promise<SaidSearchPage>;
  saidDays(query: SaidDaysQuery & { spaceId: string }): Promise<SaidDay[]>;
  /** Newest eligible `user/message` composer payloads in one Space, oldest-first.
   *  With `personId`, prompts another person wrote are skipped; with
   *  `visible`, so are prompts from chats the reader cannot open. */
  listPromptHistory(opts: {
    spaceId: string;
    sessionId?: string;
    limit: number;
    personId?: string;
    visible?: (sessionId: string) => boolean;
  }): Promise<PromptHistoryEntryDto[]>;
  listSessionPrompts(opts: {
    spaceId: string;
    sessionId: string;
    limit: number;
    beforeSeq?: number;
  }): Promise<SessionPromptPageDto>;
  // -- server-owned agent profiles --
  profileList(): Promise<AgentProfile[]>;
  profileGet(id: string): Promise<AgentProfile | undefined>;
  profileCreate(input: Omit<AgentProfile, "id" | "revision" | "createdAt" | "updatedAt">): Promise<AgentProfile>;
  /** Stale expectedRevision → conflict. providerID/modelID stay immutable per profile. */
  profileUpdate(id: string, patch: Partial<Omit<AgentProfile, "id" | "revision" | "createdAt" | "updatedAt">>, expectedRevision: number): Promise<AgentProfile>;
  profileRemove(id: string): Promise<boolean>;
}

export type RuntimeMutationStore = Pick<
  Store,
  "prepareOperation" | "operations" | "claimOperation" | "settleOperation"
>;

export interface ExecuteDurableRuntimeMutationInput<T> {
  store: RuntimeMutationStore;
  sessionId: string;
  mutationKind: RuntimeMutationKind;
  intentEvent: CanonicalEventInput;
  call(operationId: string): Promise<MutationOutcome<T>>;
  receipt?(value: T): string | undefined;
  recoverConfirmed?(operation: DurableOperation): T | undefined;
}

/**
 * Durable prepare/claim/settle for non-canonical background runtime work.
 * A stable synthetic session id lets a retried worker observe the original
 * unknown operation instead of issuing the mutation again.
 */
const executeDurableRuntimeMutationCore = async <T,>(
  input: ExecuteDurableRuntimeMutationInput<T>,
): Promise<MutationOutcome<T>> => {
  const matches = (await input.store.operations(input.sessionId))
    .filter((operation) => operation.mutationKind === input.mutationKind);
  if (matches.length > 1) {
    return {
      kind: "rejected",
      code: "durable-operation-conflict",
      message: `multiple ${input.mutationKind} operations exist for ${input.sessionId}`,
    };
  }

  let operation = matches[0];
  if (!operation) {
    operation = (await input.store.prepareOperation({
      sessionId: input.sessionId,
      mutationKind: input.mutationKind,
      intentEvent: input.intentEvent,
    })).operation;
  }

  if (operation.state === "confirmed") {
    const recovered = input.recoverConfirmed?.(operation);
    return recovered === undefined
      ? {
          kind: "rejected",
          code: "already-confirmed",
          message: `${input.mutationKind} was already confirmed`,
        }
      : {
          kind: "confirmed",
          value: recovered,
          ...(operation.receipt ? { receipt: operation.receipt } : {}),
        };
  }
  if (operation.state === "unknown" || operation.state === "executing") {
    return {
      kind: "unknown",
      operationId: operation.operationId,
      message: operation.message
        ?? `${input.mutationKind} is already ${operation.state}; it will not be replayed`,
    };
  }
  if (operation.state === "rejected" || operation.state === "not-applied") {
    return {
      kind: "rejected",
      code: operation.code ?? operation.state,
      message: operation.message ?? `${input.mutationKind} is ${operation.state}`,
    };
  }

  const claim = await input.store.claimOperation(operation.operationId);
  if (claim.kind !== "claimed") {
    const current = claim.operation;
    return {
      kind: "unknown",
      operationId: operation.operationId,
      message: current?.message
        ?? `${input.mutationKind} is owned by another executor`,
    };
  }

  let outcome: MutationOutcome<T>;
  try {
    outcome = await input.call(operation.operationId);
  } catch (error) {
    outcome = {
      kind: "unknown",
      operationId: operation.operationId,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (outcome.kind === "confirmed") {
    const receipt = outcome.receipt ?? input.receipt?.(outcome.value);
    await input.store.settleOperation(operation.operationId, {
      kind: "confirmed",
      ...(receipt ? { receipt } : {}),
    });
  } else if (outcome.kind === "rejected") {
    await input.store.settleOperation(operation.operationId, {
      kind: "rejected",
      code: outcome.code,
      message: outcome.message,
    });
  } else {
    await input.store.settleOperation(operation.operationId, {
      kind: "unknown",
      message: outcome.message,
    });
    outcome = { ...outcome, operationId: operation.operationId };
  }
  return outcome;
};

const runtimeMutationTails = new WeakMap<
  RuntimeMutationStore,
  Map<string, Promise<void>>
>();

export async function executeDurableRuntimeMutation<T>(
  input: ExecuteDurableRuntimeMutationInput<T>,
): Promise<MutationOutcome<T>> {
  let tails = runtimeMutationTails.get(input.store);
  if (!tails) {
    tails = new Map();
    runtimeMutationTails.set(input.store, tails);
  }
  const key = `${input.sessionId}\0${input.mutationKind}`;
  const prior = tails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const current = prior.catch(() => {}).then(() => gate);
  tails.set(key, current);
  await prior.catch(() => {});
  try {
    return await executeDurableRuntimeMutationCore(input);
  } finally {
    release();
    if (tails.get(key) === current) tails.delete(key);
  }
}

/** How many forward-only migrations createStore applies (its MIGRATIONS list). */
export const SESSION_SCHEMA_VERSION = 28;

/** Migrations createStore would apply to an existing sessions database, read
 *  without changing it; 0 for a current or empty one. A host snapshots the
 *  file first, since only that copy can take an update back. */
export function pendingSessionMigrations(dbPath: string): number {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>)
      .map((row) => row.name));
    if (!tables.has("events")) return 0;
    const row = tables.has("schema_meta")
      ? db.prepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as { value: string } | undefined
      : undefined;
    return Math.max(0, SESSION_SCHEMA_VERSION - (row ? Number(row.value) : 0));
  } finally {
    db.close();
  }
}

export function createStore(dbPath: string): Store {
  const raw = new DatabaseSync(dbPath);
  // Closed-store fence: teardown may begin while a service operation is still
  // inside itself. Getting a live service reference does not cancel that work,
  // so every sqlite boundary must refuse after close() rather than touch a
  // disposed DatabaseSync.
  let closed = false;
  const assertOpen = (): void => {
    if (closed) {
      throw Object.assign(new Error("session store is closed"), { code: "unavailable" });
    }
  };
  const sqlitePrepare = (sql: string): StatementSync => {
    assertOpen();
    return raw.prepare(sql);
  };
  const sqliteExec = (sql: string): void => {
    assertOpen();
    raw.exec(sql);
  };
  sqliteExec("PRAGMA journal_mode = WAL");
  sqliteExec("PRAGMA synchronous = NORMAL");
  // The shared chat-search rule inside SQL: SQLite's own lower() folds ASCII
  // only, so «Пошук» never found «пошук». `terms` is a JSON array of folded
  // search terms; every one must occur in `text` (exactly or by its stem).
  raw.function("polyth_search_match", { deterministic: true }, (text: unknown, terms: unknown) => {
    if (typeof text !== "string" || typeof terms !== "string") return 0;
    try { return matchesSearchTerms([text], JSON.parse(terms) as string[]) ? 1 : 0; } catch { return 0; }
  });
  // Transaction control statements are compiled once per connection: every
  // appended event runs BEGIN IMMEDIATE + COMMIT. Created before migrations
  // (which run inside transaction()); cleared in close().
  const txStmts = new Map<string, StatementSync>();
  const txRun = (sql: string): void => {
    assertOpen();
    let st = txStmts.get(sql);
    if (!st) { st = raw.prepare(sql); txStmts.set(sql, st); }
    st.run();
  };
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL,
      seq       INTEGER NOT NULL,
      id        TEXT NOT NULL,
      time      INTEGER NOT NULL,
      type      TEXT NOT NULL,
      data      TEXT NOT NULL,
      ignorable INTEGER NOT NULL DEFAULT 0,
      surface_op TEXT,
      source_seqs TEXT,
      producer  TEXT,
      v         INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (session_id, seq)
    )
  `);
  sqliteExec(`
    CREATE TABLE IF NOT EXISTS projections (
      session_id TEXT PRIMARY KEY,
      data TEXT NOT NULL
    )
  `);

  // Forward-only, transactional schema migrations. Reopening an old DB runs
  // only the missing steps; reopening a new DB is a no-op.
  sqliteExec(`CREATE TABLE IF NOT EXISTS schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  const getVersion = (): number => {
    const row = sqlitePrepare("SELECT value FROM schema_meta WHERE key = 'version'").get() as { value: string } | undefined;
    return row ? Number(row.value) : 0;
  };
  const setVersion = (v: number): void => {
    sqlitePrepare(
      "INSERT INTO schema_meta (key, value) VALUES ('version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(String(v));
  };
  const MIGRATIONS: Array<() => void> = [
    // v1: durable per-session delivery queue
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS session_queue (
          queue_id   TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          position   INTEGER NOT NULL,
          text       TEXT NOT NULL,
          delivery   TEXT NOT NULL DEFAULT 'queue',
          created_at INTEGER NOT NULL
        )
      `);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_queue_session ON session_queue (session_id, position)");
    },
    // v2: session folders + workspace labels
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS folders (
          id         TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          parent_id  TEXT,
          name       TEXT NOT NULL,
          position   INTEGER NOT NULL DEFAULT 0,
          revision   INTEGER NOT NULL DEFAULT 1
        )
      `);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_folders_project ON folders (project_id, position)");
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS labels (
          id       TEXT PRIMARY KEY,
          name     TEXT NOT NULL,
          color    TEXT NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          revision INTEGER NOT NULL DEFAULT 1
        )
      `);
    },
    // v3: server-owned agent profiles
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS agent_profiles (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          model_id    TEXT NOT NULL,
          agent       TEXT,
          mode        TEXT,
          thinking    TEXT,
          features    TEXT NOT NULL DEFAULT '{}',
          notes       TEXT,
          icon        TEXT,
          color       TEXT,
          revision    INTEGER NOT NULL DEFAULT 1,
          created_at  INTEGER NOT NULL,
          updated_at  INTEGER NOT NULL
        )
      `);
    },
    // v4: queued messages keep their attachments
    () => {
      sqliteExec("ALTER TABLE session_queue ADD COLUMN attachments TEXT");
    },
    // v5: index for the message-search read path (searchEventText filters on
    // type and orders by time; the primary key only covers session_id+seq)
    () => {
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_events_type_time ON events (type, time)");
    },
    // v6: instant-load read paths — project-scoped projection listing via an
    // indexed generated column, indexed per-session type lookups, and
    // append-maintained open-attention counters replacing full log scans.
    () => {
      sqliteExec(
        "ALTER TABLE projections ADD COLUMN project_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.projectId')) VIRTUAL",
      );
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_projections_project ON projections (project_id)");
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_events_session_type ON events (session_id, type)");
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS attention_open (
          session_id TEXT NOT NULL,
          kind       TEXT NOT NULL,
          request_id TEXT NOT NULL,
          PRIMARY KEY (session_id, kind, request_id)
        )
      `);
      // Backfill from the durable log so counters on old databases stay honest.
      sqliteExec(`
        INSERT OR IGNORE INTO attention_open (session_id, kind, request_id)
        SELECT e.session_id,
               CASE WHEN e.type = 'permission/requested' THEN 'permission' ELSE 'question' END,
               json_extract(e.data, '$.requestId')
        FROM events e
        WHERE e.type IN ('permission/requested','question/asked','secret/requested')
          AND json_extract(e.data, '$.requestId') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM events r
            WHERE r.session_id = e.session_id
              AND r.type = CASE
                WHEN e.type = 'permission/requested' THEN 'permission/resolved'
                WHEN e.type = 'secret/requested' THEN 'secret/resolved'
                ELSE 'question/answered' END
              AND json_extract(r.data, '$.requestId') = json_extract(e.data, '$.requestId')
          )
      `);
    },
    // v7: OpenCode reliability hardening. Operation state is authoritative;
    // queue leases, semantic observation identity, response CAS, restart
    // barriers, and deletion negative state are durable across process restart.
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS runtime_operations (
          operation_id    TEXT PRIMARY KEY,
          session_id      TEXT NOT NULL,
          ordinal         INTEGER NOT NULL,
          mutation_kind   TEXT NOT NULL,
          state           TEXT NOT NULL CHECK (
            state IN ('prepared','executing','confirmed','rejected','unknown','not-applied')
          ),
          replay_kind     TEXT NOT NULL CHECK (replay_kind IN ('never','same-operation-id')),
          replay_contract TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          code            TEXT,
          message         TEXT,
          receipt         TEXT,
          owner_event_seq INTEGER,
          UNIQUE (session_id, ordinal)
        )
      `);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_runtime_operations_session ON runtime_operations (session_id, ordinal)");
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_runtime_operations_state ON runtime_operations (state)");

      sqliteExec("ALTER TABLE session_queue ADD COLUMN reservation_operation_id TEXT");
      sqliteExec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_reservation_operation ON session_queue (reservation_operation_id) WHERE reservation_operation_id IS NOT NULL",
      );

      sqliteExec(`
        CREATE TABLE IF NOT EXISTS response_intents (
          session_id   TEXT NOT NULL,
          kind         TEXT NOT NULL CHECK (kind IN ('permission','question','secret')),
          request_id   TEXT NOT NULL,
          operation_id TEXT NOT NULL UNIQUE,
          payload      TEXT NOT NULL,
          created_at   INTEGER NOT NULL,
          PRIMARY KEY (session_id, kind, request_id)
        )
      `);

      sqliteExec(`
        CREATE TABLE IF NOT EXISTS observations (
          authority_id          TEXT NOT NULL,
          directory             TEXT NOT NULL,
          workspace             TEXT NOT NULL,
          backend_session_id    TEXT NOT NULL,
          artifact_kind         TEXT NOT NULL,
          entity_id             TEXT NOT NULL,
          revision              TEXT NOT NULL,
          session_id            TEXT NOT NULL,
          observed_generation   INTEGER NOT NULL,
          reconciliation_ordinal INTEGER NOT NULL,
          canonical_seqs        TEXT NOT NULL,
          observed_at           INTEGER NOT NULL,
          PRIMARY KEY (
            authority_id, directory, workspace, backend_session_id,
            artifact_kind, entity_id, revision
          )
        )
      `);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_observations_session ON observations (session_id)");
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS observation_checkpoints (
          authority_id       TEXT NOT NULL,
          directory          TEXT NOT NULL,
          workspace          TEXT NOT NULL,
          backend_session_id TEXT NOT NULL,
          artifact_kind      TEXT NOT NULL,
          entity_id          TEXT NOT NULL,
          revision           TEXT NOT NULL,
          state_rank         INTEGER,
          value              TEXT NOT NULL,
          updated_at         INTEGER NOT NULL,
          PRIMARY KEY (
            authority_id, directory, workspace, backend_session_id,
            artifact_kind, entity_id
          )
        )
      `);
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS observation_cursors (
          authority_id       TEXT NOT NULL,
          directory          TEXT NOT NULL,
          workspace          TEXT NOT NULL,
          backend_session_id TEXT NOT NULL,
          channel            TEXT NOT NULL,
          cursor_after       TEXT NOT NULL,
          updated_at         INTEGER NOT NULL,
          PRIMARY KEY (authority_id, directory, workspace, backend_session_id, channel)
        )
      `);

      sqliteExec(`
        CREATE TABLE IF NOT EXISTS session_reconciliations (
          session_id TEXT PRIMARY KEY,
          ordinal    INTEGER NOT NULL,
          state      TEXT NOT NULL CHECK (state IN ('reconciling','ready','blocked','unknown')),
          reason     TEXT,
          updated_at INTEGER NOT NULL
        )
      `);

      sqliteExec(`
        CREATE TABLE IF NOT EXISTS deletion_tombstones (
          canonical_session_id TEXT PRIMARY KEY,
          authority_id         TEXT NOT NULL,
          endpoint_generation  INTEGER NOT NULL,
          directory            TEXT NOT NULL,
          workspace            TEXT NOT NULL,
          backend_session_id   TEXT NOT NULL,
          operation_id         TEXT NOT NULL UNIQUE,
          created_at           INTEGER NOT NULL,
          retired_at           INTEGER,
          retirement_kind      TEXT CHECK (retirement_kind IN ('confirmed','purged')),
          retirement_policy    TEXT
        )
      `);
      sqliteExec(
        `CREATE INDEX IF NOT EXISTS idx_deletion_tombstone_binding
         ON deletion_tombstones (
           authority_id, directory, workspace, backend_session_id, retired_at
         )`,
      );
    },
    // v8: runtime epochs. Fenced is a terminal unknown-outcome disposition,
    // and queue admissions fenced by an epoch become durable held drafts.
    () => {
      sqliteExec(`
        CREATE TABLE runtime_operations_v8 (
          operation_id    TEXT PRIMARY KEY,
          session_id      TEXT NOT NULL,
          ordinal         INTEGER NOT NULL,
          mutation_kind   TEXT NOT NULL,
          state           TEXT NOT NULL CHECK (
            state IN ('prepared','executing','confirmed','rejected','unknown','not-applied','fenced')
          ),
          replay_kind     TEXT NOT NULL CHECK (replay_kind IN ('never','same-operation-id')),
          replay_contract TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          code            TEXT,
          message         TEXT,
          receipt         TEXT,
          owner_event_seq INTEGER,
          UNIQUE (session_id, ordinal)
        );
        INSERT INTO runtime_operations_v8
          SELECT * FROM runtime_operations;
        DROP TABLE runtime_operations;
        ALTER TABLE runtime_operations_v8 RENAME TO runtime_operations;
        CREATE INDEX idx_runtime_operations_session
          ON runtime_operations (session_id, ordinal);
        CREATE INDEX idx_runtime_operations_state
          ON runtime_operations (state);
        ALTER TABLE session_queue
          ADD COLUMN held_for_review INTEGER NOT NULL DEFAULT 0
          CHECK (held_for_review IN (0, 1));
      `);
    },
    // v9: per-session read cursors. The cursor is the highest event seq the
    // user has actually seen; navigator unread bold counts assistant messages
    // past it. Sessions without a cursor (legacy, never opened since the
    // feature shipped) count as read — bold only appears for messages that
    // arrived after the user last looked.
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS session_read (
          session_id TEXT PRIMARY KEY,
          seq INTEGER NOT NULL
        )
      `);
    },
    // v10: Spaces. Sessions are tenant-owned; listing and event fan-out filter
    // on the owning Space, so it is a generated column (like project_id)
    // rather than a join through the project registry on every read. Rows
    // written before tenancy have no spaceId — the server's boot migration
    // adopts them into the default Space via adoptSessionsIntoSpace().
    () => {
      sqliteExec(
        "ALTER TABLE projections ADD COLUMN space_id TEXT GENERATED ALWAYS AS (json_extract(data, '$.spaceId')) VIRTUAL",
      );
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_projections_space ON projections (space_id)");
      sqliteExec(
        "CREATE INDEX IF NOT EXISTS idx_projections_space_project ON projections (space_id, project_id)",
      );
    },
    // v11: workspace labels are Space-owned. Folders already scope through
    // their project; labels were global, so their NAMES were visible to every
    // tenant. Rows written before tenancy are adopted by the boot migration.
    () => {
      sqliteExec("ALTER TABLE labels ADD COLUMN space_id TEXT");
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_labels_space ON labels (space_id, position)");
    },
    // v12: authoritative profile routes are harness-qualified. Existing rows
    // remain NULL because their origin cannot be proven from provider/model
    // strings alone; new exact profiles always write a harness id.
    () => {
      sqliteExec("ALTER TABLE agent_profiles ADD COLUMN harness_id TEXT");
    },
    // v13: native command identity survives deferred queue admission.
    () => {
      sqliteExec("ALTER TABLE session_queue ADD COLUMN command TEXT");
    },
    // v14: retries/regenerations retain their chat-hidden presentation when queued.
    () => {
      sqliteExec(`ALTER TABLE session_queue
        ADD COLUMN hidden_user_message INTEGER NOT NULL DEFAULT 0
        CHECK (hidden_user_message IN (0, 1))`);
    },
    // v15: queued turns preserve validated memory narrowing across dispatch
    // and restart. Null retains the pre-memory behavior.
    () => {
      sqliteExec("ALTER TABLE session_queue ADD COLUMN memory TEXT");
    },
    // v16: navigator keyset reads and tenant-scoped page revision. Derived
    // indexes/metadata only; canonical event bytes and retention are unchanged.
    () => {
      sqliteExec("CREATE INDEX idx_projections_navigator ON projections(COALESCE(space_id, ''), project_id, CAST(json_extract(data, '$.updatedAt') AS INTEGER) DESC, session_id DESC)");
      sqliteExec("CREATE INDEX idx_projections_space_recent ON projections(COALESCE(space_id, ''), CAST(json_extract(data, '$.updatedAt') AS INTEGER) DESC, session_id DESC)");
      sqliteExec("CREATE TABLE session_catalog_revision(space_id TEXT PRIMARY KEY, revision INTEGER NOT NULL)");
      sqliteExec("INSERT INTO session_catalog_revision SELECT COALESCE(space_id, ''), 1 FROM projections GROUP BY space_id");
      for (const [action, row] of [["INSERT", "new"], ["UPDATE", "new"], ["DELETE", "old"]] as const) {
        sqliteExec(`CREATE TRIGGER session_catalog_${action.toLowerCase()} AFTER ${action} ON projections BEGIN
          INSERT INTO session_catalog_revision VALUES(COALESCE(${row}.space_id, ''), 1)
          ON CONFLICT(space_id) DO UPDATE SET revision = revision + 1; END`);
      }
      sqliteExec(`CREATE TRIGGER session_catalog_move AFTER UPDATE ON projections WHEN old.space_id IS NOT new.space_id BEGIN
        INSERT INTO session_catalog_revision VALUES(COALESCE(old.space_id, ''), 1)
        ON CONFLICT(space_id) DO UPDATE SET revision = revision + 1; END`);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_events_unread ON events(session_id, seq) WHERE type = 'assistant/message'");
    },
    // v17: physical checkout references, derived from projection metadata.
    () => installWorkspaceReferences(raw),
    // v18: durable event-driven session watches. The graph is keyed by
    // canonical Polyth session ids and shares this store's locking/transactions.
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS session_watches (
          id                   TEXT PRIMARY KEY,
          space_id             TEXT NOT NULL,
          source_session_id    TEXT NOT NULL,
          target_session_id    TEXT NOT NULL,
          events               TEXT NOT NULL,
          delivery             TEXT NOT NULL CHECK (delivery IN ('observe','wake')),
          once_watch           INTEGER NOT NULL CHECK (once_watch IN (0,1)),
          cursor_seq           INTEGER NOT NULL,
          pending_seq          INTEGER,
          pending_operation_id TEXT,
          created_at           INTEGER NOT NULL
        )
      `);
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_session_watches_source ON session_watches (source_session_id)");
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_session_watches_target ON session_watches (target_session_id)");
      sqliteExec("CREATE INDEX IF NOT EXISTS idx_session_watches_space ON session_watches (space_id)");
      sqliteExec(`
        CREATE UNIQUE INDEX IF NOT EXISTS idx_session_watches_unique
        ON session_watches (
          space_id, source_session_id, target_session_id, events, delivery, once_watch
        )
      `);
    },
    // v19: navigator merge receipts. Sessions merged before the receipt
    // existed take it from their latest `isolation/merged` log notice, unless
    // a later isolation that has not been published is still active.
    () => {
      sqliteExec(`
        UPDATE projections SET data = json_set(data, '$.isolationMerge', (
          SELECT json_object(
            'targetBranch', json_extract(e.data, '$.targetBranch'),
            'commit', json_extract(e.data, '$.commit'),
            'at', e.time)
          FROM events e
          WHERE e.session_id = projections.session_id AND e.type = 'isolation/merged'
            AND json_extract(e.data, '$.targetBranch') IS NOT NULL
            AND json_extract(e.data, '$.commit') IS NOT NULL
          ORDER BY e.seq DESC LIMIT 1))
        WHERE json_extract(data, '$.isolationMerge') IS NULL
          AND (json_extract(data, '$.isolation') IS NULL
            OR json_extract(data, '$.isolation.resultCommit') IS NOT NULL)
          AND EXISTS (
            SELECT 1 FROM events e
            WHERE e.session_id = projections.session_id AND e.type = 'isolation/merged'
              AND json_extract(e.data, '$.targetBranch') IS NOT NULL
              AND json_extract(e.data, '$.commit') IS NOT NULL)
      `);
    },
    // v20: full-text message index. A standalone FTS5 table (the events table
    // has no stable INTEGER PRIMARY KEY, so external-content mode is unsafe
    // across VACUUM) mirrors the displayed text of user/assistant messages;
    // triggers keep it append-consistent, the backfill covers old logs.
    // Internal prompts (hidden/auto-resume/conflict wrappers) are not
    // indexed, so search can never surface text the conversation hides.
    () => {
      sqliteExec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
          text,
          session_id UNINDEXED,
          seq UNINDEXED,
          role UNINDEXED,
          tokenize = 'unicode61 remove_diacritics 2'
        )
      `);
      sqliteExec(`
        CREATE TRIGGER IF NOT EXISTS trg_events_fts_insert AFTER INSERT ON events
        WHEN NEW.type IN ('user/message', 'assistant/message')
          AND json_valid(NEW.data)
          AND json_type(NEW.data, '$.text') = 'text'
          AND json_extract(NEW.data, '$.hiddenUserMessage') IS NOT 1
          AND json_extract(NEW.data, '$.autoResume') IS NOT 1
          AND json_extract(NEW.data, '$.githubConflictResolution') IS NOT 1
        BEGIN
          INSERT INTO events_fts (text, session_id, seq, role)
          VALUES (
            json_extract(NEW.data, '$.text'), NEW.session_id, NEW.seq,
            CASE NEW.type WHEN 'user/message' THEN 'user' ELSE 'assistant' END
          );
        END
      `);
      sqliteExec(`
        CREATE TRIGGER IF NOT EXISTS trg_events_fts_delete AFTER DELETE ON events
        BEGIN
          DELETE FROM events_fts WHERE session_id = OLD.session_id AND seq = OLD.seq;
        END
      `);
      sqliteExec(`
        INSERT INTO events_fts (text, session_id, seq, role)
        SELECT json_extract(data, '$.text'), session_id, seq,
               CASE type WHEN 'user/message' THEN 'user' ELSE 'assistant' END
        FROM events
        WHERE type IN ('user/message', 'assistant/message')
          AND json_valid(data)
          AND json_type(data, '$.text') = 'text'
          AND json_extract(data, '$.hiddenUserMessage') IS NOT 1
          AND json_extract(data, '$.autoResume') IS NOT 1
          AND json_extract(data, '$.githubConflictResolution') IS NOT 1
      `);
    },
    // v21: people in shared sessions. Each person keeps their own read
    // cursor, composer draft and pin; a NULL column means that person never
    // chose one, so the pre-v21 shared values (session_read, projection
    // draft/pinned) still apply. pin_position -1 records an explicit unpin.
    // Queued messages remember who queued them so dispatch admits the turn
    // as that person.
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS session_person_state (
          session_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          read_seq INTEGER,
          draft TEXT,
          draft_updated_at INTEGER,
          pin_position INTEGER,
          PRIMARY KEY (session_id, user_id)
        ) WITHOUT ROWID
      `);
      // Re-runnable like the IF NOT EXISTS steps: an interrupted or rewound
      // schema may already carry the column.
      const queueColumns = sqlitePrepare("PRAGMA table_info(session_queue)").all() as Array<{ name: string }>;
      if (!queueColumns.some((column) => column.name === "author")) {
        sqliteExec("ALTER TABLE session_queue ADD COLUMN author TEXT");
      }
    },
    // v22: indexed keys for the full-text mirror. FTS5 cannot index its
    // UNINDEXED session_id/seq columns, so the v20 delete trigger's
    // `WHERE session_id = ? AND seq = ?` scanned the whole mirror once per
    // deleted event: deleting a session of a few thousand events held the
    // synchronous store, and with it every request, for minutes (2026-10-15:
    // ~37 ms per scan on a 104k-row mirror, a 3m44s server stall). The key
    // table maps each (session_id, seq) to its FTS5 rowid, which is stable
    // across VACUUM, so deletes become primary-key lookups.
    () => {
      sqliteExec(`
        CREATE TABLE IF NOT EXISTS events_fts_keys (
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          fts_rowid INTEGER NOT NULL,
          PRIMARY KEY (session_id, seq)
        ) WITHOUT ROWID
      `);
      sqliteExec("DROP TRIGGER IF EXISTS trg_events_fts_insert");
      sqliteExec("DROP TRIGGER IF EXISTS trg_events_fts_delete");
      sqliteExec(`
        CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events
        WHEN NEW.type IN ('user/message', 'assistant/message')
          AND json_valid(NEW.data)
          AND json_type(NEW.data, '$.text') = 'text'
          AND json_extract(NEW.data, '$.hiddenUserMessage') IS NOT 1
          AND json_extract(NEW.data, '$.autoResume') IS NOT 1
          AND json_extract(NEW.data, '$.githubConflictResolution') IS NOT 1
        BEGIN
          INSERT INTO events_fts (text, session_id, seq, role)
          VALUES (
            json_extract(NEW.data, '$.text'), NEW.session_id, NEW.seq,
            CASE NEW.type WHEN 'user/message' THEN 'user' ELSE 'assistant' END
          );
          INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
          VALUES (NEW.session_id, NEW.seq, last_insert_rowid());
        END
      `);
      // Only message events are ever mirrored, so every other deleted event
      // skips the trigger body entirely.
      sqliteExec(`
        CREATE TRIGGER trg_events_fts_delete AFTER DELETE ON events
        WHEN OLD.type IN ('user/message', 'assistant/message')
        BEGIN
          DELETE FROM events_fts WHERE rowid IN (
            SELECT fts_rowid FROM events_fts_keys WHERE session_id = OLD.session_id AND seq = OLD.seq
          );
          DELETE FROM events_fts_keys WHERE session_id = OLD.session_id AND seq = OLD.seq;
        END
      `);
      // One scan at migration time instead of one per future deleted event.
      sqliteExec("DELETE FROM events_fts_keys");
      sqliteExec(`
        INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
        SELECT session_id, seq, rowid FROM events_fts
      `);
    },
    // v23: people-first conversation state and person-message search.
    // `last_mention_seq` is the newest `person/message` mentioning that
    // person; `muted` suppresses non-mention conversation notifications.
    // The FTS triggers gain `person/message` so search finds people's text;
    // the mirror row is labelled `user` because the FTS role column and every
    // consumer only distinguish user vs assistant text.
    () => {
      const personColumns = sqlitePrepare("PRAGMA table_info(session_person_state)").all() as Array<{ name: string }>;
      if (!personColumns.some((column) => column.name === "last_mention_seq")) {
        sqliteExec("ALTER TABLE session_person_state ADD COLUMN last_mention_seq INTEGER");
      }
      if (!personColumns.some((column) => column.name === "muted")) {
        sqliteExec("ALTER TABLE session_person_state ADD COLUMN muted INTEGER");
      }
      sqliteExec("DROP TRIGGER IF EXISTS trg_events_fts_insert");
      sqliteExec("DROP TRIGGER IF EXISTS trg_events_fts_delete");
      sqliteExec(`
        CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events
        WHEN NEW.type IN ('user/message', 'assistant/message', 'person/message')
          AND json_valid(NEW.data)
          AND json_type(NEW.data, '$.text') = 'text'
          AND json_extract(NEW.data, '$.hiddenUserMessage') IS NOT 1
          AND json_extract(NEW.data, '$.autoResume') IS NOT 1
          AND json_extract(NEW.data, '$.githubConflictResolution') IS NOT 1
        BEGIN
          INSERT INTO events_fts (text, session_id, seq, role)
          VALUES (
            json_extract(NEW.data, '$.text'), NEW.session_id, NEW.seq,
            CASE NEW.type WHEN 'assistant/message' THEN 'assistant' ELSE 'user' END
          );
          INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
          VALUES (NEW.session_id, NEW.seq, last_insert_rowid());
        END
      `);
      sqliteExec(`
        CREATE TRIGGER trg_events_fts_delete AFTER DELETE ON events
        WHEN OLD.type IN ('user/message', 'assistant/message', 'person/message')
        BEGIN
          DELETE FROM events_fts WHERE rowid IN (
            SELECT fts_rowid FROM events_fts_keys WHERE session_id = OLD.session_id AND seq = OLD.seq
          );
          DELETE FROM events_fts_keys WHERE session_id = OLD.session_id AND seq = OLD.seq;
        END
      `);
      // Backfill person messages written before this migration existed.
      sqliteExec(`
        INSERT INTO events_fts (text, session_id, seq, role)
        SELECT json_extract(e.data, '$.text'), e.session_id, e.seq, 'user'
        FROM events e
        WHERE e.type = 'person/message'
          AND json_valid(e.data)
          AND json_type(e.data, '$.text') = 'text'
          AND NOT EXISTS (
            SELECT 1 FROM events_fts_keys k WHERE k.session_id = e.session_id AND k.seq = e.seq)
      `);
      sqliteExec(`
        INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
        SELECT session_id, seq, rowid FROM events_fts
      `);
    },
    // v24: a queued prompt keeps its chat presentation (`displayText`, e.g. an
    // agent's composed wake shown as only the person's words). Null keeps the
    // model text as the shown text, as before.
    () => {
      const queueColumns = sqlitePrepare("PRAGMA table_info(session_queue)").all() as Array<{ name: string }>;
      if (!queueColumns.some((column) => column.name === "display_text")) {
        sqliteExec("ALTER TABLE session_queue ADD COLUMN display_text TEXT");
      }
    },
    // v25: a folder's optional short note (`SessionFolderDto.note`), cleared by
    // an empty/null patch. NULL keeps it absent, as before.
    () => {
      const folderColumns = sqlitePrepare("PRAGMA table_info(folders)").all() as Array<{ name: string }>;
      if (!folderColumns.some((column) => column.name === "note")) {
        sqliteExec("ALTER TABLE folders ADD COLUMN note TEXT");
      }
    },
    // v26: a person's draft keeps its attachment pills (JSON AttachmentRef[],
    // server-sanitized) beside its text, so another device opens the same
    // draft. NULL means none, as before.
    () => {
      const personColumns = sqlitePrepare("PRAGMA table_info(session_person_state)").all() as Array<{ name: string }>;
      if (!personColumns.some((column) => column.name === "draft_attachments")) {
        sqliteExec("ALTER TABLE session_person_state ADD COLUMN draft_attachments TEXT");
      }
    },
    // v27: a person may archive a chat for themselves alone (ms timestamp).
    // NULL means they did not, as before; the chat's own status is untouched.
    () => {
      const personColumns = sqlitePrepare("PRAGMA table_info(session_person_state)").all() as Array<{ name: string }>;
      if (!personColumns.some((column) => column.name === "archived_at")) {
        sqliteExec("ALTER TABLE session_person_state ADD COLUMN archived_at INTEGER");
      }
    },
    // v28: the full-text mirror indexes what the timeline shows. A message's
    // `displayText` (an agent's composed wake, a coach's hidden state) is
    // indexed instead of the model text; an empty displayText is not shown and
    // therefore not indexed. Existing rows carrying displayText are reindexed
    // by key, never by rebuilding the whole mirror.
    () => {
      sqliteExec("DROP TRIGGER IF EXISTS trg_events_fts_insert");
      sqliteExec(`
        CREATE TRIGGER trg_events_fts_insert AFTER INSERT ON events
        WHEN NEW.type IN ('user/message', 'assistant/message', 'person/message')
          AND json_valid(NEW.data)
          AND (json_type(NEW.data, '$.displayText') = 'text' OR json_type(NEW.data, '$.text') = 'text')
          AND (json_type(NEW.data, '$.displayText') IS NOT 'text' OR json_extract(NEW.data, '$.displayText') IS NOT '')
          AND json_extract(NEW.data, '$.hiddenUserMessage') IS NOT 1
          AND json_extract(NEW.data, '$.autoResume') IS NOT 1
          AND json_extract(NEW.data, '$.githubConflictResolution') IS NOT 1
        BEGIN
          INSERT INTO events_fts (text, session_id, seq, role)
          VALUES (
            CASE WHEN json_type(NEW.data, '$.displayText') = 'text'
              THEN json_extract(NEW.data, '$.displayText')
              ELSE json_extract(NEW.data, '$.text') END,
            NEW.session_id, NEW.seq,
            CASE NEW.type WHEN 'assistant/message' THEN 'assistant' ELSE 'user' END
          );
          INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid)
          VALUES (NEW.session_id, NEW.seq, last_insert_rowid());
        END
      `);
      const rows = sqlitePrepare(`
        SELECT session_id, seq, data FROM events
        WHERE type = 'user/message' AND json_valid(data)
          AND json_type(data, '$.displayText') = 'text'
      `).iterate() as Iterable<{ session_id: string; seq: number; data: string }>;
      const findKey = sqlitePrepare("SELECT fts_rowid FROM events_fts_keys WHERE session_id = ? AND seq = ?");
      const deleteMirror = sqlitePrepare("DELETE FROM events_fts WHERE rowid = ?");
      const deleteKey = sqlitePrepare("DELETE FROM events_fts_keys WHERE session_id = ? AND seq = ?");
      const insertMirror = sqlitePrepare("INSERT INTO events_fts (text, session_id, seq, role) VALUES (?, ?, ?, 'user')");
      const insertKey = sqlitePrepare("INSERT OR REPLACE INTO events_fts_keys (session_id, seq, fts_rowid) VALUES (?, ?, last_insert_rowid())");
      for (const row of rows) {
        const key = findKey.get(row.session_id, row.seq) as { fts_rowid: number } | undefined;
        if (key) {
          deleteMirror.run(key.fts_rowid);
          deleteKey.run(row.session_id, row.seq);
        }
        let data: { displayText?: unknown; hiddenUserMessage?: unknown; autoResume?: unknown; githubConflictResolution?: unknown };
        try { data = JSON.parse(row.data); } catch { continue; }
        if (typeof data.displayText !== "string" || data.displayText === ""
          || data.hiddenUserMessage === true || data.autoResume === true || data.githubConflictResolution === true) continue;
        insertMirror.run(data.displayText, row.session_id, row.seq);
        insertKey.run(row.session_id, row.seq);
      }
    },
  ];
  if (MIGRATIONS.length !== SESSION_SCHEMA_VERSION) {
    throw new Error(`session store has ${MIGRATIONS.length} migrations but SESSION_SCHEMA_VERSION is ${SESSION_SCHEMA_VERSION}`);
  }
  for (let v = getVersion(); v < MIGRATIONS.length; v++) {
    transaction(() => {
      MIGRATIONS[v]!();
      setVersion(v + 1);
    });
  }
  // How a watch reports (`each`) and the words of a wake on its way. Not a
  // numbered step for the reason below: an older server ignores both.
  const watchColumns = new Set((sqlitePrepare("PRAGMA table_info(session_watches)").all() as Array<{ name: string }>)
    .map((column) => column.name));
  if (!watchColumns.has("each_end")) {
    sqliteExec("ALTER TABLE session_watches ADD COLUMN each_end INTEGER NOT NULL DEFAULT 0");
  }
  if (!watchColumns.has("pending_text")) sqliteExec("ALTER TABLE session_watches ADD COLUMN pending_text TEXT");
  // Which message a full-text hit is, from the index alone (`searchMessages`).
  // Not a numbered step: it holds no data and an older server works with or
  // without it, while a step has the server copy the whole database first.
  sqliteExec("CREATE INDEX IF NOT EXISTS idx_events_fts_keys_row ON events_fts_keys (fts_rowid)");

  // Prepared-statement cache for the fixed queries below (compiled once, then
  // reused). Created only after migrations so no statement predates an ALTER.
  // Queries with a variable placeholder count go through prepShaped (bounded LRU).
  const stmts = new Map<string, StatementSync>();
  const prep = (sql: string): StatementSync => {
    assertOpen();
    let s = stmts.get(sql);
    if (!s) { s = sqlitePrepare(sql); stmts.set(sql, s); }
    return s;
  };
  // Bounded LRU for queries whose SQL text varies with an argument count or
  // a filter set (IN lists, summary filters). Only for callers that finish
  // with .get()/.all()/.run(), never an open iterator.
  const SHAPED_STMT_CACHE_MAX = 64;
  const shapedStmts = new Map<string, StatementSync>();
  const prepShaped = (sql: string): StatementSync => {
    assertOpen();
    let s = shapedStmts.get(sql);
    if (s) {
      shapedStmts.delete(sql);
    } else {
      s = sqlitePrepare(sql);
      if (shapedStmts.size >= SHAPED_STMT_CACHE_MAX) {
        const oldest = shapedStmts.keys().next().value;
        if (oldest !== undefined) shapedStmts.delete(oldest);
      }
    }
    shapedStmts.set(sql, s);
    return s;
  };
  const workspaceIndex = workspaceReferences(raw);
  const runtimeStorageLeases = new Set<{ projectId: string; cwd: string }>();

  // ------------------------------------------------------------- session watches

  interface SessionWatchRow {
    id: string;
    space_id: string;
    source_session_id: string;
    target_session_id: string;
    events: string;
    delivery: DurableSessionWatchDelivery;
    once_watch: number;
    cursor_seq: number;
    pending_seq: number | null;
    pending_operation_id: string | null;
    pending_text: string | null;
    each_end: number;
    created_at: number;
  }

  const SESSION_WATCH_REASONS = new Set<DurableSessionWatchReason>([
    "completed", "error", "aborted", "paused",
  ]);

  const rowToSessionWatch = (row: SessionWatchRow): DurableSessionWatch => {
    let events: DurableSessionWatchReason[];
    try {
      const parsed = JSON.parse(row.events) as unknown;
      if (!Array.isArray(parsed) || parsed.some((reason) =>
        typeof reason !== "string" || !SESSION_WATCH_REASONS.has(reason as DurableSessionWatchReason))) {
        throw new Error("invalid watch events");
      }
      events = parsed as DurableSessionWatchReason[];
    } catch {
      events = [];
    }
    return {
      id: row.id,
      spaceId: row.space_id,
      sourceSessionId: row.source_session_id,
      targetSessionId: row.target_session_id,
      events,
      delivery: row.delivery,
      once: row.once_watch === 1,
      ...(row.each_end === 1 ? { each: true } : {}),
      cursorSeq: Number(row.cursor_seq),
      ...(row.pending_seq !== null ? { pendingSeq: Number(row.pending_seq) } : {}),
      ...(row.pending_operation_id !== null ? { pendingOperationId: row.pending_operation_id } : {}),
      ...(row.pending_text !== null ? { pendingText: row.pending_text } : {}),
      createdAt: Number(row.created_at),
    };
  };

  const sessionWatchRow = (id: string): SessionWatchRow | undefined =>
    prep("SELECT * FROM session_watches WHERE id = ?").get(id) as unknown as SessionWatchRow | undefined;

  const uniqueSessionWatchRow = (watch: DurableSessionWatchCreate): SessionWatchRow | undefined =>
    prep(`
      SELECT * FROM session_watches
      WHERE space_id = ? AND source_session_id = ? AND target_session_id = ?
        AND events = ? AND delivery = ? AND once_watch = ?
      LIMIT 1
    `).get(
      watch.spaceId,
      watch.sourceSessionId,
      watch.targetSessionId,
      JSON.stringify(watch.events),
      watch.delivery,
      watch.once ? 1 : 0,
    ) as unknown as SessionWatchRow | undefined;

  const wakeWatchWouldCycle = (
    spaceId: string,
    sourceSessionId: string,
    targetSessionId: string,
  ): boolean => {
    const rows = prep(`
      SELECT source_session_id, target_session_id
      FROM session_watches
      WHERE space_id = ? AND delivery = 'wake'
    `).all(spaceId) as unknown as Array<{ source_session_id: string; target_session_id: string }>;
    const outgoing = new Map<string, string[]>();
    for (const row of rows) {
      const edges = outgoing.get(row.source_session_id) ?? [];
      edges.push(row.target_session_id);
      outgoing.set(row.source_session_id, edges);
    }
    const pending = [targetSessionId];
    const seen = new Set<string>();
    while (pending.length > 0) {
      const current = pending.pop()!;
      if (current === sourceSessionId) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      for (const next of outgoing.get(current) ?? []) pending.push(next);
    }
    return false;
  };

  function createSessionWatch(
    input: DurableSessionWatchCreate,
  ): Promise<{ watch: DurableSessionWatch; created: boolean }> {
    if (
      !input.id || !input.spaceId || !input.sourceSessionId || !input.targetSessionId
      || input.sourceSessionId === input.targetSessionId
      || input.events.length === 0
      || input.events.some((reason) => !SESSION_WATCH_REASONS.has(reason))
      || (input.delivery !== "observe" && input.delivery !== "wake")
      || !Number.isSafeInteger(input.cursorSeq) || input.cursorSeq < 0
    ) {
      throw Object.assign(new Error("invalid durable session watch"), { code: "invalid-input" });
    }
    const result = transaction(() => {
      const existing = uniqueSessionWatchRow(input);
      if (existing) {
        // Armed again, a watch keeps its place and takes the newer wish.
        const each = input.each ? 1 : 0;
        if (existing.each_end !== each) {
          prep("UPDATE session_watches SET each_end = ? WHERE id = ?").run(each, existing.id);
          existing.each_end = each;
        }
        return { watch: rowToSessionWatch(existing), created: false };
      }
      if (
        input.delivery === "wake"
        && wakeWatchWouldCycle(input.spaceId, input.sourceSessionId, input.targetSessionId)
      ) {
        throw Object.assign(new Error("wake watch would create a session cycle"), { code: "conflict" });
      }
      prep(`
        INSERT OR IGNORE INTO session_watches (
          id, space_id, source_session_id, target_session_id, events, delivery,
          once_watch, each_end, cursor_seq, pending_seq, pending_operation_id, pending_text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        input.id,
        input.spaceId,
        input.sourceSessionId,
        input.targetSessionId,
        JSON.stringify(input.events),
        input.delivery,
        input.once ? 1 : 0,
        input.each ? 1 : 0,
        input.cursorSeq,
        input.pendingSeq ?? null,
        input.pendingOperationId ?? null,
        input.pendingText ?? null,
        input.createdAt,
      );
      const persisted = uniqueSessionWatchRow(input);
      if (!persisted) {
        throw Object.assign(new Error("session watch id conflicts with another watch"), { code: "conflict" });
      }
      return {
        watch: rowToSessionWatch(persisted),
        created: persisted.id === input.id,
      };
    });
    return Promise.resolve(result);
  }

  function sessionWatch(id: string): Promise<DurableSessionWatch | undefined> {
    const row = sessionWatchRow(id);
    return Promise.resolve(row ? rowToSessionWatch(row) : undefined);
  }

  function sessionWatches(filter: {
    spaceId?: string;
    sourceSessionId?: string;
    targetSessionId?: string;
  } = {}): Promise<DurableSessionWatch[]> {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.spaceId) {
      clauses.push("space_id = ?");
      args.push(filter.spaceId);
    }
    if (filter.sourceSessionId) {
      clauses.push("source_session_id = ?");
      args.push(filter.sourceSessionId);
    }
    if (filter.targetSessionId) {
      clauses.push("target_session_id = ?");
      args.push(filter.targetSessionId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = prep(
      `SELECT * FROM session_watches ${where} ORDER BY created_at ASC, id ASC`,
    ).all(...args) as unknown as SessionWatchRow[];
    return Promise.resolve(rows.map(rowToSessionWatch));
  }

  function sessionWatchStopsAfter(
    sourceSessionId: string,
    afterSeq: number,
    limit = 128,
  ): Promise<DurableSessionWatchStop[]> {
    const bounded = Math.max(1, Math.min(512, Math.floor(limit)));
    const rows = prep(`
      SELECT seq, type, time, data
      FROM events
      WHERE session_id = ? AND type IN ('turn/stopped', 'session/pause-ended', 'session/start-failed') AND seq > ?
      ORDER BY seq ASC
      LIMIT ?
    `).all(sourceSessionId, afterSeq, bounded) as unknown as Array<{ seq: number; type: string; time: number; data: string }>;
    return Promise.resolve(rows.map((row) => {
      const stop = { seq: Number(row.seq), type: row.type, time: Number(row.time) };
      try {
        return { ...stop, data: JSON.parse(row.data) as JsonObject };
      } catch {
        // Corruption stays non-terminal but still advances the watch cursor.
        return { ...stop, data: {} };
      }
    }));
  }

  function updateSessionWatch(
    id: string,
    progress: DurableSessionWatchProgress,
  ): Promise<DurableSessionWatch | undefined> {
    prep(`
      UPDATE session_watches
      SET cursor_seq = ?, pending_seq = ?, pending_operation_id = ?, pending_text = ?
      WHERE id = ?
    `).run(
      progress.cursorSeq,
      progress.pendingSeq ?? null,
      progress.pendingOperationId ?? null,
      progress.pendingText ?? null,
      id,
    );
    const row = sessionWatchRow(id);
    return Promise.resolve(row ? rowToSessionWatch(row) : undefined);
  }

  function deleteSessionWatch(
    id: string,
    scope: { spaceId?: string; targetSessionId?: string } = {},
  ): Promise<boolean> {
    const clauses = ["id = ?"];
    const args: string[] = [id];
    if (scope.spaceId) {
      clauses.push("space_id = ?");
      args.push(scope.spaceId);
    }
    if (scope.targetSessionId) {
      clauses.push("target_session_id = ?");
      args.push(scope.targetSessionId);
    }
    const result = prep(`DELETE FROM session_watches WHERE ${clauses.join(" AND ")}`).run(...args);
    return Promise.resolve(Number(result.changes) > 0);
  }

  function sessionWatchObservationDelivered(
    targetSessionId: string,
    watchId: string,
    sourceStopSeq: number,
  ): Promise<boolean> {
    const row = prep(`
      SELECT 1 AS one
      FROM events
      WHERE session_id = ?
        AND type = 'session/watch-fired'
        AND json_extract(data, '$.watchId') = ?
        AND json_extract(data, '$.sourceStopSeq') = ?
      LIMIT 1
    `).get(targetSessionId, watchId, sourceStopSeq);
    return Promise.resolve(row !== undefined);
  }

  // ------------------------------------------------------------- attention bookkeeping

  // attention_open mirrors unresolved permission/question requests so list
  // views never scan whole event logs. Rows are maintained inside the same
  // transaction as every event write (append/copy/child-snapshot/delete).
  const ATTENTION_OPS: Record<string, { kind: "permission" | "question"; op: "open" | "close" }> = {
    "permission/requested": { kind: "permission", op: "open" },
    "permission/resolved": { kind: "permission", op: "close" },
    "permission/expired": { kind: "permission", op: "close" },
    "question/asked": { kind: "question", op: "open" },
    "question/answered": { kind: "question", op: "close" },
    "question/expired": { kind: "question", op: "close" },
    "secret/requested": { kind: "question", op: "open" },
    "secret/resolved": { kind: "question", op: "close" },
    "secret/expired": { kind: "question", op: "close" },
    // A question a package asks the person in this chat, outside the runtime.
    "ask/opened": { kind: "question", op: "open" },
    "ask/closed": { kind: "question", op: "close" },
  };

  function applyAttention(sessionId: string, type: string, data: JsonObject): void {
    const spec = ATTENTION_OPS[type];
    if (!spec) return;
    const requestId = (data as { requestId?: unknown }).requestId;
    if (typeof requestId !== "string" || !requestId) return;
    if (spec.op === "open") {
      prep("INSERT OR IGNORE INTO attention_open (session_id, kind, request_id) VALUES (?, ?, ?)")
        .run(sessionId, spec.kind, requestId);
    } else {
      prep("DELETE FROM attention_open WHERE session_id = ? AND kind = ? AND request_id = ?")
        .run(sessionId, spec.kind, requestId);
    }
  }

  /** Raw-row variant: parses data only for attention event types. */
  function applyAttentionRaw(sessionId: string, type: string, dataRaw: string): void {
    if (!ATTENTION_OPS[type]) return;
    try {
      applyAttention(sessionId, type, JSON.parse(dataRaw) as JsonObject);
    } catch {
      // Malformed payloads never break a copy transaction.
    }
  }

  // ------------------------------------------------------------- transaction helpers

  function transaction<T>(run: () => SyncOnly<T>): SyncOnly<T> {
    assertOpen();
    return withImmediateTransaction(txRun, run);
  }

  function appendInTransaction(
    sessionId: string,
    type: string,
    data: JsonObject,
    opts: Partial<
      Pick<SessionEvent, "ignorable" | "surfaceOp" | "sourceEventSeqs" | "producerPlugin">
    > = {},
  ): SessionEvent {
    const row = prep("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM events WHERE session_id = ?")
      .get(sessionId) as { next: number };
    const event: SessionEvent = {
      id: randomUUID(),
      sessionId,
      seq: Number(row.next),
      time: Date.now(),
      type,
      data,
      ...(opts.ignorable ? { ignorable: true } : {}),
      ...(opts.surfaceOp ? { surfaceOp: opts.surfaceOp } : {}),
      ...(opts.sourceEventSeqs ? { sourceEventSeqs: opts.sourceEventSeqs } : {}),
      ...(opts.producerPlugin ? { producerPlugin: opts.producerPlugin } : {}),
      v: 1,
    };
    prep(
      `INSERT INTO events (session_id, seq, id, time, type, data, ignorable, surface_op, source_seqs, producer, v)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      sessionId,
      event.seq,
      event.id,
      event.time,
      type,
      JSON.stringify(data),
      opts.ignorable ? 1 : 0,
      opts.surfaceOp ?? null,
      opts.sourceEventSeqs ? JSON.stringify(opts.sourceEventSeqs) : null,
      opts.producerPlugin ?? null,
    );
    applyAttention(sessionId, type, data);
    return event;
  }

  function appendInputInTransaction(sessionId: string, event: CanonicalEventInput): SessionEvent {
    return appendInTransaction(sessionId, event.type, event.data, {
      ignorable: event.ignorable,
      surfaceOp: event.surfaceOp,
      sourceEventSeqs: event.sourceEventSeqs,
      producerPlugin: event.producerPlugin,
    });
  }

  // ------------------------------------------------------------- durable operations

  interface OperationRow {
    operation_id: string;
    session_id: string;
    ordinal: number;
    mutation_kind: string;
    state: string;
    replay_kind: string;
    replay_contract: string | null;
    created_at: number;
    updated_at: number;
    code: string | null;
    message: string | null;
    receipt: string | null;
    owner_event_seq: number | null;
  }

  const rowToOperation = (row: OperationRow): DurableOperation => ({
    operationId: row.operation_id,
    sessionId: row.session_id,
    ordinal: Number(row.ordinal),
    mutationKind: row.mutation_kind as RuntimeMutationKind,
    state: row.state as DurableOperation["state"],
    replay: row.replay_kind === "same-operation-id"
      ? { kind: "same-operation-id", contract: row.replay_contract ?? "" }
      : { kind: "never" },
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    ...(row.code !== null ? { code: row.code } : {}),
    ...(row.message !== null ? { message: row.message } : {}),
    ...(row.receipt !== null ? { receipt: row.receipt } : {}),
    ...(row.owner_event_seq !== null ? { ownerEventSeq: Number(row.owner_event_seq) } : {}),
  });

  const operationRow = (operationId: string): OperationRow | undefined =>
    prep("SELECT * FROM runtime_operations WHERE operation_id = ?")
      .get(operationId) as unknown as OperationRow | undefined;

  function assertReplayPolicy(replay: ReplayPolicy): void {
    if (replay.kind === "same-operation-id" && replay.contract.trim() === "") {
      throw Object.assign(new Error("same-operation-id replay requires a pinned contract"), {
        code: "invalid-input",
      });
    }
  }

  function insertPreparedOperation(
    sessionId: string,
    mutationKind: RuntimeMutationKind,
    replay: ReplayPolicy = { kind: "never" },
    clientOperationId?: string,
  ): DurableOperation {
    assertReplayPolicy(replay);
    const next = prep(
      "SELECT COALESCE(MAX(ordinal), 0) + 1 AS next FROM runtime_operations WHERE session_id = ?",
    ).get(sessionId) as { next: number };
    const operationId = clientOperationId ?? randomUUID();
    const now = Date.now();
    prep(
      `INSERT INTO runtime_operations (
         operation_id, session_id, ordinal, mutation_kind, state,
         replay_kind, replay_contract, created_at, updated_at
       ) VALUES (?, ?, ?, ?, 'prepared', ?, ?, ?, ?)`,
    ).run(
      operationId,
      sessionId,
      Number(next.next),
      mutationKind,
      replay.kind,
      replay.kind === "same-operation-id" ? replay.contract : null,
      now,
      now,
    );
    return rowToOperation(operationRow(operationId)!);
  }

  const mutationStateData = (
    operation: DurableOperation,
    extra: { code?: string; message?: string; clientRequestFingerprint?: string } = {},
  ): JsonObject => ({
    operationId: operation.operationId,
    ordinal: operation.ordinal,
    mutationKind: operation.mutationKind,
    ...(extra.code ? { code: extra.code } : {}),
    ...(extra.message ? { message: extra.message } : {}),
    ...(extra.clientRequestFingerprint ? { clientRequestFingerprint: extra.clientRequestFingerprint } : {}),
  });

  function appendMutationState(
    operation: DurableOperation,
    type:
      | "mutation/prepared"
      | "mutation/claimed"
      | "mutation/confirmed"
      | "mutation/rejected"
      | "mutation/uncertainty-recorded"
      | "mutation/nonapplication-confirmed"
      | "mutation/fenced",
    extra: { code?: string; message?: string; clientRequestFingerprint?: string } = {},
  ): SessionEvent | undefined {
    const tombstoned = prep(
      `SELECT 1 AS one FROM deletion_tombstones
       WHERE canonical_session_id = ? AND retired_at IS NULL`,
    ).get(operation.sessionId);
    if (tombstoned) return undefined;
    return appendInTransaction(
      operation.sessionId,
      type,
      mutationStateData(operation, extra),
      { ignorable: true },
    );
  }

  async function prepareOperation(input: PrepareOperationInput): Promise<PreparedOperationResult> {
    return transaction(() => {
      const existing = input.clientOperationId ? operationRow(input.clientOperationId) : undefined;
      if (existing) {
        const operation = rowToOperation(existing);
        const owner = operation.ownerEventSeq === undefined ? undefined : prep(
          "SELECT * FROM events WHERE session_id = ? AND seq = ?",
        ).get(operation.sessionId, operation.ownerEventSeq) as unknown as Row | undefined;
        const sameIntent = owner !== undefined
          && owner.type === input.intentEvent.type
          && owner.ignorable === (input.intentEvent.ignorable ? 1 : 0)
          && owner.data === JSON.stringify(input.intentEvent.data);
        if (operation.sessionId !== input.sessionId
          || operation.mutationKind !== input.mutationKind
          || !sameIntent) {
          throw Object.assign(new Error("client operation id is already bound to another mutation"), {
            code: "client-operation-conflict",
          });
        }
        const prepared = prep(
          "SELECT * FROM events INDEXED BY idx_events_session_type WHERE session_id = ? AND type = 'mutation/prepared' AND json_extract(data, '$.operationId') = ? ORDER BY seq LIMIT 1",
        ).get(operation.sessionId, operation.operationId) as unknown as Row | undefined;
        if (!prepared) throw Object.assign(new Error("durable operation has no preparation event"), { code: "corrupt-operation" });
        const preparedData = JSON.parse(prepared.data) as { clientRequestFingerprint?: unknown };
        if (input.clientRequestFingerprint
          && preparedData.clientRequestFingerprint !== input.clientRequestFingerprint) {
          throw Object.assign(new Error("client operation id is already bound to another request"), {
            code: "client-operation-conflict",
          });
        }
        return { operation, intentEvent: rowToEvent(owner), stateEvent: rowToEvent(prepared) };
      }
      const operation = insertPreparedOperation(
        input.sessionId,
        input.mutationKind,
        input.replay ?? { kind: "never" },
        input.clientOperationId,
      );
      const intentEvent = appendInputInTransaction(input.sessionId, input.intentEvent);
      prep("UPDATE runtime_operations SET owner_event_seq = ? WHERE operation_id = ?")
        .run(intentEvent.seq, operation.operationId);
      const updated = rowToOperation(operationRow(operation.operationId)!);
      const stateEvent = appendMutationState(updated, "mutation/prepared", {
        ...(input.clientRequestFingerprint ? { clientRequestFingerprint: input.clientRequestFingerprint } : {}),
      });
      if (!stateEvent) {
        throw Object.assign(new Error("session is deletion-tombstoned"), {
          code: "tombstoned",
        });
      }
      return { operation: updated, intentEvent, stateEvent };
    });
  }

  async function prepareSessionCreate(
    input: PrepareSessionCreateInput,
  ): Promise<PreparedSessionCreateResult> {
    if (input.createdEvent.type !== "session/created") {
      throw Object.assign(
        new Error("prepared session create requires a session/created owner event"),
        { code: "invalid-input" },
      );
    }
    return transaction(() => {
      const sessionId = input.projection.id;
      if (prep("SELECT 1 AS one FROM projections WHERE session_id = ?").get(sessionId)) {
        throw Object.assign(new Error("session already exists"), { code: "conflict" });
      }
      const operation = insertPreparedOperation(
        sessionId,
        "session-create",
        input.replay ?? { kind: "never" },
      );
      upsertProjectionRow(input.projection);
      const createdEvent = appendInputInTransaction(sessionId, input.createdEvent);
      prep("UPDATE runtime_operations SET owner_event_seq = ? WHERE operation_id = ?")
        .run(createdEvent.seq, operation.operationId);
      const updated = rowToOperation(operationRow(operation.operationId)!);
      const stateEvent = appendMutationState(updated, "mutation/prepared");
      if (!stateEvent) {
        throw Object.assign(new Error("session is deletion-tombstoned"), {
          code: "tombstoned",
        });
      }
      return {
        operation: updated,
        createdEvent,
        stateEvent,
        projection: input.projection,
      };
    });
  }

  function operation(operationId: string): Promise<DurableOperation | undefined> {
    const row = operationRow(operationId);
    return Promise.resolve(row ? rowToOperation(row) : undefined);
  }

  function operations(sessionId: string): Promise<DurableOperation[]> {
    const rows = prep(
      "SELECT * FROM runtime_operations WHERE session_id = ? ORDER BY ordinal",
    ).all(sessionId) as unknown as OperationRow[];
    return Promise.resolve(rows.map(rowToOperation));
  }

  async function claimOperation(operationId: string): Promise<OperationClaimResult> {
    return transaction(() => {
      const before = operationRow(operationId);
      if (!before || before.state !== "prepared") {
        return {
          kind: "not-claimed",
          ...(before ? { operation: rowToOperation(before) } : {}),
        };
      }
      const now = Date.now();
      const changed = prep(
        `UPDATE runtime_operations SET state = 'executing', updated_at = ?
         WHERE operation_id = ? AND state = 'prepared'`,
      ).run(now, operationId);
      if (Number(changed.changes) !== 1) {
        const current = operationRow(operationId);
        return {
          kind: "not-claimed",
          ...(current ? { operation: rowToOperation(current) } : {}),
        };
      }
      const claimed = rowToOperation(operationRow(operationId)!);
      return {
        kind: "claimed",
        operation: claimed,
        event: appendMutationState(claimed, "mutation/claimed"),
      };
    });
  }

  async function replayUnknownOperation(
    operationId: string,
    contract: string,
  ): Promise<OperationClaimResult> {
    return transaction(() => {
      const before = operationRow(operationId);
      if (
        !before
        || before.state !== "unknown"
        || before.replay_kind !== "same-operation-id"
        || before.replay_contract !== contract
      ) {
        return {
          kind: "not-claimed",
          ...(before ? { operation: rowToOperation(before) } : {}),
        };
      }
      const changed = prep(
        `UPDATE runtime_operations SET state = 'executing', updated_at = ?
         WHERE operation_id = ? AND state = 'unknown'
           AND replay_kind = 'same-operation-id' AND replay_contract = ?`,
      ).run(Date.now(), operationId, contract);
      if (Number(changed.changes) !== 1) {
        const current = operationRow(operationId);
        return {
          kind: "not-claimed",
          ...(current ? { operation: rowToOperation(current) } : {}),
        };
      }
      const claimed = rowToOperation(operationRow(operationId)!);
      return {
        kind: "claimed",
        operation: claimed,
        event: appendMutationState(claimed, "mutation/claimed"),
      };
    });
  }

  function transitionOperation(
    operationId: string,
    settlement: OperationSettlement,
  ): { operation: DurableOperation; event?: SessionEvent } {
    const before = operationRow(operationId);
    if (!before) throw Object.assign(new Error("operation not found"), { code: "not-found" });
    const allowed =
      (settlement.kind === "confirmed" && ["executing", "unknown"].includes(before.state))
      || (settlement.kind === "rejected" && ["prepared", "executing"].includes(before.state))
      || (settlement.kind === "unknown" && before.state === "executing")
      || (settlement.kind === "not-applied" && before.state === "unknown")
      || (settlement.kind === "fenced" && before.state === "unknown");
    if (!allowed) {
      throw Object.assign(
        new Error(`invalid operation transition ${before.state} -> ${settlement.kind}`),
        { code: "invalid-transition" },
      );
    }
    const code = "code" in settlement ? settlement.code ?? null : null;
    const message = "message" in settlement ? settlement.message : null;
    const receipt = settlement.kind === "confirmed" ? settlement.receipt ?? null : null;
    prep(
      `UPDATE runtime_operations
       SET state = ?, updated_at = ?, code = ?, message = ?, receipt = ?
       WHERE operation_id = ?`,
    ).run(settlement.kind, Date.now(), code, message, receipt, operationId);
    const updated = rowToOperation(operationRow(operationId)!);
    const type = settlement.kind === "confirmed"
      ? "mutation/confirmed"
      : settlement.kind === "rejected"
        ? "mutation/rejected"
        : settlement.kind === "unknown"
          ? "mutation/uncertainty-recorded"
          : settlement.kind === "fenced"
            ? "mutation/fenced"
            : "mutation/nonapplication-confirmed";
    return {
      operation: updated,
      event: appendMutationState(updated, type, {
        ...(code ? { code } : {}),
        ...(message ? { message } : {}),
      }),
    };
  }

  async function settleOperation(
    operationId: string,
    settlement: OperationSettlement,
  ): Promise<DurableOperation> {
    return transaction(() => {
      if (settlement.kind !== "unknown") {
        const queued = prep(
          "SELECT 1 AS one FROM session_queue WHERE reservation_operation_id = ?",
        ).get(operationId);
        if (queued) {
          throw Object.assign(
            new Error("settle queue reservations with confirmQueueReservation or releaseQueueReservation"),
            { code: "specialized-settlement-required" },
          );
        }
        const response = prep(
          "SELECT 1 AS one FROM response_intents WHERE operation_id = ?",
        ).get(operationId);
        if (response) {
          throw Object.assign(
            new Error("settle response intents with settleResponseIntent"),
            { code: "specialized-settlement-required" },
          );
        }
      }
      return transitionOperation(operationId, settlement).operation;
    });
  }

  const bindingEpoch = (binding: PersistedRuntimeBinding): number => binding.epoch ?? 0;

  /** Every type the two readers below look at; the rest of the log stays unread. */
  const EPOCH_STATE_TYPES = JSON.stringify([
    "permission/requested", "permission/resolved", "permission/expired",
    "question/asked", "question/answered", "question/expired",
    "secret/requested", "secret/resolved", "secret/expired",
    "task/snapshot", "subagent/snapshot",
  ]);

  const appendEpochRequestExpirations = (
    sessionId: string,
    epoch: number,
    events: readonly SessionEvent[],
  ): SessionEvent[] => {
    const open = new Map<string, { requestId: string; type: "permission/expired" | "question/expired" | "secret/expired" }>();
    for (const event of events) {
      const requestId = (event.data as { requestId?: unknown }).requestId;
      if (typeof requestId !== "string" || !requestId) continue;
      if (event.type === "permission/requested") {
        open.set(`permission:${requestId}`, { requestId, type: "permission/expired" });
      } else if (event.type === "question/asked") {
        open.set(`question:${requestId}`, { requestId, type: "question/expired" });
      } else if (event.type === "secret/requested") {
        open.set(`secret:${requestId}`, { requestId, type: "secret/expired" });
      } else if (event.type === "permission/resolved" || event.type === "permission/expired") {
        open.delete(`permission:${requestId}`);
      } else if (event.type === "question/answered" || event.type === "question/expired") {
        open.delete(`question:${requestId}`);
      } else if (event.type === "secret/resolved" || event.type === "secret/expired") {
        open.delete(`secret:${requestId}`);
      }
    }
    return [...open.values()].map(({ requestId, type }) =>
      appendInTransaction(sessionId, type, {
        requestId,
        epoch,
        reason: "runtime-epoch-replaced",
      }, { ignorable: true }));
  };

  const nextSnapshotRevision = (
    events: readonly SessionEvent[],
    type: "task/snapshot" | "subagent/snapshot",
  ): number => {
    let revision = 0;
    for (const event of events) {
      if (event.type !== type) continue;
      const value = Number((event.data as { revision?: unknown }).revision);
      if (Number.isSafeInteger(value) && value >= 0) revision = Math.max(revision, value);
    }
    if (revision >= Number.MAX_SAFE_INTEGER) {
      throw Object.assign(new Error(`${type} revision is exhausted`), { code: "integrity-error" });
    }
    return revision + 1;
  };

  const appendEpochStateSnapshots = (
    sessionId: string,
    events: readonly SessionEvent[],
  ): SessionEvent[] => {
    const appended: SessionEvent[] = [];
    const task = events.findLast((event) => event.type === "task/snapshot");
    if (task) {
      const data = task.data as { listId?: unknown; items?: unknown };
      appended.push(appendInTransaction(sessionId, "task/snapshot", {
        listId: typeof data.listId === "string" ? data.listId : "todo",
        revision: nextSnapshotRevision(events, "task/snapshot"),
        items: Array.isArray(data.items) ? data.items as JsonObject[] : [],
      }));
    }
    const subagents = events.findLast((event) => event.type === "subagent/snapshot");
    if (subagents) {
      const rawAgents = (subagents.data as { agents?: unknown }).agents;
      const terminal = new Set(["done", "completed", "failed", "cancelled", "canceled"]);
      const agents = Array.isArray(rawAgents)
        ? rawAgents.map((raw) => {
            const agent = raw && typeof raw === "object" && !Array.isArray(raw)
              ? raw as Record<string, unknown>
              : {};
            const status = typeof agent.status === "string" ? agent.status : "";
            return {
              sessionId: typeof agent.sessionId === "string" ? agent.sessionId : "",
              label: typeof agent.label === "string" ? agent.label : "",
              status: terminal.has(status.toLowerCase()) ? status : "unknown",
              ...(typeof agent.currentTask === "string" ? { currentTask: agent.currentTask } : {}),
            };
          })
        : [];
      appended.push(appendInTransaction(sessionId, "subagent/snapshot", {
        revision: nextSnapshotRevision(events, "subagent/snapshot"),
        agents,
      }));
    }
    return appended;
  };

  const samePersistedBinding = (
    left: PersistedRuntimeBinding,
    right: PersistedRuntimeBinding,
  ): boolean =>
    left.backendSessionId === right.backendSessionId
    && left.authorityId === right.authorityId
    && left.generation === right.generation
    && bindingEpoch(left) === bindingEpoch(right)
    && left.continuity === right.continuity
    && left.protocol === right.protocol
    && left.location.directory === right.location.directory
    && (left.location.workspace ?? "") === (right.location.workspace ?? "");

  async function transitionRuntimeEpoch(
    input: RuntimeEpochTransitionInput,
  ): Promise<RuntimeEpochTransitionResult> {
    return transaction(() => {
      const reason = input.reason.trim();
      if (!reason) {
        throw Object.assign(new Error("runtime epoch transition requires a reason"), {
          code: "invalid-input",
        });
      }
      const projectionRow = prep("SELECT data FROM projections WHERE session_id = ?")
        .get(input.sessionId) as { data: string } | undefined;
      if (!projectionRow) {
        throw Object.assign(new Error("session projection not found"), { code: "not-found" });
      }
      const projection = JSON.parse(projectionRow.data) as SessionProjection;
      const currentBinding = projection.runtimeBinding;
      if (
        !currentBinding
        || projection.backendSessionId !== currentBinding.backendSessionId
        || !samePersistedBinding(currentBinding, input.expectedBinding)
      ) {
        throw Object.assign(
          new Error("runtime epoch transition raced a binding change"),
          { code: "binding-mismatch" },
        );
      }
      const oldEpoch = bindingEpoch(currentBinding);
      const replacement = input.replacementBinding;
      const priorEvents = eventsByType(input.sessionId, EPOCH_STATE_TYPES);
      if (
        !Number.isSafeInteger(replacement.epoch)
        || replacement.epoch !== oldEpoch + 1
        || replacement.epoch <= 0
        || !replacement.backendSessionId
        || replacement.backendSessionId === currentBinding.backendSessionId
        || !replacement.authorityId
      ) {
        throw Object.assign(
          new Error("replacement binding must name a fresh backend session at the next epoch"),
          { code: "invalid-input" },
        );
      }
      const reset = operationRow(input.resetOperationId);
      if (
        !reset
        || reset.session_id !== input.sessionId
        || reset.mutation_kind !== "session-reset"
        || reset.state !== "confirmed"
        || reset.receipt !== replacement.backendSessionId
      ) {
        throw Object.assign(
          new Error("runtime epoch transition requires a confirmed session-reset receipt"),
          { code: "epoch-reset-unconfirmed" },
        );
      }
      if (
        input.fence
        && (
          input.fence.authorityId !== currentBinding.authorityId
          || input.fence.generation !== currentBinding.generation
          || (
            input.fence.mode !== "session-released"
            && replacement.authorityId === currentBinding.authorityId
          )
          || (
            input.fence.mode === "session-released"
            && input.fence.backendSessionId !== currentBinding.backendSessionId
          )
        )
      ) {
        throw Object.assign(
          new Error(input.fence.mode === "session-released"
            ? "runtime epoch fence does not name the released binding"
            : "runtime epoch fence does not name the destroyed binding"),
          { code: "epoch-proof-mismatch" },
        );
      }

      const marker = appendInTransaction(
        input.sessionId,
        "runtime/epoch-replaced",
        {
          old: {
            authorityId: currentBinding.authorityId,
            generation: currentBinding.generation,
            epoch: oldEpoch,
          },
          new: {
            authorityId: replacement.authorityId,
            generation: replacement.generation,
            epoch: replacement.epoch,
          },
          reason,
          resetOperationId: input.resetOperationId,
          // The new leg's native session already holds the dialogue (an exact
          // native prefix after a rewind), so its first prompt owes no
          // recovered context.
          ...(replacement.historyBaseline === "copied" ? { history: "copied" } : {}),
        },
        { ignorable: true },
      );

      const fencedOperations: DurableOperation[] = [];
      const heldQueueItems: QueueItemDto[] = [];
      // Prepared work never crossed the claim boundary, so the runtime could
      // not have observed it. Retire it on every epoch — owned or borrowed —
      // otherwise it blocks recovery or a later generic claim resends it.
      const neverAdmitted = prep(
        `SELECT * FROM runtime_operations
         WHERE session_id = ? AND state = 'prepared' AND ordinal < ?
         ORDER BY ordinal`,
      ).all(input.sessionId, reset.ordinal) as unknown as OperationRow[];
      for (const pending of neverAdmitted) {
        const changed = prep(
          `UPDATE runtime_operations
           SET state = 'rejected', updated_at = ?, code = ?, message = ?, receipt = NULL
           WHERE operation_id = ? AND state = 'prepared'`,
        ).run(
          Date.now(),
          "runtime-epoch-replaced-before-execution",
          "operation was never admitted before the runtime was replaced",
          pending.operation_id,
        );
        if (Number(changed.changes) !== 1) {
          throw Object.assign(new Error("prepared operation changed during epoch replacement"), {
            code: "conflict",
          });
        }
        const rejected = rowToOperation(operationRow(pending.operation_id)!);
        appendMutationState(rejected, "mutation/rejected", {
          code: "runtime-epoch-replaced-before-execution",
          ...(rejected.message ? { message: rejected.message } : {}),
        });
        if (input.fence && rejected.mutationKind === "turn-submit") {
          // A harness switch or restart the session asked for replaces a
          // runtime with proven release. A queued prompt it had reserved but
          // never claimed did not reach that runtime, so it goes back to the
          // queue and runs on the new one, as the person who switched meant.
          // A switch during a chat's start lands here: the first prompt
          // waits on the queue while the old harness spawns. Any other epoch
          // (a destroyed or lost runtime) still holds the prompt for review.
          const requeued = input.harness !== undefined && releaseEpochQueueReservation(rejected);
          const held = requeued ? undefined : holdEpochTurnForReview(rejected);
          if (held) heldQueueItems.push(held);
        }
      }
      // An in-flight claim is the same honesty class as a process crash:
      // the outcome is not durably recorded. Convert executing → unknown
      // before optional owned fencing so a late confirm cannot land on the
      // replacement binding.
      const interrupted = prep(
        `SELECT * FROM runtime_operations
         WHERE session_id = ? AND state = 'executing' AND ordinal < ?
         ORDER BY ordinal`,
      ).all(input.sessionId, reset.ordinal) as unknown as OperationRow[];
      for (const executing of interrupted) {
        const changed = prep(
          `UPDATE runtime_operations
           SET state = 'unknown', updated_at = ?, code = ?, message = ?, receipt = NULL
           WHERE operation_id = ? AND state = 'executing'`,
        ).run(
          Date.now(),
          "runtime-epoch-replaced",
          "execution was interrupted before its outcome was durably recorded; the runtime was replaced",
          executing.operation_id,
        );
        if (Number(changed.changes) !== 1) {
          throw Object.assign(new Error("executing operation changed during epoch replacement"), {
            code: "conflict",
          });
        }
        const recovered = rowToOperation(operationRow(executing.operation_id)!);
        appendMutationState(recovered, "mutation/uncertainty-recorded", {
          code: "runtime-epoch-replaced",
          ...(recovered.message ? { message: recovered.message } : {}),
        });
      }
      if (input.fence) {
        const unknowns = prep(
          `SELECT * FROM runtime_operations
           WHERE session_id = ? AND state = 'unknown' AND ordinal < ?
           ORDER BY ordinal`,
        ).all(input.sessionId, reset.ordinal) as unknown as OperationRow[];
        for (const unknown of unknowns) {
          const changed = prep(
            `UPDATE runtime_operations
             SET state = 'fenced', updated_at = ?, code = ?, message = ?, receipt = NULL
             WHERE operation_id = ? AND state = 'unknown'`,
          ).run(
            Date.now(),
            "runtime-epoch-replaced",
            "outcome unknown — runtime was replaced; the request was not re-sent",
            unknown.operation_id,
          );
          if (Number(changed.changes) !== 1) {
            throw Object.assign(new Error("unknown operation changed during epoch fencing"), {
              code: "conflict",
            });
          }
          const fenced = rowToOperation(operationRow(unknown.operation_id)!);
          fencedOperations.push(fenced);
          appendMutationState(fenced, "mutation/fenced", {
            code: "runtime-epoch-replaced",
            ...(fenced.message ? { message: fenced.message } : {}),
          });
          if (fenced.mutationKind === "turn-submit") {
            const held = holdEpochTurnForReview(fenced);
            if (held) heldQueueItems.push(held);
          }
        }
      }
      appendEpochRequestExpirations(input.sessionId, oldEpoch, priorEvents);
      appendEpochStateSnapshots(input.sessionId, priorEvents);

      if (input.harness && projection.harnessTransition?.id !== input.harness.transitionId) {
        throw Object.assign(new Error("harness switch intent changed"), { code: "conflict" });
      }
      if (input.harness) appendInTransaction(input.sessionId, "harness/switched", {
        transitionId: input.harness.transitionId,
        from: projection.resolvedHarnessId ?? "",
        to: input.harness.leg.harnessId,
        ...(projection.runtimeLeg ? { closedLeg: { ...projection.runtimeLeg, endedAt: Date.now() } } : {}),
        leg: { ...input.harness.leg },
        ...(projection.harnessTransition?.relay ? { relay: { ...projection.harnessTransition.relay } } : {}),
      }, { ignorable: true });
      const sameHarnessFreshLeg = input.harness?.leg.harnessId === projection.resolvedHarnessId;
      const nextProjection: SessionProjection = {
        ...projection,
        ...(input.harness ? {
          harness: input.harness.selection,
          resolvedHarnessId: input.harness.leg.harnessId,
          runtimeLeg: input.harness.leg,
          harnessTransition: undefined,
          ...(sameHarnessFreshLeg ? { contextWindow: undefined } : {
            // Publish exactly what the fresh leg was created with: the
            // submit-time selection, or the selection the runtime reported
            // after resolving its own default. Never carry the previous
            // harness's model/agent across, and never claim a selection the
            // native execution does not have.
            model: input.harness.launch?.model,
            agent: input.harness.launch?.agent,
            agentProfileId: undefined,
            contextWindow: undefined,
          }),
        } : projection.runtimeLeg ? { runtimeLeg: { ...projection.runtimeLeg, id: randomUUID(), nativeSessionId: replacement.backendSessionId, startedAt: Date.now(), canonicalThroughSeq: 0, bootstrap: "continuity" as const } } : {}),
        backendSessionId: replacement.backendSessionId,
        runtimeBinding: replacement,
        status: "epoch-pending",
        updatedAt: Date.now(),
      };
      upsertProjectionRow(nextProjection);
      return { marker, projection: nextProjection, fencedOperations, heldQueueItems };
    });
  }

  function recoverExecutingInTransaction(sessionId?: string): DurableOperation[] {
    const rows = (sessionId === undefined
      ? prep("SELECT * FROM runtime_operations WHERE state = 'executing' ORDER BY session_id, ordinal")
          .all()
      : prep(
          "SELECT * FROM runtime_operations WHERE state = 'executing' AND session_id = ? ORDER BY ordinal",
        ).all(sessionId)) as unknown as OperationRow[];
    const recovered: DurableOperation[] = [];
    for (const row of rows) {
      prep(
        `UPDATE runtime_operations
         SET state = 'unknown', updated_at = ?, code = ?, message = ?
         WHERE operation_id = ? AND state = 'executing'`,
      ).run(
        Date.now(),
        "process-restarted",
        "execution was interrupted before its outcome was durably recorded",
        row.operation_id,
      );
      const updated = rowToOperation(operationRow(row.operation_id)!);
      recovered.push(updated);
      appendMutationState(updated, "mutation/uncertainty-recorded", {
        code: "process-restarted",
        message: "execution was interrupted before its outcome was durably recorded",
      });
    }
    return recovered;
  }

  async function recoverExecutingOperations(sessionId?: string): Promise<DurableOperation[]> {
    return transaction(() => recoverExecutingInTransaction(sessionId));
  }

  async function sessionsWithUnknownOperation(): Promise<ReadonlySet<string>> {
    const rows = prep("SELECT DISTINCT session_id AS id FROM runtime_operations WHERE state = 'unknown'")
      .all() as Array<{ id: string }>;
    return new Set(rows.map((row) => row.id));
  }

  function recoverRestartInterruptedTurns(
    input: RuntimeRestartRecoveryInput,
  ): Promise<RuntimeRestartRecoveryResult | undefined> {
    return Promise.resolve(transaction(() => {
      const projectionRow = prep("SELECT data FROM projections WHERE session_id = ?")
        .get(input.sessionId) as { data: string } | undefined;
      if (!projectionRow) {
        throw Object.assign(new Error("session projection not found"), { code: "not-found" });
      }
      // Idempotency: a marker may already name some stranded turns from an
      // earlier reconciliation pass. Only newly discovered ones are recovered.
      const alreadyRecovered = new Set<string>();
      for (const row of prep(
        "SELECT data FROM events WHERE session_id = ? AND type = 'runtime/restart-recovered'",
      ).all(input.sessionId) as Array<{ data: string }>) {
        try {
          const ids = (JSON.parse(row.data) as { recoveredOperationIds?: unknown })
            .recoveredOperationIds;
          if (Array.isArray(ids)) {
            for (const id of ids) if (typeof id === "string") alreadyRecovered.add(id);
          }
        } catch { /* a malformed marker never blocks recovery */ }
      }
      // Only turns interrupted by a Polyth restart (`process-restarted`, set by
      // recoverExecutingInTransaction) qualify. A runtime-outcome-unknown from
      // normal operation stays blocking — the live runtime can still prove it.
      const stranded = (prep(
        `SELECT * FROM runtime_operations
         WHERE session_id = ?
           AND state = 'unknown'
           AND code = 'process-restarted'
           AND mutation_kind IN ('turn-submit', 'turn-steer')
         ORDER BY ordinal`,
      ).all(input.sessionId) as unknown as OperationRow[])
        .filter((row) => !alreadyRecovered.has(row.operation_id));
      if (stranded.length === 0) return undefined;

      const recoveredOperationIds = stranded.map((row) => row.operation_id);
      const marker = appendInTransaction(
        input.sessionId,
        "runtime/restart-recovered",
        {
          authorityId: input.authorityId,
          generation: input.generation,
          reconciliationOrdinal: input.reconciliationOrdinal,
          recoveredOperationIds,
        },
        { ignorable: true },
      );
      // The operation stays `unknown` — never auto-resolved without protocol
      // proof. A reserved queue draft is held for review, never re-dispatched.
      const heldQueueItems: QueueItemDto[] = [];
      for (const row of stranded) {
        const held = holdEpochTurnForReview(
          rowToOperation(operationRow(row.operation_id)!),
          { synthesizeDraft: false },
        );
        if (held) heldQueueItems.push(held);
      }
      return { marker, recoveredOperationIds, heldQueueItems };
    }));
  }

  // ------------------------------------------------------------- append

  function append(
    sessionId: string,
    type: string,
    data: JsonObject,
    opts: Partial<
      Pick<SessionEvent, "ignorable" | "surfaceOp" | "sourceEventSeqs" | "producerPlugin">
    > = {},
  ): Promise<SessionEvent> {
    return Promise.resolve(transaction(() =>
      appendInTransaction(sessionId, type, data, opts)));
  }

  function appendBatchInTransaction(
    sessionId: string,
    inputs: Array<CanonicalEventInput & { time?: number }>,
    expectedSeq: number | undefined,
  ): { events: SessionEvent[]; latestBefore: number } {
    const row = prep("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE session_id = ?")
      .get(sessionId) as { seq: number };
    if (expectedSeq !== undefined && Number(row.seq) !== expectedSeq) {
      throw Object.assign(new Error("session changed during publication"), { code: "conflict" });
    }
    const events = inputs.map((input) => {
      const event = appendInputInTransaction(sessionId, input);
      if (input.time !== undefined && Number.isFinite(input.time)) {
        event.time = input.time;
        prep("UPDATE events SET time = ? WHERE session_id = ? AND seq = ?")
          .run(event.time, sessionId, event.seq);
      }
      return event;
    });
    return { events, latestBefore: Number(row.seq) };
  }

  async function appendBatch(
    sessionId: string,
    inputs: Array<CanonicalEventInput & { time?: number }>,
    opts: { projection?: SessionProjection; expectedSeq?: number; markRead?: boolean } = {},
  ): Promise<SessionEvent[]> {
    if (inputs.length > 2_000 || (opts.projection && opts.projection.id !== sessionId)) {
      throw Object.assign(new Error("invalid event batch"), { code: "invalid-input" });
    }
    return Promise.resolve(transaction(() => {
      const { events, latestBefore } = appendBatchInTransaction(sessionId, inputs, opts.expectedSeq);
      if (opts.projection) {
        upsertProjectionRow(opts.projection);
      }
      if (opts.markRead) {
        prep("INSERT INTO session_read (session_id, seq) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET seq = MAX(session_read.seq, excluded.seq)")
          .run(sessionId, events.at(-1)?.seq ?? latestBefore);
      }
      return events;
    }));
  }

  async function appendBatches(
    entries: ReadonlyArray<{
      sessionId: string;
      events: Array<CanonicalEventInput & { time?: number }>;
      expectedSeq: number;
      patch(current: SessionProjection): SessionProjection;
    }>,
  ): Promise<Array<{ events: SessionEvent[]; projection: SessionProjection }>> {
    if (entries.length > 2_000 || new Set(entries.map((entry) => entry.sessionId)).size !== entries.length
      || entries.some((entry) => entry.events.length > 2_000)) {
      throw Object.assign(new Error("invalid event batch"), { code: "invalid-input" });
    }
    return Promise.resolve(transaction(() => entries.map((entry) => {
      const row = prep("SELECT data FROM projections WHERE session_id = ?")
        .get(entry.sessionId) as { data: string } | undefined;
      if (!row) throw Object.assign(new Error("session not found"), { code: "not-found" });
      const { events } = appendBatchInTransaction(entry.sessionId, entry.events, entry.expectedSeq);
      const projection = entry.patch(JSON.parse(row.data) as SessionProjection);
      if (projection.id !== entry.sessionId) {
        throw Object.assign(new Error("invalid event batch"), { code: "invalid-input" });
      }
      upsertProjectionRow(projection);
      return { events, projection };
    })));
  }

  // ------------------------------------------------------------- reads

  async function events(sessionId: string, afterSeq = 0, page?: EventPage): Promise<SessionEvent[]> {
    if (page?.direction === "forward") {
      const through = page.throughSeq ?? Number.MAX_SAFE_INTEGER;
      if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(through) || through < afterSeq
        || (page.limit !== undefined && (!Number.isSafeInteger(page.limit) || page.limit < 1))
        || (page.maxBytes !== undefined && (!Number.isSafeInteger(page.maxBytes) || page.maxBytes < 1))) {
        return Promise.reject(Object.assign(new Error("invalid replay cursor"), { code: "invalid-input" }));
      }
      const limit = Math.min(500, Math.max(1, page.limit ?? 500));
      const maxBytes = Math.min(512 * 1024, Math.max(1, page.maxBytes ?? 256 * 1024));
      const out: SessionEvent[] = [];
      let bytes = 0;
      // Iterate the indexed ascending query. Never read the full gap before slice.
      for (const value of prep("SELECT * FROM events WHERE session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?").iterate(sessionId, afterSeq, through, limit)) {
        const row = value as unknown as Row;
        const size = Buffer.byteLength(String(row.data)) + 512;
        if (size > 8 * 1024 * 1024) throw Object.assign(new Error("durable event exceeds replay limit; explicit recovery required"), { code: "payload-too-large" });
        if (out.length && bytes + size > maxBytes) break;
        bytes += size;
        out.push(rowToEvent(row));
      }
      return Promise.resolve(out);
    }
    const beforeSeq = page?.beforeSeq;
    const limit = page?.limit;
    if (limit !== undefined && Number.isSafeInteger(limit) && limit >= 0) {
      // Keyset page: the NEWEST `limit` events in the window, returned in
      // ascending order. The (session_id, seq) primary key drives both scans.
      const boundedLimit = Math.min(2_000, limit);
      const source = (beforeSeq !== undefined
        ? prep("SELECT * FROM events WHERE session_id = ? AND seq > ? AND seq < ? ORDER BY seq DESC LIMIT ?")
            .iterate(sessionId, afterSeq, beforeSeq, boundedLimit)
        : prep("SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq DESC LIMIT ?")
            .iterate(sessionId, afterSeq, boundedLimit));
      const rows: Row[] = [];
      let bytes = 0;
      const maxBytes = Math.min(512 * 1024, Math.max(1, page?.maxBytes ?? 512 * 1024));
      for (const value of source) {
        const row = value as unknown as Row;
        const size = Buffer.byteLength(String(row.data)) + 512;
        if (size > 8 * 1024 * 1024) throw Object.assign(new Error("durable event exceeds history limit; explicit recovery required"), { code: "payload-too-large" });
        if (rows.length && bytes + size > maxBytes) break;
        rows.push(row);
        bytes += size;
      }
      rows.reverse();
      return rows.map(rowToEvent);
    }
    // An unbounded read walks the same key in chunks with an event-loop turn
    // between them: a 100k+ event log took over a second of synchronous scan
    // and parse, stalling every other request. Appends only add higher seqs,
    // so the result is still the complete log as of the last chunk.
    const out: SessionEvent[] = [];
    let cursor = afterSeq;
    for (;;) {
      const rows = (beforeSeq !== undefined
        ? prep("SELECT * FROM events WHERE session_id = ? AND seq > ? AND seq < ? ORDER BY seq LIMIT ?")
            .all(sessionId, cursor, beforeSeq, FULL_READ_CHUNK)
        : prep("SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq LIMIT ?")
            .all(sessionId, cursor, FULL_READ_CHUNK)) as unknown as Row[];
      for (const row of rows) out.push(rowToEvent(row));
      if (rows.length < FULL_READ_CHUNK) return out;
      cursor = Number(rows[rows.length - 1]!.seq);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  function hasEventOfType(sessionId: string, type: string): Promise<boolean> {
    const row = prep("SELECT 1 AS one FROM events WHERE session_id = ? AND type = ? LIMIT 1")
      .get(sessionId, type) as { one: number } | undefined;
    return Promise.resolve(row !== undefined);
  }

  /** Newest turn boundary without loading the log into JS. */
  function lastTurnEventType(
    sessionId: string,
  ): Promise<"started" | "stopped" | undefined> {
    const row = prep(
      `SELECT type FROM events WHERE session_id = ? AND type IN ('turn/started','turn/stopped')
       ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId) as { type: string } | undefined;
    return Promise.resolve(row?.type === "turn/started" ? "started" : row?.type === "turn/stopped" ? "stopped" : undefined);
  }

  /** Events of these types (a JSON list) in log order, found by type. Ordered
   *  by `seq` alone, SQLite reads the whole log for them, mostly from disk. */
  function eventsByType(sessionId: string, types: string, afterSeq = 0, throughSeq = Number.MAX_SAFE_INTEGER, limit = -1): SessionEvent[] {
    const rows = prep(`SELECT e.* FROM (
        SELECT rowid AS id, seq FROM events INDEXED BY idx_events_session_type
        WHERE session_id = ? AND type IN (SELECT value FROM json_each(?)) AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?
      ) found CROSS JOIN events e ON e.rowid = found.id ORDER BY found.seq`)
      .all(sessionId, types, afterSeq, throughSeq, limit) as unknown as Row[];
    return rows.map(rowToEvent);
  }

  function eventsOfTypes(sessionId: string, types: readonly string[], afterSeq: number, throughSeq: number, limit = 500): Promise<SessionEvent[]> {
    if (!types.length) return Promise.resolve([]);
    if (types.length > 64 || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw Object.assign(new Error("invalid fact query"), { code: "invalid-input" });
    // In log order SQLite reads until the page is full, and types a chat hardly
    // holds never fill it, so those are found by type. A range no longer than a
    // page is read as it is.
    if (throughSeq - afterSeq > TYPED_READ_ROWS) {
      const wanted = JSON.stringify(types);
      const { held } = prep(`SELECT COUNT(*) AS held FROM (
          SELECT 1 FROM events INDEXED BY idx_events_session_type
          WHERE session_id = ? AND type IN (SELECT value FROM json_each(?)) LIMIT ${TYPED_READ_ROWS + 1}
        )`).get(sessionId, wanted) as { held: number };
      if (held <= TYPED_READ_ROWS) return Promise.resolve(held ? eventsByType(sessionId, wanted, afterSeq, throughSeq, limit) : []);
    }
    const rows = prepShaped(`SELECT * FROM events WHERE session_id = ? AND type IN (${types.map(() => "?").join(",")}) AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?`)
      .all(sessionId, ...types, afterSeq, throughSeq, limit) as unknown as Row[];
    return Promise.resolve(rows.map(rowToEvent));
  }

  function eventAt(sessionId: string, seq: number): Promise<SessionEvent | undefined> {
    const row = prep("SELECT * FROM events WHERE session_id = ? AND seq = ?").get(sessionId, seq) as unknown as Row | undefined;
    return Promise.resolve(row ? rowToEvent(row) : undefined);
  }

  function hasRequest(sessionId: string, type: string, requestId: string): Promise<boolean> {
    return Promise.resolve(Boolean(prep("SELECT 1 FROM events WHERE session_id = ? AND type = ? AND json_extract(data, '$.requestId') = ? LIMIT 1").get(sessionId, type, requestId)));
  }

  function latestSeq(sessionId: string): Promise<number> {
    const row = prep("SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE session_id = ?")
      .get(sessionId) as { s: number };
    return Promise.resolve(Number(row.s));
  }

  function latestSeqs(scope: { spaceId: string; projectId?: string }): Promise<Map<string, number>> {
    // One primary-key seek per session, with no event row read or parsed.
    const tail = "COALESCE((SELECT MAX(e.seq) FROM events e WHERE e.session_id = p.session_id), 0) AS s";
    const rows = (scope.projectId === undefined
      ? prep(`SELECT p.session_id AS id, ${tail} FROM projections p WHERE p.space_id = ?`).all(scope.spaceId)
      : prep(`SELECT p.session_id AS id, ${tail} FROM projections p WHERE p.space_id = ? AND p.project_id = ?`)
          .all(scope.spaceId, scope.projectId)) as unknown as Array<{ id: string; s: number }>;
    const tails = new Map<string, number>();
    for (const row of rows) tails.set(row.id, Number(row.s));
    return Promise.resolve(tails);
  }

  function sessionsWithEventOfType(type: string, scope: { spaceId: string; projectId?: string }): Promise<ReadonlySet<string>> {
    // The rare type first, then the chat it belongs to.
    const found = `SELECT DISTINCT e.session_id AS id FROM events e INDEXED BY idx_events_type_time
      CROSS JOIN projections p ON p.session_id = e.session_id WHERE e.type = ? AND p.space_id = ?`;
    const rows = (scope.projectId === undefined
      ? prep(found).all(type, scope.spaceId)
      : prep(`${found} AND p.project_id = ?`).all(type, scope.spaceId, scope.projectId)) as unknown as Array<{ id: string }>;
    return Promise.resolve(new Set(rows.map((row) => row.id)));
  }

  function sessionsWithOpenRequest(kind: "permission" | "question"): Promise<ReadonlySet<string>> {
    const rows = prep("SELECT DISTINCT session_id AS id FROM attention_open WHERE kind = ?").all(kind) as Array<{ id: string }>;
    return Promise.resolve(new Set(rows.map((row) => row.id)));
  }

  function eventBytes(sessionId: string): Promise<number> {
    const row = prep("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) AS size FROM events WHERE session_id = ?")
      .get(sessionId) as { size: number };
    return Promise.resolve(Number(row.size));
  }

  // ------------------------------------------------------------- fork copy

  function copyTo(srcSessionId: string, dstSessionId: string, upToSeq?: number): Promise<void> {
    transaction(() => {
      const limit = upToSeq === undefined ? Number.MAX_SAFE_INTEGER : upToSeq;
      const src = prep("SELECT * FROM events WHERE session_id = ? AND seq <= ? ORDER BY seq")
        .all(srcSessionId, limit) as unknown as Row[];

      const next = prep("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE session_id = ?")
        .get(dstSessionId) as { m: number };
      let seq = Number(next.m);

      const ins = prep(
        `INSERT INTO events (session_id, seq, id, time, type, data, ignorable, surface_op, source_seqs, producer, v)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of src) {
        seq += 1;
        ins.run(
          dstSessionId,
          seq,
          r.id,
          r.time,
          r.type,
          r.data,
          r.ignorable,
          r.surface_op,
          r.source_seqs,
          r.producer,
          r.v,
        );
        applyAttentionRaw(dstSessionId, r.type, r.data);
      }
    });
    return Promise.resolve();
  }

  // ------------------------------------------------------------- atomic child snapshot

  // Per-message fork publication: prefix events + projection + one lineage
  // marker commit together or not at all. Copied events keep their exact
  // source times/payloads, get fresh child ids, and record source-sequence
  // provenance in source_seqs.
  function publishChildSession(input: ChildSnapshotInput): Promise<ChildSnapshotResult> {
    const childId = input.childSessionId;
    return Promise.resolve(transaction(() => {
      const out: SessionEvent[] = [];
      const existing = prep("SELECT COALESCE(MAX(seq), 0) AS m FROM events WHERE session_id = ?")
        .get(childId) as { m: number };
      if (Number(existing.m) > 0) {
        throw Object.assign(new Error("child session already has events"), { code: "conflict" });
      }
      const ins = prep(
        `INSERT INTO events (session_id, seq, id, time, type, data, ignorable, surface_op, source_seqs, producer, v)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      );
      let seq = 0;
      for (const e of input.events) {
        seq += 1;
        const id = randomUUID();
        ins.run(
          childId, seq, id, e.time, e.type, JSON.stringify(e.data),
          e.ignorable ? 1 : 0,
          e.surfaceOp ?? null,
          e.sourceSeq !== undefined ? JSON.stringify([e.sourceSeq]) : null,
          e.producerPlugin ?? null,
        );
        applyAttention(childId, e.type, e.data);
        out.push({
          id, sessionId: childId, seq, time: e.time, type: e.type, data: e.data,
          ...(e.ignorable ? { ignorable: true } : {}),
          ...(e.surfaceOp ? { surfaceOp: e.surfaceOp } : {}),
          ...(e.sourceSeq !== undefined ? { sourceEventSeqs: [e.sourceSeq] } : {}),
          ...(e.producerPlugin ? { producerPlugin: e.producerPlugin } : {}),
          v: 1,
        });
      }
      seq += 1;
      const markerId = randomUUID();
      const markerTime = Date.now();
      ins.run(
        childId, seq, markerId, markerTime, input.marker.type, JSON.stringify(input.marker.data),
        input.marker.ignorable ? 1 : 0, null, null, null,
      );
      const marker: SessionEvent = {
        id: markerId, sessionId: childId, seq, time: markerTime,
        type: input.marker.type, data: input.marker.data,
        ...(input.marker.ignorable ? { ignorable: true } : {}),
        v: 1,
      };
      upsertProjectionRow(input.projection);
      return { events: out, marker };
    }));
  }

  // ------------------------------------------------------------- projections

  function upsertProjectionRow(p: SessionProjection): void {
    for (const lease of runtimeStorageLeases) {
      if (projectionUsesWorkspace(p, lease.projectId, lease.cwd)) {
        throw Object.assign(new Error("runtime storage maintenance is in progress"), { code: "storage-maintenance", component: "storage" });
      }
    }
    prep(
      `INSERT INTO projections (session_id, data) VALUES (?, ?)
       ON CONFLICT(session_id) DO UPDATE SET data = excluded.data`,
    ).run(p.id, JSON.stringify(p));
    workspaceIndex.replace(p);
  }

  function upsertProjection(p: SessionProjection): Promise<void> {
    transaction(() => upsertProjectionRow(p));
    return Promise.resolve();
  }

  // Atomic read-modify-write: increments (token totals) and status patches
  // always apply to the latest committed row, so an awaited callback can never
  // overwrite fields a later callback already changed.
  function patchProjection(
    sessionId: string,
    patch: (current: SessionProjection) => SessionProjection,
  ): Promise<SessionProjection | undefined> {
    return Promise.resolve(transaction(() => {
      const row = prep("SELECT data FROM projections WHERE session_id = ?")
        .get(sessionId) as { data: string } | undefined;
      if (!row) return undefined;
      const next = patch(JSON.parse(row.data) as SessionProjection);
      upsertProjectionRow(next);
      return next;
    }));
  }

  function projection(sessionId: string): Promise<SessionProjection | undefined> {
    const row = prep("SELECT data FROM projections WHERE session_id = ?")
      .get(sessionId) as { data: string } | undefined;
    return Promise.resolve(row ? (JSON.parse(row.data) as SessionProjection) : undefined);
  }

  async function workspaceReference(path: string, kind: "isolation" | "usage", exceptSessionId?: string): Promise<SessionProjection | undefined> {
    while (transaction(() => workspaceIndex.repairBatch()) === 128) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    assertOpen();
    return workspaceIndex.find(path, kind, exceptSessionId);
  }

  async function legacyWorkspaceReference(projectId: string, exceptSessionId: string): Promise<SessionProjection | undefined> {
    assertOpen();
    return workspaceIndex.legacy(projectId, exceptSessionId);
  }

  async function runtimeStorageReferenced(projectId: string, cwd: string): Promise<boolean> {
    assertOpen();
    // The operation table predates physical-runtime keys, so an uncertain
    // operation is located only through durable session facts; never through
    // its JSON. A live session reconciles through its current binding, which
    // the usage index below holds. A deleted session's tombstone names the
    // directory its native leg lived in. Transient runtime tasks (one-shot
    // utility turns, multirun legs) have neither and are never reconciled;
    // an in-flight one already occupies its runtime. Any other unlocated
    // operation conservatively holds every cache.
    if (prep(`SELECT 1 FROM runtime_operations o
        WHERE o.state IN ('prepared','executing','unknown','fenced')
          AND NOT EXISTS (SELECT 1 FROM projections p WHERE p.session_id = o.session_id)
          AND NOT EXISTS (SELECT 1 FROM deletion_tombstones t
            WHERE t.canonical_session_id = o.session_id AND t.directory <> ?)
          AND NOT EXISTS (SELECT 1 FROM events e
            WHERE e.session_id = o.session_id AND e.type = 'runtime-task/create-intended')
        LIMIT 1`).get(resolve(cwd))
      || prep("SELECT 1 FROM workspace_reference_dirty LIMIT 1").get()) return true;
    // Legacy rows without a workspace run in the project checkout, unless
    // their runtime binding (indexed as usage) names the directory.
    return Boolean(workspaceIndex.find(cwd, "usage") || workspaceIndex.find(cwd, "isolation")
      || prep(`SELECT 1 FROM projections WHERE project_id = ?
        AND json_extract(data, '$.workspace') IS NULL AND json_extract(data, '$.worktreePath') IS NULL
        AND json_extract(data, '$.runtimeBinding.location.directory') IS NULL LIMIT 1`).get(projectId));
  }

  async function withRuntimeStorageLease(projectId: string, cwd: string, work: () => Promise<void>): Promise<boolean> {
    // There is one maintenance owner, so a second callback never queues behind
    // a stale reference check or retains an unbounded set of blocked writers.
    if (runtimeStorageLeases.size) return false;
    const lease = { projectId, cwd };
    runtimeStorageLeases.add(lease);
    try {
      if (await runtimeStorageReferenced(projectId, cwd)) return false;
      await work();
      return true;
    } finally { runtimeStorageLeases.delete(lease); }
  }

  const projectionRows = createProjectionRows({
    inTransaction: () => { assertOpen(); return raw.isTransaction; },
    revision: () => (prep("SELECT space_id AS s, revision AS r FROM session_catalog_revision ORDER BY space_id")
      .all() as Array<{ s: string; r: number }>).map(({ s, r }) => `${s}\0${r}`).join("\0"),
    read: () => prep("SELECT session_id AS id, data FROM projections").all() as Array<{ id: string; data: string }>,
  });

  function projections(
    projectId?: string,
    opts?: { spaceId?: string },
  ): Promise<SessionProjection[]> {
    const spaceId = opts?.spaceId;
    const found: SessionProjection[] = [];
    // The row itself names its tenant, so no index can return it to another.
    for (const row of projectionRows.all()) {
      if (projectId !== undefined && row.projectId !== projectId) continue;
      if (spaceId !== undefined && row.spaceId !== spaceId) continue;
      found.push({ ...row });
    }
    return Promise.resolve(found);
  }

  /** Ids-only scope of a stored workspace snapshot; its paths, branches and
   *  isolation evidence never leave this function. */
  function summaryRepositoryScope(raw: string | null): SessionRepositoryScope | undefined {
    if (!raw) return undefined;
    try {
      return sessionRepositoryScope({ workspace: JSON.parse(raw) as SessionWorkspace });
    } catch {
      return undefined;
    }
  }

  function summaries(input: SessionSummaryQuery): Promise<SessionSummaryPage> {
    const revision = Number((prep("SELECT revision FROM session_catalog_revision WHERE space_id = ?").get(input.spaceId ?? "") as { revision: number } | undefined)?.revision ?? 0);
    if (input.revision !== undefined && input.revision !== revision) throw Object.assign(new Error("session catalog changed"), { code: "catalog-changed" });
    // `sharing` is a per-reader decoration added above the store; never stored.
    // `draftPreview` is derived from the stored draft below.
    // `repositoryScope` is derived below from the workspace, without its paths.
    const fields = SESSION_SUMMARY_FIELDS.filter((key) => !["isolationSummary", "attention", "autoAccept", "autoAcceptAll", "sharing", "draftPreview", "repositoryScope"].includes(key));
    const conditions = ["COALESCE(space_id, '') = ?"];
    const args: Array<string | number> = [input.spaceId ?? ""];
    if (input.projectId !== undefined) { conditions.push("project_id = ?"); args.push(input.projectId); }
    if (input.worktreePath !== undefined) { conditions.push("json_extract(data, '$.worktreePath') = ?"); args.push(input.worktreePath); }
    if (input.folderId !== undefined) { conditions.push("json_extract(data, '$.folderId') = ?"); args.push(input.folderId); }
    if (input.openedBy !== undefined) {
      conditions.push("json_extract(data, '$.openedBy.id') = ? AND json_extract(data, '$.openedBy.source') = ?");
      args.push(input.openedBy.id, input.openedBy.source);
    }
    if (input.parentIds !== undefined) {
      const parents = [...new Set(input.parentIds)].slice(0, 100);
      conditions.push(parents.length > 0
        ? `json_extract(data, '$.parentId') IN (${parents.map(() => "?").join(", ")}) AND json_extract(data, '$.forkOf') IS NULL`
        : "0");
      args.push(...parents);
    }
    if (input.ids !== undefined) {
      const ids = [...new Set(input.ids)].slice(0, 100);
      conditions.push(ids.length > 0 ? `session_id IN (${ids.map(() => "?").join(", ")})` : "0");
      args.push(...ids);
    }
    if (input.cursor) {
      conditions.push("(CAST(json_extract(data, '$.updatedAt') AS INTEGER), session_id) < (?, ?)");
      args.push(input.cursor.updatedAt, input.cursor.id);
    }
    if (input.query) {
      // Every word somewhere in title, branch or worktree path, folded with
      // the same rule as the client-side filter and the session search.
      const terms = searchTerms(input.query.slice(0, 200));
      if (terms.length) {
        conditions.push("polyth_search_match(COALESCE(json_extract(data, '$.title'), '') || char(10) || COALESCE(json_extract(data, '$.branch'), '') || char(10) || COALESCE(json_extract(data, '$.worktreePath'), ''), ?) = 1");
        args.push(JSON.stringify(terms));
      }
    }
    // A chat the reader archived for themselves (v27) is archived as they see
    // it, as `personalizeRow` presents it.
    const archivedByReader = (alias: string): string =>
      `EXISTS(SELECT 1 FROM session_person_state pa WHERE pa.session_id = ${alias}.session_id AND pa.user_id = ? AND pa.archived_at IS NOT NULL)`;
    if (input.archived !== undefined) {
      if (input.personId !== undefined) {
        conditions.push(`(json_extract(data, '$.status') = 'archived' OR ${archivedByReader("projections")}) = ?`);
        args.push(input.personId, input.archived ? 1 : 0);
      } else {
        conditions.push("(json_extract(data, '$.status') = 'archived') = ?");
        args.push(input.archived ? 1 : 0);
      }
    }
    // What asks for attention never includes a chat the reader put away.
    if ((input.attentionOnly || input.railStatus) && input.personId !== undefined) {
      conditions.push(`NOT ${archivedByReader("projections")}`);
      args.push(input.personId);
    }
    if (input.fromTime !== undefined) { conditions.push("COALESCE(json_extract(data, '$.lastTurnAt'), json_extract(data, '$.createdAt')) >= ?"); args.push(input.fromTime); }
    if (input.toTime !== undefined) { conditions.push("COALESCE(json_extract(data, '$.lastTurnAt'), json_extract(data, '$.createdAt')) <= ?"); args.push(input.toTime); }
    if (input.attentionOnly) {
      // A person's own read cursor (v21) wins over the shared pre-v21 one.
      const cursor = input.personId !== undefined
        ? "COALESCE((SELECT p.read_seq FROM session_person_state p WHERE p.session_id = projections.session_id AND p.user_id = ? AND p.read_seq IS NOT NULL), (SELECT seq FROM session_read r WHERE r.session_id = projections.session_id), 0)"
        : "COALESCE((SELECT seq FROM session_read r WHERE r.session_id = projections.session_id), 0)";
      conditions.push(`(json_extract(data, '$.status') IN ('working','waiting','reconciling','unknown','epoch-pending') OR EXISTS(SELECT 1 FROM attention_open a WHERE a.session_id = projections.session_id) OR EXISTS(SELECT 1 FROM events e WHERE e.session_id = projections.session_id AND e.type = 'assistant/message' AND e.seq > ${cursor}))`);
      if (input.personId !== undefined) args.push(input.personId);
    }
    if (input.railStatus) {
      // Same cursor rule as `unreadFor`: no cursor means read (NULL compares
      // false), unlike attentionOnly's COALESCE-to-0. Muted chats never count.
      const own = input.personId !== undefined;
      const cursor = own
        ? "COALESCE((SELECT p.read_seq FROM session_person_state p WHERE p.session_id = pr.session_id AND p.user_id = ? AND p.read_seq IS NOT NULL), (SELECT r.seq FROM session_read r WHERE r.session_id = pr.session_id))"
        : "(SELECT r.seq FROM session_read r WHERE r.session_id = pr.session_id)";
      const muted = own
        ? ` AND COALESCE((SELECT p.muted FROM session_person_state p WHERE p.session_id = pr.session_id AND p.user_id = ?), 0) = 0 AND NOT ${archivedByReader("pr")}`
        : "";
      conditions.push(`(json_extract(data, '$.status') IN ('working','waiting','reconciling','unknown','epoch-pending') OR EXISTS(SELECT 1 FROM attention_open a WHERE a.session_id = projections.session_id) OR session_id IN (
        SELECT session_id FROM (
          SELECT pr.session_id AS session_id, ROW_NUMBER() OVER (PARTITION BY pr.project_id ORDER BY CAST(json_extract(pr.data, '$.updatedAt') AS INTEGER) DESC, pr.session_id DESC) AS rn
          FROM projections pr
          WHERE COALESCE(pr.space_id, '') = ? AND json_extract(pr.data, '$.parentId') IS NULL AND json_extract(pr.data, '$.status') <> 'archived'${muted}
            AND EXISTS(SELECT 1 FROM events e WHERE e.session_id = pr.session_id AND e.type = 'assistant/message' AND e.seq > ${cursor})
        ) WHERE rn <= ${RAIL_STATUS_UNREAD_PER_PROJECT}))`);
      // Placeholders appear in this order: space, muted person, archived
      // person, cursor person.
      args.push(input.spaceId ?? "");
      if (own) args.push(input.personId!, input.personId!, input.personId!);
    }
    if (input.repositoryId !== undefined && input.projectId !== undefined) {
      // Mirrors sessionInRepositoryScope (contracts/workspace.ts): an explicit
      // subset (mode `subset`, or the older absent mode) that lists the id and
      // does not list every current Project repository. A delegated child
      // follows its root parent, so a nested tree is listed whole or not at
      // all. Every step stays inside this Space and Project.
      const projectIds = [...new Set(input.projectRepositoryIds ?? [])];
      const covers = projectIds.length > 0
        ? ` AND EXISTS(SELECT 1 FROM json_each(?) want WHERE want.value NOT IN (SELECT json_extract(have.value, '$.repositoryId') FROM json_each(root.data, '$.workspace.repositories') have WHERE json_extract(have.value, '$.repositoryId') IS NOT NULL))`
        : "";
      conditions.push(`session_id IN (WITH RECURSIVE scoped(id) AS (
        SELECT root.session_id FROM projections root
        WHERE COALESCE(root.space_id, '') = ? AND root.project_id = ?
          AND (json_extract(root.data, '$.parentId') IS NULL OR NOT EXISTS(SELECT 1 FROM projections up WHERE up.session_id = json_extract(root.data, '$.parentId') AND COALESCE(up.space_id, '') = COALESCE(root.space_id, '') AND up.project_id = root.project_id))
          AND json_type(root.data, '$.workspace') = 'object'
          AND COALESCE(json_extract(root.data, '$.workspace.mode'), 'subset') <> 'all'
          AND EXISTS(SELECT 1 FROM json_each(root.data, '$.workspace.repositories') member WHERE json_extract(member.value, '$.repositoryId') = ?)${covers}
        UNION
        SELECT child.session_id FROM projections child JOIN scoped ON json_extract(child.data, '$.parentId') = scoped.id
        WHERE COALESCE(child.space_id, '') = ? AND child.project_id = ?
      ) SELECT id FROM scoped)`);
      args.push(input.spaceId ?? "", input.projectId, input.repositoryId.slice(0, REPOSITORY_SCOPE_ID_MAX));
      if (projectIds.length > 0) args.push(JSON.stringify(projectIds));
      args.push(input.spaceId ?? "", input.projectId);
    }
    if (input.pinned) {
      // Mirrors personalizeRow: a person's own choice (pin_position -1 is an
      // explicit unpin) wins over the shared pre-v21 pin.
      if (input.personId !== undefined) {
        conditions.push(`COALESCE(
          (SELECT p.pin_position >= 0 FROM session_person_state p WHERE p.session_id = projections.session_id AND p.user_id = ? AND p.pin_position IS NOT NULL),
          json_extract(data, '$.pinned') IS NOT NULL)`);
        args.push(input.personId);
      } else {
        conditions.push("json_extract(data, '$.pinned') IS NOT NULL");
      }
    }
    const find = input.find;
    let labelNames: Map<string, string> | undefined;
    if (find) {
      const placeholders = (values: readonly unknown[]): string => values.map(() => "?").join(", ");
      const status = "json_extract(data, '$.status')";
      if (find.statuses?.length) { conditions.push(`${status} IN (${placeholders(find.statuses)})`); args.push(...find.statuses); }
      if (find.notStatuses?.length) { conditions.push(`${status} NOT IN (${placeholders(find.notStatuses)})`); args.push(...find.notStatuses); }
      if (find.topLevel !== undefined) conditions.push(`json_extract(data, '$.parentId') IS ${find.topLevel ? "" : "NOT "}NULL`);
      if (find.parentId !== undefined) { conditions.push("json_extract(data, '$.parentId') = ?"); args.push(find.parentId); }
      if (find.isolated !== undefined) conditions.push(`json_extract(data, '$.isolation') IS ${find.isolated ? "NOT " : ""}NULL`);
      if (find.isolationStates?.length) { conditions.push(`json_extract(data, '$.isolation.state') IN (${placeholders(find.isolationStates)})`); args.push(...find.isolationStates); }
      if (find.paused !== undefined) conditions.push(`json_extract(data, '$.paused') IS ${find.paused ? "NOT " : ""}NULL`);
      if (find.harness !== undefined) {
        conditions.push("(json_extract(data, '$.resolvedHarnessId') = ? OR json_extract(data, '$.harness.harnessId') = ?)");
        args.push(find.harness, find.harness);
      }
      if (find.model !== undefined) {
        conditions.push("instr(lower(COALESCE(json_extract(data, '$.model.providerID'), '') || '/' || COALESCE(json_extract(data, '$.model.modelID'), '')), ?) > 0");
        args.push(find.model.toLowerCase());
      }
      if (find.idPrefix !== undefined) { conditions.push("lower(substr(session_id, 1, ?)) = ?"); args.push(find.idPrefix.length, find.idPrefix.toLowerCase()); }
      if (find.unpinned) {
        // The negation of the `pinned` rule above, for the same reader.
        if (input.personId !== undefined) {
          conditions.push(`NOT COALESCE(
            (SELECT p.pin_position >= 0 FROM session_person_state p WHERE p.session_id = projections.session_id AND p.user_id = ? AND p.pin_position IS NOT NULL),
            json_extract(data, '$.pinned') IS NOT NULL)`);
          args.push(input.personId);
        } else {
          conditions.push("json_extract(data, '$.pinned') IS NULL");
        }
      }
      // This Space's labels name the found rows' labels too. Names fold in
      // JS (SQLite's lower() is ASCII-only); a name no label carries matches
      // nothing.
      labelNames = new Map((prep("SELECT id, name FROM labels WHERE COALESCE(space_id, '') = ?").all(input.spaceId ?? "") as Array<{ id: string; name: string }>)
        .map((label) => [label.id, label.name]));
      for (const wanted of find.labels ?? []) {
        const folded = wanted.toLowerCase();
        const ids = [...labelNames].filter(([, name]) => name.toLowerCase() === folded).map(([id]) => id);
        conditions.push(ids.length ? `EXISTS(SELECT 1 FROM json_each(projections.data, '$.labelIds') j WHERE j.value IN (${placeholders(ids)}))` : "0");
        args.push(...ids);
      }
      if (find.errored !== undefined) { conditions.push(`(${ERRORED_SESSION_SQL}) = ?`); args.push(find.errored ? 1 : 0); }
      if (find.text) {
        const match = toFtsMatchQuery(find.text.slice(0, 200));
        // Every word in one indexed message of the chat.
        if (match) { conditions.push(`session_id IN (SELECT k.session_id FROM ${FTS_HITS} WHERE events_fts MATCH ?)`); args.push(match); }
      }
    }
    const limit = Math.min(input.railStatus ? RAIL_STATUS_LIMIT_MAX : 100, Math.max(1, Number.isSafeInteger(input.limit) ? input.limit! : 50));
    const sql = `SELECT json_object('isolationSummary', json_extract(data, '$.isolation.kind'), ${fields.map((key) => `'${key}', json_extract(data, '$.${key}')`).join(",")}) AS summary, substr(json_extract(data, '$.draft'), 1, 4096) AS draft, json_extract(data, '$.draftAttachments') AS draftAttachments, json_extract(data, '$.workspace') AS workspace${find ? ", json_extract(data, '$.isolation.state') AS isolation" : ""} FROM projections
      WHERE ${conditions.join(" AND ")} ORDER BY CAST(json_extract(data, '$.updatedAt') AS INTEGER) DESC, session_id DESC LIMIT ?`;
    type SummaryRow = { summary: string; draft: string | null; draftAttachments: string | null; workspace: string | null; isolation?: string | null };
    let rows: SummaryRow[];
    try {
      rows = prepShaped(sql).all(...args, limit + 1) as SummaryRow[];
    } catch (error) {
      // As in searchMessages: a MATCH only a tokenizer edge case could break
      // finds nothing rather than failing the read.
      if (!find?.text || !(error instanceof Error && /fts5/i.test(error.message))) throw error;
      rows = [];
    }
    const sessions = rows.slice(0, limit).map((row) => {
      const draftPreview = sessionDraftPreview(row.draft, parseDraftAttachments(row.draftAttachments));
      const repositoryScope = summaryRepositoryScope(row.workspace);
      return {
        ...Object.fromEntries(Object.entries(JSON.parse(row.summary)).filter(([, value]) => value !== null)), summary: true,
        ...(draftPreview ? { draftPreview } : {}),
        ...(repositoryScope ? { repositoryScope } : {}),
      } as SessionProjection;
    });
    const last = sessions.at(-1);
    return Promise.resolve({ sessions, revision, complete: rows.length <= limit,
      ...(rows.length > limit && last ? { next: { updatedAt: last.updatedAt, id: last.id } } : {}),
      ...(find ? { found: foundFacts(sessions, rows, labelNames ?? new Map()) } : {}),
    });
  }

  /** What a finder row shows beyond the summary: isolation state, label
   *  names and the error its last turn (or start) ended with. */
  function foundFacts(sessions: readonly SessionProjection[], rows: readonly { isolation?: string | null }[], labelNames: ReadonlyMap<string, string>): Record<string, SessionFoundFacts> {
    const lastStop = prep(`SELECT type, data FROM events WHERE session_id = ? AND type IN ('turn/stopped', '${SESSION_START_FAILED_EVENT}') ORDER BY seq DESC LIMIT 1`);
    const found: Record<string, SessionFoundFacts> = {};
    sessions.forEach((session, index) => {
      const facts: SessionFoundFacts = {};
      const isolation = rows[index]?.isolation;
      if (isolation) facts.isolation = isolation;
      const labels = (session.labelIds ?? []).flatMap((id) => labelNames.get(id) ?? []);
      if (labels.length) facts.labels = labels;
      if (!BUSY_SESSION_STATUSES.has(session.status)) {
        const stop = lastStop.get(session.id) as { type: string; data: string } | undefined;
        const data = stop ? JSON.parse(stop.data) as { reason?: string; error?: string; code?: string; message?: string } : undefined;
        const error = stop?.type === SESSION_START_FAILED_EVENT ? data?.message ?? data?.code
          : data?.reason === "error" ? data.error ?? data.code ?? "error" : undefined;
        if (error) facts.error = shortError(error);
      }
      if (Object.keys(facts).length) found[session.id] = facts;
    });
    return found;
  }

  function exportJsonl(sessionId: string): Promise<string> {
    const rows = prep("SELECT data FROM events WHERE session_id = ? ORDER BY seq")
      .all(sessionId) as { data: string }[];
    return Promise.resolve(rows.map((r) => r.data).join("\n"));
  }

  /** Owning Space of one session, or undefined when the session is unknown or
   *  predates tenancy. Used by event fan-out, which must not ship a session
   *  event to a socket attached to another Space. */
  function spaceOfSession(sessionId: string): string | undefined {
    const row = prep("SELECT space_id AS spaceId FROM projections WHERE session_id = ?")
      .get(sessionId) as { spaceId: string | null } | undefined;
    return row?.spaceId ?? undefined;
  }

  /** Boot migration half: adopt ownerless workspace labels. Idempotent. */
  function adoptLabelsIntoSpace(spaceId: string): Promise<number> {
    const res = sqlitePrepare("UPDATE labels SET space_id = ? WHERE space_id IS NULL").run(spaceId);
    return Promise.resolve(Number(res.changes));
  }

  /** Boot migration half: stamp every projection that still has no owner with
   *  `spaceId`. Returns how many rows were adopted. Idempotent. */
  function adoptSessionsIntoSpace(spaceId: string): Promise<number> {
    return Promise.resolve(transaction(() => {
      const rows = prep(
        "SELECT session_id AS sessionId, data FROM projections WHERE space_id IS NULL",
      ).all() as { sessionId: string; data: string }[];
      for (const row of rows) {
        const parsed = JSON.parse(row.data) as SessionProjection;
        if (parsed.spaceId) continue;
        upsertProjectionRow({ ...parsed, spaceId });
      }
      return rows.length;
    }));
  }

  // ------------------------------------------------------------- delivery queue

  interface QueueRow {
    queue_id: string;
    session_id: string;
    position: number;
    text: string;
    delivery: string;
    created_at: number;
    attachments: string | null;
    command: string | null;
    hidden_user_message: number;
    memory: string | null;
    reservation_operation_id: string | null;
    held_for_review: number;
    author: string | null;
    display_text: string | null;
  }

  const parseQueueAuthor = (raw: string | null): SessionPerson | undefined => {
    if (!raw) return undefined;
    try {
      return normalizeSessionPerson(JSON.parse(raw));
    } catch {
      return undefined;
    }
  };

  const parseAttachments = (raw: string | null): AttachmentRef[] | undefined => {
    if (!raw) return undefined;
    try {
      const v = JSON.parse(raw) as unknown;
      return Array.isArray(v) && v.length > 0 ? (v as AttachmentRef[]) : undefined;
    } catch {
      return undefined;
    }
  };

  const parseQueueCommand = (raw: string | null): QueueItemDto["command"] => {
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as { id?: unknown; args?: unknown };
      if (typeof value.id !== "string" || !value.id) return undefined;
      return {
        id: value.id,
        ...(typeof value.args === "string" ? { args: value.args } : {}),
      };
    } catch {
      return undefined;
    }
  };

  const parseMemoryNarrowing = (raw: string | null): MemoryNarrowing | undefined => {
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as { read?: unknown; remember?: unknown };
      const read = value.read === "inherit" || value.read === "off" ? value.read : undefined;
      const remember = value.remember === "inherit" || value.remember === "off" ? value.remember : undefined;
      return read || remember ? { ...(read ? { read } : {}), ...(remember ? { remember } : {}) } : undefined;
    } catch {
      return undefined;
    }
  };

  const rowToQueueItem = (r: QueueRow): QueueItemDto => {
    const attachments = parseAttachments(r.attachments);
    const command = parseQueueCommand(r.command);
    const memory = parseMemoryNarrowing(r.memory);
    const author = parseQueueAuthor(r.author);
    return {
      id: r.queue_id,
      sessionId: r.session_id,
      position: Number(r.position),
      text: r.text,
      delivery: (["normal", "steer", "queue", "interrupt", "notice"].includes(r.delivery) ? r.delivery : "queue") as DeliveryMode,
      createdAt: Number(r.created_at),
      ...(attachments ? { attachments } : {}),
      ...(command ? { command } : {}),
      ...(r.hidden_user_message === 1 ? { hiddenUserMessage: true } : {}),
      ...(typeof r.display_text === "string" ? { displayText: r.display_text } : {}),
      ...(memory ? { memory } : {}),
      ...(r.held_for_review === 1 ? { heldForReview: true } : {}),
      ...(author ? { author } : {}),
    };
  };

  async function enqueue(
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
  ): Promise<QueueEnqueueResult> {
    const queueId = clientOperationId ?? randomUUID();
    const createdAt = Date.now();
    const serializedCommand = command
      ? JSON.stringify({ id: command.id, ...(command.args !== undefined ? { args: command.args } : {}) })
      : null;
    const person = normalizeSessionPerson(author);
    const result = transaction(() => {
      if (clientOperationId) {
        const existing = prep("SELECT * FROM session_queue WHERE queue_id = ?").get(queueId) as unknown as QueueRow | undefined;
        if (existing) {
          const same = existing.session_id === sessionId
            && existing.text === text
            && existing.delivery === delivery
            && (existing.attachments ?? null) === (attachments?.length ? JSON.stringify(attachments) : null)
            && (existing.command ?? null) === serializedCommand
            && existing.hidden_user_message === (hiddenUserMessage ? 1 : 0)
            && (existing.display_text ?? null) === (displayText ?? null)
            && (existing.memory ?? null) === (memory ? JSON.stringify(memory) : null);
          if (!same) throw Object.assign(new Error("client operation id is already bound to another queue admission"), { code: "client-operation-conflict" });
          return { item: rowToQueueItem(existing), created: false };
        }
      }
      const row = prep("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM session_queue WHERE session_id = ?")
        .get(sessionId) as { next: number };
      prep(
        "INSERT INTO session_queue (queue_id, session_id, position, text, delivery, created_at, attachments, command, hidden_user_message, memory, author, display_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        queueId,
        sessionId,
        Number(row.next),
        text,
        delivery,
        createdAt,
        attachments?.length ? JSON.stringify(attachments) : null,
        serializedCommand,
        hiddenUserMessage ? 1 : 0,
        memory ? JSON.stringify(memory) : null,
        person ? JSON.stringify(person) : null,
        displayText ?? null,
      );
      return {
        item: {
          id: queueId, sessionId, position: Number(row.next), text, delivery, createdAt,
          ...(attachments?.length ? { attachments } : {}),
          ...(command ? { command } : {}),
          ...(hiddenUserMessage ? { hiddenUserMessage: true } : {}),
          ...(displayText !== undefined ? { displayText } : {}),
          ...(memory ? { memory } : {}),
          ...(person ? { author: person } : {}),
        } satisfies QueueItemDto,
        created: true,
      };
    });
    return result;
  }

  function queueList(sessionId: string): Promise<QueueItemDto[]> {
    const rows = prep("SELECT * FROM session_queue WHERE session_id = ? ORDER BY position")
      .all(sessionId) as unknown as QueueRow[];
    return Promise.resolve(rows.map(rowToQueueItem));
  }

  function queueEdit(sessionId: string, queueId: string, text: string): Promise<QueueItemDto | undefined> {
    const result = prep(
      `UPDATE session_queue SET text = ?, command = NULL, hidden_user_message = 0, held_for_review = 0, display_text = NULL
       WHERE session_id = ? AND queue_id = ? AND reservation_operation_id IS NULL`,
    )
      .run(text, sessionId, queueId);
    if (Number(result.changes) === 0) return Promise.resolve(undefined);
    const row = prep("SELECT * FROM session_queue WHERE session_id = ? AND queue_id = ?")
      .get(sessionId, queueId) as unknown as QueueRow;
    return Promise.resolve(rowToQueueItem(row));
  }

  async function queueReorder(sessionId: string, ids: string[]): Promise<QueueItemDto[]> {
    transaction(() => {
      const rows = prep("SELECT queue_id FROM session_queue WHERE session_id = ?")
        .all(sessionId) as Array<{ queue_id: string }>;
      const reserved = prep(
        "SELECT 1 AS one FROM session_queue WHERE session_id = ? AND reservation_operation_id IS NOT NULL LIMIT 1",
      ).get(sessionId);
      if (reserved) {
        throw Object.assign(new Error("a reserved queue cannot be reordered"), {
          code: "queue-reserved",
        });
      }
      const existing = new Set(rows.map((r) => r.queue_id));
      const submitted = new Set(ids);
      if (existing.size !== submitted.size || ids.length !== submitted.size || [...existing].some((id) => !submitted.has(id))) {
        throw Object.assign(new Error("ids must be an exact permutation of the session queue"), { code: "invalid-input" });
      }
      const upd = prep("UPDATE session_queue SET position = ? WHERE queue_id = ? AND session_id = ?");
      ids.forEach((id, i) => upd.run(i, id, sessionId));
    });
    return queueList(sessionId);
  }

  function queueRemove(sessionId: string, queueId: string): Promise<boolean> {
    const res = prep(
      `DELETE FROM session_queue
       WHERE session_id = ? AND queue_id = ? AND reservation_operation_id IS NULL`,
    )
      .run(sessionId, queueId);
    return Promise.resolve(Number(res.changes) > 0);
  }

  function queueWaiting(sessionId: string): Promise<boolean> {
    return Promise.resolve(Boolean(prep(
      "SELECT 1 FROM session_queue WHERE session_id = ? AND held_for_review = 0 LIMIT 1",
    ).get(sessionId)));
  }

  // Text only: nothing else could join a running turn or another notice.
  const waitingNotices = (sessionId: string): QueueRow[] => prep(
    `SELECT * FROM session_queue
     WHERE session_id = ? AND delivery = 'notice' AND reservation_operation_id IS NULL AND held_for_review = 0
       AND attachments IS NULL AND command IS NULL AND memory IS NULL
     ORDER BY position`,
  ).all(sessionId) as unknown as QueueRow[];
  const noticePerson = (row: QueueRow): string | undefined => parseQueueAuthor(row.author)?.userId;
  /** The notices that may share a turn acting for `personId`. */
  const noticesFor = (rows: readonly QueueRow[], personId: string | undefined): QueueRow[] =>
    rows.filter((row) => !noticePerson(row) || noticePerson(row) === personId);
  const dropQueuedNotice = (sessionId: string, queueId: string): void => {
    prep("DELETE FROM session_queue WHERE queue_id = ?").run(queueId);
    appendInTransaction(sessionId, "queue/removed", { queueId }, { ignorable: true });
  };

  async function takeNotices(sessionId: string, personId?: string): Promise<string | undefined> {
    return transaction(() => {
      const notices = fittingNotices(noticesFor(waitingNotices(sessionId), personId).map(rowToQueueItem));
      if (notices.length === 0) return undefined;
      const text = joiningNotices(notices);
      const queueIds = notices.map((notice) => notice.id);
      for (const queueId of queueIds) dropQueuedNotice(sessionId, queueId);
      appendInTransaction(sessionId, "delivery/steered", { text, hiddenUserMessage: true, queueIds }, { ignorable: true });
      return text;
    });
  }

  async function foldNotices(sessionId: string): Promise<void> {
    transaction(() => {
      const head = prep("SELECT queue_id FROM session_queue WHERE session_id = ? ORDER BY position LIMIT 1")
        .get(sessionId) as { queue_id: string } | undefined;
      const rows = waitingNotices(sessionId);
      if (!head || rows[0]?.queue_id !== head.queue_id) return;
      const named = rows.find(noticePerson);
      const together = noticesFor(rows, named && noticePerson(named));
      // Marked as an ordinary row: its words are final now.
      prep("UPDATE session_queue SET text = ?, author = ?, delivery = 'queue' WHERE queue_id = ?")
        .run(waitedNotices(together.map(rowToQueueItem)), named?.author ?? null, head.queue_id);
      for (const row of together.slice(1)) dropQueuedNotice(sessionId, row.queue_id);
    });
  }

  function queueShift(sessionId: string): Promise<QueueItemDto | undefined> {
    return Promise.resolve(transaction(() => {
      const row = prep("SELECT * FROM session_queue WHERE session_id = ? ORDER BY position LIMIT 1")
        .get(sessionId) as QueueRow | undefined;
      if (!row || row.reservation_operation_id !== null || row.held_for_review !== 0) return undefined;
      prep("DELETE FROM session_queue WHERE queue_id = ?").run(row.queue_id);
      return rowToQueueItem(row);
    }));
  }

  const queueReservationInDatabase = (operationId: string): QueueReservation | undefined => {
    const row = prep(
      "SELECT * FROM session_queue WHERE reservation_operation_id = ?",
    ).get(operationId) as unknown as QueueRow | undefined;
    const op = operationRow(operationId);
    if (!row || !op) return undefined;
    const operation = rowToOperation(op);
    return {
      queueItem: rowToQueueItem(row),
      operation,
      reservedAt: operation.createdAt,
    };
  };

  function queueReservation(operationId: string): Promise<QueueReservation | undefined> {
    return Promise.resolve(queueReservationInDatabase(operationId));
  }

  /** Put a never-claimed queue reservation back on the queue as an ordinary
   *  row, keeping its id and position. False when the operation reserved no
   *  queue row (a direct send), which has no queue place to return to. */
  function releaseEpochQueueReservation(operation: DurableOperation): boolean {
    const changed = prep(
      `UPDATE session_queue SET reservation_operation_id = NULL
       WHERE reservation_operation_id = ? AND session_id = ? AND held_for_review = 0`,
    ).run(operation.operationId, operation.sessionId);
    return Number(changed.changes) === 1;
  }

  function holdEpochTurnForReview(
    operation: DurableOperation,
    { synthesizeDraft = true }: { synthesizeDraft?: boolean } = {},
  ): QueueItemDto | undefined {
    const row = prep(
      "SELECT * FROM session_queue WHERE reservation_operation_id = ?",
    ).get(operation.operationId) as unknown as QueueRow | undefined;
    if (row) {
      const changed = prep(
        `UPDATE session_queue
         SET reservation_operation_id = NULL, held_for_review = 1
         WHERE queue_id = ? AND reservation_operation_id = ?`,
      ).run(row.queue_id, operation.operationId);
      if (Number(changed.changes) !== 1) {
        throw Object.assign(new Error("queue reservation changed during epoch replacement"), {
          code: "conflict",
        });
      }
      const held = prep("SELECT * FROM session_queue WHERE queue_id = ?")
        .get(row.queue_id) as unknown as QueueRow;
      return rowToQueueItem(held);
    }
    // A warm restart keeps the backend session (and its copy of the prompt),
    // so the timeline bubble + uncertainty caption is the surface — no
    // synthetic draft. An epoch discards that history, so it synthesizes one.
    if (!synthesizeDraft) return undefined;
    if (operation.ownerEventSeq === undefined) return undefined;
    const ownerRow = prep(
      "SELECT * FROM events WHERE session_id = ? AND seq = ?",
    ).get(operation.sessionId, operation.ownerEventSeq) as unknown as Row | undefined;
    if (!ownerRow) return undefined;
    const owner = rowToEvent(ownerRow);
    if (owner.type !== "user/message") return undefined;
    const data = owner.data as {
      text?: unknown;
      raw?: unknown;
      delivery?: unknown;
      attachments?: unknown;
      command?: unknown;
      hiddenUserMessage?: unknown;
      autoResume?: unknown;
      memory?: unknown;
      author?: unknown;
    };
    const text = typeof data.raw === "string"
      ? data.raw
      : typeof data.text === "string" ? data.text : "";
    if (!text) return undefined;
    const next = prep(
      "SELECT COALESCE(MIN(position), 0) - 1 AS position FROM session_queue WHERE session_id = ?",
    ).get(operation.sessionId) as { position: number };
    const queueId = randomUUID();
    prep(
      `INSERT INTO session_queue (
        queue_id, session_id, position, text, delivery, created_at,
        attachments, command, hidden_user_message, memory, reservation_operation_id, held_for_review, author
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, ?)`,
    ).run(
      queueId,
      operation.sessionId,
      Number(next.position),
      text,
      ["normal", "steer", "queue", "interrupt"].includes(String(data.delivery))
        ? String(data.delivery)
        : "queue",
      Date.now(),
      Array.isArray(data.attachments) && data.attachments.length > 0
        ? JSON.stringify(data.attachments)
        : null,
      data.command && typeof data.command === "object"
        && typeof (data.command as { id?: unknown }).id === "string"
        ? JSON.stringify(data.command)
        : null,
      data.hiddenUserMessage === true || data.autoResume === true ? 1 : 0,
      data.memory && typeof data.memory === "object" ? JSON.stringify(data.memory) : null,
      (() => {
        const author = normalizeSessionPerson(data.author);
        return author ? JSON.stringify(author) : null;
      })(),
    );
    const held = prep("SELECT * FROM session_queue WHERE queue_id = ?")
      .get(queueId) as unknown as QueueRow;
    return rowToQueueItem(held);
  }

  async function reserveQueueHead(input: QueueReservationInput): Promise<QueueReservationResult> {
    return transaction(() => {
      const row = prep(
        "SELECT * FROM session_queue WHERE session_id = ? ORDER BY position LIMIT 1",
      ).get(input.sessionId) as unknown as QueueRow | undefined;
      if (!row) return { kind: "empty" };
      if (row.held_for_review === 1) {
        return { kind: "held", queueItem: rowToQueueItem(row) };
      }
      if (row.reservation_operation_id !== null) {
        const reservation = queueReservationInDatabase(row.reservation_operation_id);
        if (!reservation) {
          throw Object.assign(new Error("queue reservation references a missing operation"), {
            code: "integrity-error",
          });
        }
        return { kind: "blocked", reservation };
      }
      const operation = insertPreparedOperation(
        input.sessionId,
        input.mutationKind ?? "turn-submit",
        input.replay ?? { kind: "never" },
      );
      const changed = prep(
        `UPDATE session_queue SET reservation_operation_id = ?
         WHERE queue_id = ? AND session_id = ?
           AND reservation_operation_id IS NULL AND held_for_review = 0`,
      ).run(operation.operationId, row.queue_id, input.sessionId);
      if (Number(changed.changes) !== 1) {
        throw Object.assign(new Error("queue head was reserved concurrently"), {
          code: "conflict",
        });
      }
      appendMutationState(operation, "mutation/prepared");
      return {
        kind: "reserved",
        reservation: {
          queueItem: rowToQueueItem(row),
          operation,
          reservedAt: operation.createdAt,
        },
      };
    });
  }

  async function confirmQueueReservation(
    operationId: string,
    receipt?: string,
  ): Promise<QueueItemDto> {
    return transaction(() => {
      const reservation = queueReservationInDatabase(operationId);
      if (!reservation) {
        throw Object.assign(new Error("queue reservation not found"), { code: "not-found" });
      }
      transitionOperation(operationId, {
        kind: "confirmed",
        ...(receipt ? { receipt } : {}),
      });
      appendInTransaction(
        reservation.queueItem.sessionId,
        "queue/dispatched",
        { queueId: reservation.queueItem.id },
        { ignorable: true },
      );
      prep(
        "DELETE FROM session_queue WHERE queue_id = ? AND reservation_operation_id = ?",
      ).run(reservation.queueItem.id, operationId);
      return reservation.queueItem;
    });
  }

  async function releaseQueueReservation(
    operationId: string,
    settlement:
      | { kind: "rejected"; code: string; message: string }
      | { kind: "not-applied"; code?: string; message: string },
  ): Promise<QueueItemDto> {
    return transaction(() => {
      const reservation = queueReservationInDatabase(operationId);
      if (!reservation) {
        throw Object.assign(new Error("queue reservation not found"), { code: "not-found" });
      }
      transitionOperation(operationId, settlement);
      const changed = prep(
        `UPDATE session_queue SET reservation_operation_id = NULL
         WHERE queue_id = ? AND reservation_operation_id = ?`,
      ).run(reservation.queueItem.id, operationId);
      if (Number(changed.changes) !== 1) {
        throw Object.assign(new Error("queue reservation changed concurrently"), {
          code: "conflict",
        });
      }
      return reservation.queueItem;
    });
  }

  // ------------------------------------------------------------- attention response CAS

  interface ResponseIntentRow {
    session_id: string;
    kind: "permission" | "question" | "secret";
    request_id: string;
    operation_id: string;
    payload: string;
    created_at: number;
  }

  const rowToResponseIntent = (row: ResponseIntentRow): DurableResponseIntent => ({
    kind: row.kind,
    sessionId: row.session_id,
    requestId: row.request_id,
    operationId: row.operation_id,
    payload: JSON.parse(row.payload) as JsonObject,
    createdAt: Number(row.created_at),
  });

  const responseIntentRow = (
    sessionId: string,
    kind: ResponseIntentInput["kind"],
    requestId: string,
  ): ResponseIntentRow | undefined => prep(
    `SELECT * FROM response_intents
     WHERE session_id = ? AND kind = ? AND request_id = ?`,
  ).get(sessionId, kind, requestId) as unknown as ResponseIntentRow | undefined;

  function responseIntent(
    sessionId: string,
    kind: ResponseIntentInput["kind"],
    requestId: string,
  ): Promise<DurableResponseIntent | undefined> {
    const row = responseIntentRow(sessionId, kind, requestId);
    return Promise.resolve(row ? rowToResponseIntent(row) : undefined);
  }

  async function chooseResponseIntent(
    input: ResponseIntentInput,
    replay: ReplayPolicy = { kind: "never" },
  ): Promise<ResponseIntentChoice> {
    return transaction(() => {
      const existing = responseIntentRow(input.sessionId, input.kind, input.requestId);
      if (existing) {
        const operation = operationRow(existing.operation_id);
        if (!operation) {
          throw Object.assign(new Error("response intent references a missing operation"), {
            code: "integrity-error",
          });
        }
        return {
          kind: "existing",
          intent: rowToResponseIntent(existing),
          operation: rowToOperation(operation),
        };
      }
      if (input.kind !== "secret") {
        const attentionKind = input.kind === "permission" ? "permission" : "question";
        const open = prep(
          `SELECT 1 AS one FROM attention_open
           WHERE session_id = ? AND kind = ? AND request_id = ?`,
        ).get(input.sessionId, attentionKind, input.requestId);
        if (!open) {
          throw Object.assign(new Error("request is not actionable"), { code: "not-found" });
        }
      }
      const mutationKind: RuntimeMutationKind = input.kind === "permission"
        ? "permission-reply"
        : input.kind === "secret"
          ? "secret-reply"
          : input.reject
            ? "question-reject"
            : "question-reply";
      const operation = insertPreparedOperation(input.sessionId, mutationKind, replay);
      const payload: JsonObject = input.kind === "permission"
        ? {
            reply: input.reply,
            ...(input.scope ? { scope: input.scope } : {}),
            ...(input.auto ? { auto: true } : {}),
          }
        : input.kind === "question"
          ? {
              answers: input.answers,
              ...(input.reject ? { reject: true } : {}),
            }
          : {
              action: input.action,
              ...(input.handle ? { handle: input.handle } : {}),
            };
      const createdAt = Date.now();
      prep(
        `INSERT INTO response_intents (
           session_id, kind, request_id, operation_id, payload, created_at
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(
        input.sessionId,
        input.kind,
        input.requestId,
        operation.operationId,
        JSON.stringify(payload),
        createdAt,
      );
      const type = input.kind === "permission"
        ? "permission/response-intended"
        : input.kind === "question"
          ? "question/response-intended"
          : "secret/response-intended";
      const intended = appendInTransaction(input.sessionId, type, {
        requestId: input.requestId,
        ...payload,
      }, { ignorable: true });
      prep("UPDATE runtime_operations SET owner_event_seq = ? WHERE operation_id = ?")
        .run(intended.seq, operation.operationId);
      const updated = rowToOperation(operationRow(operation.operationId)!);
      appendMutationState(updated, "mutation/prepared");
      return {
        kind: "chosen",
        intent: {
          kind: input.kind,
          sessionId: input.sessionId,
          requestId: input.requestId,
          operationId: operation.operationId,
          payload,
          createdAt,
        },
        operation: updated,
      };
    });
  }

  async function settleResponseIntent(
    operationId: string,
    settlement: ResponseIntentSettlement,
  ): Promise<DurableOperation> {
    return transaction(() => {
      const row = prep(
        "SELECT * FROM response_intents WHERE operation_id = ?",
      ).get(operationId) as unknown as ResponseIntentRow | undefined;
      if (!row) {
        throw Object.assign(new Error("response intent not found"), { code: "not-found" });
      }
      let result: DurableOperation;
      if (settlement.kind === "confirmed") {
        const expectedType = row.kind === "permission"
          ? "permission/resolved"
          : row.kind === "question"
            ? "question/answered"
            : "secret/resolved";
        if (settlement.completionEvent.type !== expectedType) {
          throw Object.assign(
            new Error(`confirmed ${row.kind} response requires ${expectedType}`),
            { code: "invalid-input" },
          );
        }
        result = transitionOperation(operationId, {
          kind: "confirmed",
          ...(settlement.receipt ? { receipt: settlement.receipt } : {}),
        }).operation;
        appendInputInTransaction(row.session_id, settlement.completionEvent);
      } else if (settlement.kind === "unknown") {
        result = transitionOperation(operationId, settlement).operation;
      } else {
        result = transitionOperation(operationId, settlement).operation;
        appendInTransaction(
          row.session_id,
          `${row.kind}/response-failed`,
          {
            requestId: row.request_id,
            operationId,
            ...(settlement.code ? { code: settlement.code } : {}),
            message: settlement.message,
          },
          { ignorable: true },
        );
        prep("DELETE FROM response_intents WHERE operation_id = ?").run(operationId);
      }
      return result;
    });
  }

  // ------------------------------------------------------------- semantic observation ingestion

  interface CheckpointRow {
    authority_id: string;
    directory: string;
    workspace: string;
    backend_session_id: string;
    artifact_kind: string;
    entity_id: string;
    revision: string;
    state_rank: number | null;
    value: string;
    updated_at: number;
  }

  const entityKeyArgs = (key: ObservationEntityKey): [
    string,
    string,
    string,
    string,
    string,
    string,
  ] => [
    key.authorityId,
    key.location.directory,
    key.location.workspace ?? "",
    key.backendSessionId,
    key.artifactKind,
    key.entityId,
  ];

  const checkpointRow = (key: ObservationEntityKey): CheckpointRow | undefined =>
    prep(
      `SELECT * FROM observation_checkpoints
       WHERE authority_id = ? AND directory = ? AND workspace = ?
         AND backend_session_id = ? AND artifact_kind = ? AND entity_id = ?`,
    ).get(...entityKeyArgs(key)) as unknown as CheckpointRow | undefined;

  const rowToCheckpoint = (row: CheckpointRow): ObservationCheckpoint => ({
    key: {
      authorityId: row.authority_id,
      location: {
        directory: row.directory,
        ...(row.workspace ? { workspace: row.workspace } : {}),
      },
      backendSessionId: row.backend_session_id,
      artifactKind: row.artifact_kind as ObservationEntityKey["artifactKind"],
      entityId: row.entity_id,
    },
    revision: row.revision,
    ...(row.state_rank !== null ? { stateRank: Number(row.state_rank) } : {}),
    value: JSON.parse(row.value) as JsonObject,
    updatedAt: Number(row.updated_at),
  });

  function observationCheckpoint(
    key: ObservationEntityKey,
  ): Promise<ObservationCheckpoint | undefined> {
    const row = checkpointRow(key);
    return Promise.resolve(row ? rowToCheckpoint(row) : undefined);
  }

  function observationCheckpoints(
    key: Omit<ObservationEntityKey, "artifactKind" | "entityId">,
  ): Promise<ObservationCheckpoint[]> {
    const rows = prep(
      `SELECT * FROM observation_checkpoints
       WHERE authority_id = ? AND directory = ? AND workspace = ? AND backend_session_id = ?`,
    ).all(
      key.authorityId,
      key.location.directory,
      key.location.workspace ?? "",
      key.backendSessionId,
    ) as unknown as CheckpointRow[];
    return Promise.resolve(rows.map(rowToCheckpoint));
  }

  const cursorKeyArgs = (key: ObservationCursorKey): [
    string,
    string,
    string,
    string,
    string,
  ] => [
    key.authorityId,
    key.location.directory,
    key.location.workspace ?? "",
    key.backendSessionId,
    key.channel,
  ];

  function observationCursor(key: ObservationCursorKey): Promise<string | undefined> {
    const row = prep(
      `SELECT cursor_after FROM observation_cursors
       WHERE authority_id = ? AND directory = ? AND workspace = ?
         AND backend_session_id = ? AND channel = ?`,
    ).get(...cursorKeyArgs(key)) as { cursor_after: string } | undefined;
    return Promise.resolve(row?.cursor_after);
  }

  function upsertObservationCursor(key: ObservationCursorKey, after: string): void {
    prep(
      `INSERT INTO observation_cursors (
         authority_id, directory, workspace, backend_session_id,
         channel, cursor_after, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(authority_id, directory, workspace, backend_session_id, channel)
       DO UPDATE SET cursor_after = excluded.cursor_after, updated_at = excluded.updated_at`,
    ).run(...cursorKeyArgs(key), after, Date.now());
  }

  const eventsAtSeqs = (sessionId: string, seqs: readonly number[]): SessionEvent[] => {
    if (seqs.length === 0) return [];
    const placeholders = seqs.map(() => "?").join(",");
    const rows = prepShaped(
      `SELECT * FROM events
       WHERE session_id = ? AND seq IN (${placeholders}) ORDER BY seq`,
    ).all(sessionId, ...seqs) as unknown as Row[];
    return rows.map(rowToEvent);
  };

  const validateObservationInput = (input: ObservationIngestionInput): void => {
    if (!Number.isSafeInteger(input.reconciliationOrdinal) || input.reconciliationOrdinal <= 0) {
      throw Object.assign(
        new Error("reconciliation ordinal must be a positive safe integer"),
        { code: "invalid-input" },
      );
    }
    if (!Number.isSafeInteger(input.identity.generation) || input.identity.generation < 0) {
      throw Object.assign(new Error("endpoint generation must be a non-negative safe integer"), {
        code: "invalid-input",
      });
    }
  };

  const assertObservationFence = (input: ObservationIngestionInput): void => {
    const tombstone = prep(
      `SELECT 1 AS one FROM deletion_tombstones
       WHERE authority_id = ? AND directory = ? AND workspace = ?
         AND backend_session_id = ? AND retired_at IS NULL`,
    ).get(
      input.identity.authorityId,
      input.identity.location.directory,
      input.identity.location.workspace ?? "",
      input.identity.backendSessionId,
    );
    if (tombstone) {
      throw Object.assign(new Error("backend binding is deletion-tombstoned"), {
        code: "tombstoned",
      });
    }
    const projectionRow = prep("SELECT data FROM projections WHERE session_id = ?")
      .get(input.sessionId) as { data: string } | undefined;
    const projection = projectionRow
      ? JSON.parse(projectionRow.data) as SessionProjection
      : undefined;
    const binding = projection?.runtimeBinding;
    if (
      !binding
      || projection.backendSessionId !== binding.backendSessionId
      || binding.authorityId !== input.identity.authorityId
      || binding.generation !== input.identity.generation
      || binding.location.directory !== input.identity.location.directory
      || (binding.location.workspace ?? "") !== (input.identity.location.workspace ?? "")
      || binding.backendSessionId !== input.identity.backendSessionId
    ) {
      throw Object.assign(
        new Error("observation does not match the durable current runtime binding"),
        { code: "stale-evidence" },
      );
    }
    const active = reconciliationRow(input.sessionId);
    if (!active || Number(active.ordinal) !== input.reconciliationOrdinal) {
      throw Object.assign(
        new Error("observation belongs to a superseded reconciliation request"),
        { code: "stale-evidence" },
      );
    }
  };

  /** Checks each binding a snapshot names once. The fence reads only the chat
   *  row, its open reconciliation request and deletion marks; ingesting writes
   *  none of them, so the answer holds until the transaction ends. */
  const snapshotFence = () => {
    const passed = new Set<string>();
    return (input: ObservationIngestionInput): void => {
      const { authorityId, generation, location, backendSessionId } = input.identity;
      const fence = JSON.stringify([
        input.sessionId, input.reconciliationOrdinal, authorityId, generation,
        location.directory, location.workspace ?? "", backendSessionId,
      ]);
      if (passed.has(fence)) return;
      assertObservationFence(input);
      passed.add(fence);
    };
  };

  const ingestObservationInTransaction = (
    input: ObservationIngestionInput,
    snapshot?: { assertFence: (input: ObservationIngestionInput) => void },
  ): ObservationIngestionResult => {
    const key: ObservationEntityKey = {
      authorityId: input.identity.authorityId,
      location: input.identity.location,
      backendSessionId: input.identity.backendSessionId,
      artifactKind: input.identity.artifactKind,
      entityId: input.identity.entityId,
    };
      (snapshot?.assertFence ?? assertObservationFence)(input);

      const identityArgs = [
        ...entityKeyArgs(key),
        input.identity.revision,
      ] as const;
      const existing = prep(
        `SELECT session_id, canonical_seqs FROM observations
         WHERE authority_id = ? AND directory = ? AND workspace = ?
           AND backend_session_id = ? AND artifact_kind = ? AND entity_id = ?
           AND revision = ?`,
      ).get(...identityArgs) as { session_id: string; canonical_seqs: string } | undefined;
      if (existing) {
        if (input.cursor) upsertObservationCursor(input.cursor.key, input.cursor.after);
        if (snapshot) return { kind: "duplicate", events: [] };
        const seqs = JSON.parse(existing.canonical_seqs) as number[];
        const checkpoint = checkpointRow(key);
        return {
          kind: "duplicate",
          events: eventsAtSeqs(existing.session_id, seqs),
          ...(checkpoint ? { checkpoint: rowToCheckpoint(checkpoint) } : {}),
        };
      }

      const priorCheckpoint = checkpointRow(key);
      if (
        input.checkpoint?.stateRank !== undefined
        && priorCheckpoint?.state_rank !== null
        && priorCheckpoint !== undefined
      ) {
        const claimExisting = (): ObservationIngestionResult => {
          const latest = prep(
            `SELECT session_id, canonical_seqs FROM observations
             WHERE authority_id = ? AND directory = ? AND workspace = ?
               AND backend_session_id = ? AND artifact_kind = ? AND entity_id = ?
             ORDER BY observed_at DESC LIMIT 1`,
          ).get(...entityKeyArgs(key)) as {
            session_id: string;
            canonical_seqs: string;
          } | undefined;
          const seqs = latest ? JSON.parse(latest.canonical_seqs) as number[] : [];
          prep(
            `INSERT INTO observations (
               authority_id, directory, workspace, backend_session_id,
               artifact_kind, entity_id, revision, session_id,
               observed_generation, reconciliation_ordinal, canonical_seqs, observed_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            ...identityArgs,
            input.sessionId,
            input.identity.generation,
            input.reconciliationOrdinal,
            JSON.stringify(seqs),
            Date.now(),
          );
          if (input.cursor) upsertObservationCursor(input.cursor.key, input.cursor.after);
          if (snapshot) return { kind: "duplicate", events: [] };
          return {
            kind: "duplicate",
            events: latest ? eventsAtSeqs(latest.session_id, seqs) : [],
            checkpoint: rowToCheckpoint(priorCheckpoint),
          };
        };
        if (input.checkpoint.stateRank < Number(priorCheckpoint.state_rank)) {
          // Older pending/running after a completed source is not new evidence.
          // Channel/ordinal must not force a history append or a thrown fence:
          // live SSE can replay an earlier native state after pull already
          // canonicalized the terminal one.
          return claimExisting();
        }
        if (input.checkpoint.stateRank === Number(priorCheckpoint.state_rank)) {
          const same = JSON.stringify(input.checkpoint.value) === priorCheckpoint.value;
          if (!same) {
            throw Object.assign(
              new Error("observation payload changed at an already-emitted state rank"),
              { code: "observation-uncertain" },
            );
          }
          return claimExisting();
        }
      }

      prep(
        `INSERT INTO observations (
           authority_id, directory, workspace, backend_session_id,
           artifact_kind, entity_id, revision, session_id,
           observed_generation, reconciliation_ordinal, canonical_seqs, observed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?)`,
      ).run(
        ...identityArgs,
        input.sessionId,
        input.identity.generation,
        input.reconciliationOrdinal,
        Date.now(),
      );
      const appended = input.events.map((event) =>
        appendInputInTransaction(input.sessionId, event));
      if (input.checkpoint) {
        prep(
          `INSERT INTO observation_checkpoints (
             authority_id, directory, workspace, backend_session_id,
             artifact_kind, entity_id, revision, state_rank, value, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(
             authority_id, directory, workspace, backend_session_id, artifact_kind, entity_id
           ) DO UPDATE SET
             revision = excluded.revision,
             state_rank = excluded.state_rank,
             value = excluded.value,
             updated_at = excluded.updated_at`,
        ).run(
          ...entityKeyArgs(key),
          input.identity.revision,
          input.checkpoint.stateRank ?? null,
          JSON.stringify(input.checkpoint.value),
          Date.now(),
        );
      }
      if (input.cursor) upsertObservationCursor(input.cursor.key, input.cursor.after);
      prep(
        `UPDATE observations SET canonical_seqs = ?
         WHERE authority_id = ? AND directory = ? AND workspace = ?
           AND backend_session_id = ? AND artifact_kind = ? AND entity_id = ?
           AND revision = ?`,
      ).run(JSON.stringify(appended.map((event) => event.seq)), ...identityArgs);
      const checkpoint = checkpointRow(key);
      return {
        kind: "applied",
        events: appended,
        ...(checkpoint ? { checkpoint: rowToCheckpoint(checkpoint) } : {}),
      };
  };

  async function ingestObservation(
    input: ObservationIngestionInput,
  ): Promise<ObservationIngestionResult> {
    validateObservationInput(input);
    return transaction(() => ingestObservationInTransaction(input));
  }

  async function ingestSnapshot(
    input: SnapshotIngestionInput,
  ): Promise<SnapshotIngestionResult> {
    if (input.observations.some((observation) => observation.sessionId !== input.sessionId)) {
      throw Object.assign(new Error("snapshot observations must belong to one session"), {
        code: "invalid-input",
      });
    }
    for (const observation of input.observations) validateObservationInput(observation);
    return transaction(() => {
      const snapshot = { assertFence: snapshotFence() };
      return { observations: input.observations.map((observation) => ingestObservationInTransaction(observation, snapshot)) };
    });
  }

  // ------------------------------------------------------------- reconciliation barrier

  interface ReconciliationRow {
    session_id: string;
    ordinal: number;
    state: string;
    reason: string | null;
    updated_at: number;
  }

  const rowToReconciliation = (row: ReconciliationRow): DurableReconciliation => ({
    sessionId: row.session_id,
    ordinal: Number(row.ordinal),
    state: row.state as DurableReconciliation["state"],
    ...(row.reason !== null ? { reason: row.reason } : {}),
    updatedAt: Number(row.updated_at),
  });

  const reconciliationRow = (sessionId: string): ReconciliationRow | undefined =>
    prep("SELECT * FROM session_reconciliations WHERE session_id = ?")
      .get(sessionId) as unknown as ReconciliationRow | undefined;

  function reconciliation(sessionId: string): Promise<DurableReconciliation | undefined> {
    const row = reconciliationRow(sessionId);
    return Promise.resolve(row ? rowToReconciliation(row) : undefined);
  }

  async function startReconciliation(sessionId: string): Promise<DurableReconciliation> {
    return transaction(() => {
      const prior = reconciliationRow(sessionId);
      const ordinal = prior ? Number(prior.ordinal) + 1 : 1;
      const now = Date.now();
      prep(
        `INSERT INTO session_reconciliations (session_id, ordinal, state, reason, updated_at)
         VALUES (?, ?, 'reconciling', NULL, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           ordinal = excluded.ordinal,
           state = excluded.state,
           reason = NULL,
           updated_at = excluded.updated_at`,
      ).run(sessionId, ordinal, now);
      appendInTransaction(
        sessionId,
        "reconciliation/started",
        { ordinal },
        { ignorable: true },
      );
      return rowToReconciliation(reconciliationRow(sessionId)!);
    });
  }

  async function settleReconciliation(
    sessionId: string,
    ordinal: number,
    state: "ready" | "blocked" | "unknown",
    reason?: string,
  ): Promise<
    | { kind: "accepted"; reconciliation: DurableReconciliation }
    | { kind: "superseded"; reconciliation: DurableReconciliation }
  > {
    return transaction(() => {
      const current = reconciliationRow(sessionId);
      if (!current) {
        throw Object.assign(new Error("reconciliation not started"), { code: "not-found" });
      }
      if (Number(current.ordinal) !== ordinal) {
        return {
          kind: "superseded",
          reconciliation: rowToReconciliation(current),
        };
      }
      prep(
        `UPDATE session_reconciliations
         SET state = ?, reason = ?, updated_at = ?
         WHERE session_id = ? AND ordinal = ?`,
      ).run(state, reason ?? null, Date.now(), sessionId, ordinal);
      appendInTransaction(
        sessionId,
        state === "ready" ? "reconciliation/completed" : "reconciliation/blocked",
        {
          ordinal,
          state,
          ...(reason ? { reason } : {}),
        },
        { ignorable: true },
      );
      return {
        kind: "accepted",
        reconciliation: rowToReconciliation(reconciliationRow(sessionId)!),
      };
    });
  }

  // ------------------------------------------------------------- deletion tombstones

  interface TombstoneRow {
    canonical_session_id: string;
    authority_id: string;
    endpoint_generation: number;
    directory: string;
    workspace: string;
    backend_session_id: string;
    operation_id: string;
    created_at: number;
    retired_at: number | null;
    retirement_kind: "confirmed" | "purged" | null;
    retirement_policy: string | null;
  }

  const rowToTombstone = (row: TombstoneRow): DeletionTombstone => ({
    binding: {
      canonicalSessionId: row.canonical_session_id,
      authorityId: row.authority_id,
      generation: Number(row.endpoint_generation),
      location: {
        directory: row.directory,
        ...(row.workspace ? { workspace: row.workspace } : {}),
      },
      backendSessionId: row.backend_session_id,
    },
    operationId: row.operation_id,
    createdAt: Number(row.created_at),
    ...(row.retired_at !== null ? { retiredAt: Number(row.retired_at) } : {}),
    ...(row.retirement_kind === "confirmed"
      ? { retirement: { kind: "confirmed" as const } }
      : row.retirement_kind === "purged"
        ? {
            retirement: {
              kind: "purged" as const,
              policy: row.retirement_policy ?? "",
            },
          }
        : {}),
  });

  const tombstoneRow = (canonicalSessionId: string): TombstoneRow | undefined =>
    prep("SELECT * FROM deletion_tombstones WHERE canonical_session_id = ?")
      .get(canonicalSessionId) as unknown as TombstoneRow | undefined;

  function deletionTombstone(
    canonicalSessionId: string,
  ): Promise<DeletionTombstone | undefined> {
    const row = tombstoneRow(canonicalSessionId);
    return Promise.resolve(row ? rowToTombstone(row) : undefined);
  }

  const sessionDeleted = (sessionId: string): Promise<boolean> => Promise.resolve(tombstoneRow(sessionId) !== undefined);

  function hasDeletionTombstone(binding: DeletionTombstoneBinding): Promise<boolean> {
    const row = prep(
      `SELECT 1 AS one FROM deletion_tombstones
       WHERE authority_id = ? AND directory = ? AND workspace = ?
         AND backend_session_id = ? AND retired_at IS NULL
       LIMIT 1`,
    ).get(
      binding.authorityId,
      binding.location.directory,
      binding.location.workspace ?? "",
      binding.backendSessionId,
    );
    return Promise.resolve(row !== undefined);
  }

  async function prepareSessionDeletion(
    input: PrepareDeletionTombstoneInput,
  ): Promise<PreparedDeletionTombstoneResult> {
    return transaction(() => {
      if (tombstoneRow(input.binding.canonicalSessionId)) {
        throw Object.assign(new Error("deletion tombstone already exists"), {
          code: "conflict",
        });
      }
      const operation = insertPreparedOperation(
        input.binding.canonicalSessionId,
        "session-delete",
        input.replay ?? { kind: "never" },
      );
      const createdAt = Date.now();
      prep(
        `INSERT INTO deletion_tombstones (
           canonical_session_id, authority_id, endpoint_generation,
           directory, workspace, backend_session_id, operation_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        input.binding.canonicalSessionId,
        input.binding.authorityId,
        input.binding.generation,
        input.binding.location.directory,
        input.binding.location.workspace ?? "",
        input.binding.backendSessionId,
        operation.operationId,
        createdAt,
      );

      deleteSessionRows(input.binding.canonicalSessionId);
      prep(
        `DELETE FROM observation_checkpoints
         WHERE authority_id = ? AND directory = ? AND workspace = ?
           AND backend_session_id = ?`,
      ).run(
        input.binding.authorityId,
        input.binding.location.directory,
        input.binding.location.workspace ?? "",
        input.binding.backendSessionId,
      );
      prep(
        `DELETE FROM observation_cursors
         WHERE authority_id = ? AND directory = ? AND workspace = ?
           AND backend_session_id = ?`,
      ).run(
        input.binding.authorityId,
        input.binding.location.directory,
        input.binding.location.workspace ?? "",
        input.binding.backendSessionId,
      );
      const tombstone = rowToTombstone(tombstoneRow(input.binding.canonicalSessionId)!);
      return { tombstone, operation };
    });
  }

  async function retireDeletionTombstone(
    canonicalSessionId: string,
    retirement: { kind: "confirmed" } | { kind: "purged"; policy: string },
  ): Promise<DeletionTombstone> {
    return transaction(() => {
      const row = tombstoneRow(canonicalSessionId);
      if (!row) throw Object.assign(new Error("deletion tombstone not found"), { code: "not-found" });
      if (row.retired_at !== null) return rowToTombstone(row);
      if (retirement.kind === "confirmed") {
        const operation = operationRow(row.operation_id);
        if (!operation || operation.state !== "confirmed") {
          throw Object.assign(
            new Error("upstream deletion is not durably confirmed"),
            { code: "invalid-transition" },
          );
        }
      } else if (retirement.policy.trim() === "") {
        throw Object.assign(new Error("explicit purge policy is required"), {
          code: "invalid-input",
        });
      }
      prep(
        `UPDATE deletion_tombstones
         SET retired_at = ?, retirement_kind = ?, retirement_policy = ?
         WHERE canonical_session_id = ? AND retired_at IS NULL`,
      ).run(
        Date.now(),
        retirement.kind,
        retirement.kind === "purged" ? retirement.policy : null,
        canonicalSessionId,
      );
      return rowToTombstone(tombstoneRow(canonicalSessionId)!);
    });
  }

  /** Delete every row keyed by Polyth `session_id` except `runtime_operations`.
   *  The session-delete tombstone's own operation lives there and must survive
   *  the purge. `observation_checkpoints` / `observation_cursors` are keyed by
   *  backend session identity, not `session_id`. `deletion_tombstones`, folders,
   *  labels, and agent_profiles are not session-owned rows. */
  function deleteSessionRows(sessionId: string): void {
    saidMarks.forget(sessionId);
    saidLines.forget(sessionId);
    // Watches are graph edges rather than rows keyed by session_id; remove both
    // directions in the same canonical deletion transaction.
    prep("DELETE FROM session_watches WHERE source_session_id = ? OR target_session_id = ?")
      .run(sessionId, sessionId);
    // The full-text mirror goes first and by key: `events_fts` cannot index
    // session_id, so `DELETE FROM events_fts WHERE session_id = ?` scans every
    // mirrored message in the store. The events delete trigger then finds
    // nothing left to remove.
    prep("DELETE FROM events_fts WHERE rowid IN (SELECT fts_rowid FROM events_fts_keys WHERE session_id = ?)")
      .run(sessionId);
    prep("DELETE FROM events_fts_keys WHERE session_id = ?").run(sessionId);
    for (const table of [
      "events", "projections", "session_queue", "attention_open",
      "response_intents", "session_read", "session_person_state", "observations", "session_reconciliations",
    ]) {
      prep(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId);
    }
  }

  /** Hard delete: events + projection + queued messages, one transaction. */
  function deleteSession(sessionId: string): Promise<void> {
    transaction(() => deleteSessionRows(sessionId));
    return Promise.resolve();
  }

  function deleteProjection(sessionId: string): Promise<void> {
    prep("DELETE FROM projections WHERE session_id = ?").run(sessionId);
    return Promise.resolve();
  }

  // ------------------------------------------------------------- folders + labels

  interface FolderRow { id: string; project_id: string; parent_id: string | null; name: string; note: string | null; position: number; revision: number }
  const rowToFolder = (r: FolderRow): SessionFolderDto => ({
    id: r.id,
    projectId: r.project_id,
    ...(r.parent_id !== null ? { parentId: r.parent_id } : {}),
    name: r.name,
    ...(r.note !== null && r.note !== "" ? { note: r.note } : {}),
    position: Number(r.position),
    revision: Number(r.revision),
  });

  const folderRow = (id: string): FolderRow | undefined =>
    prep("SELECT * FROM folders WHERE id = ?").get(id) as FolderRow | undefined;

  const folderNameKey = (name: string): string => name.normalize("NFKC").trim().toLowerCase();
  const assertUniqueFolderName = (
    projectId: string,
    parentId: string | null,
    name: string,
    exceptIds: readonly string[] = [],
  ): void => {
    const siblings = sqlitePrepare("SELECT * FROM folders WHERE project_id = ?").all(projectId) as unknown as FolderRow[];
    const duplicate = siblings.some((row) =>
      !exceptIds.includes(row.id)
      && row.parent_id === parentId
      && folderNameKey(row.name) === folderNameKey(name));
    if (duplicate) {
      throw Object.assign(new Error(`A folder named "${name}" already exists here.`), { code: "conflict" });
    }
  };

  /** True when `candidateAncestor` is `id` itself or any ancestor of `id`. */
  const folderHasAncestor = (id: string, candidateAncestor: string): boolean => {
    let cur: string | null = id;
    for (let hops = 0; cur !== null && hops < 1000; hops++) {
      if (cur === candidateAncestor) return true;
      const row = folderRow(cur);
      cur = row?.parent_id ?? null;
    }
    return false;
  };

  function folderProject(id: string): string | undefined {
    const row = prep("SELECT project_id AS projectId FROM folders WHERE id = ?")
      .get(id) as { projectId: string } | undefined;
    return row?.projectId;
  }

  async function folderList(projectId: string): Promise<SessionFolderDto[]> {
    const rows = sqlitePrepare("SELECT * FROM folders WHERE project_id = ? ORDER BY position, name")
      .all(projectId) as unknown as FolderRow[];
    return rows.map(rowToFolder);
  }

  async function folderCreate(projectId: string, name: string, parentId?: string): Promise<SessionFolderDto> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 120) throw Object.assign(new Error("folder name required (≤120 chars)"), { code: "invalid-input" });
    if (parentId !== undefined) {
      const parent = folderRow(parentId);
      if (!parent) throw Object.assign(new Error("parent folder not found"), { code: "not-found" });
      if (parent.project_id !== projectId) throw Object.assign(new Error("parent folder belongs to another project"), { code: "invalid-input" });
    }
    assertUniqueFolderName(projectId, parentId ?? null, trimmed);
    const id = randomUUID();
    const pos = sqlitePrepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM folders WHERE project_id = ?").get(projectId) as { next: number };
    sqlitePrepare("INSERT INTO folders (id, project_id, parent_id, name, position, revision) VALUES (?, ?, ?, ?, ?, 1)")
      .run(id, projectId, parentId ?? null, trimmed, Number(pos.next));
    return rowToFolder(folderRow(id)!);
  }

  async function folderUpdate(
    id: string,
    patch: { name?: string; parentId?: string | null; position?: number; note?: string | null },
    expectedRevision: number,
  ): Promise<SessionFolderDto> {
    return transaction(() => {
      const row = folderRow(id);
      if (!row) throw Object.assign(new Error("folder not found"), { code: "not-found" });
      if (Number(row.revision) !== expectedRevision) {
        throw Object.assign(new Error("stale folder revision"), { code: "conflict" });
      }
      let name = row.name;
      if (patch.name !== undefined) {
        name = patch.name.trim();
        if (!name || name.length > 120) throw Object.assign(new Error("folder name required (≤120 chars)"), { code: "invalid-input" });
      }
      let parentId = row.parent_id;
      if (patch.parentId !== undefined) {
        if (patch.parentId === null) {
          parentId = null;
        } else {
          const parent = folderRow(patch.parentId);
          if (!parent) throw Object.assign(new Error("parent folder not found"), { code: "not-found" });
          if (parent.project_id !== row.project_id) {
            throw Object.assign(new Error("cross-project folder moves are not allowed"), { code: "invalid-input" });
          }
          // Cycle guard: the new parent must not be the folder or its descendant.
          if (folderHasAncestor(patch.parentId, id)) {
            throw Object.assign(new Error("folder move would create a cycle"), { code: "invalid-input" });
          }
          parentId = patch.parentId;
        }
      }
      assertUniqueFolderName(row.project_id, parentId, name, [id]);
      let note = row.note;
      if (patch.note !== undefined) {
        note = patch.note === null ? null : patch.note.trim();
        if (note !== null && note.length > SESSION_FOLDER_NOTE_MAX) {
          throw Object.assign(new Error(`folder note must be ≤${SESSION_FOLDER_NOTE_MAX} characters`), { code: "invalid-input" });
        }
        if (note === "") note = null;
      }
      const position = patch.position !== undefined ? patch.position : Number(row.position);
      sqlitePrepare("UPDATE folders SET name = ?, parent_id = ?, position = ?, note = ?, revision = revision + 1 WHERE id = ?")
        .run(name, parentId, position, note, id);
      return rowToFolder(folderRow(id)!);
    });
  }

  async function folderRemove(id: string): Promise<boolean> {
    return transaction(() => {
      const row = folderRow(id);
      if (!row) return false;
      const children = sqlitePrepare("SELECT * FROM folders WHERE parent_id = ?").all(id) as unknown as FolderRow[];
      for (const child of children) {
        assertUniqueFolderName(row.project_id, row.parent_id, child.name, [id, child.id]);
      }
      sqlitePrepare("UPDATE folders SET parent_id = ?, revision = revision + 1 WHERE parent_id = ?").run(row.parent_id, id);
      sqlitePrepare("DELETE FROM folders WHERE id = ?").run(id);
      return true;
    });
  }

  interface LabelRow { id: string; name: string; color: string; position: number; revision: number; space_id: string | null }
  const rowToLabel = (r: LabelRow): WorkspaceLabel => ({
    id: r.id, name: r.name, color: r.color, position: Number(r.position), revision: Number(r.revision),
  });

  async function labelList(spaceId?: string): Promise<WorkspaceLabel[]> {
    const rows = (spaceId === undefined
      ? sqlitePrepare("SELECT * FROM labels ORDER BY position, name").all()
      : sqlitePrepare("SELECT * FROM labels WHERE space_id = ? ORDER BY position, name").all(spaceId)
    ) as unknown as LabelRow[];
    return rows.map(rowToLabel);
  }

  async function labelCreate(name: string, color: string, spaceId?: string): Promise<WorkspaceLabel> {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 60) throw Object.assign(new Error("label name required (≤60 chars)"), { code: "invalid-input" });
    if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) throw Object.assign(new Error("label color must be a hex value"), { code: "invalid-input" });
    const id = randomUUID();
    const pos = sqlitePrepare("SELECT COALESCE(MAX(position), -1) + 1 AS next FROM labels").get() as { next: number };
    sqlitePrepare("INSERT INTO labels (id, name, color, position, revision, space_id) VALUES (?, ?, ?, ?, 1, ?)")
      .run(id, trimmed, color, Number(pos.next), spaceId ?? null);
    const row = sqlitePrepare("SELECT * FROM labels WHERE id = ?").get(id) as unknown as LabelRow;
    return rowToLabel(row);
  }

  async function labelUpdate(
    id: string,
    patch: { name?: string; color?: string; position?: number },
    expectedRevision: number,
    spaceId?: string,
  ): Promise<WorkspaceLabel> {
    return transaction(() => {
      const row = sqlitePrepare("SELECT * FROM labels WHERE id = ?").get(id) as LabelRow | undefined;
      // A label owned by another Space is reported as missing, never as
      // forbidden — the id must not become an existence oracle.
      if (!row || (spaceId !== undefined && row.space_id !== spaceId)) {
        throw Object.assign(new Error("label not found"), { code: "not-found" });
      }
      if (Number(row.revision) !== expectedRevision) throw Object.assign(new Error("stale label revision"), { code: "conflict" });
      const name = patch.name !== undefined ? patch.name.trim() : row.name;
      if (!name || name.length > 60) throw Object.assign(new Error("label name required (≤60 chars)"), { code: "invalid-input" });
      const color = patch.color ?? row.color;
      if (!/^#[0-9a-fA-F]{3,8}$/.test(color)) throw Object.assign(new Error("label color must be a hex value"), { code: "invalid-input" });
      const position = patch.position ?? Number(row.position);
      sqlitePrepare("UPDATE labels SET name = ?, color = ?, position = ?, revision = revision + 1 WHERE id = ?")
        .run(name, color, position, id);
      return rowToLabel(sqlitePrepare("SELECT * FROM labels WHERE id = ?").get(id) as unknown as LabelRow);
    });
  }

  async function labelRemove(id: string, spaceId?: string): Promise<boolean> {
    const res = spaceId === undefined
      ? sqlitePrepare("DELETE FROM labels WHERE id = ?").run(id)
      : sqlitePrepare("DELETE FROM labels WHERE id = ? AND space_id = ?").run(id, spaceId);
    return Number(res.changes) > 0;
  }

  // ------------------------------------------------------------- agent profiles

  interface ProfileRow {
    id: string; name: string; provider_id: string; model_id: string;
    harness_id: string | null;
    agent: string | null; mode: string | null; thinking: string | null;
    features: string; notes: string | null; icon: string | null; color: string | null;
    revision: number; created_at: number; updated_at: number;
  }
  const rowToProfile = (r: ProfileRow): AgentProfile => ({
    id: r.id,
    name: r.name,
    ...(r.harness_id ? { harnessId: r.harness_id } : {}),
    providerID: r.provider_id,
    modelID: r.model_id,
    ...(r.agent ? { agent: r.agent } : {}),
    ...(r.mode ? { mode: r.mode } : {}),
    ...(r.thinking ? { thinking: r.thinking } : {}),
    features: safeFeatures(r.features),
    ...(r.notes ? { notes: r.notes } : {}),
    ...(r.icon ? { icon: r.icon } : {}),
    ...(r.color ? { color: r.color } : {}),
    revision: Number(r.revision),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  });
  const safeFeatures = (raw: string): Record<string, boolean> => {
    try {
      const v = JSON.parse(raw) as Record<string, unknown>;
      const out: Record<string, boolean> = {};
      for (const [k, val] of Object.entries(v)) if (typeof val === "boolean") out[k] = val;
      return out;
    } catch {
      return {};
    }
  };
  const profileRow = (id: string): ProfileRow | undefined =>
    sqlitePrepare("SELECT * FROM agent_profiles WHERE id = ?").get(id) as unknown as ProfileRow | undefined;

  async function profileList(): Promise<AgentProfile[]> {
    const rows = sqlitePrepare("SELECT * FROM agent_profiles ORDER BY name").all() as unknown as ProfileRow[];
    return rows.map(rowToProfile);
  }

  async function profileGet(id: string): Promise<AgentProfile | undefined> {
    const row = profileRow(id);
    return row ? rowToProfile(row) : undefined;
  }

  async function profileCreate(
    input: Omit<AgentProfile, "id" | "revision" | "createdAt" | "updatedAt">,
  ): Promise<AgentProfile> {
    const name = input.name.trim();
    if (!name || name.length > 80) throw Object.assign(new Error("profile name required (≤80 chars)"), { code: "invalid-input" });
    if (!input.providerID || !input.modelID) throw Object.assign(new Error("providerID and modelID are required"), { code: "invalid-input" });
    const id = randomUUID();
    const now = Date.now();
    sqlitePrepare(
      `INSERT INTO agent_profiles (id, name, harness_id, provider_id, model_id, agent, mode, thinking, features, notes, icon, color, revision, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      id, name, input.harnessId ?? "opencode", input.providerID, input.modelID,
      input.agent ?? null, input.mode ?? null, input.thinking ?? null,
      JSON.stringify(input.features ?? {}), input.notes ?? null, input.icon ?? null, input.color ?? null,
      now, now,
    );
    return rowToProfile(profileRow(id)!);
  }

  async function profileUpdate(
    id: string,
    patch: Partial<Omit<AgentProfile, "id" | "revision" | "createdAt" | "updatedAt">>,
    expectedRevision: number,
  ): Promise<AgentProfile> {
    return transaction(() => {
      const row = profileRow(id);
      if (!row) throw Object.assign(new Error("profile not found"), { code: "not-found" });
      if (Number(row.revision) !== expectedRevision) throw Object.assign(new Error("stale profile revision"), { code: "conflict" });
      const name = patch.name !== undefined ? patch.name.trim() : row.name;
      if (!name || name.length > 80) throw Object.assign(new Error("profile name required (≤80 chars)"), { code: "invalid-input" });
      sqlitePrepare(
        `UPDATE agent_profiles SET name = ?, harness_id = ?, provider_id = ?, model_id = ?, agent = ?, mode = ?, thinking = ?,
         features = ?, notes = ?, icon = ?, color = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
      ).run(
        name,
        patch.harnessId ?? row.harness_id,
        patch.providerID ?? row.provider_id,
        patch.modelID ?? row.model_id,
        patch.agent !== undefined ? patch.agent || null : row.agent,
        patch.mode !== undefined ? patch.mode || null : row.mode,
        patch.thinking !== undefined ? patch.thinking || null : row.thinking,
        patch.features !== undefined ? JSON.stringify(patch.features) : row.features,
        patch.notes !== undefined ? patch.notes || null : row.notes,
        patch.icon !== undefined ? patch.icon || null : row.icon,
        patch.color !== undefined ? patch.color || null : row.color,
        Date.now(), id,
      );
      return rowToProfile(profileRow(id)!);
    });
  }

  async function profileRemove(id: string): Promise<boolean> {
    const res = sqlitePrepare("DELETE FROM agent_profiles WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  // ------------------------------------------------------------- attention + search

  async function attentionFor(sessionIds: string[], personId?: string): Promise<Record<string, AttentionCounts>> {
    const out: Record<string, AttentionCounts> = {};
    if (sessionIds.length === 0) return out;
    for (const id of sessionIds) out[id] = { questions: 0, permissions: 0, unread: 0 };
    // Counters come from the append-maintained attention_open table — a
    // primary-key range count per session instead of replaying event logs.
    const ids = JSON.stringify(sessionIds);
    const rows = prep(
        `SELECT session_id, kind, COUNT(*) AS n FROM attention_open
         WHERE session_id IN (SELECT value FROM json_each(?)) GROUP BY session_id, kind`,
      )
      .all(ids) as Array<{ session_id: string; kind: string; n: number }>;
    for (const r of rows) {
      const slot = out[r.session_id];
      if (!slot) continue;
      if (r.kind === "question") slot.questions = Number(r.n);
      else if (r.kind === "permission") slot.permissions = Number(r.n);
    }
    if (personId !== undefined) {
      for (const [id, unread] of Object.entries(unreadFor(sessionIds, personId))) {
        const slot = out[id];
        if (slot) slot.unread = unread;
      }
      return out;
    }
    // Unread assistant messages past the read cursor (session_read), one
    // index range per session; see `unreadFor` for the fixed join order.
    const unreadRows = prep(
        `SELECT r.session_id, COUNT(*) AS n
         FROM (SELECT DISTINCT value AS id FROM json_each(?)) s
         CROSS JOIN session_read r ON r.session_id = s.id
         CROSS JOIN events e INDEXED BY idx_events_unread
           ON e.session_id = r.session_id AND e.type = 'assistant/message' AND e.seq > r.seq
         GROUP BY r.session_id`,
      )
      .all(ids) as Array<{ session_id: string; n: number }>;
    for (const r of unreadRows) {
      const slot = out[r.session_id];
      if (slot) slot.unread = Number(r.n);
    }
    return out;
  }

  /** One person's unread messages per session. In an ordinary chat that is
   *  assistant messages; in a conversation it is another person's
   *  `person/message` (a conversation has no agent output). Their own cursor
   *  (v21) wins; without one the pre-v21 shared cursor applies, and a session
   *  with neither counts as read. Synchronous so live fan-out can personalize
   *  a projection without reordering broadcasts. */
  function unreadFor(sessionIds: readonly string[], personId: string): Record<string, number> {
    const out: Record<string, number> = {};
    if (sessionIds.length === 0 || !personId) return out;
    const add = (rows: unknown): void => {
      for (const { sessionId, n } of rows as Array<{ sessionId: string; n: number }>) out[sessionId] = (out[sessionId] ?? 0) + Number(n);
    };
    // CROSS JOIN fixes the order: chats first, then each chat's own range.
    // Left to itself, the planner of SQLite 3.54 (Node 24, Desktop) walked
    // every assistant message of the database for each chat, which took
    // minutes. MATERIALIZED looks each cursor up once, not at every use.
    const cursors = `WITH c AS MATERIALIZED (
      SELECT s.value AS session_id, COALESCE(
        (SELECT p.read_seq FROM session_person_state p
          WHERE p.session_id = s.value AND p.user_id = ? AND p.read_seq IS NOT NULL),
        (SELECT r.seq FROM session_read r WHERE r.session_id = s.value)
      ) AS seq
      FROM json_each(?) s
    )`;
    add(prep(`${cursors}
      SELECT e.session_id AS sessionId, COUNT(*) AS n FROM c
      CROSS JOIN events e INDEXED BY idx_events_unread ON e.session_id = c.session_id
      WHERE c.seq IS NOT NULL AND e.type = 'assistant/message' AND e.seq > c.seq
      GROUP BY e.session_id`).all(personId, JSON.stringify(sessionIds)));
    const conversations = possibleConversations(sessionIds);
    if (conversations.length > 0) add(prep(`${cursors}
      SELECT e.session_id AS sessionId, COUNT(*) AS n FROM c
      CROSS JOIN projections pr ON pr.session_id = c.session_id
        AND json_extract(pr.data, '$.purpose') = '${SESSION_PURPOSE_CONVERSATION}'
      CROSS JOIN events e ON e.session_id = c.session_id AND e.type = 'person/message'
        AND e.seq > COALESCE(c.seq, 0)
      WHERE COALESCE(json_extract(e.data, '$.author.userId'), '') <> ?
      GROUP BY e.session_id`).all(personId, JSON.stringify(conversations), personId));
    return out;
  }

  /** The conversations among these chats when the parsed rows can tell, else
   *  all of them. Asking the database parses every row for its purpose. */
  function possibleConversations(sessionIds: readonly string[]): readonly string[] {
    const rows = projectionRows.current();
    if (!rows) return sessionIds;
    const found = new Set(rows.filter((row) => row.purpose === SESSION_PURPOSE_CONVERSATION).map((row) => row.id));
    return found.size > 0 ? sessionIds.filter((id) => found.has(id)) : [];
  }

  /** One person's own view of sessions (v21). Sessions the person never
   *  touched are absent, and so is each field they never chose. Synchronous
   *  for the same reason as `unreadFor`. */
  function personStates(sessionIds: readonly string[], personId: string): Record<string, SessionPersonState> {
    const out: Record<string, SessionPersonState> = {};
    if (sessionIds.length === 0 || !personId) return out;
    const rows = prep(
      `SELECT p.session_id AS sessionId, p.read_seq AS readSeq, p.draft, p.draft_updated_at AS draftUpdatedAt,
              p.draft_attachments AS draftAttachments, p.pin_position AS pinPosition, p.last_mention_seq AS lastMentionSeq, p.muted AS muted,
              p.archived_at AS archivedAt
       FROM session_person_state p JOIN json_each(?) s ON s.value = p.session_id
       WHERE p.user_id = ?`,
    ).all(JSON.stringify(sessionIds), personId) as Array<{
      sessionId: string; readSeq: number | null; draft: string | null;
      draftUpdatedAt: number | null; draftAttachments: string | null; pinPosition: number | null;
      lastMentionSeq: number | null; muted: number | null; archivedAt: number | null;
    }>;
    for (const row of rows) {
      const draftAttachments = parseDraftAttachments(row.draftAttachments);
      out[row.sessionId] = {
        ...(row.readSeq !== null ? { readSeq: Number(row.readSeq) } : {}),
        ...(row.draftUpdatedAt !== null ? {
          draftUpdatedAt: Number(row.draftUpdatedAt),
          ...(row.draft ? { draft: row.draft } : {}),
          ...(draftAttachments.length ? { draftAttachments } : {}),
        } : {}),
        ...(row.pinPosition !== null
          ? { pinned: Number(row.pinPosition) >= 0 ? { position: Number(row.pinPosition) } : null }
          : {}),
        ...(row.lastMentionSeq !== null ? { lastMentionSeq: Number(row.lastMentionSeq) } : {}),
        ...(row.muted !== null ? { muted: Number(row.muted) !== 0 } : {}),
        ...(row.archivedAt !== null ? { archivedAt: Number(row.archivedAt) } : {}),
      };
    }
    return out;
  }

  /** Every id among these that any person pinned. One indexed read, so cleanup
   *  that decides for a whole Space does not scan member by member; an explicit
   *  unpin (`pin_position` -1) is not a pin. */
  function pinnedSessionIds(sessionIds: readonly string[]): ReadonlySet<string> {
    const pinned = new Set<string>();
    if (sessionIds.length === 0) return pinned;
    const rows = prep(
      `SELECT DISTINCT p.session_id AS sessionId
       FROM session_person_state p JOIN json_each(?) s ON s.value = p.session_id
       WHERE p.pin_position >= 0`,
    ).all(JSON.stringify(sessionIds)) as Array<{ sessionId: string }>;
    for (const row of rows) pinned.add(row.sessionId);
    return pinned;
  }

  function setPersonReadCursor(sessionId: string, personId: string, seq: number): Promise<boolean> {
    if (!personId || !Number.isSafeInteger(seq) || seq <= 0) return Promise.resolve(false);
    return Promise.resolve(transaction(() => {
      const row = prep("SELECT read_seq AS seq FROM session_person_state WHERE session_id = ? AND user_id = ?")
        .get(sessionId, personId) as { seq: number | null } | undefined;
      if (row && row.seq !== null && row.seq >= seq) return false;
      prep(
        `INSERT INTO session_person_state (session_id, user_id, read_seq) VALUES (?, ?, ?)
         ON CONFLICT(session_id, user_id) DO UPDATE SET read_seq = excluded.read_seq`,
      ).run(sessionId, personId, seq);
      return true;
    }));
  }

  /** The caller owns ordering (the session lock) and the stamp. */
  function savePersonDraft(
    sessionId: string, personId: string, text: string, draftUpdatedAt: number, attachments: readonly AttachmentRef[] = [],
  ): Promise<void> {
    if (!personId || !Number.isSafeInteger(draftUpdatedAt)) {
      return Promise.reject(Object.assign(new Error("invalid draft owner"), { code: "invalid-input" }));
    }
    prep(
      `INSERT INTO session_person_state (session_id, user_id, draft, draft_updated_at, draft_attachments) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(session_id, user_id) DO UPDATE SET draft = excluded.draft, draft_updated_at = excluded.draft_updated_at,
         draft_attachments = excluded.draft_attachments`,
    ).run(sessionId, personId, text || null, draftUpdatedAt, attachments.length ? JSON.stringify(attachments) : null);
    return Promise.resolve();
  }

  function setPersonPin(sessionId: string, personId: string, pinned: { position: number } | null): Promise<void> {
    if (!personId) return Promise.reject(Object.assign(new Error("invalid pin owner"), { code: "invalid-input" }));
    prep(
      `INSERT INTO session_person_state (session_id, user_id, pin_position) VALUES (?, ?, ?)
       ON CONFLICT(session_id, user_id) DO UPDATE SET pin_position = excluded.pin_position`,
    ).run(sessionId, personId, pinned ? pinned.position : -1);
    return Promise.resolve();
  }

  /** Monotonic: a later mention can never be overwritten by an out-of-order
   *  one. The caller owns ordering (the session lock). */
  function setPersonMentionSeq(sessionId: string, personId: string, seq: number): Promise<void> {
    if (!personId || !Number.isSafeInteger(seq) || seq <= 0) {
      return Promise.reject(Object.assign(new Error("invalid mention owner"), { code: "invalid-input" }));
    }
    prep(
      `INSERT INTO session_person_state (session_id, user_id, last_mention_seq) VALUES (?, ?, ?)
       ON CONFLICT(session_id, user_id) DO UPDATE SET last_mention_seq =
         CASE WHEN session_person_state.last_mention_seq IS NULL OR session_person_state.last_mention_seq < excluded.last_mention_seq
           THEN excluded.last_mention_seq ELSE session_person_state.last_mention_seq END`,
    ).run(sessionId, personId, seq);
    return Promise.resolve();
  }

  function setPersonMute(sessionId: string, personId: string, muted: boolean): Promise<void> {
    if (!personId) return Promise.reject(Object.assign(new Error("invalid mute owner"), { code: "invalid-input" }));
    prep(
      `INSERT INTO session_person_state (session_id, user_id, muted) VALUES (?, ?, ?)
       ON CONFLICT(session_id, user_id) DO UPDATE SET muted = excluded.muted`,
    ).run(sessionId, personId, muted ? 1 : 0);
    return Promise.resolve();
  }

  /** `at` archives the chat for this person alone; null restores it. Restoring
   *  a chat the person never archived writes nothing. Returns whether the
   *  person's view changed. */
  function setPersonArchived(sessionId: string, personId: string, at: number | null): Promise<boolean> {
    if (!personId || (at !== null && (!Number.isSafeInteger(at) || at <= 0))) {
      return Promise.reject(Object.assign(new Error("invalid archive owner"), { code: "invalid-input" }));
    }
    return Promise.resolve(transaction(() => {
      const row = prep("SELECT archived_at AS at FROM session_person_state WHERE session_id = ? AND user_id = ?")
        .get(sessionId, personId) as { at: number | null } | undefined;
      const was = row?.at !== null && row?.at !== undefined;
      if (at === null ? !was : was) return false;
      if (at === null) {
        prep("UPDATE session_person_state SET archived_at = NULL WHERE session_id = ? AND user_id = ?").run(sessionId, personId);
      } else {
        prep(
          `INSERT INTO session_person_state (session_id, user_id, archived_at) VALUES (?, ?, ?)
           ON CONFLICT(session_id, user_id) DO UPDATE SET archived_at = excluded.archived_at`,
        ).run(sessionId, personId, at);
      }
      return true;
    }));
  }

  /** Global retry lookup for conversation creation. This is a rare path (a
   *  lost HTTP response), so the bounded event scan is acceptable. */
  function conversationByClientOperation(clientOperationId: string): Promise<string | undefined> {
    if (!clientOperationId) return Promise.resolve(undefined);
    const row = sqlitePrepare(
      `SELECT session_id FROM events WHERE type = 'session/created'
        AND json_extract(data, '$.clientOperationId') = ? ORDER BY seq LIMIT 1`,
    ).get(clientOperationId) as { session_id: string } | undefined;
    return Promise.resolve(row?.session_id);
  }

  /** A pair's direct chat. As rare as the retry lookup above: a client that
   *  already lists the chat posts to it directly and never asks. */
  function directConversation(directKey: string): Promise<string | undefined> {
    if (!directKey) return Promise.resolve(undefined);
    const row = sqlitePrepare(
      `SELECT e.session_id FROM events e
        JOIN projections pr ON pr.session_id = e.session_id
        WHERE e.type = 'session/created' AND json_extract(e.data, '$.directKey') = ?
        ORDER BY e.seq DESC LIMIT 1`,
    ).get(directKey) as { session_id: string } | undefined;
    return Promise.resolve(row?.session_id);
  }

  /** Bounded idempotency lookup: one indexed (session_id, type) range scan. */
  function personMessageByOperation(sessionId: string, clientOperationId: string): Promise<SessionEvent | undefined> {
    if (!clientOperationId) return Promise.resolve(undefined);
    const row = sqlitePrepare(
      `SELECT * FROM events INDEXED BY idx_events_session_type WHERE session_id = ? AND type = 'person/message'
        AND json_extract(data, '$.clientOperationId') = ? ORDER BY seq DESC LIMIT 1`,
    ).get(sessionId, clientOperationId) as unknown as Row | undefined;
    return Promise.resolve(row ? rowToEvent(row) : undefined);
  }

  function setReadCursor(sessionId: string, seq: number): Promise<boolean> {
    if (!Number.isSafeInteger(seq) || seq <= 0) return Promise.resolve(false);
    const advanced = transaction(() => {
      const row = sqlitePrepare("SELECT seq FROM session_read WHERE session_id = ?")
        .get(sessionId) as { seq: number } | undefined;
      if (row !== undefined && row.seq >= seq) return false;
      prep(
        "INSERT INTO session_read (session_id, seq) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET seq = excluded.seq",
      ).run(sessionId, seq);
      return true;
    });
    return Promise.resolve(advanced);
  }

  async function searchMessages(opts: MessageSearchOptions): Promise<MessageSearchHit[]> {
    const only = opts.sessionIds;
    if (only && only.length > 200) throw new RangeError("searchMessages takes at most 200 sessionIds");
    const terms = searchTerms(opts.q);
    if (!terms.length || only?.length === 0) return [];
    const limit = Math.max(1, Math.min(opts.limit ?? 50, 500));
    // The scope is checked on indexes alone, before any message is read: the
    // text index keeps a message's chat and role beside its whole text. The
    // unary plus keeps SQLite from trying every chat of the scope per hit.
    const owner: string[] = [];
    const scopeWhere: string[] = [];
    const scopeArgs: Array<string | number> = [];
    if (opts.spaceId !== undefined) { owner.push("space_id = ?"); scopeArgs.push(opts.spaceId); }
    if (opts.projectId !== undefined) { owner.push("project_id = ?"); scopeArgs.push(opts.projectId); }
    let scopeJoin = "";
    if (owner.length) {
      scopeJoin = "CROSS JOIN projections p ON p.session_id = k.session_id";
      scopeWhere.push(`+p.rowid IN (SELECT rowid FROM projections WHERE ${owner.join(" AND ")})`);
    }
    if (only) { scopeWhere.push(`+k.session_id IN (${only.map(() => "?").join(",")})`); scopeArgs.push(...only); }
    if (opts.role) {
      scopeJoin += ` ${opts.role === "assistant" ? "CROSS" : "LEFT"} JOIN events a INDEXED BY idx_events_unread
        ON a.session_id = k.session_id AND a.seq = k.seq AND a.type = 'assistant/message'`;
      if (opts.role === "user") scopeWhere.push("a.seq IS NULL");
    }
    type FtsRow = { session_id: string; seq: number; role: string; time: number; marked: string; rank: number };
    // A malformed MATCH can only come from a tokenizer edge case; an empty
    // result is the honest answer rather than a 500 for one keystroke.
    const ftsAll = <T,>(sql: string, args: Array<string | number>): T[] => {
      try {
        return prepShaped(sql).all(...args) as T[];
      } catch (error) {
        if (error instanceof Error && /fts5/i.test(error.message)) return [];
        throw error;
      }
    };
    // Ordered by the hidden `rank` column, the text index sorts its hits itself
    // and hands them over best first, so only the ones that are returned have
    // their text, snippet and time read.
    const rankedHits = (match: string, extraWhere: string[], extraArgs: Array<string | number>, max: number, via?: "chat"): MessageSearchHit[] =>
      ftsAll<FtsRow>(`SELECT k.session_id, k.seq, f.role, e.time,
          snippet(events_fts, 0, '${SNIPPET_OPEN}', '${SNIPPET_CLOSE}', '…', 16) AS marked,
          f.rank AS rank
        FROM ${FTS_HITS} ${scopeJoin}
        CROSS JOIN events e ON e.session_id = k.session_id AND e.seq = k.seq
        WHERE ${["events_fts MATCH ?", ...scopeWhere, ...extraWhere].join(" AND ")}
        ORDER BY f.rank LIMIT ?`, [match, ...scopeArgs, ...extraArgs, max]).map((r) => {
        const { snippet, ranges } = decodeSnippet(String(r.marked ?? ""));
        return {
          sessionId: r.session_id,
          seq: Number(r.seq),
          role: r.role === "user" ? "user" : "assistant",
          time: Number(r.time),
          snippet,
          ranges,
          rank: Number(r.rank),
          ...(via ? { via } : {}),
        };
      });
    const hits = rankedHits(terms.map(ftsTermExpression).join(" AND "), [], [], limit);
    const broaden = opts.broaden;
    if (!broaden) return hits;
    const found = new Set(hits.map((h) => h.sessionId));
    const wanted = Math.max(1, Math.min(broaden.sessions, 200));

    // Chats that hold every word between their messages ("deploy" in one,
    // "rollback" in another). One bounded id set per word, intersected.
    if (found.size < wanted && terms.length > 1 && terms.every((t) => [...t].length >= 2)) {
      let common: Set<string> | undefined;
      for (const term of terms) {
        await nextTurn();
        const ids = new Set(ftsAll<{ id: string }>(`SELECT DISTINCT k.session_id AS id FROM ${FTS_HITS} ${scopeJoin}
          WHERE ${["events_fts MATCH ?", ...scopeWhere].join(" AND ")} LIMIT 5000`, [ftsTermExpression(term), ...scopeArgs]).map((r) => r.id));
        common = common ? new Set([...common].filter((id) => ids.has(id))) : ids;
        if (!common.size) break;
      }
      const ids = [...(common ?? [])].filter((id) => !found.has(id)).slice(0, wanted - found.size);
      if (ids.length) {
        const spread = rankedHits(terms.map(ftsTermExpression).join(" OR "), [`+k.session_id IN (${ids.map(() => "?").join(",")})`], ids, ids.length * 3, "chat");
        for (const hit of spread) { hits.push(hit); found.add(hit.sessionId); }
      }
    }

    // A word inside a longer one (`search` in `SessionSearch`, `auth` in
    // `oauth`) — the word index cannot see it. Bounded to the newest messages
    // and only run while the index came up short.
    const scan = Math.max(0, Math.min(broaden.scanMessages, 20_000));
    if (found.size < wanted && scan > 0 && terms.some((t) => [...t].length >= 3)) {
      const seen = new Set(hits.map((h) => `${h.sessionId}\u0000${h.seq}`));
      const rows = prepShaped(`SELECT k.fts_rowid AS id, k.session_id, k.seq FROM events_fts_keys k ${scopeJoin}
        WHERE ${["k.fts_rowid > (SELECT COALESCE(MAX(fts_rowid), 0) FROM events_fts_keys) - ?", ...scopeWhere].join(" AND ")}
        ORDER BY k.fts_rowid DESC`).all(scan, ...scopeArgs) as Array<{ id: number; session_id: string; seq: number }>;
      let added = 0;
      for (const [index, r] of rows.entries()) {
        if (found.size >= wanted || added >= limit) break;
        if (index % SUBSTRING_SCAN_CHUNK === 0) await nextTurn();
        if (seen.has(`${r.session_id}\u0000${r.seq}`)) continue;
        const message = prep("SELECT text, role FROM events_fts WHERE rowid = ?").get(r.id) as { text: string; role: string } | undefined;
        const text = String(message?.text ?? "");
        if (!message || !matchesSearchTerms([text], terms)) continue;
        const said = prep("SELECT time FROM events WHERE session_id = ? AND seq = ?").get(r.session_id, r.seq) as { time: number } | undefined;
        if (!said) continue;
        const { snippet, ranges } = searchExcerpt(text, terms, SNIPPET_MAX_CHARS);
        hits.push({
          sessionId: r.session_id,
          seq: Number(r.seq),
          role: message.role === "user" ? "user" : "assistant",
          time: Number(said.time),
          snippet,
          ranges,
          rank: 0,
          via: "substring",
        });
        found.add(r.session_id);
        added += 1;
      }
    }
    return hits;
  }

  async function searchEventText(q: string, limit = 50): Promise<SearchHit[]> {
    const hits = await searchMessages({ q, limit: limit * 4 });
    const out: SearchHit[] = [];
    const perSession = new Map<string, number>();
    for (const hit of hits) {
      if (out.length >= limit) break;
      const count = perSession.get(hit.sessionId) ?? 0;
      if (count >= 2) continue; // at most 2 snippets per session
      out.push({ sessionId: hit.sessionId, field: "message", snippet: hit.snippet });
      perSession.set(hit.sessionId, count + 1);
    }
    return out;
  }

  // ------------------------------------------------------------- what was said
  //
  // `events_fts_keys` lists exactly the messages the timeline shows (hidden,
  // automatic and empty ones are never mirrored), so a chat's words are walked
  // without its tool events. When each was said is held in memory, because the
  // log is ordered by writing and an imported message may be older than that.

  interface SaidRow { seq: number; id: string; time: number; type: string; data: string }

  const invalidSaid = (message: string): Error => Object.assign(new Error(message), { code: "invalid-input" });

  function saidSessionIds(raw: unknown): string[] {
    if (!Array.isArray(raw) || raw.length < 1 || raw.length > 400) {
      throw invalidSaid("sessionIds must list 1..400 chats");
    }
    if (!raw.every((value) => typeof value === "string" && value)) throw invalidSaid("sessionIds must be non-empty strings");
    return [...new Set(raw as string[])];
  }

  function saidRange(from: unknown, to: unknown): { from: number; to: number } {
    const check = (value: unknown, name: string, absent: number): number => {
      if (value === undefined) return absent;
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw invalidSaid(`${name} must be an integer timestamp`);
      return value;
    };
    const range = { from: check(from, "from", Number.MIN_SAFE_INTEGER), to: check(to, "to", Number.MAX_SAFE_INTEGER) };
    if (range.from > range.to) throw invalidSaid("from must not exceed to");
    return range;
  }

  function saidLimit(raw: unknown): number {
    if (raw === undefined) return 200;
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 500) {
      throw invalidSaid("limit must be an integer from 1 to 500");
    }
    return raw;
  }

  function saidBefore(raw: unknown): SaidCursor | undefined {
    if (raw === undefined) return undefined;
    const value = raw as { time?: unknown; sessionId?: unknown; seq?: unknown } | null;
    if (!value || typeof value !== "object"
      || typeof value.time !== "number" || !Number.isSafeInteger(value.time)
      || typeof value.sessionId !== "string" || !value.sessionId
      || typeof value.seq !== "number" || !Number.isSafeInteger(value.seq) || value.seq < 1) {
      throw invalidSaid("before must name a time, sessionId and seq");
    }
    return { time: value.time, sessionId: value.sessionId, seq: value.seq };
  }

  function saidOwned(spaceId: string, sessionIds: readonly string[]): string[] {
    const rows = prepShaped(`SELECT session_id AS id FROM projections
      WHERE space_id = ? AND session_id IN (${sessionIds.map(() => "?").join(",")})`)
      .all(spaceId, ...sessionIds) as Array<{ id: string }>;
    const found = new Set(rows.map((row) => row.id));
    return sessionIds.filter((id) => found.has(id));
  }

  /** What a rewind took back, per chat. */
  function saidHiders(sessionIds: readonly string[]): Map<string, (seq: number) => boolean> {
    // By type: ordered by seq, SQLite would walk every event of the chat instead.
    const rows = prepShaped(`SELECT session_id AS sessionId, seq, type, data FROM events INDEXED BY idx_events_session_type
      WHERE session_id IN (${sessionIds.map(() => "?").join(",")}) AND type IN ('session/rewound', 'session/rewind-cleared')`)
      .all(...sessionIds) as unknown as Array<RewindMarkerRow & { sessionId: string }>;
    const markers = new Map<string, RewindMarkerRow[]>();
    for (const row of rows) markers.set(row.sessionId, [...(markers.get(row.sessionId) ?? []), row]);
    return new Map([...markers].map(([id, own]) => [id, rewindVisibility(own)]));
  }

  const newerSaid = (a: SaidCursor, b: SaidCursor): number =>
    b.time - a.time || (a.sessionId < b.sessionId ? 1 : a.sessionId > b.sessionId ? -1 : b.seq - a.seq);

  const saidCursorOf = ({ time, sessionId, seq }: SaidCursor): SaidCursor => ({ time, sessionId, seq });

  /** The rows of these chats that pass, newest first. A chat is written almost
   *  in order, so walking it backwards leaves the sort next to nothing to do. */
  function newestFirst<T extends SaidCursor>(chats: ReadonlyArray<readonly T[]>, passes: (row: T, next: T | undefined) => boolean): T[] {
    const out: T[] = [];
    for (const chat of chats) {
      for (let index = chat.length - 1; index >= 0; index -= 1) {
        if (passes(chat[index]!, chat[index + 1])) out.push(chat[index]!);
      }
    }
    return out.sort(newerSaid);
  }

  /** The shown message a row holds; null when nothing of it is left to show. */
  function saidMessage(sessionId: string, row: SaidRow): SaidMessage | null {
    const data = JSON.parse(row.data) as {
      text?: string; displayText?: unknown; attachments?: unknown; clientOperationId?: unknown; queueId?: unknown; partId?: unknown;
    };
    const text = stripRecoveryContextBlocks(typeof data.displayText === "string" ? data.displayText : data.text ?? "");
    if (text.trim() === "") return null;
    const seq = Number(row.seq);
    const time = Number(row.time);
    if (row.type === "assistant/message") {
      const id = typeof data.partId === "string" && data.partId ? data.partId : row.id;
      return { id, sessionId, seq, role: "assistant", text, time };
    }
    const submission = data.clientOperationId ?? data.queueId;
    const attachments = Array.isArray(data.attachments)
      ? (data.attachments as Partial<AttachmentRef>[]).filter((item): item is AttachmentRef => typeof item?.name === "string" && typeof item.mime === "string")
      : [];
    return {
      id: row.id, sessionId, seq, role: "user", text, time,
      ...(typeof submission === "string" ? { clientOperationId: submission } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
  }

  const SAID_AFTER = (columns: string): string => `SELECT k.seq, ${columns}
    FROM events_fts_keys k CROSS JOIN events e ON e.session_id = k.session_id AND e.seq = k.seq
    WHERE k.session_id = ? AND k.seq > ? ORDER BY k.seq LIMIT ?`;

  /** When each shown message of a chat was said, and by whom. */
  interface SaidMark extends SaidCursor { user: boolean }
  const saidMarks = createChatRows<SaidMark>({
    batch: 2_000, sizeOf: () => 1, keep: 300_000,
    next(sessionId, afterSeq, limit) {
      const rows = prep(SAID_AFTER("e.time, e.type")).all(sessionId, afterSeq, limit) as Array<{ seq: number; time: number; type: string }>;
      return {
        rows: rows.map(({ seq, time, type }) => ({ sessionId, seq, time, user: type !== "assistant/message" })),
        read: rows.length, last: rows.at(-1)?.seq ?? afterSeq,
      };
    },
  });

  /** What each shown message says, as a search reads it: plain text on one line, beside its fold. */
  interface SaidLine extends SaidMark, FoldedText { id: string }
  const saidLines = createChatRows<SaidLine>({
    batch: 400, sizeOf: (line) => line.text.length * 2, keep: 24_000_000,
    next(sessionId, afterSeq, limit) {
      const rows = prep(SAID_AFTER("e.id, e.time, e.type, e.data")).all(sessionId, afterSeq, limit) as unknown as SaidRow[];
      return {
        rows: rows.flatMap((row) => {
          const message = saidMessage(sessionId, row);
          return message ? [{
            id: message.id, sessionId, seq: message.seq, time: message.time, user: message.role === "user",
            ...foldedText(plainLine(message.text, Number.MAX_SAFE_INTEGER)),
          }] : [];
        }),
        read: rows.length, last: rows.at(-1)?.seq ?? afterSeq,
      };
    },
  });

  const saidAt = (sessionId: string, seq: number): SaidMessage | null => {
    const row = prep("SELECT seq, id, time, type, data FROM events WHERE session_id = ? AND seq = ?").get(sessionId, seq) as unknown as SaidRow | undefined;
    return row ? saidMessage(sessionId, row) : null;
  };

  /** Who spoke after a message in its chat. */
  function saidNext(marks: readonly SaidMark[], seq: number, hidden: ((seq: number) => boolean) | undefined): "user" | "assistant" | undefined {
    let index = marks.length;
    while (index > 0 && marks[index - 1]!.seq > seq) index -= 1;
    for (; index < marks.length; index += 1) {
      const mark = marks[index]!;
      if (!hidden?.(mark.seq) && saidAt(mark.sessionId, mark.seq)) return mark.user ? "user" : "assistant";
    }
    return undefined;
  }

  /** The browser's own id of each submission: the operation that wrote the message carries it. */
  function nameSubmissions(messages: readonly SaidMessage[]): void {
    const chats = new Map<string, Map<number, SaidMessage>>();
    for (const message of messages) {
      if (message.role !== "user" || message.clientOperationId) continue;
      const own = chats.get(message.sessionId) ?? new Map<number, SaidMessage>();
      chats.set(message.sessionId, own.set(message.seq, message));
    }
    for (const [sessionId, own] of chats) {
      const rows = prep(`SELECT operation_id AS id, owner_event_seq AS seq FROM runtime_operations
        WHERE session_id = ? AND mutation_kind = 'turn-submit' AND owner_event_seq BETWEEN ? AND ?`)
        .all(sessionId, Math.min(...own.keys()), Math.max(...own.keys())) as unknown as Array<{ id: string; seq: number }>;
      for (const row of rows) {
        const message = own.get(Number(row.seq));
        if (message) message.clientOperationId = row.id;
      }
    }
  }

  async function said(query: SaidQuery & { spaceId: string }): Promise<SaidPage> {
    const sessionIds = saidSessionIds(query.sessionIds);
    const range = saidRange(query.from, query.to);
    const limit = saidLimit(query.limit);
    const before = saidBefore(query.before);
    const owned = saidOwned(query.spaceId, sessionIds);
    if (!owned.length) return { messages: [], before: null };
    const chats = await saidMarks.read(owned);
    const hiders = saidHiders(owned);
    const marks = newestFirst(chats, (mark) => mark.time >= range.from && mark.time < range.to
      && !hiders.get(mark.sessionId)?.(mark.seq) && (!before || newerSaid(before, mark) < 0));
    const messages: SaidMessage[] = [];
    const taken = new Set<string>();
    for (const mark of marks) {
      if (messages.length > limit) break;
      const message = saidAt(mark.sessionId, mark.seq);
      // A message written again is shown once, as it was left.
      if (!message || taken.has(`${message.sessionId}:${message.id}`)) continue;
      taken.add(`${message.sessionId}:${message.id}`);
      messages.push(message);
    }
    const more = messages.length > limit;
    if (more) messages.length = limit;
    const next = new Map<string, "user" | "assistant" | undefined>();
    for (const message of messages) {
      if (message.role === "assistant") {
        const speaker = next.has(message.sessionId) ? next.get(message.sessionId)
          : saidNext(chats[owned.indexOf(message.sessionId)]!, message.seq, hiders.get(message.sessionId));
        if (isAside(message.text, speaker)) message.aside = true;
      }
      next.set(message.sessionId, message.role);
    }
    nameSubmissions(messages);
    return { messages: messages.reverse(), before: more ? saidCursorOf(messages[0]!) : null };
  }

  async function searchSaid(query: SaidSearchQuery & { spaceId: string }): Promise<SaidSearchPage> {
    const sessionIds = saidSessionIds(query.sessionIds);
    const range = saidRange(query.from, query.to);
    const limit = saidLimit(query.limit);
    const before = saidBefore(query.before);
    if (query.role !== undefined && query.role !== "user" && query.role !== "assistant") {
      throw invalidSaid("role must be user or assistant");
    }
    const terms = searchTerms(typeof query.q === "string" ? query.q : "");
    const owned = terms.length ? saidOwned(query.spaceId, sessionIds) : [];
    if (!owned.length) return { hits: [], total: 0, before: null };
    const chats = await saidLines.read(owned);
    // Read after the words: a rewind made meanwhile hides them too.
    const hiders = saidHiders(owned);
    // A message written again is found as it was left.
    const lines = newestFirst(chats, (line, next) => line.time >= range.from && line.time < range.to
      && (!query.role || line.user === (query.role === "user")) && !hiders.get(line.sessionId)?.(line.seq) && next?.id !== line.id);
    const found = findWords(lines, terms);
    const left = before ? found.items.filter((line) => newerSaid(before, line) < 0) : found.items;
    const page = left.slice(0, limit);
    return {
      hits: page.map((line) => ({
        id: line.id, sessionId: line.sessionId, seq: line.seq, role: line.user ? "user" as const : "assistant" as const, time: line.time,
        ...found.excerpt(line.text, SNIPPET_MAX_CHARS),
      })),
      total: found.items.length,
      before: left.length > limit ? saidCursorOf(page.at(-1)!) : null,
      ...(found.close ? { close: { words: found.close } } : {}),
    };
  }

  async function saidDays(query: SaidDaysQuery & { spaceId: string }): Promise<SaidDay[]> {
    const sessionIds = saidSessionIds(query.sessionIds);
    const range = saidRange(query.from, query.to);
    let format: Intl.DateTimeFormat;
    try {
      if (!query.timeZone) throw new RangeError();
      format = new Intl.DateTimeFormat("en-CA", { timeZone: query.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    } catch { throw invalidSaid("timeZone must be a valid time zone"); }
    // Zones change on a quarter of an hour, so each quarter lies in one day.
    const quarters = new Map<number, string>();
    const dayOf = (time: number): string => {
      const quarter = Math.floor(time / 900_000);
      let day = quarters.get(quarter);
      if (!day) quarters.set(quarter, day = format.format(time));
      return day;
    };
    const owned = saidOwned(query.spaceId, sessionIds);
    if (!owned.length) return [];
    const chats = await saidMarks.read(owned);
    const hiders = saidHiders(owned);
    const days = new Map<string, { day: SaidDay; first?: SaidMark }>();
    for (const mark of chats.flat()) {
      const { sessionId, seq, time, user } = mark;
      if (time < range.from || time >= range.to || hiders.get(sessionId)?.(seq)) continue;
      const key = dayOf(time);
      let entry = days.get(key);
      if (!entry) days.set(key, entry = { day: { day: key, from: time, to: time, user: 0, assistant: 0 } });
      const { day } = entry;
      day.from = Math.min(day.from, time);
      day.to = Math.max(day.to, time);
      day[user ? "user" : "assistant"] += 1;
      if (user && (!entry.first || newerSaid(entry.first, mark) < 0)) entry.first = mark;
    }
    return [...days.values()].sort((a, b) => (a.day.day < b.day.day ? -1 : 1)).map(({ day, first }) => {
      const gist = first ? plainLine(saidAt(first.sessionId, first.seq)?.text ?? "", 160) : "";
      return gist ? { ...day, gist } : day;
    });
  }

  function listSessionPrompts(opts: {
    spaceId: string;
    sessionId: string;
    limit: number;
    beforeSeq?: number;
  }): Promise<SessionPromptPageDto> {
    const limit = clampPromptHistoryLimit(opts.limit);
    const markers = prep(`SELECT e.seq, e.type, e.data FROM events e INDEXED BY idx_events_session_type
      INNER JOIN projections p ON p.session_id = e.session_id
      WHERE p.space_id = ? AND e.session_id = ?
        AND e.type IN ('session/rewound', 'session/rewind-cleared') ORDER BY e.seq`)
      .all(opts.spaceId, opts.sessionId) as unknown as RewindMarkerRow[];
    const hidden = rewindVisibility(markers);
    const prompts: SessionPromptPageDto["prompts"] = [];
    let before = opts.beforeSeq ?? Number.MAX_SAFE_INTEGER;
    // The session/type index skips assistant and tool payloads; it is named
    // because SQLite otherwise walks the whole log in order. Only one bounded
    // candidate page is materialized at a time, plus a lookahead.
    const select = prep(`SELECT e.id, e.seq,
      CASE WHEN json_valid(e.data) THEN json_object(
        'text', e.data -> '$.text',
        'githubConflictResolution', e.data -> '$.githubConflictResolution',
        'hiddenUserMessage', e.data -> '$.hiddenUserMessage',
        'autoResume', e.data -> '$.autoResume',
        'sentBySessionId', e.data -> '$.sentBySessionId'
      ) ELSE 'null' END AS data FROM events e INDEXED BY idx_events_session_type
      INNER JOIN projections p ON p.session_id = e.session_id
      WHERE p.space_id = ? AND e.session_id = ? AND e.type = 'user/message' AND e.seq < ?
        AND (? = 0 OR (json_valid(e.data) AND e.data -> '$.sentBySessionId' IS NULL))
      ORDER BY e.seq DESC LIMIT ?`);
    // Agent-sent prompts (another chat's session.send) are navigated only when
    // no person wrote a visible one: a delegated child keeps its parent's.
    let personWrote: boolean | undefined;
    const hasPersonPrompt = (): boolean => {
      if (personWrote !== undefined) return personWrote;
      personWrote = false;
      let cursor = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = select.all(opts.spaceId, opts.sessionId, cursor, 1, 50) as unknown as Array<Pick<PromptHistoryCandidateRow, "id" | "seq" | "data">>;
        if (!rows.length) break;
        for (const row of rows) {
          if (!hidden(row.seq) && parseSessionPromptRow(row)) { personWrote = true; return true; }
        }
        cursor = rows.at(-1)!.seq;
        if (rows.length < 50) break;
      }
      return false;
    };
    while (prompts.length <= limit) {
      const rows = select.all(opts.spaceId, opts.sessionId, before, 0, limit + 1) as unknown as Array<Pick<PromptHistoryCandidateRow, "id" | "seq" | "data">>;
      if (!rows.length) break;
      for (const row of rows) {
        if (hidden(row.seq)) continue;
        const parsed = parseSessionPromptRow(row);
        if (parsed && (!parsed.agentSent || !hasPersonPrompt())) prompts.push(parsed.prompt);
        if (prompts.length > limit) break;
      }
      before = rows.at(-1)!.seq;
      if (rows.length < limit + 1) break;
    }
    const hasOlder = prompts.length > limit;
    if (hasOlder) prompts.pop();
    return Promise.resolve({ prompts, beforeSeq: hasOlder ? prompts.at(-1)!.seq : null });
  }

  async function listPromptHistory(opts: {
    spaceId: string;
    sessionId?: string;
    limit: number;
    personId?: string;
    visible?: (sessionId: string) => boolean;
  }): Promise<PromptHistoryEntryDto[]> {
    // Recall is personal: another person's prompt never comes back into this
    // person's composer. Prompts recorded before authorship stay visible.
    const otherPersons = (data: string): boolean => {
      if (opts.personId === undefined) return false;
      try {
        const author = normalizeSessionPerson((JSON.parse(data) as { author?: unknown }).author);
        return author !== undefined && author.userId !== opts.personId;
      } catch {
        return false;
      }
    };
    const openable = new Map<string, boolean>();
    const unreadable = (sid: string): boolean => {
      if (!opts.visible) return false;
      let known = openable.get(sid);
      if (known === undefined) openable.set(sid, known = opts.visible(sid));
      return !known;
    };
    const limit = clampPromptHistoryLimit(opts.limit);
    const sessionId = opts.sessionId;
    const hiders = new Map<string, (seq: number) => boolean>();
    const hidden = (sid: string, seq: number) => hiders.get(sid)?.(seq) ?? false;
    const ensureRewindHiders = (sessionIds: readonly string[]) => {
      const missing = [...new Set(sessionIds)].filter((id) => id && !hiders.has(id));
      if (missing.length === 0) return;
      const placeholders = missing.map(() => "?").join(",");
      const rows = prep(
        `SELECT e.session_id AS sessionId, e.seq, e.type, e.data
         FROM events e INDEXED BY idx_events_session_type
         CROSS JOIN projections p ON p.session_id = e.session_id
         WHERE p.space_id = ?
           AND e.session_id IN (${placeholders})
           AND e.type IN ('session/rewound', 'session/rewind-cleared')
         ORDER BY e.session_id, e.seq ASC`,
      ).all(opts.spaceId, ...missing) as unknown as RewindMarkerRow[];
      const grouped = new Map<string, RewindMarkerRow[]>();
      for (const id of missing) grouped.set(id, []);
      for (const row of rows) grouped.get(row.sessionId)!.push(row);
      for (const id of missing) hiders.set(id, rewindVisibility(grouped.get(id)!));
    };
    if (sessionId) ensureRewindHiders([sessionId]);
    // Do not json_extract() candidate payloads: SQLite JSON functions abort
    // the statement on malformed JSON, which would 500 the whole endpoint.
    const candidateSql = `e.type IN ('user/message', 'tool/call')
      AND (e.type = 'user/message' OR e.producer = 'composer-shell')`;
    const selectSql = `SELECT e.session_id AS sessionId, e.seq, e.id, e.time, e.type, e.data,
              e.rowid AS rowid, p.project_id AS projectId,
              json_extract(p.data, '$.worktreePath') AS worktreePath
       FROM events e INDEXED BY idx_events_session_type
       INNER JOIN projections p ON p.session_id = e.session_id`;
    const chunk = Math.min(200, Math.max(PROMPT_HISTORY_CHUNK, limit));
    const newestFirst: PromptHistoryEntryDto[] = [];
    type CandidateRow = PromptHistoryCandidateRow & { rowid: number };
    /** Adds the rows that are recalled; true once the limit is reached. */
    const take = (rows: readonly CandidateRow[]): boolean => {
      ensureRewindHiders(rows.map((row) => row.sessionId));
      for (const row of rows) {
        if (unreadable(row.sessionId)) continue;
        if (hidden(row.sessionId, row.seq)) continue;
        if (otherPersons(row.data)) continue;
        const entry = parsePromptHistoryCandidate(row);
        if (!entry) continue;
        newestFirst.push(entry);
        if (newestFirst.length >= limit) return true;
      }
      return false;
    };
    if (sessionId) {
      let beforeSeq: number | undefined;
      for (;;) {
        const rows = (beforeSeq === undefined
          ? prep(
              `${selectSql}
               WHERE p.space_id = ? AND e.session_id = ? AND (${candidateSql})
               ORDER BY e.seq DESC LIMIT ?`,
            ).all(opts.spaceId, sessionId, chunk)
          : prep(
              `${selectSql}
               WHERE p.space_id = ? AND e.session_id = ? AND (${candidateSql}) AND e.seq < ?
               ORDER BY e.seq DESC LIMIT ?`,
            ).all(opts.spaceId, sessionId, beforeSeq, chunk)) as unknown as CandidateRow[];
        if (rows.length === 0 || take(rows) || rows.length < chunk) break;
        beforeSeq = rows[rows.length - 1]!.seq;
      }
    } else {
      // Space scope walks prompts newest-first along `idx_events_type_time`,
      // and tool calls across the time those prompts cover. One statement over
      // `type = A OR (type = B AND producer = ...)` makes SQLite collect and
      // sort every prompt and every tool call in the database for each page.
      //
      // Each statement is cut to a number of rows before anything is filtered
      // out, with a breath between them. A person whose own prompts are few
      // sends the walk through most of the database: from disk that held the
      // whole server for tens of seconds. Nearly all of those reads are tool
      // calls looked at only for their producer, so their number is limited:
      // recall misses composer-shell commands older than that many calls,
      // never a prompt.
      type PageKey = { time: number; rowid: number };
      const newer = (a: PageKey, b: PageKey): boolean => a.time > b.time || (a.time === b.time && a.rowid > b.rowid);
      const walk = (type: "user/message" | "tool/call", upper: PageKey | undefined, lower: PageKey | undefined, max: number) => prep(
        `SELECT e.time, e.rowid AS rowid${type === "tool/call" ? ", e.producer" : ""}
         FROM events e INDEXED BY idx_events_type_time
         WHERE e.type = '${type}'
           ${upper ? "AND e.time <= ? AND (e.time < ? OR e.rowid < ?)" : ""}
           ${lower ? "AND e.time >= ? AND (e.time > ? OR e.rowid > ?)" : ""}
         ORDER BY e.time DESC, e.rowid DESC LIMIT ?`,
      ).all(
        ...(upper ? [upper.time, upper.time, upper.rowid] : []),
        ...(lower ? [lower.time, lower.time, lower.rowid] : []),
        max,
      ) as unknown as Array<PageKey & { producer?: string | null }>;
      const load = (keys: readonly PageKey[]): CandidateRow[] => (prep(
        `SELECT e.session_id AS sessionId, e.seq, e.id, e.time, e.type, e.data,
                e.rowid AS rowid, p.project_id AS projectId,
                json_extract(p.data, '$.worktreePath') AS worktreePath
         FROM json_each(?) k CROSS JOIN events e ON e.rowid = k.value
         CROSS JOIN projections p ON p.session_id = e.session_id
         WHERE p.space_id = ?`,
      ).all(JSON.stringify(keys.map((key) => key.rowid)), opts.spaceId) as unknown as CandidateRow[])
        .sort((a, b) => (newer(a, b) ? -1 : 1));
      let callsLeft = PROMPT_HISTORY_CALLS_MAX;
      let cursor: PageKey | undefined;
      walking: for (;;) {
        const found: PageKey[] = walk("user/message", cursor, undefined, chunk);
        const floor = found.length === chunk ? found.at(-1) : undefined;
        for (let from = cursor; callsLeft > 0;) {
          const calls = walk("tool/call", from, floor, Math.min(PROMPT_HISTORY_CALLS, callsLeft));
          callsLeft -= calls.length;
          found.push(...calls.filter((call) => call.producer === "composer-shell"));
          if (calls.length < PROMPT_HISTORY_CALLS) break;
          from = calls.at(-1);
          await nextTurn();
        }
        found.sort((a, b) => (newer(a, b) ? -1 : 1));
        for (let index = 0; index < found.length; index += chunk) {
          if (take(load(found.slice(index, index + chunk)))) break walking;
          await nextTurn();
        }
        if (!floor) break;
        cursor = floor;
      }
    }
    newestFirst.reverse();
    return newestFirst;
  }

  function close(): Promise<void> {
    if (closed) return Promise.resolve();
    closed = true;
    saidMarks.clear();
    saidLines.clear();
    stmts.clear();
    shapedStmts.clear();
    txStmts.clear();
    raw.close();
    return Promise.resolve();
  }

  // A process cannot know whether a previously executing operation reached
  // the network. Recover every stranded claim to durable uncertainty before
  // exposing the store to callers.
  transaction(() => recoverExecutingInTransaction());

  return {
    append,
    appendBatch,
    appendBatches,
    events,
    hasEventOfType,
    lastTurnEventType,
    latestSeq,
    latestSeqs,
    sessionsWithEventOfType,
    sessionsWithOpenRequest,
    eventBytes,
    eventsOfTypes,
    eventAt,
    workspaceReference,
    runtimeStorageReferenced,
    withRuntimeStorageLease,
    legacyWorkspaceReference,
    hasRequest,
    copyTo,
    publishChildSession,
    upsertProjection,
    spaceOfSession,
    adoptSessionsIntoSpace,
    adoptLabelsIntoSpace,
    createSessionWatch,
    sessionWatch,
    sessionWatches,
    sessionWatchStopsAfter,
    updateSessionWatch,
    deleteSessionWatch,
    sessionWatchObservationDelivered,
    patchProjection,
    projection,
    projections,
    summaries,
    exportJsonl,
    prepareOperation,
    prepareSessionCreate,
    operation,
    operations,
    claimOperation,
    replayUnknownOperation,
    settleOperation,
    transitionRuntimeEpoch,
    recoverExecutingOperations,
    sessionsWithUnknownOperation,
    recoverRestartInterruptedTurns,
    enqueue,
    queueList,
    queueEdit,
    queueReorder,
    queueRemove,
    queueWaiting,
    takeNotices,
    foldNotices,
    queueShift,
    reserveQueueHead,
    queueReservation,
    confirmQueueReservation,
    releaseQueueReservation,
    chooseResponseIntent,
    responseIntent,
    settleResponseIntent,
    ingestObservation,
    ingestSnapshot,
    observationCheckpoint,
    observationCheckpoints,
    observationCursor,
    startReconciliation,
    reconciliation,
    settleReconciliation,
    prepareSessionDeletion,
    deletionTombstone,
    sessionDeleted,
    hasDeletionTombstone,
    retireDeletionTombstone,
    deleteSession,
    deleteProjection,
    folderList,
    folderProject,
    folderCreate,
    folderUpdate,
    folderRemove,
    labelList,
    labelCreate,
    labelUpdate,
    labelRemove,
    attentionFor,
    setReadCursor,
    unreadFor,
    personStates,
    pinnedSessionIds,
    setPersonReadCursor,
    savePersonDraft,
    setPersonPin,
    setPersonMentionSeq,
    setPersonMute,
    setPersonArchived,
    personMessageByOperation,
    conversationByClientOperation,
    directConversation,
    searchEventText,
    searchMessages,
    said,
    searchSaid,
    saidDays,
    listPromptHistory,
    listSessionPrompts,
    profileList,
    profileGet,
    profileCreate,
    profileUpdate,
    profileRemove,
    close,
  };
}

// ------------------------------------------------------------- row mapping

/** Rows per slice of an unbounded event read: ~10 ms of scan + parse. */
const FULL_READ_CHUNK = 1000;

/** The most events of the asked types a chat may hold to be read by type: one page.
 *  Beyond it, reading them one by one from disk costs more than walking the log. */
const TYPED_READ_ROWS = 500;

interface Row {
  session_id: string;
  seq: number;
  id: string;
  time: number;
  type: string;
  data: string;
  ignorable: number;
  surface_op: string | null;
  source_seqs: string | null;
  producer: string | null;
  v: number;
}

function rowToEvent(r: Row): SessionEvent {
  const event: SessionEvent = {
    id: r.id,
    sessionId: r.session_id,
    seq: Number(r.seq),
    time: Number(r.time),
    type: r.type,
    data: JSON.parse(r.data) as JsonObject,
    v: 1,
  };
  if (r.ignorable) event.ignorable = true;
  if (r.surface_op !== null) event.surfaceOp = r.surface_op as "append" | "replace";
  if (r.source_seqs !== null) event.sourceEventSeqs = JSON.parse(r.source_seqs) as number[];
  if (r.producer !== null) event.producerPlugin = r.producer;
  return event;
}

// ------------------------------------------------------------- deriveMessages

export interface ActiveRewind {
  markerSeq: number;
  atSeq: number;
  restoredText?: string;
}

/** Latest unresolved rewind marker. Replaced clears and redo clears both resolve it. */
export function activeRewind(events: readonly SessionEvent[]): ActiveRewind | null {
  let active: ActiveRewind | null = null;
  for (const ev of events) {
    if (ev.type === "session/rewound") {
      const atSeq = Number((ev.data as { atSeq?: unknown }).atSeq);
      if (Number.isSafeInteger(atSeq) && atSeq > 0) {
        const restored = (ev.data as { restoredText?: unknown }).restoredText;
        active = {
          markerSeq: ev.seq,
          atSeq,
          ...(typeof restored === "string" ? { restoredText: restored } : {}),
        };
      }
      continue;
    }
    if (ev.type === "session/rewind-cleared" && active) {
      const rewindSeq = Number((ev.data as { rewindSeq?: unknown }).rewindSeq);
      if (!Number.isSafeInteger(rewindSeq) || rewindSeq === active.markerSeq) active = null;
    }
  }
  return active;
}

/** Composer seed for the active rewind marker: the hidden target's exact
 *  `raw ?? text` plus attachments. Null when no rewind is active. */
export function rewindDraft(events: readonly SessionEvent[]): { text: string; attachments: AttachmentRef[] } | null {
  const eff = effectiveHistory(events);
  if (!eff.rewind) return null;
  const target = eff.hidden.find((ev) => ev.seq === eff.rewind!.atSeq && ev.type === "user/message");
  if (!target) return null;
  const d = target.data as { raw?: unknown; text?: unknown; attachments?: unknown };
  const text = typeof d.raw === "string" ? d.raw : typeof d.text === "string" ? d.text : "";
  const attachments = Array.isArray(d.attachments) ? (d.attachments as AttachmentRef[]) : [];
  return { text, attachments };
}

export function deriveMessages(events: SessionEvent[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  const emittedAssistantParts = new Set<string>();
  const visibleEvents = effectiveHistory(events).events;
  // Package context the next prompt carried in its recovery context (see
  // pendingPackageContext) is already part of that prompt's text.
  const deliveredPackageContext = new Set<number>();
  // A carried person message is delivered inside the same package-context
  // block, so it disappears from model history the same way when the next
  // prompt's recovery context already contains the block.
  const deliveredPersonMessage = new Set<number>();
  let nextPromptCarriesPackageContext = false;
  for (let index = visibleEvents.length - 1; index >= 0; index -= 1) {
    const ev = visibleEvents[index]!;
    if (ev.type === "user/message") {
      const context = (ev.data as { recoveryContext?: unknown }).recoveryContext;
      nextPromptCarriesPackageContext = typeof context === "string" && context.includes(PACKAGE_CONTEXT_OPEN);
    } else if (ev.type === "package/context" && nextPromptCarriesPackageContext) {
      deliveredPackageContext.add(ev.seq);
    } else if (ev.type === "person/message" && nextPromptCarriesPackageContext) {
      deliveredPersonMessage.add(ev.seq);
    }
  }

  // Consecutive parts from the same role merge into one message.
  const push = (role: ModelMessage["role"], part: ModelMessage["parts"][number]) => {
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(part);
    else out.push({ role, parts: [part] });
  };
  const pushText = (role: ModelMessage["role"], text: string) => push(role, { type: "text", text });

  // Attachments ride the same user message so replay/fork keeps them adjacent
  // to the text the model saw. Malformed rows are skipped, never thrown.
  const pushUserFiles = (attachments: unknown) => {
    if (!Array.isArray(attachments)) return;
    for (const raw of attachments) {
      const a = raw as {
        name?: unknown;
        mime?: unknown;
        path?: unknown;
        url?: unknown;
        range?: unknown;
        kind?: unknown;
        browserContext?: unknown;
      };
      if (a.kind === "browser-context") {
        const ctx = a.browserContext as BrowserContext | undefined;
        if (ctx && typeof ctx === "object" && typeof ctx.url === "string") {
          push("user", { type: "text", text: formatBrowserContextForModel(ctx) });
          const shot = ctx.crop ?? ctx.screenshot;
          if (shot?.localPath && shot.mime.startsWith("image/")) {
            push("user", {
              type: "file",
              name: typeof a.name === "string" ? a.name : "browser-capture",
              mime: shot.mime,
              path: shot.localPath,
            });
          }
        }
        continue;
      }
      if (typeof a?.name !== "string" || typeof a?.mime !== "string") continue;
      const range = Array.isArray(a.range) && a.range.length === 2
        && Number.isSafeInteger(a.range[0]) && Number.isSafeInteger(a.range[1])
        ? [Number(a.range[0]), Number(a.range[1])] as [number, number]
        : undefined;
      push("user", {
        type: "file",
        name: a.name,
        mime: a.mime,
        ...(typeof a.path === "string" ? { path: a.path } : {}),
        ...(typeof a.url === "string" ? { url: a.url } : {}),
        ...(range ? { range } : {}),
      });
    }
  };

  for (const ev of visibleEvents) {
    // `person/message` is not a model-visible event on its own: only one the
    // author explicitly carried reaches the model, and only as reference text
    // once (the next prompt's recovery context owns the delivery). A
    // non-carried people message never enters model history.
    if (ev.type === "person/message") {
      if (deliveredPersonMessage.has(ev.seq)) continue;
      const carried = ev.data as {
        text?: unknown; author?: unknown; carryToAgent?: unknown; hiddenUserMessage?: unknown; autoResume?: unknown;
      };
      if (carried.carryToAgent !== true) continue;
      const author = carried.author as { userId?: unknown; name?: unknown } | undefined;
      const authorName = (typeof author?.name === "string" && author.name.trim())
        || (typeof author?.userId === "string" && author.userId)
        || "a person";
      const text = typeof carried.text === "string" ? carried.text : "";
      if (text.trim()) pushText("user", `Message from ${authorName}: ${text}`);
      continue;
    }
    if (!MODEL_VISIBLE_TYPES.includes(ev.type as (typeof MODEL_VISIBLE_TYPES)[number])) {
      continue;
    }
    if (ev.ignorable) continue;

    const d = ev.data as Record<string, JsonObject>;
    switch (ev.type) {
      case "user/message":
        pushText(
          "user",
          recoveredUserText(
            String(d.text ?? ""),
            typeof d.recoveryContext === "string" ? d.recoveryContext : undefined,
          ),
        );
        pushUserFiles(d.attachments);
        break;
      case "assistant/message": {
        const partId = d.partId;
        if (typeof partId === "string" && partId) {
          if (emittedAssistantParts.has(partId)) break;
          emittedAssistantParts.add(partId);
        }
        const text = String(d.text ?? "");
        const reasoning = d.reasoning === undefined ? undefined : String(d.reasoning);
        if (reasoning) push("assistant", { type: "reasoning", text: reasoning });
        // Reasoning-only final records carry text:"" — an empty text part must
        // not become an ordinary answer bubble in model history.
        if (text !== "") pushText("assistant", text);
        break;
      }
      case "tool/call":
        push("assistant", {
          type: "tool-call",
          callId: String(d.callId ?? ""),
          tool: String(d.tool ?? ""),
          input: (d.input as JsonObject) ?? {},
        });
        break;
      case "tool/result":
      case "tool/error":
        push("tool", {
          type: "tool-result",
          callId: String(d.callId ?? ""),
          tool: String(d.tool ?? ""),
          output: String((ev.type === "tool/error" ? d.error : d.output) ?? ""),
          isError: ev.type === "tool/error",
        });
        break;
      case "question/asked": {
        const questions = Array.isArray(d.questions) ? (d.questions as JsonObject[]) : [];
        const summary = questions.map((q) => String(q.text ?? q.question ?? "")).filter(Boolean).join("; ");
        if (summary) pushText("assistant", summary);
        break;
      }
      case "question/answered": {
        const answers = d.answers as JsonObject | undefined;
        const text = answers !== undefined ? JSON.stringify(answers) : "";
        if (text) pushText("user", text);
        break;
      }
      case "package/attached":
      case "package/context": {
        if (deliveredPackageContext.has(ev.seq)) break;
        const titleRaw = String(d.title ?? "").trim();
        const title = titleRaw || "Attached context";
        const text = String(d.text ?? "");
        const subtitleRaw = String(d.subtitle ?? "").trim();
        const subtitle = subtitleRaw ? ` (${subtitleRaw})` : "";
        const body = text.trim() ? `${title}${subtitle}\n${text}` : `${title}${subtitle}`;
        if (body.trim()) pushText("user", body);
        break;
      }
    }
  }

  return out;
}

export interface RuntimeEpochRecoveryPlan {
  epoch: number;
  markerSeq: number;
  recoveryContext: string;
  goalRestored: boolean;
  pinnedSourceSeqs: number[];
  omittedMessages: number;
  omittedPins: number;
  omittedKnowledge: number;
  omittedSummaries: number;
  shortenedMessages: number;
  sectionsCapped: string[];
  sectionChars: {
    intent: number;
    durable: number;
    summaries: number;
    work: number;
    dialogue: number;
  };
}

export interface PlanRuntimeEpochRecoveryInput {
  workspace?: import("./continuity.ts").ContinuityWorkspace;
  events: readonly SessionEvent[];
  operations: readonly DurableOperation[];
  heldQueueIds?: ReadonlySet<string>;
  includeWorkflow?: boolean;
  /** Diagnostics may recompute stats after a confirmed restore. */
  includeRestored?: boolean;
  /** Removes secrets the host knows about from what the recovery text selects. */
  sanitize?: (text: string) => string;
  /** The target harness's budget (`resolveEpochRecoveryLimits`). Only a runtime
   *  recovery and a replacement on the same harness (rewind, manual restart) use
   *  it: real switches, forks, Snapshots and compaction keep the default. */
  limits?: HarnessRecoveryLimits;
  /** This chat's id, when its agent can read its own history with the `polyth`
   *  tool without an approval; the block then says how. */
  historySessionId?: string;
  workflow?: {
    objective?: string;
    pinned?: readonly PinnedMessageContext[];
    behavior?: string;
    agent?: string;
  };
}

const UNSAFE_TURN_STATES = new Set(["prepared", "executing", "unknown", "fenced"]);

const isQuestionCard = (event: SessionEvent): boolean =>
  event.type === "question/asked" || event.type === "question/answered";

/** Confirmed, rewind-effective events that may feed epoch recovery. */
export function selectConfirmedEpochRecoveryEvents(input: {
  events: readonly SessionEvent[];
  operations: readonly DurableOperation[];
  heldQueueIds?: ReadonlySet<string>;
  markerSeq: number;
  /** Keep `question/*` events, which the dialogue otherwise never carries. */
  questionCards?: boolean;
}): SessionEvent[] {
  const heldQueueIds = input.heldQueueIds ?? new Set<string>();
  const epochMarkers = input.events.filter((event) => event.type === "runtime/epoch-replaced");
  const markerSeqs = epochMarkers.map((event) => event.seq);
  const endingMarkerSeq = (eventSeq: number): number | undefined =>
    markerSeqs.find((markerSeq) => markerSeq > eventSeq);
  const unsafeCutByMarker = new Map<number, number>();
  const markUnsafe = (eventSeq: number): void => {
    const endingMarker = endingMarkerSeq(eventSeq);
    if (endingMarker === undefined) return;
    unsafeCutByMarker.set(
      endingMarker,
      Math.min(unsafeCutByMarker.get(endingMarker) ?? eventSeq, eventSeq),
    );
  };
  const operationByOwnerSeq = new Map(
    input.operations
      .filter((operation) => operation.ownerEventSeq !== undefined)
      .map((operation) => [operation.ownerEventSeq!, operation]),
  );
  const orphanUnsafe = input.operations.some((operation) =>
    operation.mutationKind === "turn-submit"
    && UNSAFE_TURN_STATES.has(operation.state)
    && operation.ownerEventSeq === undefined);
  for (const ownerEventSeq of input.operations
    .filter((operation) =>
      operation.mutationKind === "turn-submit"
      && UNSAFE_TURN_STATES.has(operation.state)
      && operation.ownerEventSeq !== undefined)
    .map((operation) => operation.ownerEventSeq!)) {
    markUnsafe(ownerEventSeq);
  }
  for (const event of input.events) {
    if (
      event.type === "user/message"
      && heldQueueIds.has(String((event.data as { queueId?: unknown }).queueId ?? ""))
    ) {
      markUnsafe(event.seq);
    }
    if (
      orphanUnsafe
      && event.type === "user/message"
      && event.seq < input.markerSeq
      && !operationByOwnerSeq.has(event.seq)
    ) {
      markUnsafe(event.seq);
    }
  }
  // Only content before the marker is dialogue this leg was not given, but a
  // rewind and its clear apply wherever they sit: a rewind whose replacement
  // was prepared and then restored puts its tail back after the marker, and a
  // rewind made on a leg that has had no prompt yet hides a tail before it.
  const effective = effectiveHistory(input.events.filter((event) =>
    event.seq < input.markerSeq
    || event.type === "session/rewound"
    || event.type === "session/rewind-cleared")).events
    .filter((event) => event.seq < input.markerSeq);
  return effective
    .filter((event) => {
      const endingMarker = endingMarkerSeq(event.seq);
      const unsafeCut = endingMarker === undefined
        ? undefined
        : unsafeCutByMarker.get(endingMarker);
      return unsafeCut === undefined || event.seq < unsafeCut;
    })
    .filter((event) => {
      const owner = operationByOwnerSeq.get(event.seq);
      return !owner || owner.state === "confirmed";
    })
    .filter((event) => input.questionCards === true || !isQuestionCard(event))
    .map((event) => {
      if (event.type !== "user/message") return event;
      const {
        recoveryContext: _recoveryContext,
        compactionRecovery: _compactionRecovery,
        runtimeEpochRecovery: _runtimeEpochRecovery,
        contextPressure: _contextPressure,
        ...data
      } = event.data as Record<string, unknown>;
      return { ...event, data: data as JsonObject };
    });
}

const latestEpochMarker = (events: readonly SessionEvent[]): SessionEvent | undefined =>
  events.findLast((event) => event.type === "runtime/epoch-replaced" || event.type === "session/snapshot-imported");

/** An epoch whose native session was created as an exact copy of the released
 *  leg's history (a rewind replacement on a runtime that can fork its own
 *  transcript). Nothing was lost, so nothing is recovered into its prompt. */
const epochCopiedNativeHistory = (marker: SessionEvent): boolean =>
  marker.type === "runtime/epoch-replaced" && (marker.data as { history?: unknown }).history === "copied";

/** True while the newest runtime epoch still owes its first confirmed prompt the
 *  recovered context. Costs one pass over the events and no copying, so an
 *  ordinary send after a switch pays for nothing it will not use. */
export function runtimeEpochRecoveryPending(
  events: readonly SessionEvent[],
  operations: readonly DurableOperation[],
): boolean {
  const marker = latestEpochMarker(events);
  if (!marker || epochCopiedNativeHistory(marker)) return false;
  const epoch = marker.type === "session/snapshot-imported"
    ? 0
    : Number((marker.data as { new?: { epoch?: unknown } }).new?.epoch);
  const operationByOwnerSeq = new Map(
    operations
      .filter((operation) => operation.ownerEventSeq !== undefined)
      .map((operation) => [operation.ownerEventSeq!, operation]),
  );
  return !events.some((event) => {
    if (event.type !== "user/message") return false;
    const metadata = (event.data as {
      runtimeEpochRecovery?: { markerSeq?: unknown; epoch?: unknown };
    }).runtimeEpochRecovery;
    return Number(metadata?.markerSeq) === marker.seq
      && Number(metadata?.epoch) === epoch
      && operationByOwnerSeq.get(event.seq)?.state === "confirmed";
  });
}

export function planRuntimeEpochRecovery(
  input: PlanRuntimeEpochRecoveryInput,
): RuntimeEpochRecoveryPlan | null {
  const marker = latestEpochMarker(input.events);
  if (!marker || epochCopiedNativeHistory(marker)) return null;
  const snapshot = marker.type === "session/snapshot-imported";
  const epoch = snapshot ? 0 : Number((marker.data as { new?: { epoch?: unknown } }).new?.epoch);
  if (!Number.isSafeInteger(epoch) || (!snapshot && epoch <= 0)) return null;
  if (!input.includeRestored && !runtimeEpochRecoveryPending(input.events, input.operations)) return null;

  const includeWorkflow = input.includeWorkflow !== false;
  // A Polyth compaction records its summary right after the fresh leg it
  // started; that summary already folds in every earlier one.
  const compaction = snapshot ? undefined : polythCompactionForEpoch(input.events, marker.seq);
  const after = input.events.filter((event) => event.seq > marker.seq);
  const switched = marker.data.reason === "harness-switch" && !replacedOnSameHarness(marker, after);
  const limits = snapshot || compaction || switched ? undefined : input.limits;
  const large = limits !== undefined && limits.maxChars > EPOCH_RECOVERY_MAX_CHARS;
  const confirmed = selectConfirmedEpochRecoveryEvents({
    events: input.events,
    operations: input.operations,
    heldQueueIds: input.heldQueueIds,
    markerSeq: marker.seq,
    questionCards: large,
  });
  const safeEvents = large ? confirmed.filter((event) => !isQuestionCard(event)) : confirmed;
  const spoken = large ? withQuestionCards(confirmed) : safeEvents;
  const because = snapshot || compaction
    ? undefined
    : replacedBecause(marker, after);
  const safeSeqs = new Set(safeEvents.map((event) => event.seq));
  const objective = includeWorkflow
    ? (input.workflow?.objective?.trim() || activeObjectiveFromEvents(safeEvents) || undefined)
    : undefined;
  const pinned = includeWorkflow
    ? (input.workflow?.pinned ?? activePinnedMessages(safeEvents))
      .filter((pin) => safeSeqs.has(pin.sourceEventSeq))
    : [];
  const built = buildRuntimeEpochRecoveryContext({
    epoch,
    markerSeq: marker.seq,
    ...(snapshot ? { reason: marker.data.mode === "fork" ? "fork" as const : "snapshot" as const, workspace: input.workspace } : compaction ? { reason: "compaction" as const, workspace: input.workspace } : marker.data.reason === "harness-switch" ? { reason: switched ? "harness-switch" as const : "harness-restart" as const, workspace: input.workspace } : {}),
    dialogue: dialogueFromMessages(deriveMessages(spoken), large ? personTexts(spoken) : undefined),
    ...(because ? { replacedBecause: because } : {}),
    ...(input.historySessionId ? { historySessionId: input.historySessionId } : {}),
    ...(objective ? { objective } : {}),
    pinned,
    ...(input.workflow?.behavior ? { behavior: input.workflow.behavior } : {}),
    ...(input.workflow?.agent ? { agent: input.workflow.agent } : {}),
    knowledge: attachedKnowledge(safeEvents),
    summaries: compaction ? [compaction.summary] : compactionSummariesFromEvents(safeEvents),
    work: workStateFromEvents(safeEvents),
  }, { ...(input.sanitize ? { sanitize: input.sanitize } : {}), ...(limits ? { limits } : {}) });
  return {
    epoch,
    markerSeq: marker.seq,
    recoveryContext: built.recoveryContext,
    goalRestored: built.goalRestored,
    pinnedSourceSeqs: built.pinnedSourceSeqs,
    omittedMessages: built.omittedMessages,
    omittedPins: built.omittedPins,
    omittedKnowledge: built.omittedKnowledge,
    omittedSummaries: built.omittedSummaries,
    shortenedMessages: built.shortenedMessages,
    sectionsCapped: built.sectionsCapped,
    sectionChars: built.sectionChars,
  };
}
