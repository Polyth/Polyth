import type { ScheduleCadenceDto, ScheduleTaskDto } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  cadenceToView,
  formatClock,
  formatWeekdays,
  monthlyDayNeedsApplicableMonthsCopy,
  type PlannerCadence,
} from "../src/cadenceView.ts";
import { cadenceOfTask as cadenceOfTaskSource } from "../src/plannerTask.ts";

export function cadenceOfTask(task: ScheduleTaskDto): PlannerCadence | null {
  return cadenceOfTaskSource(task);
}

/** `m h * * *`: once a day. It stays the cron it was written as (a no-op
 *  save must not rewrite it), but reads like the planner's own daily time. */
export function dailyClock(expression: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*$/.exec(expression.trim());
  if (!match) return null;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  return minute <= 59 && hour <= 23 ? { hour, minute } : null;
}

/** The numbers a cron field names: a star, `8`, `8-20`, either of them with a step (`8-20/3`), and lists of these. */
function within(field: string, from: number, to: number): number[] | null {
  const found = new Set<number>();
  for (const part of field.split(",")) {
    const [, all, low, high, step] = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part) ?? [];
    const start = all ? from : Number(low);
    const end = all || (high === undefined && step !== undefined) ? to : Number(high ?? low);
    const by = Number(step ?? 1);
    if (!(start >= from && end <= to && start <= end && by > 0)) return null;
    for (let at = start; at <= end; at += by) found.add(at);
  }
  return [...found].sort((a, b) => a - b);
}

/** Several hours of a day, every day or on some weekdays: `0 8,14,20 * * *`. */
function hoursOf(expression: string): { hours: number[]; minute: number; days: number[] } | null {
  const [minute = "", hour = "", dayOfMonth, month, weekday = ""] = expression.trim().split(/\s+/);
  if (!/^\d{1,2}$/.test(minute) || dayOfMonth !== "*" || month !== "*") return null;
  const hours = within(hour, 0, 23);
  const days = within(weekday, 0, 7);
  return hours && days ? { hours, minute: Number(minute), days: [...new Set(days.map((day) => day % 7))] } : null;
}

/** More of them than this are told by the first, the last and the step. */
const HOURS_NAMED = 6;

function hoursSummary({ hours, minute, days }: NonNullable<ReturnType<typeof hoursOf>>, locale: string): string {
  const clock = (hour: number): string => formatClock(hour, minute, locale);
  const some = days.length < 7 ? formatWeekdays(days, locale) : "";
  if (hours.length === 24) return [tr("scheduleview.everyHour"), some, minute ? `:${String(minute).padStart(2, "0")}` : ""].filter(Boolean).join(" · ");
  const step = hours[1]! - hours[0]!;
  const steady = hours.length > HOURS_NAMED && hours.every((hour, index) => hour === hours[0]! + index * step);
  const time = steady ? `${clock(hours[0]!)}–${clock(hours.at(-1)!)}, ${tr("agents.everyHoursValue", { count: step })}` : hours.map(clock).join(", ");
  return some ? tr("scheduleview.weeklyOnValueAtValue", { days: some, time }) : tr("scheduleview.everyDayAtValue", { time });
}

export function recurrenceSummary(
  cadence: ScheduleCadenceDto | PlannerCadence | null | undefined,
  options: {
    includeTime?: boolean; compact?: boolean;
    /** It ends a line that has begun: "today at 23:00 every day". */
    inline?: boolean;
  } = {},
): string {
  const locale = getLocale();
  const includeTime = options.includeTime !== false;
  const compact = options.compact === true;
  const view = cadenceToView(cadence ?? undefined, locale);
  if (options.inline) {
    const words = recurrenceSummary(cadence, { ...options, inline: false });
    // A list of weekdays stays as the language writes it.
    const list = view.mode === "weekly" && view.days.length > 1 && new Set(view.days).size < 7;
    return list || !/^\p{Lu}\p{Ll}/u.test(words) ? words : words.charAt(0).toLocaleLowerCase(locale) + words.slice(1);
  }
  if (view.mode === "once") return tr("scheduleview.once");
  if (view.mode === "interval") return tr("scheduleview.everyMinutesValue", { minutes: view.everyMinutes });
  const daily = view.mode === "weekly" && new Set(view.days).size === 7 ? view
    : view.mode === "legacy-cron" ? dailyClock(view.expression) : null;
  if (daily) {
    return includeTime
      ? tr("scheduleview.everyDayAtValue", { time: formatClock(daily.hour, daily.minute, locale) })
      : tr("scheduleview.everyDay");
  }
  if (view.mode === "weekly") {
    const days = formatWeekdays(view.days, locale);
    const time = formatClock(view.hour, view.minute, locale);
    if (!includeTime) {
      return view.days.length === 1
        ? tr("scheduleview.everyWeekdayValue", { day: days })
        : days;
    }
    if (compact) return `${days} · ${time}`;
    return tr("scheduleview.weeklyOnValueAtValue", {
      days,
      time,
    });
  }
  if (view.mode === "monthly") {
    const time = formatClock(view.hour, view.minute, locale);
    if (!includeTime) {
      const key = monthlyDayNeedsApplicableMonthsCopy(view.dayOfMonth)
        ? "scheduleview.monthlyOnDayApplicableValue"
        : "scheduleview.monthlyOnDayValue";
      return tr(key, { day: view.dayOfMonth });
    }
    if (compact) {
      if (monthlyDayNeedsApplicableMonthsCopy(view.dayOfMonth)) {
        return tr("scheduleview.monthlyOnDayApplicableAtValue", {
          day: view.dayOfMonth,
          time,
        });
      }
      return `${tr("scheduleview.monthly")} · ${tr("scheduleview.monthlyOnDayValue", { day: view.dayOfMonth })} · ${time}`;
    }
    const key = monthlyDayNeedsApplicableMonthsCopy(view.dayOfMonth)
      ? "scheduleview.monthlyOnDayApplicableAtValue"
      : "scheduleview.monthlyOnDayValueAtValue";
    return tr(key, {
      day: view.dayOfMonth,
      time,
    });
  }
  const hours = hoursOf(view.expression);
  if (hours) return hoursSummary(hours, locale);
  if (view.description) return tr("scheduleview.customScheduleValue", { description: view.description });
  return tr("scheduleview.customSchedule");
}
