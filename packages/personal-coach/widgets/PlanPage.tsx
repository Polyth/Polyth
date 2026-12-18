import { useEffect, useId, useRef, useState } from "react";
import type { CoachGoalDto, CoachPlanStartDto, CoachProposalDto, CoachReminderPrefsDto, CoachRoutineDto } from "./api.ts";
import { formatValue, measureProgress, practiceView, stepAmount, type PracticeView } from "./planModel.ts";
import { formatClock, formatWhen, type CoachUiProps } from "./parts.tsx";
import ProposalCard from "./ProposalCard.tsx";
import { useCoach } from "./store.ts";
import { rhythmTexts } from "./RemindersForm.tsx";
import { t, tn } from "./strings.ts";

const DEFAULT_QUIET = { startMinute: 1320, endMinute: 420 };
const EVENING_MINUTE = 21 * 60;
const WEEKLY_MINUTE = 18 * 60;

function Practice({ practice }: { practice: PracticeView }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const meta = [
    practice.cadence,
    formatClock(practice.minuteOfDay),
    practice.minutes ? t("coach.plan.minutes", { n: practice.minutes }) : null,
    practice.steps.length ? tn("coach.plan.stepCount", practice.steps.length) : null,
  ].filter(Boolean).join(" · ");
  return <li className="coach-plan-practice">
    <strong className="coach-plan-name">{practice.title}</strong>
    {meta && <span className="coach-plan-meta">{meta}</span>}
    {(practice.steps.length > 0 || practice.easy) && <>
      <button type="button" className="coach-plan-link" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
        {open ? t("coach.plan.hideSteps") : t("coach.plan.showSteps")}
      </button>
      {open && <div id={id} className="coach-plan-steps">
        <ol>
          {practice.steps.map((step, index) => (
            <li key={index}>
              <span>{step.title}</span>
              {stepAmount(step) && <span className="coach-plan-amount">{stepAmount(step)}</span>}
              {step.cue && <em>{step.cue}</em>}
            </li>
          ))}
        </ol>
        {practice.easy && <p className="coach-plan-easy">{t("coach.plan.easy", { minutes: practice.easy.minutes, summary: practice.easy.summary })}</p>}
      </div>}
    </>}
  </li>;
}

export function MeasureLine({ goal }: { goal: Pick<CoachGoalDto, "measure"> }) {
  const m = goal.measure;
  if (!m) return null;
  const pct = measureProgress(m);
  return <div className="coach-plan-measure">
    <span className="coach-plan-meta">
      {m.label} · {formatValue(m.baseline)} → {formatValue(m.target, m.unit)}
      {m.current !== undefined && <> · {t("coach.plan.now", { value: formatValue(m.current, m.unit) })}</>}
    </span>
    {m.current !== undefined && <span
      className="coach-plan-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}
      aria-label={t("coach.plan.progress", { pct })}
    ><span style={{ inlineSize: `${pct}%` }} /></span>}
  </div>;
}

/** "Log a result": a number, posted to the goal's measure. */
export function LogResult({ goal, props, onLogged, button }: { goal: CoachGoalDto; props: CoachUiProps; onLogged(goal: CoachGoalDto): void; /** A quiet button instead of the inline link (the Path header). */ button?: boolean }) {
  const { api, client, ui, friendlyError } = props;
  const { Button, TextInput } = ui;
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();
  if (!goal.measure) return null;
  const parsed = Number(value.replace(",", "."));
  const valid = value.trim() !== "" && Number.isFinite(parsed);
  const save = async () => {
    if (!valid || busy) return;
    setBusy(true); setError("");
    try {
      const result = await api.logMeasure(goal.id, parsed);
      onLogged(result.goal);
      setOpen(false); setValue("");
      await client.refresh();
    } catch (cause) { setError(friendlyError(t("coach.plan.logFailed"), cause)); } finally { setBusy(false); }
  };
  if (!open) return button
    ? <Button type="button" variant="quiet" onClick={() => setOpen(true)}>{t("coach.plan.log")}</Button>
    : <button type="button" className="coach-plan-link" onClick={() => setOpen(true)}>{t("coach.plan.log")}</button>;
  return <form className="coach-plan-log" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label htmlFor={id} className="coach-plan-meta">{goal.measure.label}{goal.measure.unit ? ` (${goal.measure.unit})` : ""}</label>
    <TextInput {...{ id, inputMode: "decimal", autoFocus: true }} value={value} onChange={(event: { target: { value: string } }) => setValue(event.target.value)} />
    <Button type="submit" size="sm" variant="ghost" busy={busy} disabled={!valid || busy}>{t("coach.plan.logSave")}</Button>
    {error && <p className="coach-plan-error" role="alert">{error}</p>}
  </form>;
}

function RhythmCard({ api }: { api: CoachUiProps["api"] }) {
  const [prefs, setPrefs] = useState<CoachReminderPrefsDto | undefined>();
  const [rhythm, setRhythm] = useState<"active" | "moderate" | "off" | undefined>();
  useEffect(() => {
    let live = true;
    void api.reminders().then((r) => { if (live) { setPrefs(r.prefs); setRhythm(r.rhythm); } }).catch(() => {});
    return () => { live = false; };
  }, [api]);
  // The rhythm "Start the plan" will set when the person has none yet.
  const shown = rhythm ?? "active";
  const quiet = prefs?.quietHours ?? DEFAULT_QUIET;
  return <section className="coach-plan-rhythm" aria-labelledby="coach-plan-rhythm-h">
    <h3 id="coach-plan-rhythm-h" className="coach-plan-head">{t("coach.plan.rhythm")}</h3>
    <ul>
      {rhythmTexts(shown).map((line) => <li key={line}>{line}</li>)}
      {shown !== "off" && <li>{t("coach.plan.rhythmEvening", { time: formatClock(EVENING_MINUTE)! })}</li>}
      {shown !== "off" && <li>{t("coach.plan.rhythmWeekly", { weekday: t("coach.proposal.day.sun"), time: formatClock(WEEKLY_MINUTE)! })}</li>}
    </ul>
    <p className="coach-plan-meta">{t("coach.rhythm.meta", { from: formatClock(quiet.startMinute)!, until: formatClock(quiet.endMinute)! })}</p>
  </section>;
}

const title = (p: CoachProposalDto): string => typeof p.payload.title === "string" ? p.payload.title : "";

/** Onboarding end: what the coach built, the rhythm it will keep, one button to begin. */
function OnboardingPlan({ props, proposals, onStarted }: {
  props: CoachUiProps;
  proposals: CoachProposalDto[];
  onStarted(result: CoachPlanStartDto): void;
}) {
  const { api, client, ui, friendlyError } = props;
  const { Button } = ui;
  const snapshot = useCoach(client);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sent = useRef(false);
  const timeZone = snapshot.home?.profile.timeZone;
  const goals = proposals.filter((p) => p.type === "goal");
  const routines = proposals.filter((p) => p.type === "routine");
  const shown = [...goals, ...routines];
  const start = async () => {
    if (sent.current || shown.length === 0) return;
    sent.current = true; setBusy(true); setError("");
    try {
      const result = await api.startPlan(shown.map((p) => p.id));
      await client.refresh();
      onStarted(result);
    } catch (cause) {
      sent.current = false;
      setError(friendlyError(t("coach.plan.startFailed"), cause));
      setBusy(false);
    }
  };
  return <div className="coach-plan">
    <header>
      <h2 className="coach-plan-title">{t("coach.plan.title")}</h2>
      <p className="coach-plan-meta">{t("coach.plan.subtitle")}</p>
    </header>
    {goals.map((goal) => {
      const targetAt = typeof goal.payload.targetAt === "number" ? goal.payload.targetAt : undefined;
      const by = formatWhen(targetAt, timeZone, false);
      const m = goal.payload.measure as CoachGoalDto["measure"] | undefined;
      return <section key={goal.id} className="coach-plan-goal">
        <span className="coach-plan-kicker">{by ? t("coach.plan.goalBy", { date: by }) : t("coach.plan.goal")}</span>
        <strong className="coach-plan-goaltitle">{title(goal)}</strong>
        {m && <MeasureLine goal={{ measure: m }} />}
      </section>;
    })}
    {routines.length > 0 && <section aria-labelledby="coach-plan-practices-h">
      <h3 id="coach-plan-practices-h" className="coach-plan-head">{t("coach.plan.practices")}</h3>
      <ul className="coach-plan-list">{routines.map((r) => <Practice key={r.id} practice={practiceView(r.payload)} />)}</ul>
    </section>}
    <RhythmCard api={api} />
    {error && <p className="coach-plan-error" role="alert">{error}</p>}
    <div className="coach-plan-actions">
      <Button type="button" variant="ghost" disabled={busy} onClick={() => { void client.talk(t("coach.plan.changePrefill")); }}>{t("coach.plan.change")}</Button>
      <Button type="button" variant="primary" busy={busy} disabled={busy || shown.length === 0} onClick={() => void start()}>{t("coach.plan.start")}</Button>
    </div>
  </div>;
}

/** The "Plan" tab once onboarding is over. */
function PlanTab({ props, onAllGoals }: { props: CoachUiProps; onAllGoals(): void }) {
  const { api, client, friendlyError } = props;
  const snapshot = useCoach(client);
  const [goals, setGoals] = useState<CoachGoalDto[] | null>(null);
  const [routines, setRoutines] = useState<CoachRoutineDto[]>([]);
  const [pending, setPending] = useState<CoachProposalDto[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void Promise.all([api.goals("active"), api.routines(), api.proposals()])
      .then(([g, r, p]) => { if (live) { setGoals(g); setRoutines(r); setPending(p); } })
      .catch((cause) => { if (live) setError(friendlyError(t("coach.error.loadGoals"), cause)); });
    return () => { live = false; };
  }, [api, friendlyError, snapshot.home?.revision]);
  const timeZone = snapshot.home?.profile.timeZone;
  return <div className="coach-plan">
    {error && <p className="coach-plan-error" role="alert">{error}</p>}
    {pending.map((p) => (
      <ProposalCard key={p.id} proposalId={p.id} api={props.api} client={client} ui={props.ui} friendlyError={friendlyError} quiet />
    ))}
    <section aria-labelledby="coach-plan-goals-h">
      <h3 id="coach-plan-goals-h" className="coach-plan-head">{t("coach.plan.goals")}</h3>
      {goals && goals.length === 0 && <p className="coach-plan-meta">{t("coach.plan.noGoals")}</p>}
      {goals?.map((goal) => {
        const by = formatWhen(goal.targetAt, timeZone, false);
        return <article key={goal.id} className="coach-plan-goal">
          {by && <span className="coach-plan-kicker">{t("coach.plan.goalBy", { date: by })}</span>}
          <strong className="coach-plan-goaltitle">{goal.title}</strong>
          <MeasureLine goal={goal} />
          <LogResult goal={goal} props={props} onLogged={(next) => setGoals((cur) => cur?.map((g) => g.id === next.id ? { ...g, ...next } : g) ?? cur)} />
        </article>;
      })}
    </section>
    {routines.length > 0 && <section aria-labelledby="coach-plan-practices-h">
      <h3 id="coach-plan-practices-h" className="coach-plan-head">{t("coach.plan.practices")}</h3>
      <ul className="coach-plan-list">{routines.map((r) => <Practice key={r.id} practice={practiceView({ ...r })} />)}</ul>
    </section>}
    <button type="button" className="coach-plan-link" onClick={onAllGoals}>{t("coach.plan.allGoals")}</button>
  </div>;
}

export default function PlanPage(props: CoachUiProps & (
  | { variant: "onboarding"; proposals: CoachProposalDto[]; onStarted(result: CoachPlanStartDto): void }
  | { variant: "tab"; onAllGoals(): void }
)) {
  return props.variant === "onboarding"
    ? <OnboardingPlan props={props} proposals={props.proposals} onStarted={props.onStarted} />
    : <PlanTab props={props} onAllGoals={props.onAllGoals} />;
}
