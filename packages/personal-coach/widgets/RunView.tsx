// The step-by-step run: a full-page state of the Coach workspace (not a host
// overlay). `runModel.ts` owns the state and the timer math; this draws it,
// persists it on every change and hands the finished run to the finish screen.
import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { CoachApi, CoachResultResponse } from "./api.ts";
import { BellGlyph, BellOffGlyph, CheckGlyph, PauseGlyph, PlayGlyph, SkipBackGlyph, SkipForwardGlyph, XGlyph } from "./glyphs.tsx";
import { FinishView, type FinishPill, type FinishStatus } from "./FinishView.tsx";
import type { CoachUi } from "./parts.tsx";
import { stepAmount } from "./planModel.ts";
import { Sheet } from "./CoachSheets.tsx";
import {
  activeElapsedMs, addThirty, clearRun, expire, formatClock, formatElapsed, isTrivial, markAllDone, outcomeOf, pause, planFor,
  play, previous, readSignal, remainingMs, resultInput, saveRun, skip, stepsDone, switchToEasy, tickPrimary, writeSignal,
  type RunOutcome, type RunPlan, type RunState,
} from "./runModel.ts";
import { holdAwake, primeAudio, signal } from "./runSignal.ts";
import { t, tn } from "./strings.ts";

export interface RunStart {
  state: RunState;
  /** The run is already over: record this outcome at once (Done on the Next-up card). */
  finish?: RunOutcome;
}

export type RunExit = "discarded" | "later" | "closed" | "undone";

const isTypingTarget = (target: EventTarget | null): boolean => {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable || !!el.closest?.('[role="menu"], [role="dialog"]');
};

const RING = 2 * Math.PI * 88;

export function RunView({ api, ui, projectId, plan, start, onExit, onDiscuss, say }: {
  api: Pick<CoachApi, "recordResult" | "updateResult" | "answerOffer" | "deleteResult">;
  ui: CoachUi;
  projectId: string;
  plan: RunPlan;
  start: RunStart;
  onExit(reason: RunExit): void;
  /** Hands a short summary to the coach composer (page only). */
  onDiscuss?: (text: string) => void;
  say(text: string): void;
}) {
  const { IconButton } = ui;
  const runRef = useRef<RunState>(start.state);
  const [run, setRun] = useState<RunState>(start.state);
  const [phase, setPhase] = useState<"run" | "finish">(start.finish ? "finish" : "run");
  const [now, setNow] = useState(() => Date.now());
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  const [signalOn, setSignalOn] = useState(() => readSignal());
  const [stopOpen, setStopOpen] = useState(false);
  const [announce, setAnnounce] = useState("");
  const [status, setStatus] = useState<FinishStatus>("saving");
  const [response, setResponse] = useState<CoachResultResponse | null>(null);
  const [outcome, setOutcome] = useState<RunOutcome>(start.finish ?? "done");
  const wasRunning = useRef(false);
  const submitting = useRef(false);
  const final = useRef<{ state: RunState; outcome: RunOutcome } | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  const signalRef = useRef(signalOn);
  signalRef.current = signalOn;

  const active = planFor(plan, run);
  const step = active.steps[run.index];
  const multi = active.steps.length > 1;

  const submit = () => {
    const target = final.current;
    if (!target || submitting.current) return;
    submitting.current = true;
    setStatus("saving");
    api.recordResult(resultInput(plan, target.state, Date.now(), target.outcome)).then((next) => {
      clearRun(projectId);
      setResponse(next);
      setStatus("saved");
    }).catch(() => setStatus("error")).finally(() => { submitting.current = false; });
  };
  const beginFinish = (state: RunState, result: RunOutcome) => {
    final.current = { state, outcome: result };
    // Until the server has it, the run stays on this device (as an unfinished run, so Continue can reopen it).
    saveRun(projectId, { ...state, finished: false, runningSince: null }, Date.now());
    setOutcome(result);
    setPhase("finish");
    submit();
  };
  const commit = (next: RunState) => {
    runRef.current = next;
    setRun(next);
    if (next.finished) { if (phase === "run") beginFinish(next, outcomeOf(plan, next)); return; }
    saveRun(projectId, next, Date.now());
  };

  // A run handed in already finished is recorded once, on mount.
  useEffect(() => {
    if (start.finish) beginFinish(start.state, start.finish);
    else saveRun(projectId, start.state, Date.now());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkExpiry = (at: number) => {
    const { state, expired, overshootMs } = expire(planFor(plan, runRef.current), runRef.current, at);
    if (!expired) return;
    if (overshootMs < 2000) {
      if (signalRef.current) signal();
      setAnnounce(t("coach.run.timesUp"));
    }
    commit(state);
  };
  const running = run.runningSince !== null && phase === "run";
  useEffect(() => {
    if (!running || !visible) return;
    const id = setInterval(() => { const at = Date.now(); setNow(at); checkExpiry(at); }, 250);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, visible, run.index, run.round]);
  useEffect(() => {
    const onVisible = () => {
      const shown = !document.hidden;
      setVisible(shown);
      if (shown) { const at = Date.now(); setNow(at); if (phase === "run") checkExpiry(at); }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  // The screen stays on while a timer runs (and is taken again when the page returns).
  const timing = running && visible && step?.kind === "timed";
  useEffect(() => {
    if (!timing) return;
    let release: (() => void) | null = null;
    let live = true;
    void holdAwake().then((r) => { if (live) release = r; else r(); });
    return () => { live = false; release?.(); };
  }, [timing]);

  // Step changes are announced, never every second.
  const seen = useRef(`${run.index}:${run.round}`);
  useEffect(() => {
    const key = `${run.index}:${run.round}`;
    if (key === seen.current) return;
    seen.current = key;
    if (phase === "run" && step) setAnnounce(multi ? `${t("coach.run.step", { n: run.index + 1, total: active.steps.length })}: ${step.title}` : step.title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.index, run.round]);

  const at = () => Date.now();
  const primary = () => {
    const state = runRef.current;
    const current = planFor(plan, state).steps[state.index];
    if (!current || state.finished) return;
    if (current.kind === "timed") {
      if (state.runningSince === null) { primeAudio(); commit(play(state, at())); } else commit(pause(state, at()));
    } else commit(tickPrimary(planFor(plan, state), state, at()));
  };
  const go = (direction: 1 | -1) => {
    const state = runRef.current;
    const p = planFor(plan, state);
    commit(direction === 1 ? skip(p, state, at()) : previous(p, state, at()));
  };
  const openStop = () => {
    const state = runRef.current;
    if (isTrivial(state, at())) { clearRun(projectId); onExit("discarded"); return; }
    wasRunning.current = state.runningSince !== null;
    commit(pause(state, at()));
    setStopOpen(true);
  };
  const closeStop = () => {
    setStopOpen(false);
    if (wasRunning.current) commit(play(runRef.current, at()));
  };
  const toggleSignal = () => { const next = !signalOn; setSignalOn(next); writeSignal(next); };

  useEffect(() => {
    if (phase !== "run") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target) || stopOpen) return;
      const onButton = (event.target as HTMLElement | null)?.tagName === "BUTTON";
      if (event.key === " " && !onButton) { event.preventDefault(); primary(); }
      else if (event.key === "ArrowLeft") { event.preventDefault(); go(-1); }
      else if (event.key === "ArrowRight") { event.preventDefault(); go(1); }
      else if (event.key === "Escape") { event.preventDefault(); openStop(); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, stopOpen]);

  if (phase === "finish") {
    const state = final.current?.state ?? run;
    const pill: FinishPill = {
      kind: outcome, minutes: Math.round(activeElapsedMs(state, state.runningSince ?? 0) / 60_000),
      done: stepsDone(state), total: planFor(plan, state).steps.length,
    };
    return <FinishView
      api={api} ui={ui} title={plan.title} pill={pill} status={status} response={response}
      onResponse={setResponse} onRetry={submit}
      onClose={() => onExit("closed")} onUndo={() => onExit("undone")} say={say}
      {...(onDiscuss ? { onDiscuss: (summary) => {
        const outcomeText = outcome === "partial" ? t("coach.run.pillPartial", { done: pill.done, total: pill.total })
          : outcome === "easy" ? t("coach.run.pillEasy") : t("coach.run.done");
        onDiscuss(t("coach.run.discussPrompt", {
          title: plan.title, outcome: outcomeText,
          feel: summary.feel ? t("coach.run.discussFeel", { feel: t(`coach.run.feel.${summary.feel}`) }) : "",
          note: summary.note ? t("coach.run.discussNote", { note: summary.note }) : "",
        }));
        onExit("closed");
      } } : {})}
    />;
  }

  const next = active.steps[run.index + 1];
  const nextAmount = next ? stepAmount({
    title: next.title,
    ...(next.kind === "timed" ? { minutes: (next.seconds ?? 0) / 60 } : {}),
    ...(next.reps ? { reps: next.reps } : {}),
    ...(next.rounds > 1 ? { sets: next.rounds } : {}),
    ...(next.unit ? { unit: next.unit } : {}),
  }) : null;
  const left = step ? remainingMs(active, run, now) : 0;
  const roundTotal = step?.kind === "timed" ? (step.seconds ?? 0) * 1000 + run.bonusMs : 0;
  const timed = step?.kind === "timed";
  const paused = run.runningSince === null;
  const minutesSoFar = Math.round(activeElapsedMs(run, now) / 60_000);
  const rounds = step?.rounds ?? 1;
  /** Share of the current step that has passed: the clock for a timed one, finished rounds for a counted one. */
  const segShare = timed
    ? (roundTotal > 0 ? Math.min(1, Math.max(0, 1 - left / roundTotal)) : 0)
    : rounds > 1 ? Math.min(1, run.round / rounds) : 0;

  return <section className="coach-run" aria-label={plan.title} data-kind={step?.kind}>
    <div className="coach-run-top" ref={topRef}>
      <IconButton icon={XGlyph} size="lg" variant="ghost" label={t("coach.run.stop")} onClick={openStop} />
      <strong className="coach-run-name">{plan.title}</strong>
      <IconButton
        icon={signalOn ? BellGlyph : BellOffGlyph} size="lg" variant="ghost" label={t("coach.run.signal")}
        aria-pressed={signalOn} onClick={toggleSignal}
      />
      <time className="coach-run-elapsed" aria-label={t("coach.run.elapsed")}>{formatElapsed(activeElapsedMs(run, now))}</time>
    </div>

    {multi && <ol className="coach-run-segs" aria-hidden="true">
      {active.steps.map((_, index) => (
        <li
          key={index} data-state={run.done[index] ? "done" : index === run.index ? "current" : "todo"}
          style={index === run.index && !run.done[index] ? ({ "--seg": `${Math.round(segShare * 100)}%` } as CSSProperties) : undefined}
        />
      ))}
    </ol>}

    <div className="coach-run-stage">
      {multi && <span className="coach-run-kicker">{t("coach.run.step", { n: run.index + 1, total: active.steps.length })}</span>}
      {multi && step && <h2 className="coach-run-step-title">{step.title}</h2>}

      {step?.kind === "timed" && <div className="coach-run-dial" data-paused={paused || undefined}>
        <svg viewBox="0 0 200 200" aria-hidden="true">
          <circle className="coach-run-ring-track" cx="100" cy="100" r="88" />
          <circle
            className="coach-run-ring" cx="100" cy="100" r="88"
            strokeDasharray={RING} strokeDashoffset={RING * (1 - (roundTotal ? left / roundTotal : 0))}
            transform="rotate(-90 100 100)"
          />
        </svg>
        <div className="coach-run-dial-text">
          <span className="coach-run-big">{formatClock(left)}</span>
          <span className="coach-run-caption">{t("coach.run.ofTime", { time: formatClock(roundTotal) })}</span>
        </div>
      </div>}

      {step?.kind === "counted" && <div className="coach-run-count">
        <span className="coach-run-big">{step.reps}</span>
        <span className="coach-run-caption">{step.unit ?? (step.rounds > 1 ? t("coach.run.reps") : "")}</span>
      </div>}

      {step?.kind === "action" && !multi && <h2 className="coach-run-step-title">{step.title}</h2>}

      {rounds > 1 && <div className="coach-run-rounds">
        <span className="coach-run-caption">{t("coach.run.round", { n: run.round + 1, total: rounds })}</span>
        <span className="coach-run-pips" aria-hidden="true">
          {Array.from({ length: rounds }, (_, index) => <i key={index} data-state={index < run.round ? "done" : index === run.round ? "current" : "todo"} />)}
        </span>
      </div>}

      {step?.cue && <p className="coach-run-cue">{step.cue}</p>}
      <p className="coach-run-next">
        {next
          ? nextAmount ? t("coach.run.nextAmount", { title: next.title, amount: nextAmount }) : t("coach.run.next", { title: next.title })
          : multi ? t("coach.run.last") : ""}
      </p>
    </div>

    <div className="coach-run-controls">
      <IconButton icon={SkipBackGlyph} size="lg" variant="ghost" label={t("coach.run.prev")} disabled={!multi && run.index === 0 && !timed} onClick={() => go(-1)} />
      <button
        type="button" className="coach-run-primary"
        aria-label={timed ? (paused ? t("coach.run.resume") : t("coach.run.pause")) : t("coach.run.done")}
        onClick={primary}
      >
        {timed ? (paused ? <PlayGlyph size={28} /> : <PauseGlyph size={28} />) : <CheckGlyph size={28} />}
      </button>
      <IconButton icon={SkipForwardGlyph} size="lg" variant="ghost" label={t("coach.run.nextStep")} onClick={() => go(1)} />
      {timed && <button type="button" className="coach-run-text coach-run-plus" aria-label={t("coach.run.add30Aria")} onClick={() => commit(addThirty(runRef.current))}>{t("coach.run.add30")}</button>}
    </div>

    <div className="coach-run-foot">
      {plan.easy && run.mode === "full" && <button type="button" className="coach-run-text" onClick={() => commit(switchToEasy(plan, runRef.current, at()))}>
        {t("coach.run.easyVersion", { n: plan.easy.minutes })}
      </button>}
      <button type="button" className="coach-run-text" onClick={() => commit(markAllDone(planFor(plan, runRef.current), runRef.current, at()))}>{t("coach.run.markDone")}</button>
    </div>

    <p className="coach-run-sr" aria-live="polite" role="status">{announce}</p>

    <Sheet ui={ui} title={t("coach.run.stopTitle")} open={stopOpen} onOpenChange={(open) => { if (!open && stopOpen) closeStop(); }} anchorRef={topRef}>
      <p className="coach-run-quiet">{tn("coach.run.stopBody", active.steps.length, { done: stepsDone(run), total: active.steps.length, minutes: minutesSoFar })}</p>
      <div className="coach-run-sheet">
        {plan.kind === "routine" && <button type="button" className="coach-run-sheet-row" onClick={() => { setStopOpen(false); beginFinish(runRef.current, "partial"); }}>
          <strong>{t("coach.run.stopPartial")}</strong><span>{t("coach.run.stopPartialHint")}</span>
        </button>}
        <button type="button" className="coach-run-sheet-row" onClick={() => { setStopOpen(false); onExit("later"); }}>
          <strong>{t("coach.run.stopLater")}</strong><span>{t("coach.run.stopLaterHint")}</span>
        </button>
        <button type="button" className="coach-run-sheet-row" onClick={closeStop}><strong>{t("coach.run.stopBack")}</strong></button>
      </div>
    </Sheet>
  </section>;
}
