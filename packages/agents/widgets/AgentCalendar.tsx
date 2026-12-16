import { useMemo, useRef, useState } from "react";
import type { ScheduleRunDto } from "@polyth/session/web-api";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import {
  CalendarIcon, ChevronLeftIcon, ChevronRightIcon, Icon, IconButton, Popover,
} from "../../../apps/web/src/components/ui/index.ts";
import { dayLabel, timeOf } from "./agentDates.ts";
import { calendarDays, midnightOf } from "./agentStream.ts";
import { quietRun } from "./agentThreads.ts";
import { runIcon } from "./agentRunIcon.ts";

const monthOf = (at: number): number => {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), 1).getTime();
};
const addMonths = (month: number, by: number): number => {
  const date = new Date(month);
  return new Date(date.getFullYear(), date.getMonth() + by, 1).getTime();
};

/** The weeks of a month, Monday first: each cell a local midnight, or null
 *  outside the month. */
function monthGrid(month: number): Array<Array<number | null>> {
  const first = new Date(month);
  const lead = (first.getDay() + 6) % 7;
  const days = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
  const cells: Array<number | null> = Array.from({ length: lead }, () => null);
  for (let day = 1; day <= days; day += 1) cells.push(new Date(first.getFullYear(), first.getMonth(), day).getTime());
  while (cells.length % 7) cells.push(null);
  const weeks: Array<Array<number | null>> = [];
  for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));
  return weeks;
}

/** One line per event of a day; quiet checks fold into one. */
function dayEvents(runs: readonly ScheduleRunDto[]): Array<{ key: string; run: ScheduleRunDto; text: string; quiet?: number }> {
  const out: Array<{ key: string; run: ScheduleRunDto; text: string; quiet?: number }> = [];
  for (const run of runs) {
    if (quietRun(run)) {
      const last = out.at(-1);
      if (last?.quiet) {
        last.quiet += 1;
        last.text = tr("agents.quietChecksValue", { count: last.quiet });
        continue;
      }
      out.push({ key: run.runId, run, text: tr("agents.quietChecksValue", { count: 1 }), quiet: 1 });
      continue;
    }
    const text = run.input?.split("\n")[0]?.trim() || run.headline?.split("\n")[0]?.trim() || run.summary?.split("\n")[0]?.trim()
      || (run.status === "running" ? tr("agents.workingNow") : "…");
    out.push({ key: run.runId, run, text });
  }
  return out;
}

/** The header's jump to a day: a month of days with events marked, the
 *  chosen day's events under it; choosing one scrolls the stream there. */
export default function AgentCalendar({ runs, shownDay, onJump }: {
  runs: readonly ScheduleRunDto[];
  /** The day the stream shows now (local midnight). */
  shownDay?: number;
  onJump: (runId: string) => void;
}) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const days = useMemo(() => calendarDays(runs), [runs]);
  const today = midnightOf(Date.now());
  const known = [...days.keys()].sort((a, b) => a - b);
  const newestDay = known.at(-1) ?? today;
  const [selected, setSelected] = useState<number>(newestDay);
  const [month, setMonth] = useState<number>(() => monthOf(newestDay));
  const locale = getLocale();
  const firstMonth = monthOf(known[0] ?? today);
  const lastMonth = monthOf(Math.max(today, newestDay));
  const weekdays = useMemo(() => {
    const format = new Intl.DateTimeFormat(locale, { weekday: "narrow" });
    // 2024-01-01 was a Monday.
    return Array.from({ length: 7 }, (_, index) => format.format(new Date(2024, 0, 1 + index)));
  }, [locale]);
  const show = () => {
    const day = shownDay !== undefined && days.has(shownDay) ? shownDay : newestDay;
    setSelected(day);
    setMonth(monthOf(day));
    setOpen(true);
  };
  const label = shownDay === undefined || shownDay === today ? dayLabel(today) : dayLabel(shownDay);
  const events = dayEvents(days.get(selected)?.runs ?? []);
  const monthName = new Date(month).toLocaleDateString(locale, { month: "long", year: "numeric" });

  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="agent-calendar-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        title={tr("agents.jumpToDay")}
        disabled={!known.length}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <Icon icon={CalendarIcon} size="sm" />
        <span>{label}</span>
      </button>
      <Popover
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={anchor}
        align="end"
        className="agent-calendar"
        ariaLabel={tr("agents.jumpToDay")}
        initialFocus=".agent-calendar-day[aria-pressed='true']"
      >
        <div className="agent-calendar-head">
          <IconButton
            icon={ChevronLeftIcon}
            size="sm"
            label={tr("agents.previousMonth")}
            disabled={month <= firstMonth}
            onClick={() => setMonth(addMonths(month, -1))}
          />
          <span className="agent-calendar-month">{monthName}</span>
          <IconButton
            icon={ChevronRightIcon}
            size="sm"
            label={tr("agents.nextMonth")}
            disabled={month >= lastMonth}
            onClick={() => setMonth(addMonths(month, 1))}
          />
        </div>
        <table className="agent-calendar-grid" role="grid" aria-label={monthName}>
          <thead>
            <tr>{weekdays.map((day, index) => <th key={index} scope="col">{day}</th>)}</tr>
          </thead>
          <tbody>
            {monthGrid(month).map((week, row) => (
              <tr key={row}>
                {week.map((cell, column) => {
                  if (cell === null) return <td key={column} />;
                  const day = days.get(cell);
                  return (
                    <td key={column}>
                      <button
                        type="button"
                        className="agent-calendar-day"
                        aria-pressed={cell === selected}
                        aria-label={new Date(cell).toLocaleDateString(locale, { day: "numeric", month: "long" })}
                        data-today={cell === today || undefined}
                        data-mark={day ? (day.alert ? "alert" : day.quietOnly ? "quiet" : "news") : undefined}
                        disabled={!day}
                        onClick={() => setSelected(cell)}
                      >
                        {new Date(cell).getDate()}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {events.length > 0 && (
          <ol className="agent-calendar-events" aria-label={dayLabel(selected)}>
            {events.map((event) => (
              <li key={event.key}>
                <button
                  type="button"
                  className="agent-calendar-event"
                  data-quiet={event.quiet ? "" : undefined}
                  onClick={() => {
                    setOpen(false);
                    onJump(event.run.runId);
                  }}
                >
                  <time dateTime={new Date(event.run.startedAt).toISOString()}>{timeOf(event.run.startedAt)}</time>
                  <Icon icon={runIcon(event.run)} size="sm" />
                  <span className="agent-calendar-event-text">{event.text}</span>
                </button>
              </li>
            ))}
          </ol>
        )}
      </Popover>
    </>
  );
}
