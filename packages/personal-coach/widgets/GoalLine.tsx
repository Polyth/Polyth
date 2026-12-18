import type { CoachGoalDto, CoachPathDto, CoachWeekAheadDayDto, CoachWeekDayDto } from "./api.ts";
import { WeekStrip } from "./CoachCard.tsx";
import { Chart } from "./PathChart.tsx";
import { dayMonth } from "./pathModel.ts";
import { formatValue, measureProgress } from "./planModel.ts";
import { formatWhen } from "./parts.tsx";
import { t } from "./strings.ts";

const MARKS = [25, 50, 75, 100] as const;
const MARK_GLYPH: Record<number, string> = { 25: "¼", 50: "½", 75: "¾" };

type Measure = NonNullable<CoachGoalDto["measure"]>;

const signed = (value: number, unit?: string): string => `${value > 0 ? "+" : value < 0 ? "−" : ""}${formatValue(Math.abs(value), unit)}`;

/** Where the person is on the way, and the next quarter mark with its distance. Null without a current value. */
export function goalFacts(measure: Measure): { pct: number; change: string; next: { pct: number; left: string } | null } | null {
  if (measure.current === undefined) return null;
  const pct = measureProgress(measure);
  const span = measure.target - measure.baseline;
  const mark = MARKS.find((value) => value > pct);
  return {
    pct,
    change: signed(measure.current - measure.baseline, measure.unit),
    next: mark === undefined ? null : { pct: mark, left: formatValue(Math.abs(measure.baseline + (span * mark) / 100 - measure.current), measure.unit) },
  };
}

/** The distance to the next mark as one phrase. */
function toMark(facts: NonNullable<ReturnType<typeof goalFacts>>): string {
  if (!facts.next) return "";
  return facts.next.pct === 100
    ? t("coach.goal.toGoal", { left: facts.next.left })
    : t("coach.goal.toMark", { left: facts.next.left, mark: MARK_GLYPH[facts.next.pct]! });
}

function metaOf(facts: ReturnType<typeof goalFacts>): string {
  if (!facts) return "";
  return [facts.pct > 0 || facts.change ? t("coach.goal.sinceStart", { change: facts.change }) : "", toMark(facts)].filter(Boolean).join(" · ");
}

/** The primary active goal that has a measure, or null. */
export function primaryMeasured(goals: readonly CoachGoalDto[]): (CoachGoalDto & { measure: Measure }) | null {
  const goal = goals.find((candidate) => candidate.measure);
  return goal ? goal as CoachGoalDto & { measure: Measure } : null;
}

/**
 * The goal line under the hero: title, baseline → current / target, a bar with
 * quarter ticks and one meta line. One tap opens the Path.
 */
export function GoalLine({ goal, onOpen, mark = null }: { goal: CoachGoalDto & { measure: Measure }; onOpen(): void; mark?: number | null }) {
  const m = goal.measure;
  const facts = goalFacts(m);
  const meta = metaOf(facts);
  return <button type="button" className="coach-goalline" aria-label={t("coach.goal.open", { title: goal.title })} onClick={onOpen}>
    <span className="coach-goalline-row">
      <span className="coach-goalline-title">{goal.title}</span>
      <span className="coach-goalline-vals">
        <span className="coach-goalline-from">{formatValue(m.baseline)} →</span>
        {m.current !== undefined && <b>{formatValue(m.current)}</b>}
        <span className="coach-goalline-to">/ {formatValue(m.target)}</span>
      </span>
    </span>
    <span
      className="coach-goalbar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={facts?.pct ?? 0}
      aria-label={t("coach.plan.progress", { pct: facts?.pct ?? 0 })}
    >
      <i style={{ inlineSize: `${facts?.pct ?? 0}%` }} />
      {[25, 50, 75].map((pct) => <u key={pct} style={{ insetInlineStart: `${pct}%` }} {...(mark === pct ? { "data-celebrate": "" } : {})} />)}
      {facts && <em style={{ insetInlineStart: `${facts.pct}%` }} {...(mark !== null ? { "data-celebrate": "" } : {})} />}
    </span>
    {meta && <span className="coach-goalline-meta">{meta}</span>}
  </button>;
}

/** The wide aside: the goal as a figure with its chart, the regularity with the week, the next milestone. */
export function TodayAside({ goal, path, week, weekAhead, today, timeZone, onOpen }: {
  goal: (CoachGoalDto & { measure: Measure }) | null;
  path: CoachPathDto | null;
  week: readonly CoachWeekDayDto[] | undefined;
  /** The Monday–Sunday strip; used in place of `week` when the server sends it. */
  weekAhead?: readonly CoachWeekAheadDayDto[] | undefined;
  /** The local date, to mark today inside the Monday–Sunday strip. */
  today?: string;
  timeZone: string;
  onOpen(): void;
}) {
  const m = goal?.measure;
  const facts = m ? goalFacts(m) : null;
  const pct = path?.regularity?.last30?.pct;
  const by = goal ? formatWhen(goal.targetAt, undefined, false) : undefined;
  const pace = path?.goal?.projection?.dateKey ?? null;
  const days = weekAhead && weekAhead.length > 0 ? weekAhead : week;
  return <aside className="coach-aside" aria-label={t("coach.aside.label")}>
    {goal && m && <button type="button" className="coach-aside-goal" aria-label={t("coach.goal.open", { title: goal.title })} onClick={onOpen}>
      <span className="coach-aside-kicker">{by ? t("coach.plan.goalBy", { date: by }) : t("coach.plan.goal")}</span>
      <strong className="coach-aside-title">{goal.title}</strong>
      <span className="coach-aside-figure">
        <b>{m.current !== undefined ? formatValue(m.current) : "–"}</b>
        <span>{t("coach.goal.ofTarget", { target: formatValue(m.target, m.unit) })}</span>
        {facts && facts.change !== "" && <span className="coach-aside-delta">{facts.change}</span>}
      </span>
      {path?.goal && Array.isArray(path.goal.series) && <Chart goal={path.goal} title={goal.title} targetAt={goal.targetAt} timeZone={timeZone} />}
      {pace && <span className="coach-aside-pace">{t("coach.aside.pace", { date: dayMonth(pace) })}</span>}
      {facts && <span className="coach-aside-meta">{metaOf(facts)}</span>}
    </button>}
    {days && days.length > 0 && <section className="coach-aside-block" aria-label={t("coach.goal.regularity")}>
      <h3 className="coach-aside-cap">{pct !== null && pct !== undefined ? t("coach.goal.regularityPct", { pct }) : t("coach.goal.regularity")}</h3>
      <WeekStrip week={days} {...(weekAhead && weekAhead.length > 0 && today ? { today } : {})} />
    </section>}
    {facts?.next && <section className="coach-aside-block" aria-label={t("coach.goal.nextMark")}>
      <h3 className="coach-aside-cap">{t("coach.goal.nextMark")}</h3>
      <p className="coach-aside-mark"><span className="coach-aside-bead" aria-hidden="true" />{toMark(facts)}</p>
    </section>}
  </aside>;
}
