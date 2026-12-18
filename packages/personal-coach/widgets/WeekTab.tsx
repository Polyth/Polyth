import { useEffect, useState } from "react";
import { useReminders } from "./RemindersForm.tsx";
import type { CoachApi, CoachWeekDto, CoachWeekListItemDto } from "./api.ts";
import { formatClockTime } from "./dayFeed.ts";
import type { CoachUiProps } from "./parts.tsx";
import { weekRange } from "./pathModel.ts";
import { DayDots, daysCardOf, focusCardOf, headlineText } from "./weekParts.tsx";
import { t } from "./strings.ts";

const DEFAULT_WEEKLY_MINUTE = 18 * 60;
const clock = (minute: number): string => `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
const LIMIT = 8;

/** The weeks and, for each, its detail (7 dots, focus line); a failed detail leaves its row without them. */
function useWeeks(api: CoachApi, revision: number | undefined): { items: CoachWeekListItemDto[] | null; details: Record<string, CoachWeekDto>; failed: boolean } {
  const [items, setItems] = useState<CoachWeekListItemDto[] | null>(null);
  const [details, setDetails] = useState<Record<string, CoachWeekDto>>({});
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!api.weeks) { setItems([]); return; }
    let live = true;
    void api.weeks(LIMIT).then(({ weeks }) => {
      if (!live) return;
      if (!Array.isArray(weeks)) { setItems([]); return; }
      setItems(weeks); setFailed(false);
      for (const week of weeks) {
        void api.week?.(week.id).then((detail) => { if (live) setDetails((prev) => ({ ...prev, [week.id]: detail })); }).catch(() => undefined);
      }
    }).catch(() => { if (live) { setFailed(true); setItems((prev) => prev ?? []); } });
    return () => { live = false; };
  }, [api, revision]);
  return { items, details, failed };
}

function PastWeek({ item, detail }: { item: CoachWeekListItemDto; detail: CoachWeekDto | undefined }) {
  const days = detail ? daysCardOf(detail) : undefined;
  const focus = detail ? focusCardOf(detail)?.proposals[0] : undefined;
  return <li className="coach-wk">
    <span className="coach-wk-range">{weekRange(item.from, item.to)}</span>
    <span className="coach-wk-count">{headlineText(item)}</span>
    {days && <DayDots days={days.days} />}
    {focus && <span className="coach-wk-focus">{t("coach.week.focus", { text: focus.summary })}</span>}
  </li>;
}

/**
 * The week tab: the newest summary as the headline with [View], earlier weeks below as rows
 * (count and change, seven dots, the focus). With no summary yet: one quiet line saying when it comes.
 */
export function WeekTab({ api, ui, friendlyError, timeZone = "UTC", revision, onOpen }: {
  api: CoachApi;
  ui: CoachUiProps["ui"];
  friendlyError(action: string, cause: unknown): string;
  timeZone?: string;
  revision?: number;
  onOpen?(weekId: string): void;
}) {
  const reminders = useReminders(api, friendlyError, true);
  const { items, details, failed } = useWeeks(api, revision);
  const weekly = reminders.data?.settings?.weeklyReview;
  if (items === null) return <div className="coach-week-tab" aria-busy="true"><p className="coach-week-empty" role="status">{t("coach.day.loading")}</p></div>;
  if (items.length === 0) {
    const time = clock(weekly?.minuteOfDay ?? DEFAULT_WEEKLY_MINUTE);
    return <div className="coach-week-tab">
      <p className="coach-week-empty" {...(failed ? { role: "alert" } : {})}>
        {failed ? t("coach.week.loadFailed") : weekly && weekly.day !== 0 ? t("coach.week.emptyDay", { time }) : t("coach.week.empty", { time })}
      </p>
    </div>;
  }
  const [latest, ...past] = items;
  const latestDays = details[latest!.id] ? daysCardOf(details[latest!.id]!) : undefined;
  return <div className="coach-week-tab">
    <section className="coach-wk-latest" aria-labelledby="coach-wk-latest-h">
      <p className="coach-wk-cap">{t("coach.week.kicker", { range: weekRange(latest!.from, latest!.to), time: formatClockTime(latest!.createdAt, timeZone) })}</p>
      <h2 id="coach-wk-latest-h" className="coach-wk-big">{headlineText(latest!)}</h2>
      {latestDays && <DayDots days={latestDays.days} />}
      <p className="coach-wk-lead">{t("coach.week.lead")}</p>
      <div className="coach-wk-actions">
        <ui.Button type="button" variant="primary" onClick={() => onOpen?.(latest!.id)}>{t("coach.week.view")}</ui.Button>
      </div>
    </section>
    {past.length > 0 && <section className="coach-path-sec" aria-labelledby="coach-wk-past-h">
      <h3 id="coach-wk-past-h" className="coach-path-head">{t("coach.week.past")}</h3>
      <ul className="coach-wk-list">{past.map((item) => <PastWeek key={item.id} item={item} detail={details[item.id]} />)}</ul>
    </section>}
  </div>;
}
