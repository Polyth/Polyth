import type { CoachWeekCardDto, CoachWeekDayState, CoachWeekDto, CoachWeekListItemDto } from "./api.ts";
import { weekdayName } from "./pathModel.ts";
import { formatValue } from "./planModel.ts";
import { t } from "./strings.ts";

export type DaysCard = Extract<CoachWeekCardDto, { id: "days" }>;
export type FocusCard = Extract<CoachWeekCardDto, { id: "focus" }>;
export type GoalCard = Extract<CoachWeekCardDto, { id: "goal" }>;

export const daysCardOf = (week: CoachWeekDto): DaysCard | undefined => week.cards.find((c): c is DaysCard => c.id === "days");
export const focusCardOf = (week: CoachWeekDto): FocusCard | undefined => week.cards.find((c): c is FocusCard => c.id === "focus");

/** "+2 pages" / "−3 kg"; null when the week has no change to show. */
export function deltaText(goal: { label?: string; unit?: string; delta: number | null } | undefined): string | null {
  if (!goal || goal.delta === null || goal.delta === 0) return null;
  const sign = goal.delta > 0 ? "+" : "−";
  return `${sign}${formatValue(Math.abs(goal.delta))}${goal.unit ? ` ${goal.unit}` : ""}`;
}

export const headlineText = (item: CoachWeekListItemDto): string => {
  const delta = deltaText(item.headline.goal);
  const base = t("coach.week.headline", { done: item.headline.practiceDays, planned: item.headline.plannedDays });
  return delta ? `${base}, ${delta}` : base;
};

/** One day as a mark. Shape tells the state (filled, half, dashed, faint, empty ring); colour only helps. */
export function Dot({ state, size = "sm", label }: { state: CoachWeekDayState; size?: "sm" | "lg"; label?: string }) {
  return <span className="coach-wdot" data-state={state} data-size={size} {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })} />;
}

export const stateLabel = (state: CoachWeekDayState): string => t(`coach.path.state.${state}`);

/** Seven dots, one per day of the week. */
export function DayDots({ days, size = "sm" }: { days: DaysCard["days"]; size?: "sm" | "lg" }) {
  return <span className={`coach-wdots coach-wdots--${size}`}>
    {days.map((day) => size === "lg"
      ? <span key={day.dateKey} className="coach-wdots-day">
        <Dot state={day.state} size="lg" label={`${weekdayName(day.weekday)}: ${stateLabel(day.state)}`} />
        <span aria-hidden="true">{weekdayName(day.weekday, "short")}</span>
      </span>
      : <Dot key={day.dateKey} state={day.state} label={`${weekdayName(day.weekday)}: ${stateLabel(day.state)}`} />)}
  </span>;
}
