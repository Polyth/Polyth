import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { DEFAULT_TOOL_SILENCE_MINUTES, TOOL_HARD_LIMIT_MINUTES, type ToolSilenceLimit } from "@polyth/contracts";
import { api } from "@polyth/session/web-api";
import { fmtDuration } from "../format.ts";
import { tr } from "../i18n/index.ts";
import { getState, subscribeStore } from "../store.ts";
import { toolAwaiting, toolTiming, type ToolAwaiting, type ToolTiming } from "../toolAwaiting.ts";
import { useToolLastOutputAt } from "../toolProgress.ts";
import { toolSilenceLimitMs, useToolSilence } from "../toolSilence.ts";
import { Button } from "./ui/index.ts";
import "./ToolPulse.css";

/** A call says when Polyth will stop it for its last two silent minutes. */
const TOOL_SILENCE_HINT_BEFORE_MS = 2 * 60_000;
/** The server's hard ceiling: no command runs longer, kept or not. */
const TOOL_HARD_STOP_MS = TOOL_HARD_LIMIT_MINUTES * 60_000;
/** For this long before it, every call says when the ceiling stops it. */
const TOOL_HARD_HINT_BEFORE_MS = 10 * 60_000;

interface ToolPulseState {
  elapsedMs: number;
  /** Only when a progress frame was received; never inferred. */
  lastOutputAgoMs?: number;
  quietMs: number;
  /** The silence limit this call is under. */
  limitMs: number;
  /** Until the silence stop, and until the hard ceiling. */
  stopsInMs: number;
  ceilingInMs: number;
  /** The silence countdown is showing: quiet long enough and not kept. */
  nearStop: boolean;
  /** The person told Polyth to keep this call running through silence. */
  kept: boolean;
  /** Polyth saw its processes working and gave it another silence window. */
  working: boolean;
  /** Close to the hard ceiling (its last ten minutes). */
  nearCeiling: boolean;
  /** A person's card for this call is open: the server stops neither clock
   *  while it waits, so no countdown and no Keep running. */
  awaiting?: ToolAwaiting;
}

/** Pure reading of one running call. `lastOutputAt` is this client's receipt
 *  time of the newest `tool/progress` frame. The two stop times follow the
 *  server's: silence counts from the last output, answer or process check, and
 *  the ceiling leaves out the time the call waited for a person. */
export function toolPulseState(
  now: number, startedAt: number, lastOutputAt?: number, kept = false, awaiting: ToolAwaiting | null = null,
  { pausedMs, resumedAt, extendedAt, limit, limitMs }: Partial<ToolTiming> & { limit?: ToolSilenceLimit; limitMs?: number } = {},
): ToolPulseState {
  const elapsedMs = Math.max(0, now - startedAt);
  const lastOutputAgoMs = lastOutputAt === undefined ? undefined : Math.max(0, now - lastOutputAt);
  const windowFrom = Math.max(startedAt, lastOutputAt ?? 0, resumedAt ?? 0, extendedAt ?? 0);
  const silenceMs = limitMs ?? toolSilenceLimitMs(limit ?? { minutes: DEFAULT_TOOL_SILENCE_MINUTES }, windowFrom);
  const stopsInMs = Math.max(0, windowFrom + silenceMs - now);
  const ceilingInMs = Math.max(0, startedAt + (pausedMs ?? 0) + TOOL_HARD_STOP_MS - now);
  return {
    elapsedMs,
    ...(lastOutputAgoMs === undefined ? {} : { lastOutputAgoMs }),
    quietMs: lastOutputAgoMs ?? elapsedMs,
    limitMs: silenceMs,
    stopsInMs,
    ceilingInMs,
    nearStop: !awaiting && !kept && stopsInMs <= TOOL_SILENCE_HINT_BEFORE_MS,
    kept,
    working: !kept && extendedAt !== undefined && windowFrom === extendedAt,
    nearCeiling: !awaiting && ceilingInMs <= TOOL_HARD_HINT_BEFORE_MS,
    ...(awaiting ? { awaiting } : {}),
  };
}

/** What this call waits for from a person and how long it has waited, from
 *  the session's cached events; a string, so unrelated events do not render. */
function useToolWait(sessionId: string | null | undefined, callId: string, startedAt: number): { awaiting: ToolAwaiting | null; timing: ToolTiming } {
  const read = () => {
    const events = sessionId ? getState().events[sessionId] : undefined;
    return JSON.stringify({ awaiting: toolAwaiting(events, sessionId, callId), timing: toolTiming(events, sessionId, callId, startedAt) });
  };
  const wait = useSyncExternalStore(subscribeStore, read, read);
  return useMemo(() => JSON.parse(wait) as { awaiting: ToolAwaiting | null; timing: ToolTiming }, [wait]);
}

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** Live state of a running call, ticking once a second while `running`. */
function useToolPulse(sessionId: string | null | undefined, callId: string, startedAt: number, running: boolean, kept = false): ToolPulseState | null {
  const lastOutputAt = useToolLastOutputAt(sessionId, callId);
  const { awaiting, timing } = useToolWait(sessionId, callId, startedAt);
  const limit = useToolSilence(running);
  const now = useNow(running);
  return running ? toolPulseState(now, startedAt, lastOutputAt, kept, awaiting, { ...timing, limit }) : null;
}

const awaitingInline = (awaiting: ToolAwaiting) =>
  tr(awaiting === "approval" ? "execution.pulseAwaitingApproval" : "execution.pulseAwaitingAnswer");

const lastOutputText = (ms: number) => tr("execution.pulseLastOutput", { ago: fmtDuration(ms) });
const lastOutputLine = (ms: number) => tr("execution.pulseLastOutputLine", { ago: fmtDuration(ms) });
/** Whole seconds left before the watchdog stops the call. */
const stopsIn = (pulse: ToolPulseState) => fmtDuration(pulse.stopsInMs);

/** Whole seconds left before the hard ceiling stops the call. */
const ceilingIn = (pulse: ToolPulseState) => fmtDuration(pulse.ceilingInMs);

const stopHint = (pulse: ToolPulseState) => tr("execution.pulseStopHint", { minutes: pulse.limitMs / 60_000 });

/** The Keep running request. Its button vanishes once `tool/keep-running`
 *  arrives, so `onKept` hands focus on (only after this client pressed it). */
function useKeepRunning(sessionId: string | null | undefined, callId: string, kept: boolean, onKept: () => void) {
  const pressed = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const onKeptRef = useRef(onKept);
  onKeptRef.current = onKept;
  useEffect(() => {
    if (kept && pressed.current) {
      pressed.current = false;
      onKeptRef.current();
    }
  }, [kept]);
  const keep = () => {
    if (!sessionId || busy) return;
    setBusy(true);
    setFailed(false);
    pressed.current = true;
    api.keepToolRunning(sessionId, callId)
      .catch(() => { pressed.current = false; setFailed(true); })
      .finally(() => setBusy(false));
  };
  return { keep, busy, failed };
}

/** Under an expanded running tool row, one line: when output was last seen,
 *  and in the last two minutes before the watchdog, when the call stops. It
 *  claims silence only after a progress frame proved the harness reports
 *  output; elapsed time is in the row's status mark already. */
export function ToolPulseLine({ sessionId, callId, startedAt, kept = false, keptBy }: { sessionId: string | null | undefined; callId: string; startedAt: number; kept?: boolean; keptBy?: "judge" }) {
  const pulse = useToolPulse(sessionId, callId, startedAt, true, kept);
  const lineRef = useRef<HTMLDivElement>(null);
  const { keep, busy, failed } = useKeepRunning(sessionId, callId, kept, () => lineRef.current?.focus());
  if (!pulse || (pulse.lastOutputAgoMs === undefined && !pulse.nearStop && !pulse.kept && !pulse.working && !pulse.nearCeiling && !pulse.awaiting)) return null;
  if (pulse.awaiting) {
    // The open card above is the action; the server holds both clocks.
    return (
      <div className="tool-pulse">
        <span className="tool-pulse-text" role="status">
          {tr(pulse.awaiting === "approval" ? "execution.pulseAwaitingApprovalLine" : "execution.pulseAwaitingAnswerLine")}
        </span>
      </div>
    );
  }
  if (pulse.nearCeiling) {
    return (
      <div className="tool-pulse tool-pulse--stopping" ref={lineRef} tabIndex={-1}>
        <span className="tool-pulse-text"><span className="tool-pulse-stop">{tr("execution.pulseCeiling", { duration: ceilingIn(pulse) })}</span></span>
      </div>
    );
  }
  if (pulse.kept) {
    return (
      <div className="tool-pulse" ref={lineRef} tabIndex={-1}>
        <span className="tool-pulse-text" role="status">{tr(keptBy === "judge" ? "execution.pulseKeptByJudge" : "execution.pulseKept", { duration: fmtDuration(pulse.quietMs) })}</span>
      </div>
    );
  }
  if (pulse.working && !pulse.nearStop) {
    return (
      <div className="tool-pulse">
        <span className="tool-pulse-text" role="status">{tr("execution.pulseWorking")}</span>
      </div>
    );
  }
  if (!pulse.nearStop) {
    return <div className="tool-pulse"><span className="tool-pulse-text">{lastOutputLine(pulse.lastOutputAgoMs!)}</span></div>;
  }
  // The line says who stops it and why, in place: a bare "stops in 1m" read
  // as "finishes in 1m", and the policy was only in a hover tooltip.
  const stop = pulse.lastOutputAgoMs === undefined
    ? tr("execution.pulseStopsInLine", { duration: stopsIn(pulse) })
    : tr("execution.pulseStopsInQuiet", { duration: stopsIn(pulse) });
  return (
    <div className="tool-pulse tool-pulse--stopping" ref={lineRef} tabIndex={-1} title={stopHint(pulse)}>
      <span className="tool-pulse-text">
        {pulse.lastOutputAgoMs !== undefined
          ? <>{tr("execution.pulseNoOutput", { duration: fmtDuration(pulse.lastOutputAgoMs) })}<span aria-hidden="true"> · </span></>
          : null}
        <span className="tool-pulse-stop">{stop}</span>
        {sessionId ? (
          <Button
            className="tool-pulse-keep"
            variant="ghost"
            size="sm"
            busy={busy}
            aria-label={tr("execution.keepRunningHint")}
            onClick={keep}
          >
            {tr("execution.keepRunning")}
          </Button>
        ) : null}
        {failed ? <span className="tool-pulse-error" role="alert"> {tr("execution.keepRunningFailed")}</span> : null}
      </span>
    </div>
  );
}

/** Keep running beside a block's live Stop. A collapsed block, or one that
 *  holds a single call, names the call on its line with `ToolPulseInline`
 *  (a span inside the line's toggle, so no button there) and draws no
 *  `ToolPulseLine`: without this the countdown had no action at all. */
export function ToolKeepRunning({ sessionId, callId, startedAt, kept = false, onKept }: { sessionId: string | null | undefined; callId: string; startedAt: number; kept?: boolean; onKept: () => void }) {
  const pulse = useToolPulse(sessionId, callId, startedAt, true, kept);
  const { keep, busy, failed } = useKeepRunning(sessionId, callId, kept, onKept);
  if (!sessionId || !pulse || !pulse.nearStop || pulse.nearCeiling) return null;
  return (
    <>
      {failed ? <span className="tool-pulse-error activity-keep-running-error" role="alert">{tr("execution.keepRunningFailed")}</span> : null}
      <Button
        className="activity-keep-running"
        size="sm"
        busy={busy}
        aria-label={tr("execution.keepRunningHint")}
        onClick={keep}
      >
        {tr("execution.keepRunning")}
      </Button>
    </>
  );
}

/** The same facts, compact, after the step a collapsed activity block names:
 *  "· 3m 12s · last output 6s ago", or near the watchdog "· 8m 50s · stops in 1m 10s". */
export function ToolPulseInline({ sessionId, callId, startedAt, kept = false, keptBy }: { sessionId: string | null | undefined; callId: string; startedAt: number; kept?: boolean; keptBy?: "judge" }) {
  const pulse = useToolPulse(sessionId, callId, startedAt, true, kept);
  if (!pulse) return null;
  return (
    <span
      className={`tool-pulse-inline${pulse.nearStop || pulse.nearCeiling ? " tool-pulse--stopping" : ""}`}
      title={pulse.nearStop ? stopHint(pulse) : undefined}
    >
      <span className="tool-pulse-part">{fmtDuration(pulse.elapsedMs)}</span>
      {pulse.awaiting
        ? <span className="tool-pulse-part">{awaitingInline(pulse.awaiting)}</span>
        : pulse.nearCeiling
        ? <span className="tool-pulse-part tool-pulse-stop">{tr("execution.pulseStopsIn", { duration: ceilingIn(pulse) })}</span>
        : pulse.kept
        ? <span className="tool-pulse-part">{tr(keptBy === "judge" ? "execution.pulseKeptByJudgeInline" : "execution.pulseKeptInline")}</span>
        : pulse.nearStop
        ? <span className="tool-pulse-part tool-pulse-stop">{tr("execution.pulseStopsIn", { duration: stopsIn(pulse) })}</span>
        : pulse.working
        ? <span className="tool-pulse-part">{tr("execution.pulseWorkingInline")}</span>
        : pulse.lastOutputAgoMs !== undefined
          ? <span className="tool-pulse-part">{lastOutputText(pulse.lastOutputAgoMs)}</span>
          : null}
    </span>
  );
}
