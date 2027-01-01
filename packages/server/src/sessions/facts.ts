import { CONTEXT_PRESSURE_LEVELS } from "@polyth/session";
import { SESSION_START_FAILED_EVENT, type DurableOperation, type ModelRef, type RewindFilesOutcome, type RuntimeLaunchSelection, type SessionEvent, type SessionProjection, type SessionWait } from "@polyth/contracts";

/** `pendingContextPressure(log, fraction)` over the announced level. */
export const factsPendingContextPressure = (announced: number, fraction: number | undefined): number | null => {
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const level = CONTEXT_PRESSURE_LEVELS.filter((value) => fraction >= value).at(-1);
  if (level === undefined) return null;
  return level > announced ? level : null;
};

/** `runtimeEpochRecoveryPending(log, operations)`. */
export const factsEpochRecoveryPending = (
  marker: SessionEvent | undefined,
  restores: ReadonlyMap<number, ReadonlyArray<{ seq: number; epoch: number }>>,
  operations: readonly DurableOperation[],
): boolean => {
  if (!marker) return false;
  const epoch = marker.type === "session/snapshot-imported"
    ? 0
    : Number((marker.data as { new?: { epoch?: unknown } }).new?.epoch);
  const operationByOwnerSeq = new Map(
    operations
      .filter((operation) => operation.ownerEventSeq !== undefined)
      .map((operation) => [operation.ownerEventSeq!, operation]),
  );
  return !(restores.get(marker.seq) ?? []).some((claim) =>
    claim.epoch === epoch && operationByOwnerSeq.get(claim.seq)?.state === "confirmed");
};

export const openTurnFromEvents = (
  events: readonly SessionEvent[],
): { turnId: string; abortRequested: boolean } | undefined => {
  let open: { turnId: string; abortRequested: boolean } | undefined;
  for (const event of events) {
    if (event.type === "turn/started") {
      const turnId = (event.data as { turnId?: unknown }).turnId;
      open = typeof turnId === "string" && turnId
        ? { turnId, abortRequested: false }
        : undefined;
    } else if (event.type === "turn/abort-requested" && open) {
      open.abortRequested = true;
    } else if (event.type === "turn/stopped") {
      open = undefined;
    }
  }
  return open;
};

// A durable terminal event is enough to admit a follow-up after a stopped
// turn, even if the backend cannot provide a comparable reconciliation
// watermark. Unresolved runtime operations remain a separate hard block.
export const hasPersistedStoppedTurn = (events: readonly SessionEvent[]): boolean => {
  let lastTurnEvent: SessionEvent | undefined;
  for (const event of events) {
    if (event.type === "turn/started" || event.type === "turn/stopped") {
      lastTurnEvent = event;
    }
  }
  return lastTurnEvent?.type === "turn/stopped";
};

export const clipWaitText = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;

export const withWaits = (projection: SessionProjection, waits: SessionWait[] | undefined): SessionProjection => {
  const { waits: _previous, ...rest } = projection;
  return waits ? { ...rest, waits } : rest;
};

export const delegatedChildHasWork = (events: readonly SessionEvent[]): boolean => events.some((event) =>
  event.type === SESSION_START_FAILED_EVENT
  || event.type.startsWith("assistant/")
  || event.type.startsWith("tool/")
  || event.type.startsWith("question/")
  || event.type.startsWith("permission/")
  || event.type.startsWith("secret/"));

// Stable delegated children have already crossed their settlement
// boundary.  Reading their transcript on every session-list poll turns the
// memory reconciler's 750ms cadence into an O(all child history) hot loop.
// Failed children remain candidates so an empty failed creation can still
// be fenced and removed.
export const needsDelegatedSettlement = (projection: SessionProjection): boolean =>
  Boolean(projection.parentId)
  && (projection.status === "working"
    || projection.status === "reconciling"
    || projection.status === "unknown"
    || projection.status === "failed");

// A delivered prompt whose turn ended in a recorded provider/runtime error
// (e.g. `rate-limited`) is not content-free: that error is the only trace
// the user has of why the delegated work never ran, and the parent learned
// of it only asynchronously. Such a child stays visible as failed.
export const delegatedChildRecordedFailure = (events: readonly SessionEvent[]): boolean =>
  events.some((event) => event.type === "user/message")
  && events.some((event) => event.type === "turn/failed"
    || (event.type === "turn/stopped"
      && (event.data as { reason?: unknown } | null)?.reason === "error"));

export const answeredWork = (event: SessionEvent): { text: boolean; tool: boolean } => ({
  text: event.type === "assistant/message" && typeof (event.data as { text?: unknown }).text === "string"
    && Boolean(((event.data as { text: string }).text).trim()),
  tool: event.type === "tool/call" || event.type === "tool/started" || event.type === "tool/result" || event.type === "tool/error",
});

/** The prompt a retry chain belongs to: the newest user message that is not
 *  an auto-resume replay of an earlier one. A resend appends a new hidden
 *  user message, so the chain anchor — not the current send target — is what
 *  keeps one attempt budget across resends. */
export const retryChainAnchorSeq = (events: readonly SessionEvent[]): number | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type !== "user/message") continue;
    const data = event.data as { autoResume?: unknown; githubConflictResolution?: unknown };
    if (data.githubConflictResolution === true) continue;
    if (data.autoResume !== true) return event.seq;
  }
  return undefined;
};

export const stateComparison = (
  value: unknown,
): { domain: string; order: number } | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const comparison = (value as { comparison?: unknown }).comparison;
  if (!comparison || typeof comparison !== "object" || Array.isArray(comparison)) {
    return undefined;
  }
  const { domain, order } = comparison as { domain?: unknown; order?: unknown };
  return typeof domain === "string"
    && domain.length > 0
    && typeof order === "number"
    && Number.isFinite(order)
    ? { domain, order }
    : undefined;
};

export const turnCancelled = (): Error => Object.assign(
  new Error("Turn cancelled before dispatch."),
  { code: "turn-cancelled", status: 409 },
);

/** The source projection without what a fork never inherits. The source's
 *  draft, pin, acting person, automation origin and opener are someone else's, and
 *  everything tied to the source's running work stays with the source: a
 *  scheduled resend, a retry chain, a pause, a harness move, background
 *  work, a released execution or a suggested next prompt. A child that
 *  inherited them would look busy, show a countdown or resend on its own
 *  the moment it opened. What the source spent, the source spent: a fork
 *  counts its own from nothing. */
export function forkableProjection(proj: SessionProjection) {
  const {
    draft: _draft, draftUpdatedAt: _draftUpdatedAt, draftAttachments: _draftAttachments, pinned: _pinned, actor: _actor, origin: _origin, openedBy: _openedBy, delegated: _delegated,
    harnessTransition: _harnessTransition, runtimeControl: _runtimeControl,
    resume: _resume, releasedExecution: _releasedExecution, paused: _paused,
    autoRetry: _autoRetry, backgroundWork: _backgroundWork, promptSuggestion: _promptSuggestion,
    tokenTotals: _tokenTotals, costTotal: _costTotal,
    // The source's move receipt is its own: a fork was never moved, so
    // carrying `projectMove` would publish a false move and let the
    // startup reconciler act on a receipt that does not belong to the child.
    projectMove: _projectMove,
    // The parent's idle recap is pinned to the parent's log (`atSeq`); the
    // fork starts a fresh one, so carrying it would show a foreign summary.
    assist: _assist,
    ...forkable
  } = proj;
  return forkable;
}

/** The files outcome the active marker recorded, when it put files back. */
export const rolledBackFiles = (events: readonly SessionEvent[], markerSeq: number): RewindFilesOutcome | undefined => {
  const marker = events.find((event) => event.seq === markerSeq && event.type === "session/rewound");
  const files = (marker?.data as { files?: RewindFilesOutcome } | undefined)?.files;
  return files?.mode === "restored" && files.undo && files.rolled && (files.paths?.length ?? 0) > 0 ? files : undefined;
};

export const launchSelectionMatches = (
  launch: RuntimeLaunchSelection,
  model: ModelRef | undefined,
  agent: string | undefined,
): boolean => {
  if (agent !== undefined && launch.agent !== agent) return false;
  if (!model) return true;
  if (!launch.model
    || model.providerID !== launch.model.providerID
    || model.modelID !== launch.model.modelID) return false;
  // An unstated effort inherits the launched one (adapters compare the same
  // way); only an explicit different effort needs a fresh native leg.
  return model.variant === undefined || model.variant === launch.model.variant;
};
