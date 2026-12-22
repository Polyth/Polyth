// The history by its days: a month whose days with something in them can be
// opened, and behind its name the twelve months of a year.
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { StandingDayDto } from "@polyth/contracts/standing";
import { getLocale, tr } from "../../../apps/web/src/i18n/index.ts";
import { ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon, Icon, IconButton } from "../../../apps/web/src/components/ui/index.ts";
import { civilDate, endOfMonth, monthOf, shiftDay, shiftMonth } from "../src/days.ts";
import { useStanding } from "./context.ts";

/** 1 is Monday, 7 is Sunday. */
function firstWeekday(locale: string): number {
  const known = new Intl.Locale(locale) as Intl.Locale & { getWeekInfo?(): { firstDay: number }; weekInfo?: { firstDay: number } };
  return (known.getWeekInfo?.() ?? known.weekInfo)?.firstDay ?? 1;
}

const weekday = (day: string): number => civilDate(day).getUTCDay() || 7;

/** Arrows go from one day with something in it to the next, up and down by the week. */
function onArrows(event: KeyboardEvent<HTMLElement>, across: number): void {
  const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -across, ArrowDown: across }[event.key];
  if (!step) return;
  const all = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const turn = Math.abs(step) === 1 && getComputedStyle(event.currentTarget).direction === "rtl" ? -1 : 1;
  for (let at = all.indexOf(event.target as HTMLButtonElement) + step * turn; at >= 0 && at < all.length; at += Math.abs(step) === 1 ? step * turn : Math.sign(step)) {
    if (all[at]!.disabled) continue;
    event.preventDefault();
    all[at]!.focus();
    return;
  }
}

export function StandingCalendar({ days, today, month, onMonth, onDay }: {
  days: readonly StandingDayDto[];
  today: string;
  month: string;
  onMonth(month: string): void;
  onDay(day: string): void;
}) {
  const { labels, stream } = useStanding();
  const [years, setYears] = useState(false);
  const title = useRef<HTMLButtonElement>(null);
  const locale = getLocale();
  const held = useMemo(() => new Set(days.map((day) => day.day)), [days]);
  const months = useMemo(() => new Set(days.map((day) => monthOf(day.day))), [days]);
  const first = days[0]?.day ?? today;
  // Older months may still be on their way; the pages to them open all the same.
  const more = stream.getState().before !== null;
  const start = firstWeekday(locale);
  const thisMonth = monthOf(today);
  const year = month.slice(0, 4);
  const names = useMemo(() => {
    const short = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
    const long = new Intl.DateTimeFormat(locale, { month: "long", timeZone: "UTC" });
    return {
      // 2024-01-01 is a Monday.
      week: Array.from({ length: 7 }, (_, index) => short.format(civilDate(shiftDay("2024-01-01", start - 1 + index)))),
      months: Array.from({ length: 12 }, (_, index) => {
        const name = long.format(civilDate(`2024-${String(index + 1).padStart(2, "0")}-01`));
        return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
      }),
    };
  }, [locale, start]);
  const turn = (by: number): string => (years ? `${Number(year) + by}${month.slice(4)}` : shiftMonth(month, by));
  const canGo = (to: string): boolean => (years
    ? to.slice(0, 4) <= today.slice(0, 4) && (more || to.slice(0, 4) >= first.slice(0, 4))
    : to <= thisMonth && (more || to >= monthOf(first)));
  const name = (to: string): string => (years ? to.slice(0, 4) : labels.month(to));

  const page = Array.from({ length: Number(endOfMonth(month).slice(8)) }, (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`);
  const tab = month === thisMonth && held.has(today) ? today : page.find((day) => held.has(day));
  const before = (weekday(page[0]!) - start + 7) % 7;
  return (
    <section className="standing-block" aria-label={tr("standing.calendar")}>
      <div className="standing-cap">
        <button ref={title} type="button" aria-expanded={years} onClick={() => setYears(!years)}>
          {years ? year : labels.month(month)}<Icon icon={ChevronDownIcon} size="sm" />
        </button>
        <span className="standing-turns">
          {([[-1, ChevronLeftIcon], [1, ChevronRightIcon]] as const).map(([by, icon]) => (
            <IconButton key={by} icon={icon} label={name(turn(by))} disabled={!canGo(turn(by))} onClick={() => onMonth(turn(by) > thisMonth ? thisMonth : turn(by))} />
          ))}
        </span>
      </div>
      {years ? (
        <div className="standing-year" onKeyDown={(event) => onArrows(event, 3)}>
          {names.months.map((label, index) => {
            const at = `${year}-${String(index + 1).padStart(2, "0")}`;
            return (
              <button
                key={at} type="button" disabled={!months.has(at)} aria-current={at === month ? "date" : undefined}
                onClick={() => { onMonth(at); setYears(false); title.current?.focus({ preventScroll: true }); }}
              >{label}</button>
            );
          })}
        </div>
      ) : (
        <div className="standing-month" onKeyDown={(event) => onArrows(event, 7)}>
          {names.week.map((label) => <span key={label} aria-hidden="true">{label}</span>)}
          {before > 0 && <span style={{ gridColumn: `span ${before}` }} />}
          {page.map((day) => (
            <button
              key={day} type="button" disabled={!held.has(day)} tabIndex={day === tab ? 0 : -1}
              data-held={held.has(day) || undefined} data-coming={day > today || undefined} aria-current={day === today ? "date" : undefined}
              aria-label={labels.date(day)} onClick={() => onDay(day)}
            >{Number(day.slice(8))}</button>
          ))}
        </div>
      )}
    </section>
  );
}
