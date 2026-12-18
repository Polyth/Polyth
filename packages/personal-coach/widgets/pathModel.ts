import type { CoachMilestoneDto, CoachMonthDayDto, CoachPathDto } from "./api.ts";
import { currentLocale } from "./strings.ts";

type Goal = NonNullable<CoachPathDto["goal"]>;

const DAY = 86_400_000;

/** A `YYYY-MM-DD` key as a UTC timestamp (a calendar date has no zone; it is formatted back in UTC). */
export function keyToUtc(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y!, (m ?? 1) - 1, d ?? 1);
}

function format(utc: number, options: Intl.DateTimeFormatOptions): string {
  try { return new Intl.DateTimeFormat(currentLocale(), { timeZone: "UTC", ...options }).format(utc); } catch { return ""; }
}

/** "28 лютого" / "28 лют". */
export const dayMonth = (key: string, month: "long" | "short" = "long"): string => format(keyToUtc(key), { day: "numeric", month });
/** "вівторок" for a weekday number (0 = Sunday); 2021-01-03 was a Sunday. */
export const weekdayName = (weekday: number, width: "long" | "short" = "long"): string => format(Date.UTC(2021, 0, 3 + weekday), { weekday: width });
/** "грудень" for `2026-12`. */
export const monthName = (month: string): string => format(keyToUtc(`${month}-01`), { month: "long" });
/** "14–20 грудня", "30 листопада – 6 грудня": a week from its two keys. */
export function weekRange(from: string, to: string): string {
  const a = keyToUtc(from);
  const b = keyToUtc(to);
  try {
    const f = new Intl.DateTimeFormat(currentLocale(), { timeZone: "UTC", day: "numeric", month: "long" });
    const parts = (f as unknown as { formatRange?: (x: number, y: number) => string }).formatRange;
    if (parts) return parts.call(f, a, b);
  } catch { /* fall through */ }
  return `${dayMonth(from)} – ${dayMonth(to)}`;
}

// --- the month heatmap ------------------------------------------------------------------------

export type HeatCell = { kind: "blank" } | { kind: "day"; day: number; state: CoachMonthDayDto["state"]; today: boolean; dateKey: string };

/** Monday-first grid: blanks before the first day, then every day. */
export function heatCells(days: readonly CoachMonthDayDto[], today: string): HeatCell[] {
  if (days.length === 0) return [];
  const lead = (days[0]!.weekday + 6) % 7;
  const cells: HeatCell[] = Array.from({ length: lead }, () => ({ kind: "blank" as const }));
  for (const day of days) cells.push({ kind: "day", day: Number(day.dateKey.slice(8)), state: day.state, today: day.dateKey === today, dateKey: day.dateKey });
  return cells;
}

/** Monday-first weekday numbers (0 = Sunday) for the heatmap header. */
export const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;

// --- the goal chart ---------------------------------------------------------------------------

export const CHART = { w: 350, h: 176, l: 6, r: 30, t: 10, b: 22 } as const;

export interface ChartModel {
  area: string;
  line: string;
  projection: string | null;
  now: { x: number; y: number } | null;
  end: { x: number; y: number } | null;
  targetY: number;
  targetX: number | null;
  baselineY: number;
  guides: { pct: 25 | 50 | 75; y: number }[];
  /** x of the labels under the chart (start, today, target date); null when not drawn. */
  startX: number;
  todayX: number | null;
}

/**
 * Plots the series (area + line), the target line, the quarter guides and, when the server
 * has one, the projection as a straight segment from the last value to the target.
 * The x axis is time from the first entry to the later of the target date and the projection.
 */
export function chartModel(goal: Goal, targetAt: number | undefined): ChartModel | null {
  const series = goal.series;
  if (series.length === 0) return null;
  const { w, h, l, r, t, b } = CHART;
  const m = goal.measure;
  const first = series[0]!;
  const last = series[series.length - 1]!;
  const projAt = goal.projection.at ?? undefined;
  const t0 = first.at;
  const t1 = Math.max(last.at + 7 * DAY, targetAt ?? 0, projAt ?? 0);
  const values = [m.baseline, m.target, ...series.map((p) => p.value)];
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  const pad = (hi - lo || 1) * 0.08;
  lo -= pad; hi += pad;
  // The target sits at the top of the chart whichever way the goal runs.
  const desc = m.target < m.baseline;
  const x = (at: number) => l + ((at - t0) / (t1 - t0 || 1)) * (w - l - r);
  const y = (v: number) => t + (desc ? (v - lo) / (hi - lo) : (hi - v) / (hi - lo)) * (h - t - b);
  const pts = series.map((p) => [x(p.at), y(p.value)] as const);
  const line = pts.map(([px, py], i) => `${i ? "L" : "M"}${px.toFixed(1)},${py.toFixed(1)}`).join("");
  const area = `${line}L${pts[pts.length - 1]![0].toFixed(1)},${(h - b).toFixed(1)}L${pts[0]![0].toFixed(1)},${(h - b).toFixed(1)}Z`;
  const span = m.target - m.baseline;
  const lastPt = pts[pts.length - 1]!;
  const end = projAt !== undefined ? { x: x(projAt), y: y(m.target) } : null;
  return {
    area, line,
    projection: end ? `M${lastPt[0].toFixed(1)},${lastPt[1].toFixed(1)}L${end.x.toFixed(1)},${end.y.toFixed(1)}` : null,
    now: { x: lastPt[0], y: lastPt[1] },
    end,
    targetY: y(m.target),
    targetX: targetAt !== undefined ? x(targetAt) : null,
    baselineY: y(m.baseline),
    guides: ([25, 50, 75] as const).map((pct) => ({ pct, y: y(m.baseline + (span * pct) / 100) })),
    startX: x(t0),
    todayX: lastPt[0],
  };
}

// --- milestones -------------------------------------------------------------------------------

export interface MilestoneRow {
  pct: number;
  /** The value that crosses the mark, in the goal's own number. */
  value: number;
  reached: boolean;
  dateKey: string | null;
  next: boolean;
}

export function milestoneRows(goal: Goal): MilestoneRow[] {
  const span = goal.measure.target - goal.measure.baseline;
  let nextSeen = false;
  return goal.milestones.map((ms: CoachMilestoneDto) => {
    const reached = ms.reachedAt !== null;
    const next = !reached && !nextSeen;
    if (next) nextSeen = true;
    return { pct: ms.pct, value: Number((goal.measure.baseline + (span * ms.pct) / 100).toFixed(2)), reached, dateKey: ms.dateKey, next };
  });
}

/** How the practice's seven days read: `on` done, `open` due and not done, `off` not due. */
export function tickStates(days: CoachPathDto["practices"][number]["days"]): Array<"on" | "open" | "off"> {
  return days.map((d) => (d.done ? "on" : d.due && !d.skipped ? "open" : "off"));
}
