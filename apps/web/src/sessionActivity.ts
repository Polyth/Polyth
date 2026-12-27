import type { HarnessSelection, ModelRef, SessionEvent, SessionProjection } from "@polyth/contracts";
import type { RenderModel, TurnState } from "./reduce.ts";

/** The presentation-only prompt state needed to resolve the activity dock. */
interface PendingActivitySend {
  model?: ModelRef;
  harness?: HarnessSelection;
  delivery?: "steer" | "interrupt" | "normal";
}

export type SessionActivitySession = Pick<
  SessionProjection,
  "status" | "resolvedHarnessId" | "runtimeLeg" | "harnessTransition" | "model"
>;

export type SessionActivityTurn = Pick<
  TurnState,
  "status" | "model" | "harnessId" | "runtimeLegId" | "beforeWindow"
>;

interface SessionActivityState {
  /** True when the live dock owns the activity zone. */
  working: boolean;
  /** True when a submitted prompt owns the startup handoff. */
  awaitingTurn: boolean;
  pendingSend?: PendingActivitySend;
  /** Model for the currently visible activity, never a stale previous turn. */
  model?: ModelRef;
  /** Harness that owns the visible activity or startup handoff. */
  harnessId?: string;
}

const sameIdentityOrUnknown = (expected: string | undefined, actual: string | undefined): boolean =>
  expected === undefined || actual === undefined || expected === actual;

function pinnedHarnessId(selection: HarnessSelection | undefined): string | undefined {
  return selection?.mode === "pinned" ? selection.harnessId : undefined;
}

/** The old runtime let the chat go and the next one has not taken it yet, so
 *  no turn runs whatever an earlier projection or event says. */
function runtimeHandedOff(
  session: Pick<SessionProjection, "status" | "harnessTransition"> | null | undefined,
): boolean {
  const phase = session?.harnessTransition?.phase;
  return session?.status === "epoch-pending" || phase === "released" || phase === "failed";
}

/** What the projection says of a running turn. The server keeps it from the
 *  whole log, so it also speaks for events this client has not loaded. */
export function projectedTurn(
  session: Pick<SessionProjection, "status" | "harnessTransition"> | null | undefined,
): "working" | "waiting" | undefined {
  if (runtimeHandedOff(session)) return undefined;
  return session?.status === "working" || session?.status === "waiting" ? session.status : undefined;
}

/**
 * The running turn whose `turn/started` lies before the loaded events.
 *
 * A chat holds only the newest part of its log, and one long turn outgrows it.
 * The replay then knows no turn at all, and a busy chat read as idle: Send in
 * place of Queue and Stop, an answer footer over work still under way. The
 * projection fills that one gap. A turn boundary among the loaded events always
 * outranks it, because the projection can lag the log.
 */
export function turnBeforeWindow(
  model: Pick<RenderModel, "turn" | "keepAliveTurn" | "messages">,
  /** Undefined until the chat's first events arrive. */
  events: readonly Pick<SessionEvent, "seq">[] | undefined,
  projected: ReturnType<typeof projectedTurn>,
  startedAt?: number,
): TurnState | undefined {
  if (!projected || model.turn || model.keepAliveTurn) return undefined;
  const wholeLog = events !== undefined && (events[0]?.seq ?? 1) <= 1;
  if (wholeLog) return undefined;
  // A chat also waits with no turn running (a subagent's request, a question
  // left open). Agent output with no stop after it proves that one is.
  if (projected === "waiting"
    && !model.messages.some((message) => message.kind === "assistant" || message.kind === "tool")) return undefined;
  return { turnId: "", status: "working", beforeWindow: true, ...(startedAt === undefined ? {} : { startedAt }) };
}

/**
 * The server admitted the newest prompt (its `user/message` retired the local
 * echo) but the runtime has not started its turn yet. The projection reads
 * `working` only from `turn/started`, so on a cold harness this gap lasted 15 s
 * and more with no activity at all: no echo, no dock, an idle-looking chat.
 * Only an idle or reconciling session qualifies; a failed, unknown or
 * epoch-pending one owes no turn, and a started or ended turn answers it.
 */
export function admittedPromptAwaitingTurn(
  newest: { kind: string; time: number } | undefined,
  turn: { startedAt?: number; stoppedAt?: number } | null | undefined,
  status: SessionProjection["status"] | undefined,
): boolean {
  if (newest?.kind !== "user") return false;
  if (status !== "idle" && status !== "reconciling") return false;
  return (turn?.startedAt ?? Number.NEGATIVE_INFINITY) < newest.time
    && (turn?.stoppedAt ?? Number.NEGATIVE_INFINITY) < newest.time;
}

/** What a prompt is waiting for before its turn starts, in the order the
 *  server works through it. Every stage is a fact the client already holds
 *  (the spawn record, the projection's harness transition, the local echo),
 *  so the line never claims a step the server is not in. */
export type StartupStage = "spawning" | "rewinding" | "restarting" | "preparing" | "starting";

export function startupStageOf(input: {
  spawning: boolean;
  session: Pick<SessionActivitySession, "status" | "harnessTransition"> | null | undefined;
  /** The prompt is still a local echo: the server has not admitted it. */
  pendingSend: boolean;
  /** The chat has a rewind the send is committing. */
  rewindPending: boolean;
}): StartupStage {
  if (input.spawning) return "spawning";
  // The native process is being replaced: after a rewind to put the agent
  // back at that point, otherwise for a restart or a harness change.
  if (input.session?.harnessTransition || input.session?.status === "epoch-pending") {
    return input.rewindPending ? "rewinding" : "restarting";
  }
  return input.pendingSend ? "preparing" : "starting";
}

/**
 * Resolve the one activity owner for a session.
 *
 * The event reducer and projection stream are intentionally separate. During a
 * harness epoch switch the old turn can therefore remain in the render cache
 * after the projection has released its runtime. Keep both startup and live
 * surfaces on this resolver so that stale turns cannot revive the old model or
 * make two docks visible during the handoff.
 */
export function resolveSessionActivity(
  session: SessionActivitySession | null | undefined,
  turn: SessionActivityTurn | null | undefined,
  pendingSends: readonly PendingActivitySend[],
  /** See `admittedPromptAwaitingTurn`. */
  admittedAwaitingTurn = false,
): SessionActivityState {
  const pendingSend = pendingSends.at(-1);
  const transition = session?.harnessTransition;
  const runtimeHandoff = runtimeHandedOff(session);

  // A turn is current only while its runtime leg still owns the projection.
  // Missing identity fields remain compatible with legacy events, but once a
  // provider supplies either identity a mismatched old turn is fenced out.
  const currentTurnWorking = turn?.status === "working"
    && !runtimeHandoff
    && sameIdentityOrUnknown(session?.runtimeLeg?.id, turn.runtimeLegId)
    && sameIdentityOrUnknown(session?.resolvedHarnessId, turn.harnessId);
  const projectionWorking = session?.status === "working" && !runtimeHandoff;
  const working = projectionWorking || currentTurnWorking;
  const awaitingTurn = (pendingSend !== undefined || admittedAwaitingTurn) && !working;

  const pendingHarnessId = pinnedHarnessId(pendingSend?.harness);
  const pendingSwitchTarget = pendingSend && transition ? transition.targetHarnessId : undefined;
  const handoffTarget = runtimeHandoff ? transition?.targetHarnessId : undefined;
  const harnessId = pendingHarnessId
    ?? pendingSwitchTarget
    ?? handoffTarget
    ?? (currentTurnWorking ? turn?.harnessId : undefined)
    ?? session?.resolvedHarnessId
    ?? transition?.targetHarnessId;

  // A submitted selection is the freshest user intent. Once it retires, a
  // current turn's own model wins; importantly, an Auto turn with no model
  // must not fall back to the previous projection model. Before turn hydration,
  // or for a turn older than the loaded events, the canonical projection is the
  // safe source instead.
  const turnNamesModel = currentTurnWorking && !turn?.beforeWindow;
  const model = pendingSend?.model
    ?? (turnNamesModel ? turn?.model : undefined)
    ?? (working && !turnNamesModel ? session?.model : undefined);

  return {
    working,
    awaitingTurn,
    ...(pendingSend ? { pendingSend } : {}),
    ...(model ? { model } : {}),
    ...(harnessId ? { harnessId } : {}),
  };
}
