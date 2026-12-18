import { useEffect, useMemo, useState } from "react";
import type { CoachGoalDto, CoachPathDto, CoachRoutineDto } from "./api.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import { dayMonth, heatCells, milestoneRows, monthName, tickStates, weekdayName, WEEK_ORDER } from "./pathModel.ts";
import { formatValue, measureProgress, practiceView } from "./planModel.ts";
import { formatClock, type CoachUiProps } from "./parts.tsx";
import { Chart } from "./PathChart.tsx";
import { useCelebrations } from "./celebrate.ts";
import PlanPage, { LogResult } from "./PlanPage.tsx";
import { useCoach } from "./store.ts";
import { t, tn } from "./strings.ts";

type Goal = NonNullable<CoachPathDto["goal"]>;
type Measured = CoachGoalDto & { measure: NonNullable<CoachGoalDto["measure"]> };

const signed = (value: number, unit?: string): string => `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatValue(Math.abs(value), unit)}`;

function Arrow({ up }: { up: boolean }) {
  return <svg className="coach-path-arrow" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {up ? <path d="M12 19V5M5 12l7-7 7 7" /> : <path d="M12 5v14M19 12l-7 7-7-7" />}
  </svg>;
}

const DAY_MS = 86_400_000;
const dayNumber = (dateKey: string): number => Date.parse(`${dateKey}T00:00:00Z`) / DAY_MS;

/** Whole weeks (at least one) between two local dates; null when either is not a date. */
export function weeksBetween(from: string, to: string): number | null {
  const a = dayNumber(from);
  const b = dayNumber(to);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(1, Math.round(Math.abs(b - a) / 7)) : null;
}

/** «на 3 тижні раніше за план»: the forecast against the goal's date, only when the gap is a week or more. */
export function againstPlan(projectedKey: string, targetKey: string): string | null {
  const gap = dayNumber(projectedKey) - dayNumber(targetKey);
  if (!Number.isFinite(gap) || Math.abs(gap) < 7) return null;
  const weeks = weeksBetween(projectedKey, targetKey)!;
  const text = tn(gap < 0 ? "coach.path.vsPlan.earlier" : "coach.path.vsPlan.later", weeks);
  return `${text.charAt(0).toLocaleUpperCase()}${text.slice(1)}.`;
}

function caption(goal: Goal, targetKey: string | null): string {
  const p = goal.projection;
  if (p.dateKey) {
    const base = t("coach.path.projection", { target: formatValue(goal.measure.target, goal.measure.unit), date: dayMonth(p.dateKey) });
    const vs = targetKey ? againstPlan(p.dateKey, targetKey) : null;
    return vs ? `${base} ${vs}` : base;
  }
  if (p.reason === "reached") return t("coach.path.reached");
  if (p.reason === "no-trend" || p.reason === "away-from-target") return t("coach.path.noTrend");
  if (p.reason === "too-far") return t("coach.path.tooFar");
  return t("coach.path.noData");
}

function GoalHead({ goal, plain, props, onLogged }: { goal: Goal; plain: Measured | undefined; props: CoachUiProps; onLogged(goal: CoachGoalDto): void }) {
  const snapshot = useCoach(props.client);
  const timeZone = snapshot.home?.profile.timeZone || "UTC";
  const m = goal.measure;
  const first = goal.series[0];
  const change = goal.current !== null && first ? goal.current - first.value : null;
  const toward = change !== null && change !== 0 && (m.target - m.baseline) * change > 0;
  const targetKey = plain?.targetAt !== undefined ? coachLocalDateKey(plain.targetAt, timeZone) : null;
  const by = targetKey ? dayMonth(targetKey) : null;
  const weeks = first && first.dateKey ? weeksBetween(first.dateKey, snapshot.home?.date ?? first.dateKey) : null;
  return <section className="coach-path-goal" aria-label={goal.title}>
    <p className="coach-path-cap">{by ? t("coach.plan.goalBy", { date: by }) : t("coach.plan.goal")}</p>
    <h2 className="coach-path-title">{goal.title}</h2>
    <p className="coach-path-figure">
      <b className="coach-path-num">{goal.current !== null ? formatValue(goal.current) : "–"}</b>
      <span>{t("coach.goal.ofTarget", { target: formatValue(m.target, m.unit) })}</span>
      {change !== null && change !== 0 && <span className={`coach-path-delta${toward ? " is-toward" : ""}`}>
        <Arrow up={change > 0} />{weeks !== null ? tn("coach.path.sinceWeeks", weeks, { change: signed(change, m.unit) }) : t("coach.goal.sinceStart", { change: signed(change, m.unit) })}
      </span>}
    </p>
    <Chart goal={goal} title={goal.title} targetAt={plain?.targetAt} timeZone={timeZone} />
    <p className="coach-path-note">{caption(goal, targetKey)}</p>
    {plain && <div className="coach-path-actions"><LogResult goal={plain} props={props} button onLogged={onLogged} /></div>}
  </section>;
}

const STATES = ["done", "partial", "missed", "rest"] as const;

function Regularity({ path }: { path: CoachPathDto }) {
  const month = path.regularity.month;
  const cells = heatCells(path.month.days, path.date);
  const heatDue = path.month.days.filter((d) => d.due > 0 || d.done > 0).length;
  const heatDone = path.month.days.filter((d) => d.done > 0).length;
  return <section className="coach-path-sec" aria-labelledby="coach-path-reg-h">
    <h3 id="coach-path-reg-h" className="coach-path-head">{t("coach.path.regularity", { month: monthName(path.month.month) })}</h3>
    {month.pct !== null
      ? <p className="coach-path-stat"><b className="coach-path-num">{month.pct}%</b><span>{t("coach.path.regularityOf")}</span></p>
      : <p className="coach-path-note">{t("coach.path.regularityNone")}</p>}
    <p className="coach-path-meta">
      {t("coach.path.regularityNote")}{path.regularity.bestWeekday !== null ? ` ${t("coach.path.bestDay", { weekday: weekdayName(path.regularity.bestWeekday) })}` : ""}
    </p>
    <div className="coach-heat" role="list" aria-label={t("coach.path.heatAria", { done: heatDone, due: heatDue })}>
      {WEEK_ORDER.map((wd) => <span key={wd} className="coach-heat-wd" aria-hidden="true">{weekdayName(wd, "short")}</span>)}
      {cells.map((cell, i) => cell.kind === "blank"
        ? <span key={`b${i}`} className="coach-heat-cell" data-state="blank" aria-hidden="true" />
        : <span
          key={cell.dateKey} role="listitem" className="coach-heat-cell" data-state={cell.state} {...(cell.today ? { "data-today": "" } : {})}
          aria-label={`${dayMonth(cell.dateKey)}: ${t(`coach.path.state.${cell.state}`)}${cell.today ? ` · ${t("coach.hero.today")}` : ""}`}
        />)}
    </div>
    <ul className="coach-heat-legend">
      {STATES.map((state) => <li key={state}><i className="coach-heat-key" data-state={state} aria-hidden="true" />{t(`coach.path.state.${state}`)}</li>)}
    </ul>
  </section>;
}

function Practices({ path, routines }: { path: CoachPathDto; routines: readonly CoachRoutineDto[] }) {
  if (path.practices.length === 0) return null;
  return <section className="coach-path-sec" aria-labelledby="coach-path-prac-h">
    <h3 id="coach-path-prac-h" className="coach-path-head">{t("coach.path.practices")}</h3>
    {path.practices.map((practice) => {
      const states = tickStates(practice.days);
      const done = states.filter((s) => s === "on").length;
      const due = practice.days.filter((d) => d.due || d.done).length;
      const source = routines.find((r) => r.id === practice.routineId);
      const view = source ? practiceView({ ...source }) : null;
      const meta = view ? [view.cadence, formatClock(view.minuteOfDay), view.minutes ? t("coach.plan.minutes", { n: view.minutes }) : null].filter(Boolean).join(" · ") : "";
      return <div key={practice.routineId} className="coach-path-prac">
        <span className="coach-path-ptitle">{practice.title}</span>
        <span className="coach-path-meta coach-path-num">{t("coach.path.practiceCount", { done, due })}</span>
        {meta && <span className="coach-path-meta">{meta}</span>}
        <span className="coach-ticks" role="img" aria-label={t("coach.path.practiceAria", { title: practice.title, done, due })}>
          {states.map((s, i) => <i key={i} data-tick={s} />)}
        </span>
      </div>;
    })}
  </section>;
}

function Milestones({ goal }: { goal: Goal }) {
  const rows = milestoneRows(goal);
  const pct = goal.current === null ? null : measureProgress({ baseline: goal.measure.baseline, target: goal.measure.target, current: goal.current });
  const celebrate = useCelebrations(null, pct, "");
  if (rows.length === 0) return null;
  return <section className="coach-path-sec" aria-labelledby="coach-path-mile-h">
    <h3 id="coach-path-mile-h" className="coach-path-head">{t("coach.path.milestones")}</h3>
    {celebrate.phrase && <p className="coach-path-note coach-mile-say" role="status">{celebrate.phrase}</p>}
    <ol className="coach-mile-list">
      {rows.map((row) => {
        const meta = row.reached && row.dateKey ? dayMonth(row.dateKey, "short")
          : row.next && goal.current !== null ? t("coach.path.left", { left: formatValue(Math.abs(row.value - goal.current)) })
          : row.pct === 100 && goal.projection.dateKey ? t("coach.path.approx", { date: dayMonth(goal.projection.dateKey, "short") }) : "";
        return <li key={row.pct} className="coach-mile" data-state={row.reached ? "reached" : row.next ? "next" : "later"} {...(celebrate.mark === row.pct ? { "data-celebrate": "" } : {})} {...(row.next ? { "aria-current": "step" as const } : {})}>
          <span className="coach-mile-bead" aria-hidden="true">{row.reached && <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12l5 5 9-10" /></svg>}</span>
          <span className="coach-mile-title">{t(`coach.path.mile.${row.pct as 25 | 50 | 75 | 100}`, { value: formatValue(row.value, goal.measure.unit) })}</span>
          <span className="coach-path-meta">{meta}</span>
        </li>;
      })}
    </ol>
  </section>;
}

/**
 * The Path tab: the goal as a number and a chart with its forecast, the month's regularity,
 * the week's practices, the milestones — then the Plan (proposals, goals, practices, editing).
 * More than one goal with a measure adds a switcher; the server draws the chosen goal.
 */
export default function PathScreen(props: CoachUiProps & { onAllGoals(): void }) {
  const { api } = props;
  const snapshot = useCoach(props.client);
  const revision = snapshot.home?.revision;
  const [goals, setGoals] = useState<CoachGoalDto[] | null>(null);
  const [routines, setRoutines] = useState<CoachRoutineDto[]>([]);
  const [pick, setPick] = useState<string | null>(null);
  const [path, setPath] = useState<CoachPathDto | null>(null);
  const [failed, setFailed] = useState(false);
  const [logged, setLogged] = useState(0);

  useEffect(() => {
    let live = true;
    void Promise.all([api.goals("active"), api.routines()])
      .then(([g, r]) => { if (live) { setGoals(g); setRoutines(r); } })
      .catch(() => { if (live) setGoals([]); });
    return () => { live = false; };
  }, [api, revision, logged]);

  const measured = useMemo(() => (goals ?? []).filter((g): g is Measured => !!g.measure), [goals]);
  const chosen = measured.find((g) => g.id === pick) ?? measured.find((g) => g.priority === 3) ?? measured[0];
  const chosenId = chosen?.id;
  useEffect(() => {
    if (goals === null || !api.path) return;
    let live = true;
    setFailed(false);
    void api.path(chosenId).then((next) => { if (live) setPath(next); }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, goals, chosenId, revision, logged]);

  return <div className="coach-path">
    {measured.length > 1 && <div className="coach-path-switch" role="group" aria-label={t("coach.path.goalSwitch")}>
      {measured.map((g) => <button key={g.id} type="button" className="coach-path-chip" aria-pressed={g.id === chosen?.id} onClick={() => setPick(g.id)}>{g.title}</button>)}
    </div>}
    {path?.goal?.measure && Array.isArray(path.goal.series) && <GoalHead goal={path.goal} plain={chosen} props={props} onLogged={() => setLogged((n) => n + 1)} />}
    {path?.regularity && path.month && <Regularity path={path} />}
    {path && Array.isArray(path.practices) && <Practices path={path} routines={routines} />}
    {path?.goal && Array.isArray(path.goal.milestones) && <Milestones goal={path.goal} />}
    {failed && !path && <p className="coach-path-note" role="alert">{t("coach.path.loadFailed")}</p>}
    <section className="coach-path-sec coach-path-plan" aria-labelledby="coach-path-plan-h">
      <h3 id="coach-path-plan-h" className="coach-path-head">{t("coach.path.plan")}</h3>
      <PlanPage {...props} variant="tab" onAllGoals={props.onAllGoals} />
    </section>
  </div>;
}
