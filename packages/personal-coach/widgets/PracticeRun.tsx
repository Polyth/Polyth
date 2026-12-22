// The practice under way: the one thing that covers the page. `runModel.ts` is
// the clock and the truth; this draws it, says it aloud and keeps it on the device.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { CheckGlyph, PauseGlyph, PlayGlyph, SkipBackGlyph, SkipForwardGlyph, XGlyph } from "./glyphs.tsx";
import type { PracticeRunProps } from "./pages.ts";
import { amountOf, repsWord, runTitle, setText, spokenStep, stepText } from "./runCopy.ts";
import { MutedGlyph, SoundGlyph } from "./run/glyphs.tsx";
import {
  begin, clearRun, elapse, fewer, formatClock, isTrivial, leadLeftMs, longer, move, outcomeOf, planFor, press, putAside,
  readSignal, remainingMs, repsOf, saveRun, stepElapsedMs, writeSignal, type RunState,
} from "./runModel.ts";
import { holdAwake, hush, primeAudio, primeVoice, say, signal, softTick } from "./runSignal.ts";
import { currentLocale, t } from "./strings.ts";

/** Too short a step to be told its half. */
const HALF_FROM_MS = 20_000;

export function PracticeRun({ ui, projectId, plan, start, onLeave, onFinish, onHurts }: PracticeRunProps): ReactNode {
  const { IconButton } = ui;
  const [run, setRun] = useState<RunState>(() => begin(planFor(plan, start), start, Date.now()));
  const [now, setNow] = useState(() => Date.now());
  const [sound, setSound] = useState(() => readSignal());
  const [said, setSaid] = useState("");
  const root = useRef<HTMLElement>(null);
  const main = useRef<HTMLButtonElement>(null);
  const over = useRef(false);
  // What the timer and the keys act on: always the newest, whatever was drawn last.
  const latest = useRef({ run, sound });
  latest.current.sound = sound;

  const active = planFor(plan, run);
  const step = active.steps[run.index];
  const lead = leadLeftMs(run, now);
  const running = run.runningSince !== null;
  const timed = step?.kind === "timed";
  const paused = !running;

  const aloud = (what: () => void): void => { if (latest.current.sound) what(); };
  const end = (tell: () => void): void => { over.current = true; hush(); tell(); };
  const commit = (next: RunState): void => {
    if (over.current) return;
    latest.current.run = next;
    setRun(next);
    setNow(Date.now());
    if (next.finished) end(() => { clearRun(projectId); onFinish(next, outcomeOf(plan, next)); });
    else saveRun(projectId, next, Date.now());
  };
  const act = (change: (state: RunState, at: number) => RunState): void => { primeAudio(); commit(change(latest.current.run, Date.now())); };
  const onMain = (): void => act((state, at) => {
    const next = press(planFor(plan, state), state, at);
    if (next.runningSince === null) hush();
    return next;
  });
  const go = (direction: 1 | -1): void => act((state, at) => move(planFor(plan, state), state, direction, at));
  const leave = (): void => {
    const at = Date.now();
    const kept = isTrivial(latest.current.run, at) ? null : putAside(latest.current.run, at);
    end(() => { if (kept) saveRun(projectId, kept, at); else clearRun(projectId); onLeave(kept); });
  };
  const hurts = (): void => {
    const at = Date.now();
    const kept = putAside(latest.current.run, at);
    end(() => { saveRun(projectId, kept, at); onHurts(kept); });
  };
  const toggleSound = (): void => { const next = !sound; setSound(next); writeSignal(next); if (next) primeAudio(); else hush(); };

  useLayoutEffect(() => { main.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    primeAudio();
    primeVoice();
    saveRun(projectId, latest.current.run, Date.now());
    return hush;
  }, [projectId]);

  // The clock. What is heard belongs to a moment passed between two looks, so a late look never repeats it.
  const heard = useRef<{ lead: number; left: number; half: boolean } | null>(null);
  const look = (): void => {
    if (over.current) return;
    const at = Date.now();
    const state = latest.current.run;
    const current = planFor(plan, state);
    const passed = elapse(current, state, at);
    setNow(at);
    if (passed.ended) { heard.current = null; aloud(signal); commit(passed.state); return; }
    const seconds = { lead: Math.ceil(leadLeftMs(state, at) / 1000), left: Math.ceil(remainingMs(current, state, at) / 1000) };
    const total = remainingMs(current, state, at) + stepElapsedMs(state, at);
    const half = total >= HALF_FROM_MS && stepElapsedMs(state, at) >= total / 2;
    const before = heard.current;
    heard.current = { ...seconds, half };
    if (!before) return;
    const isTimed = current.steps[state.index]?.kind === "timed";
    if ((seconds.lead < before.lead && seconds.lead >= 1 && seconds.lead <= 3) || (isTimed && !seconds.lead && seconds.left < before.left && seconds.left >= 1 && seconds.left <= 3)) aloud(softTick);
    if (isTimed && half && !before.half) aloud(() => say(t("coach.run.half"), currentLocale()));
  };
  const lookRef = useRef(look);
  lookRef.current = look;
  useEffect(() => {
    if (!running) return;
    heard.current = null;
    const id = setInterval(() => lookRef.current(), 200);
    const onVisible = (): void => { if (!document.hidden) lookRef.current(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVisible); };
  }, [running, run.index, run.round]);

  // The screen stays on; a browser lets go of it when the page is hidden, so it is asked again on return.
  useEffect(() => {
    if (!running) return;
    let release: (() => void) | null = null;
    let live = true;
    const hold = (): void => { if (!document.hidden) void holdAwake().then((free) => { if (live) { release?.(); release = free; } else free(); }); };
    hold();
    document.addEventListener("visibilitychange", hold);
    return () => { live = false; document.removeEventListener("visibilitychange", hold); release?.(); };
  }, [running]);

  // A new step is told once: to a screen reader, and aloud. Seconds never are.
  const told = useRef<{ index: number; round: number } | null>(null);
  useEffect(() => {
    if (run.finished) return;
    const before = told.current;
    if (before && before.index === run.index && before.round === run.round) return;
    told.current = { index: run.index, round: run.round };
    if (before?.index === run.index) {
      const set = setText(run.round, step?.rounds ?? 1);
      setSaid(set);
      aloud(() => say(set, currentLocale()));
      return;
    }
    setSaid(stepText(active, run));
    if (running) aloud(() => say(spokenStep(active, run, !before), currentLocale()));
  });

  // Also when nothing has the focus; never when another part of the app has it.
  const keyRef = useRef<(event: KeyboardEvent) => void>(() => {});
  keyRef.current = (event) => {
    const target = event.target as HTMLElement | null;
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || (target !== document.body && !root.current?.contains(target))) return;
    let rtl = false;
    try { rtl = !!root.current?.matches(":dir(rtl)"); } catch { /* an old engine */ }
    const key = event.key === "ArrowLeft" ? (rtl ? 1 : -1) : event.key === "ArrowRight" ? (rtl ? -1 : 1) : null;
    if (event.key === "Escape") leave();
    else if (key && !event.repeat) go(key);
    else if (event.key === " " && target?.tagName !== "BUTTON" && !event.repeat) onMain();
    else if (key === null) return;
    event.preventDefault();
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => keyRef.current(event);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const keepInside = (event: ReactKeyboardEvent): void => {
    if (event.key !== "Tab") return;
    const stops = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled):not([tabindex='-1'])")];
    const edge = event.shiftKey ? stops[0] : stops[stops.length - 1];
    if (document.activeElement !== edge && stops.includes(document.activeElement as HTMLButtonElement)) return;
    event.preventDefault();
    (event.shiftKey ? stops[stops.length - 1] : stops[0])?.focus();
  };

  if (!step) return null;
  const left = remainingMs(active, run, now);
  const total = left + stepElapsedMs(run, now);
  const rounds = step.rounds;
  const reps = repsOf(active, run);
  /** Of the whole step: its finished sets, and the part of the running one. */
  const share = (run.round + (timed && total ? 1 - left / total : 0)) / rounds;
  const next = active.steps[run.index + 1];
  const several = active.steps.length > 1;
  const set = setText(run.round, rounds);
  const number = lead > 0 ? String(Math.ceil(lead / 1000)) : timed ? formatClock(left) : step.kind === "counted" ? String(reps) : null;
  const under = lead > 0 ? [amountOf(active, run), set] : step.kind === "counted" ? [repsWord(reps, step.unit), set] : [set];
  const mainLabel = lead > 0 && running ? t("coach.run.begin") : !timed ? t("coach.run.done") : paused ? t("coach.run.resume") : t("coach.run.pause");
  const kicker = paused && timed ? t("coach.run.paused") : lead > 0 ? t("coach.run.ready") : null;

  return (
    <section ref={root} className="coach-run" role="dialog" aria-modal="true" aria-label={plan.title} onKeyDown={keepInside}>
      <div className="coach-run-in">
        <div className="coach-run-top">
          <IconButton icon={XGlyph} size="lg" variant="ghost" label={t("coach.run.close")} onClick={leave} />
          <p>{runTitle(plan, run, now)}</p>
          <IconButton icon={sound ? SoundGlyph : MutedGlyph} size="lg" variant="ghost" label={t(sound ? "coach.run.mute" : "coach.run.unmute")} onClick={toggleSound} />
        </div>
        {several && (
          <ol className="coach-run-steps" aria-hidden="true">
            {active.steps.map((_, index) => (
              <li key={index} style={{ "--seg": `${run.done[index] ? 100 : index === run.index ? Math.round(share * 100) : 0}%` } as CSSProperties} />
            ))}
          </ol>
        )}
        <div className="coach-run-stage" data-paused={(paused && timed) || undefined} data-lead={lead > 0 || undefined} data-kind={step.kind}>
          {/* The large way to press the main key, for a finger; the key itself is the one a keyboard and a screen reader meet. */}
          <button type="button" className="coach-run-tap" tabIndex={-1} aria-hidden="true" onMouseDown={(event) => event.preventDefault()} onClick={onMain} />
          <p className="coach-run-kicker">{kicker}</p>
          <h2>{step.title}</h2>
          {number !== null && <p className="coach-run-number" data-long={number.length > 4 || undefined}>{number}</p>}
          {under.some(Boolean) && <p className="coach-run-under">{under.filter(Boolean).join(", ")}</p>}
          {step.cue && <p className="coach-run-cue">{step.cue}</p>}
        </div>
        <div className="coach-run-hand">
          {several && <p className="coach-run-next">{next ? t("coach.run.next", { title: next.title }) : t("coach.run.last")}</p>}
          <div className="coach-run-keys">
            <button type="button" aria-label={t("coach.run.prev")} disabled={run.index === 0 && run.round === 0 && stepElapsedMs(run, now) === 0} onClick={() => go(-1)}><SkipBackGlyph size={28} /></button>
            <button ref={main} type="button" data-main="" aria-label={mainLabel} onClick={onMain}>
              {lead > 0 || (timed && paused) ? <PlayGlyph size={32} /> : timed ? <PauseGlyph size={32} /> : <CheckGlyph size={36} />}
            </button>
            <button type="button" aria-label={t("coach.run.nextStep")} onClick={() => go(1)}><SkipForwardGlyph size={28} /></button>
          </div>
          <div className="coach-run-foot">
            <button type="button" onClick={hurts}>{t("coach.run.hurts")}</button>
            {timed && <button type="button" aria-label={t("coach.run.add30Aria")} onClick={() => act(longer)}>{t("coach.run.add30")}</button>}
            {step.kind === "counted" && <button type="button" aria-label={t("coach.run.fewerAria")} disabled={reps <= 1} onClick={() => act((state) => fewer(planFor(plan, state), state))}>{t("coach.run.fewer")}</button>}
          </div>
        </div>
      </div>
      <p className="coach-run-said" role="status">{said}</p>
    </section>
  );
}
