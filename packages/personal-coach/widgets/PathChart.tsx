import type { CoachPathDto } from "./api.ts";
import { coachLocalDateKey } from "./coachTime.ts";
import { CHART, chartModel, dayMonth } from "./pathModel.ts";
import { formatValue } from "./planModel.ts";
import { t } from "./strings.ts";

type Goal = NonNullable<CoachPathDto["goal"]>;

/** The goal chart: series, quarter lines, the forecast point with its date, a date axis. Used by the Path and by Today's aside. */
export function Chart({ goal, title, targetAt, timeZone }: { goal: Goal; title: string; targetAt: number | undefined; timeZone: string }) {
  const model = chartModel(goal, targetAt);
  if (!model) return null;
  const pct = Math.round(Math.min(1, Math.max(0, goal.current === null || goal.measure.target === goal.measure.baseline ? 0 : (goal.current - goal.measure.baseline) / (goal.measure.target - goal.measure.baseline))) * 100);
  const summary = t("coach.goal.chartSummary", { title, current: goal.current === null ? "–" : formatValue(goal.current, goal.measure.unit), target: formatValue(goal.measure.target, goal.measure.unit), pct });
  const { w, h, l, r } = CHART;
  const right = w - r + 6;
  const m = goal.measure;
  const first = goal.series[0]!;
  const targetKey = targetAt !== undefined ? coachLocalDateKey(targetAt, timeZone) : null;
  const projLabel = goal.projection.dateKey ? t("coach.path.approx", { date: dayMonth(goal.projection.dateKey, "short") }) : null;
  // A label is dropped rather than drawn over its neighbour.
  const today = model.todayX ?? 0;
  const showTarget = targetKey !== null && model.targetX !== null && Math.abs(model.targetX - today) > 60 && model.targetX < w;
  return <svg className="coach-path-chart" viewBox={`0 0 ${w} ${h}`} role="img" aria-label={summary}>
    {model.guides.map((g) => <g key={g.pct}>
      <line className="coach-path-grid" x1={l} x2={w - r} y1={g.y} y2={g.y} />
      <text x={right} y={g.y + 4}>{g.pct === 25 ? "¼" : g.pct === 50 ? "½" : "¾"}</text>
    </g>)}
    <line className="coach-path-target" x1={l} x2={w - r} y1={model.targetY} y2={model.targetY} />
    <text className="coach-path-strong" x={right} y={model.targetY + 4}>{formatValue(m.target)}</text>
    <text x={right} y={model.baselineY + 4}>{formatValue(m.baseline)}</text>
    <path className="coach-path-area" d={model.area} />
    <path className="coach-path-line" d={model.line} />
    {model.projection && <path className="coach-path-proj" d={model.projection} />}
    {model.now && <circle className="coach-path-now" cx={model.now.x} cy={model.now.y} r="5" />}
    {model.end && <circle className="coach-path-pt" cx={model.end.x} cy={model.end.y} r="4.5" />}
    {projLabel && model.end && <text className="coach-path-strong" textAnchor="end" x={Math.min(model.end.x + 18, w - r)} y={model.targetY - 10}>{projLabel}</text>}
    <text x={model.startX} y={h - 4}>{dayMonth(first.dateKey, "short")}</text>
    <text className="coach-path-strong" textAnchor="middle" x={Math.min(Math.max(today, 30), w - r - 24)} y={h - 4}>{t("coach.hero.today")}</text>
    {showTarget && <text textAnchor="end" x={model.targetX!} y={h - 4}>{dayMonth(targetKey!, "short")}</text>}
  </svg>;
}

